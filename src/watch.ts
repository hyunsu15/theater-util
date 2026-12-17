import readline from 'node:readline';
import type { BrowserContext, Page } from 'playwright-core';
import { lockProfile, openBotTabs, takeTurn, type BotTabs } from './browser.ts';
import { loadCinema } from './cinemas/index.ts';
import { HOLD_HELP, parseCmd, type Cmd } from './commands.ts';
import { installHelpers } from './cinemas/pageHelpers.ts';
import type { GrabResult, SeatRule } from './cinemas/types.ts';
import { config, inRange, targetFromKey, type Target } from './config.ts';
import { notify } from './notify.ts';
import { takeSeatMapSlots } from './rateLimit.ts';
import { clearSkips, describeSkips, rememberSkip, skipCount, skippedSeats } from './skipMemory.ts';
import {
  answerButton, button, clearButtons, listenTelegram, replyTelegram, sendPhoto, setWaiting, tgEnabled,
  type Buttons, type Incoming,
} from './telegram.ts';

const args = new Set(process.argv.slice(2));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ts = () => new Date().toTimeString().slice(0, 8);
const log = (msg: string) => console.log(`[${ts()}] ${msg}`);

// 환경 파일 이름(cgv- / lotte- / megabox-)으로 정해진 영화관. 사이트별 화면 조작은 전부 이 안에 있다
const cinema = await loadCinema(config.cinema);

// 탭 화면을 jpeg 로 (텔레그램 사진용). 못 찍으면 undefined
async function shot(p: Page): Promise<Buffer | undefined> {
  if (p.isClosed()) return undefined;
  return p.screenshot({ type: 'jpeg', quality: 70, timeout: 8000 }).catch(() => undefined);
}

// ── 사용자 입력 (콘솔 또는 텔레그램 답장 · 버튼) ─────────────
type Source = '콘솔' | '텔레그램';
interface Input { line: string; src: Source }
const inputWaiters: ((i: Input) => void)[] = [];
// 좌석 확보 대기 중이 아닐 때 텔레그램으로 뭔가 오면 현재 상태로 답한다 (watch() 가 채운다)
let describeStatus = (): string => '감시 준비 중';
// '정리' 는 watch() 가 채운다
let cleanupTabs = async (): Promise<string> => '감시 준비 중이라 정리할 탭이 없습니다.';
// '화면' 으로 보낼 탭 (watch() 가 채운다)
let screenPage = (): Page | null => null;
// 좌석 확보 알림 번호 — 버튼에 같이 넣어 두고, 지난 알림의 버튼은 무시한다
let holdSeq = 0;
let activeHold: number | null = null;

// '화면': 확보한 탭(없으면 가장 최근에 본 회차 탭)을 찍어 텔레그램으로. 잘 보냈으면 null
async function sendScreen(): Promise<string | null> {
  if (!tgEnabled) return '텔레그램이 설정되지 않아 화면을 보낼 곳이 없습니다.';
  const p = screenPage();
  if (!p || p.isClosed()) return '보여 줄 화면이 없습니다.';
  const img = await shot(p);
  if (!img) return '화면을 찍지 못했습니다.';
  await sendPhoto(img, `지금 화면 — ${p.url().slice(0, 200)}`);
  return null;
}

// 좌석 확보 대기 중에도 바로 처리하는 명령
const instantCommand = (cmd: Cmd | null): (() => Promise<string | null>) | null => {
  if (cmd === 'clean') {
    return () => cleanupTabs().catch((e) => `탭 정리 실패: ${(e as Error).message.split('\n')[0]}`);
  }
  if (cmd === 'memory') return async () => describeSkips();
  if (cmd === 'reset') {
    return async () => {
      const n = clearSkips();
      return n ? `기억한 좌석 ${n}개를 지웠습니다 — 이제 그 좌석들도 다시 잡습니다.` : '지울 기억이 없습니다.';
    };
  }
  if (cmd === 'screen') return sendScreen;
  if (cmd === 'status') return async () => describeStatus();
  return null;
};

const BUTTON_ACK: Partial<Record<Cmd, string>> = {
  paid: '확인 — 알림을 멈춥니다',
  release: '좌석을 놓고 다시 감시합니다',
  quit: '감시를 종료합니다',
  screen: '화면을 찍는 중…',
};

// btn = 텔레그램 버튼으로 온 것 (그 버튼이 달린 알림 번호와 응답용 번호)
function onInput(raw: string, src: Source, btn?: { seq: number; queryId: string }): void {
  const line = raw.trim();
  if (!line) return;
  const cmd = parseCmd(line);
  if (btn) {
    if (cmd !== 'screen' && btn.seq !== activeHold) {
      void answerButton(btn.queryId, '이미 끝난 알림입니다');
      return;
    }
    void answerButton(btn.queryId, cmd ? BUTTON_ACK[cmd] : undefined);
  }
  const run = instantCommand(cmd);
  if (run) {
    void run()
      .catch((e) => `명령 실패: ${(e as Error).message.split('\n')[0]}`)
      .then((msg) => {
        if (!msg) { log(`${src} 요청 — 화면을 텔레그램으로 보냈습니다`); return; }
        log(msg);
        if (src === '텔레그램') void replyTelegram(msg);
      });
    return;
  }
  const w = inputWaiters.shift();
  if (w) { w({ line, src }); return; }
  if (cmd === 'quit') {
    log(`${src} 에서 종료 요청`);
    if (src === '텔레그램') void replyTelegram('감시를 종료합니다.');
    void shutdown(0);
    return;
  }
  if (src === '텔레그램') void replyTelegram(describeStatus());
}
const onTelegram = (i: Incoming) => onInput(i.text, '텔레그램', i.queryId ? { seq: i.seq ?? -1, queryId: i.queryId } : undefined);

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => onInput(line, '콘솔'));
// 다음 입력. signal 이 끊기면(자동 감지로 끝남) null
function nextInput(signal?: AbortSignal): Promise<Input | null> {
  return new Promise((resolve) => {
    const w = (i: Input) => resolve(i);
    inputWaiters.push(w);
    signal?.addEventListener('abort', () => {
      const k = inputWaiters.indexOf(w);
      if (k >= 0) inputWaiters.splice(k, 1);
      resolve(null);
    }, { once: true });
  });
}

// ── 브라우저 ───────────────────────────────────────────
// 브라우저는 PROFILE_DIR 이 같은 환경들이 같이 쓴다 (browser.ts). 이 환경은 자기 탭(탭 그룹)만 다룬다
async function openBrowser(): Promise<{ tabs: BotTabs; page: Page }> {
  const tabs = await openBotTabs();
  // 좌석 화면 조작에 쓰는 공통 헬퍼를 모든 페이지에 미리 심어 둔다 (이미 있으면 그냥 넘어감)
  await tabs.ctx.addInitScript(installHelpers);
  const page = await tabs.newPage();
  return { tabs, page };
}

// 결제 화면으로 보이는 탭: 영화관의 결제 페이지, 영화관 밖 사이트(PG·카드사 창), 그런 탭이 띄운 팝업
async function looksLikePayment(p: Page, depth = 0): Promise<boolean> {
  const url = p.url();
  if (/^https?:/.test(url) && (!cinema.isOwnHost(new URL(url).hostname) || cinema.isPaymentUrl(url))) return true;
  const opener = depth < 5 ? await p.opener().catch(() => null) : null;
  return !!opener && looksLikePayment(opener, depth + 1);
}

const isLoggedIn = (ctx: BrowserContext) => cinema.isLoggedIn(ctx);

// 간편 로그인(네이버·카카오 등) 창
const SNS_LOGIN_HOST = /(^|\.)(nid\.naver\.com|kauth\.kakao\.com|accounts\.kakao\.com|id\.payco\.com|appleid\.apple\.com)$/;
const hostOf = (p: Page): string => {
  try { return new URL(p.url()).hostname; } catch { return ''; }
};
const onSnsLogin = (p: Page) => !p.isClosed() && SNS_LOGIN_HOST.test(hostOf(p));
// 영화관 로그인 페이지에 있는지 (loginUrl 이 없는 영화관은 홈 화면의 레이어라 알 수 없다)
function onLoginPage(p: Page): boolean {
  if (p.isClosed() || !cinema.loginUrl) return false;
  try {
    const u = new URL(p.url());
    const l = new URL(cinema.loginUrl);
    const bare = (h: string) => h.replace(/^www\./, '');
    return bare(u.hostname) === bare(l.hostname) && u.pathname.toLowerCase().startsWith(l.pathname.toLowerCase());
  } catch {
    return false;
  }
}

// 로그인 창 띄우기. 이미 누가(다른 탭·환경) 로그인 화면을 띄워 놨으면 그 탭을 앞으로 가져오기만 한다 —
// 로그인하는 도중에 다른 탭이 영화관 로그인 페이지를 또 열면 간편 로그인(네이버 등)의 인증 상태가 바뀌어
// 방금 한 로그인이 튕기고 한 번 더 해야 한다
async function openLogin(ctx: BrowserContext, page: Page): Promise<void> {
  const open = ctx.pages().find((p) => onLoginPage(p) || onSnsLogin(p));
  if (open) {
    await open.bringToFront().catch(() => {});
    log(`이미 열려 있는 ${cinema.name} 로그인 창에서 로그인해 주세요...`);
    return;
  }
  // 자동 로그인이면 사이트를 한 번 열 때 토큰이 다시 발급될 수 있다
  await page.goto(cinema.homeUrl, { waitUntil: 'domcontentloaded' }).catch(() => {});
  await sleep(3000);
  if (await isLoggedIn(ctx)) return;
  if (cinema.loginUrl) {
    await page.goto(cinema.loginUrl, { waitUntil: 'domcontentloaded' }).catch(() => {});
    log(`열린 브라우저 창에서 ${cinema.name} 로그인을 해 주세요 (자동 로그인 체크 권장, 네이버 로그인이면 '로그인 상태 유지'도)...`);
  } else {
    log(`열린 브라우저 창(${cinema.name} 홈)에서 위쪽 '로그인' 버튼을 눌러 로그인해 주세요...`);
  }
  await page.bringToFront().catch(() => {});
}

// 로그인 쿠키가 생긴 직후에도 사이트는 리다이렉트를 몇 번 더 거치며 자동 로그인 토큰 등을 마저 저장한다.
// 그 사이에 탭을 다른 곳으로 옮기거나 닫으면 로그인이 반쯤만 저장돼 곧 다시 로그인해야 한다 — 끝날 때까지 기다린다
async function settleLogin(ctx: BrowserContext, page: Page): Promise<void> {
  for (let i = 0; i < 15 && (onLoginPage(page) || ctx.pages().some(onSnsLogin)); i++) await sleep(1000);
  await sleep(2000);
}

// 로그인 폼에 캡차가 있어서 사람이 직접 해야 한다. 열린 창에서 로그인할 때까지 기다린다.
// 같은 영화관 환경 여럿이 한 브라우저를 쓰면 로그인 창은 한 환경만 띄우고, 나머지는 로그인되길 기다리기만 한다
async function waitForLogin(ctx: BrowserContext, page: Page): Promise<void> {
  if (await isLoggedIn(ctx)) return;
  let release: (() => void) | null = null;
  let told = false;
  try {
    while (!(await isLoggedIn(ctx))) {
      if (!release) {
        release = takeTurn(`login-${cinema.id}`);
        if (release) {
          await openLogin(ctx, page);
          continue;
        }
        if (!told) {
          told = true;
          log(`다른 환경이 ${cinema.name} 로그인 창을 띄웠습니다 — 그 창에서 로그인하면 여기도 이어갑니다...`);
        }
      }
      await sleep(3000);
    }
    await settleLogin(ctx, page);
  } finally {
    release?.();
  }
  log('로그인 확인됨');
}

// ── 좌석을 잡은 뒤 ─────────────────────────────────────
type HoldAction = 'paid' | 'resume' | 'quit';

// 결제 화면이 떠 있는지 (영화관이 따로 알려 주면 그걸로, 아니면 주소로)
const atPaymentNow = async (p: Page): Promise<boolean> =>
  !p.isClosed() && (cinema.isAtPayment ? await cinema.isAtPayment(p) : cinema.isPaymentUrl(p.url()));

// 결제 완료 화면의 문구. '예매 완료 후 취소…' 같은 안내문은 빼고, 결제 화면에 처음부터 있던 문구면 아예 안 본다
const DONE_RE = /(예매|결제)가?\s*(정상적으로\s*)?완료\s*(되었습니다|됐습니다|되었어요)|예매\s*완료(?!\s*(후|되면|시|전|를|하))/;
async function pageSaysDone(p: Page): Promise<boolean> {
  if (p.isClosed()) return false;
  for (const f of p.frames()) {
    const txt = await f.evaluate(() => document.body?.innerText ?? '').catch(() => '');
    if (DONE_RE.test(txt)) return true;
  }
  return false;
}

// 이 탭(root)이 연 팝업(PG·카드사 창)이 열려 있는지 — 결제 중
async function hasPopup(tabs: BotTabs, root: Page): Promise<boolean> {
  for (const p of tabs.pages()) {
    if (p === root) continue;
    let op = await p.opener().catch(() => null);
    for (let i = 0; op && i < 5; i++) {
      if (op === root) return true;
      op = await op.opener().catch(() => null);
    }
  }
  return false;
}

// 확보한 탭의 지금 상태: 결제 중 / 결제 완료 / 결제 화면을 벗어남(시간 초과·취소·탭 닫힘)
async function paymentState(tabs: BotTabs, p: Page, checkDone: boolean): Promise<'pay' | 'done' | 'gone'> {
  if (p.isClosed()) return 'gone';
  if (checkDone && await pageSaysDone(p)) return 'done';
  const url = p.url();
  if (/^https?:/.test(url) && !cinema.isOwnHost(new URL(url).hostname)) return 'pay'; // PG 사이트로 넘어간 화면
  if (await atPaymentNow(p) || await hasPopup(tabs, p)) return 'pay';
  return 'gone';
}

const afterPaidText = () => config.afterPaid === 'stop' ? '감시를 끝냅니다.'
  : config.afterPaid === 'continue' ? '이 회차는 빼고 나머지 회차를 계속 감시합니다.'
  : '결제 탭은 그대로 두고, 새 탭으로 이 회차도 다시 자리를 잡으러 갑니다.';

// 좌석을 잡은 뒤: 사용자가 답할 때까지 알림을 반복하면서 화면도 지켜본다.
//  - 결제 완료 화면이 뜨면 ㅇㅇ 로 본다 / 결제 화면이 닫히면(시간 초과 등) 좌석을 놓고 다시 감시한다
//  - 결제화면까지 못 간 '확인 필요'(PARTIAL 등)는 사람이 넘어가면 '확보' 로 다시 알리고, CHECK_TIMEOUT_MIN 동안 그대로면 다시 감시한다
// atPayment = 결제 화면까지 갔는지
async function holdLoop(tabs: BotTabs, page: Page, target: Target, r: GrabResult, atPayment: boolean): Promise<HoldAction> {
  const seq = ++holdSeq;
  activeHold = seq;
  setWaiting(true);
  const st = { held: r.status === 'HELD' && atPayment, over: false, auto: null as { action: 'paid' | 'resume'; why: string } | null };
  const ids: number[] = [];
  const keyboard = (): Buttons => [
    [button('✅ 결제함', seq, 'y'), button('↩️ 좌석 놓기', seq, 'r')],
    [button('📷 화면', seq, 'shot'), button('⏹ 종료', seq, 'q')],
  ];
  const title = () => st.held
    ? `${cinema.name} 좌석 확보! ${r.seat} · ${target.label}`
    : `${cinema.name} 좌석 잡다 멈춤 — 확인 필요 ${r.seat} · ${target.label}`;
  const body = () => [
    `좌석: ${r.seat}`,
    `시간: ${target.label}`,
    `상영: ${config.movie} ${config.screen}${r.price ? ` · ${r.price}` : ''}`,
    st.held ? '결제화면 대기중 — 바로 결제하세요' : `결제화면까지 못 감 — 브라우저 창에서 직접 확인하세요${r.msg ? ` (${r.msg})` : ''}`,
  ].join('\n');
  const footer = `버튼 또는 답장: ${HOLD_HELP}`;
  const send = async (text: string, photo?: Buffer) => {
    if (st.over) return;
    const id = await notify(title(), text, { buttons: keyboard(), photo });
    if (id === undefined) return;
    if (st.over) void clearButtons([id]);
    else ids.push(id);
  };
  const announce = async () => {
    console.log('\n' + '='.repeat(60));
    console.log(` ${title()}`);
    console.log(body().split('\n').map((l) => '   ' + l).join('\n'));
    console.log(' 열린 브라우저 창에서 결제하세요. 그 다음 콘솔이나 텔레그램(버튼)에 답:');
    console.log('   ㅇㅇ · y · 네 · 결제 · 1 : 확인 (알림 중지 → 결제 탭은 두고 새 탭으로 다시 자리 잡기)');
    console.log('   r · 놓기 · 패스 · 2      : 결제 안 함 → 좌석 놓고 이 회차도 다시 감시');
    console.log('   (위 둘로 답한 좌석은 기억해 두고 다시 안 잡음 — 텔레그램 초기화 로 지움)');
    console.log('   q · 종료 · 그만          : 종료        화면 · 사진 · 3 : 화면 사진');
    console.log('   답이 없어도: 결제 완료 화면이 뜨면 ㅇㅇ 로, 결제 화면이 닫히면(시간 초과) 다시 감시로 넘어갑니다');
    console.log('='.repeat(60) + '\n');
    await send(`${body()}\n${footer}`, await shot(page));
  };

  await announce();
  const remind = setInterval(() => void send(`${body()}\n(응답 대기중 — ${footer})`), config.remindMs);

  const ac = new AbortController();
  const finish = (action: 'paid' | 'resume', why: string) => {
    if (st.auto) return;
    st.auto = { action, why };
    ac.abort();
  };
  // 결제 화면에 처음부터 '완료' 문구가 있으면(안내문 등) 완료 감지를 끈다 — 잘못 ㅇㅇ 로 보지 않게
  let checkDone = st.held && !(await pageSaysDone(page));
  const startedAt = Date.now();
  let gone = 0;
  let checking = false;
  const watcher = setInterval(async () => {
    if (checking || st.auto) return;
    checking = true;
    try {
      if (!st.held) {
        // 사람이 리캡차 등을 풀고 넘어가면 '확보' 로 다시 알린다
        if (await atPaymentNow(page).catch(() => false)) {
          st.held = true;
          checkDone = !(await pageSaysDone(page));
          log(`결제화면 확인 — ${r.seat} 선점됨`);
          await announce();
        } else if (page.isClosed()) {
          finish('resume', '좌석 화면 탭이 닫혔습니다');
        } else if (Date.now() - startedAt > config.checkTimeoutMs) {
          finish('resume', `${Math.round(config.checkTimeoutMs / 60_000)}분 동안 결제 화면으로 넘어가지 않았습니다`);
        }
        return;
      }
      const s = await paymentState(tabs, page, checkDone);
      if (s === 'done') finish('paid', '결제 완료 화면이 떴습니다');
      // 페이지가 넘어가는 순간을 잘못 보지 않게 연속 3번(약 4.5초) 확인
      else if (s === 'gone') { if (++gone >= 3) finish('resume', '결제 화면이 닫혔습니다 (시간 초과 · 취소로 보임)'); }
      else gone = 0;
    } catch { /* 페이지 이동 중 */ } finally {
      checking = false;
    }
  }, 1500);

  try {
    for (;;) {
      const inp = await nextInput(ac.signal);
      if (!inp) {
        const a = st.auto!;
        if (a.action === 'paid') {
          if (r.seat) rememberSkip(target, r.seat, 'ㅇㅇ');
          log(`${a.why} — ${target.label} ${r.seat} 결제 완료로 봅니다. ${afterPaidText()}`);
          void notify(`${cinema.name} 결제 완료 확인 ${r.seat} · ${target.label}`, `${a.why}. 이 좌석은 기억해 두고 다시 안 잡습니다.\n${afterPaidText()}`);
          return 'paid';
        }
        log(`${a.why} — ${target.label} 좌석 ${r.seat} 를 놓고 다시 감시합니다`);
        void notify(`${cinema.name} 다시 감시 · ${target.label}`, `${a.why} → ${r.seat} 는 기억하지 않고 이 회차를 다시 감시합니다.\n결제를 마친 거였다면 다음 확보 알림에 ㅇㅇ 로 답해 주세요.`);
        return 'resume';
      }
      const { line, src } = inp;
      const cmd = parseCmd(line);
      log(`${src} 응답: ${line}`);
      if (cmd === 'paid') {
        if (r.seat) rememberSkip(target, r.seat, 'ㅇㅇ');
        void replyTelegram(`확인 — ${target.label} ${r.seat} 알림 중지 (이 좌석은 기억해 두고 다시 안 잡음). ${afterPaidText()}`);
        return 'paid';
      }
      if (cmd === 'release') {
        // 확보까지 못 간 좌석은 기억하지 않는다 — 다음에 다시 잡을 수 있게
        if (r.seat && st.held) rememberSkip(target, r.seat, 'r');
        void replyTelegram(`${target.label} ${r.seat} 좌석을 놓고 다시 감시합니다${st.held ? ' (이 좌석은 기억해 두고 다시 안 잡음)' : ''}.`);
        return 'resume';
      }
      if (cmd === 'quit') { void replyTelegram('감시를 종료합니다.'); return 'quit'; }
      const help = `${HOLD_HELP} 중 하나로 답해 주세요. 알림의 버튼을 눌러도 됩니다.`;
      console.log(help);
      if (src === '텔레그램') void replyTelegram(help);
    }
  } finally {
    st.over = true;
    clearInterval(remind);
    clearInterval(watcher);
    ac.abort();
    activeHold = null;
    setWaiting(false);
    void clearButtons(ids);
  }
}

// ── 감시 ──────────────────────────────────────────────
// 맨 앞 '감시' 탭이 잔여석 수를 자주 확인하고, 회차마다 하나씩 있는 '회차' 탭이 좌석표를 열어 잡는다.
// 좌석표 요청은 영화관(특히 CGV)이 너무 잦으면 24시간 차단하므로 같은 영화관 환경 전체 합계를 분당 상한으로 묶는다.
// 잔여석 조회에 아직 안 보이는 회차(예매 열리기 전)는 좌석표를 열지 않고 기다리다가, 보이는 순간 알리고 바로 들어간다.

interface Worker {
  t: Target;
  page: Page;
  busy: boolean;
  lastScan: number;
  parked: boolean; // 좌석 선택 화면에 들어가 대기 중
  retryAt: number; // 들어가기 실패 후 다시 시도할 시각
  seatLoads: number; // 이 탭이 좌석표를 받아 온 횟수 (새로 받았는지 확인용)
  lastText: string; // 마지막 확인 결과 (텔레그램 '상태' 답장용)
}

const rowName = (i: number) => String.fromCharCode(65 + i);
const NOT_SEEN = '아직 안 보임 (예매 열리기 전?)';

const STATUS_TEXT: Record<string, string> = {
  HELD: '확보',
  NOZ: '명당 없음',
  SOLDOUT: '매진',
  LOST: '놓침(다른 사람이 먼저 잡음)',
  PARTIAL: '확보 중 — 화면 확인 필요',
  NOTHEATER: '극장 선택 풀림',
  NOLOGIN: '로그인 풀림',
  ERR: '오류',
};

async function watch(tabs: BotTabs, sweepPage: Page): Promise<void> {
  const ctx = tabs.ctx;
  const targets: Target[] = [...config.targets]; // 시간대(TARGETS 의 * · 18:00-23:00)에 맞는 회차가 보이면 여기에 늘어난다
  const done = new Set<string>(); // 결제 완료로 뺀 회차
  const seen = new Set<string>(); // 잔여석 조회에 보인 회차 (예매가 열린 회차)
  const history = new Map<string, number[]>(); // 회차별 최근 잔여석 3개
  const pendingRises = new Set<string>(); // 잔여석이 늘어(또는 예매가 열려) 바로 들어가 봐야 하는 회차
  const alerted = { errors: false, theater: false, login: false };
  let errStreak = 0;
  let heldCount = 0; // 좌석을 잡고 결제 대기 중인 수 — 0 이 아니면 다른 진입을 멈춘다
  let heldPage: Page | null = null; // '화면' 명령용
  let stopped = false;
  let blocked = false; // 영화관이 좌석표를 막았으면(429) 진입을 멈춘다
  // 로그인이 풀렸으면 다시 로그인될 때까지 회차 탭이 페이지를 열지 않는다 —
  // 로그인하는 도중에 다른 탭이 로그인 페이지로 튕기면 간편 로그인(네이버 등)이 깨져 한 번 더 해야 한다
  let loginWait = false;

  const live = () => targets.filter((t) => t.at.getTime() > Date.now() && !done.has(t.key));
  const liveRanges = () => config.ranges.filter((r) => r.end.getTime() > Date.now());
  const sweepDays = () => [...new Set([...live().map((t) => t.ymd), ...liveRanges().map((r) => r.ymd)])];

  // 좌석표 응답을 지켜본다: 새로 받았는지 확인하고, 429(차단)이면 바로 멈춘다
  const onBlocked = async () => {
    if (blocked) return;
    blocked = true;
    log('좌석표 요청이 차단됨(429) — 좌석표 열기를 멈추고 잔여석 수만 확인합니다.');
    await notify(`${cinema.name} 좌석표 차단(429)`, '좌석표 요청이 막혔습니다. 잔여석 수만 계속 확인합니다. 보통 24시간 뒤 풀립니다.');
  };
  const watchSeatLoads = (w: Worker) => {
    w.page.on('response', (res) => {
      if (!cinema.isSeatMapResponse(res.url())) return;
      w.seatLoads++;
      if (res.status() === 429) void onBlocked();
    });
  };

  // 회차 탭 만들기 (감시 탭은 첫 번째 탭)
  const workers = new Map<string, Worker>();
  const addWorker = async (t: Target) => {
    const page = await tabs.newPage();
    await page.goto(cinema.scheduleUrl, { waitUntil: 'domcontentloaded' }).catch(() => {});
    const w: Worker = { t, page, busy: false, lastScan: 0, parked: false, retryAt: 0, seatLoads: 0, lastText: NOT_SEEN };
    watchSeatLoads(w);
    workers.set(t.key, w);
  };
  for (const t of live()) await addWorker(t);
  await sweepPage.bringToFront();

  // 텔레그램에 아무 말이나(예: 상태) 보내면 지금 상황으로 답한다
  describeStatus = () => {
    const lines = live().map((t) => {
      const w = workers.get(t.key);
      const n = history.get(t.key)?.at(-1);
      return `${t.label} · 잔여 ${n ?? '-'} · ${w?.lastText ?? '-'}`;
    });
    const waitingRanges = liveRanges()
      .filter((r) => !live().some((t) => inRange(r, t.key)))
      .map((r) => `${r.label} · 맞는 회차 아직 없음 (예매 열리기 전?)`);
    return [
      heldCount ? '좌석 확보 — 결제 대기 중' : blocked ? '좌석표 차단(429) — 잔여석 수만 확인 중' : '감시 중',
      ...lines,
      ...waitingRanges,
      `기억한 좌석 ${skipCount()}개 (기억 = 목록, 초기화 = 지우기)`,
    ].join('\n');
  };

  screenPage = () => {
    if (heldPage && !heldPage.isClosed()) return heldPage;
    const recent = [...workers.values()].filter((w) => w.lastScan && !w.page.isClosed()).sort((a, b) => b.lastScan - a.lastScan)[0];
    return recent?.page ?? sweepPage;
  };

  // '정리': 감시 탭, 자리를 보고 있는 회차 탭, 결제 화면으로 보이는 탭만 남기고 나머지를 닫는다.
  // 이 환경의 탭(탭 그룹과 그 탭들이 연 팝업)만 본다 — 같은 브라우저의 다른 환경 탭은 건드리지 않는다
  cleanupTabs = async () => {
    const watching = new Set<Page>();
    for (const w of workers.values()) {
      // 지난 회차·결제 완료로 뺀 회차의 탭은 지금 쓰는 중(busy)이 아니면 정리 대상
      if (w.busy || live().some((t) => t.key === w.t.key)) watching.add(w.page);
    }
    let paying = 0;
    let closed = 0;
    for (const p of tabs.pages()) {
      if (p === sweepPage || watching.has(p)) continue;
      if (await looksLikePayment(p)) { paying++; continue; }
      await p.close().catch(() => {});
      closed++;
    }
    const kept = `남은 탭: 감시 1 · 회차 ${watching.size} · 결제 추정 ${paying}`;
    return closed ? `탭 ${closed}개 닫음 — ${kept}` : `닫을 탭이 없습니다 — ${kept}`;
  };

  const centerLabel = config.centerRow % 1
    ? `${rowName(Math.floor(config.centerRow))}/${rowName(Math.ceil(config.centerRow))}`
    : rowName(config.centerRow);
  const what = [...live().map((t) => t.label), ...liveRanges().map((r) => `${r.label}(시간대)`)].join(', ');
  log(`${cinema.name} ${config.siteName || config.siteNo} (${config.envFile}) 감시 시작: ${what} / ${config.movie} ${config.screen} — 탭 ${workers.size + 1}개`);
  log(`명당: ${rowName(config.rowMin)}~${rowName(config.rowMax)}열 ${config.colMin}~${config.colMax}번, 중심 ${centerLabel}열 ${config.centerCol}번` +
    (config.people > 1 ? ` | ${config.people}명 — 같은 열에 붙은 ${config.people}자리` : '') +
    (config.testSeat ? ` | 테스트 좌석 ${config.testSeat}` : ''));
  log(`주기: 잔여석 ${config.sweepMinMs / 1000}~${config.sweepMaxMs / 1000}초, 정기 점검 분당 ${config.scanPerMin}회, 좌석표 상한 분당 ${config.maxSeatMapPerMin}회 (${cinema.name} 환경 전체 합계)`);

  // 좌석표 요청 n 회 분을 예약한다 (같은 영화관 환경 전체의 최근 1분 합계가 상한을 넘지 않게 — rateLimit.ts)
  const takeSlots = (n: number) => takeSeatMapSlots(n, config.maxSeatMapPerMin);
  // 좌석 화면에서 대기하며 좌석표만 새로 받을 수 있는 탭 (영화관이 refresh 를 지원할 때만)
  const isParked = (w: Worker) => w.parked && !!cinema.refresh?.isParked(w.page);
  const costOf = (w: Worker) => (isParked(w) ? cinema.refresh!.cost : 1);

  const countError = async (msg: string) => {
    errStreak++;
    if (errStreak >= 5 && !alerted.errors) {
      alerted.errors = true;
      await notify(`${cinema.name} 감시 오류 반복`, `연속 ${errStreak}회 실패
${msg}`);
    }
  };
  const clearErrors = () => {
    errStreak = 0;
    alerted.errors = false;
  };

  // 좌석을 잡은 뒤의 처리 (결제 화면 → 알림 반복 → 사용자 응답 또는 자동 감지).
  // 두 탭이 거의 동시에 잡으면 하나씩 차례로 물어본다 (콘솔 입력이 섞이지 않게)
  let heldChain: Promise<void> = Promise.resolve();
  const handleHeld = (w: Worker, r: GrabResult): Promise<void> => {
    heldCount++;
    const run = heldChain.then(() => handleHeldOne(w, r)).finally(() => { heldCount--; });
    heldChain = run.catch(() => {});
    return run;
  };
  const freshTab = async (w: Worker) => {
    w.page = await tabs.newPage();
    watchSeatLoads(w);
    w.parked = false;
  };
  const handleHeldOne = async (w: Worker, r: GrabResult) => {
    if (stopped) { await cinema.releaseSeat(w.page); return; }
    heldPage = w.page;
    try {
      await w.page.bringToFront().catch(() => {});
      // HELD 가 아니면 결제화면으로 넘어갈 수 없으니 기다리지 않고 바로 알린다 (넘어가면 holdLoop 가 다시 알림)
      const atPayment = r.status === 'HELD' && await cinema.goToPayment(w.page);
      if (!atPayment) log(`결제화면 진입 실패 (${r.status} ${r.seat}). 브라우저 창에서 직접 확인하세요.`);
      const action = await holdLoop(tabs, w.page, w.t, r, atPayment);
      if (action === 'quit') { stopped = true; return; }
      if (action === 'paid') {
        if (config.afterPaid === 'stop') { log('확인 — 종료합니다.'); stopped = true; return; }
        if (config.afterPaid === 'continue') {
          done.add(w.t.key);
          log(`확인 — ${w.t.label} 제외하고 계속 감시`);
        } else {
          // 결제 중일 수 있는 탭은 건드리지 않고, 이 회차는 새 탭에서 처음부터 다시 들어간다
          await freshTab(w);
          w.retryAt = 0;
          w.lastText = '다시 들어가는 중';
          log(`확인 — 결제 탭은 그대로 두고 ${w.t.label} 새 탭으로 다시 감시`);
        }
      } else {
        log('좌석을 놓고 감시를 재개합니다.');
        await cinema.releaseSeat(w.page);
        if (w.page.isClosed()) await freshTab(w);
        w.parked = false;
        w.retryAt = 0; // 바로 다시 들어간다
      }
    } finally {
      heldPage = null;
      await sweepPage.bringToFront().catch(() => {});
    }
  };

  const seatRule = (t: Target): SeatRule => ({
    rowMin: config.rowMin, rowMax: config.rowMax, colMin: config.colMin, colMax: config.colMax,
    centerRow: config.centerRow, centerCol: config.centerCol, rowWeight: config.rowWeight,
    allowPreferential: config.allowPreferential, testSeat: config.testSeat, people: config.people,
    exclude: skippedSeats(t),
  });

  // 한 회차 탭에서 좌석표 확인
  const walkIn = async (w: Worker, reason: '증가' | '오픈' | '정기' | '입장') => {
    w.busy = true;
    w.lastScan = Date.now();
    const t0 = Date.now();
    let held = false;
    try {
      const mode = isParked(w) ? '새로고침' : '입장';
      const r = mode === '새로고침'
        ? await cinema.refresh!.run(w.page, w.t, seatRule(w.t), () => w.seatLoads)
        : await cinema.enter(w.page, w.t, seatRule(w.t));
      // 좌석 화면에서 명당만 없던 경우에만 그 자리에 대기. 그 외에는 다음에 처음부터 다시 들어간다
      w.parked = r.status === 'NOZ';
      const parts = [
        STATUS_TEXT[r.status] ?? r.status,
        r.seat && `좌석 ${r.seat}`,
        r.price,
        r.free !== undefined && `빈자리 ${r.free}`,
        r.near && `가장 가까운 ${r.near}`,
        r.msg,
      ].filter(Boolean);
      log(`[${w.t.label}] ${reason}·${mode} → ${parts.join(' · ')} (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
      w.lastText = `${parts.join(' · ')} (${ts()})`;

      if (r.status === 'HELD' || r.status === 'PARTIAL') {
        clearErrors();
        held = true; // 다시 들어갈 때(retryAt)는 handleHeldOne 이 정한다
        await handleHeld(w, r);
        return;
      }
      if (r.status === 'NOLOGIN') {
        loginWait = true;
        if (!alerted.login) {
          alerted.login = true;
          await notify(`${cinema.name} 로그인 풀림`, `${w.t.label} 확인 중 로그인 페이지로 이동됨
열린 브라우저 창에서 다시 로그인해 주세요`);
          await w.page.bringToFront().catch(() => {});
        }
        return;
      }
      alerted.login = false;
      if (r.status === 'NOTHEATER') {
        if (!alerted.theater) {
          alerted.theater = true;
          await notify(`${cinema.name} 극장 선택 풀림`, `${w.t.label} 확인 중 극장 선택이 비어 있음
브라우저 창에서 예매 → 극장(${config.siteName || config.siteNo})을 한 번 선택해 주세요`);
        }
      } else {
        alerted.theater = false;
      }
      if (r.status === 'ERR') await countError(`${w.t.label}: ${r.msg ?? '오류'}`);
      else clearErrors();
    } catch (e) {
      const msg = (e as Error).message.split('\n')[0];
      log(`[${w.t.label}] ${reason} → 예외 · ${msg}`);
      // 탭이 닫혔거나 렌더러가 죽었으면 새 탭으로 바꾼다
      w.parked = false;
      if (w.page.isClosed() || /crash/i.test(msg)) {
        await w.page.close().catch(() => {});
        await freshTab(w);
      }
      await countError(`${w.t.label}: ${msg}`);
    } finally {
      w.busy = false;
      // 좌석 화면에 못 들어갔으면(매진 등) 한동안 쉬었다가 다시 시도 — 좌석표 요청을 아끼려고
      if (!w.parked && !held) w.retryAt = Date.now() + Math.max(60_000 / Math.max(config.scanPerMin, 0.1), 30_000);
    }
  };

  // 잔여석 수 확인 (감시 탭)
  const onOwnSite = (p: Page) => {
    try { return cinema.isOwnHost(new URL(p.url()).hostname); } catch { return false; }
  };
  const sweepLoop = async () => {
    let n = 0;
    // 오류 없이 한 번 다 조회하기 전까지는 보이는 회차를 '예매 열림' 으로 알리지 않는다 (처음부터 열려 있던 것)
    let firstClean = true;
    while (!stopped) {
      const startedAt = Date.now();
      try {
        // 로그인부터 본다 — 풀린 채 예매 페이지를 열면 로그인 페이지로 튕겨 하고 있던 로그인을 깨뜨릴 수 있다
        if (!(await isLoggedIn(ctx))) {
          loginWait = true;
          if (!alerted.login) {
            alerted.login = true;
            await notify(`${cinema.name} 로그인 풀림`, '열린 브라우저 창에서 다시 로그인해 주세요');
          }
          await waitForLogin(ctx, sweepPage);
          alerted.login = false;
          loginWait = false;
          n = 0;
          continue;
        }
        loginWait = false;
        // 오래 켜 둔 페이지는 가끔 새로 고친다
        if (n % 30 === 0 || !onOwnSite(sweepPage)) {
          await sweepPage.goto(cinema.scheduleUrl, { waitUntil: 'domcontentloaded' });
        }
        n++;
        const sw = await cinema.sweep(sweepPage, sweepDays());

        // 시간대에 맞는 회차가 새로 보이면 감시 대상에 넣고 탭을 하나 더 연다
        for (const key of Object.keys(sw.counts)) {
          if (targets.some((t) => t.key === key) || !liveRanges().some((r) => inRange(r, key))) continue;
          const t = targetFromKey(key);
          if (!t || t.at.getTime() <= Date.now()) continue;
          await addWorker(t);
          targets.push(t);
          log(`시간대에 맞는 회차 추가: ${t.label} (잔여 ${sw.counts[key]})`);
        }

        const cur = live();
        const rises: Target[] = [];
        const opened: Target[] = [];
        for (const t of cur) {
          const c = sw.counts[t.key];
          if (c === undefined) continue;
          if (!seen.has(t.key)) {
            seen.add(t.key);
            if (!firstClean) opened.push(t);
            const w = workers.get(t.key);
            if (w?.lastText === NOT_SEEN) w.lastText = '들어가는 중';
          }
          const h = history.get(t.key) ?? [];
          if (h.length && c > Math.max(...h)) rises.push(t);
          history.set(t.key, [...h, c].slice(-3));
        }
        for (const t of [...rises, ...opened]) pendingRises.add(t.key);
        if (!sw.err) {
          if (firstClean) {
            const unseen = cur.filter((t) => !seen.has(t.key));
            if (unseen.length) {
              log(`아직 안 보이는 회차: ${unseen.map((t) => t.label).join(', ')} — 예매가 열리면 알리고 바로 들어갑니다 ` +
                `(계속 안 보이면 MOVIE · SCREEN 이름을 확인하세요)`);
            }
          }
          firstClean = false;
        }
        if (opened.length) {
          const list = opened.map((t) => `${t.label} 잔여 ${sw.counts[t.key]}`);
          log(`예매 열림: ${list.join(', ')} — 바로 들어갑니다`);
          void notify(`${cinema.name} 예매 열림 · ${opened.map((t) => t.label).join(', ')}`,
            `${config.movie} ${config.screen}\n${list.join('\n')}\n바로 좌석을 보러 들어갑니다.`);
        }
        // 평소엔 조용히, 증가·오류가 있거나 1분에 한 번만 현황을 찍는다
        if (rises.length || sw.err || n % 6 === 1) {
          log(`잔여석 ${cur.map((t) => `${t.label}:${sw.counts[t.key] ?? '-'}`).join(' ') || '(아직 볼 회차 없음)'}` +
            `${rises.length ? ` ▲ ${rises.map((t) => t.label).join(', ')}` : ''}${sw.err ? ` err${sw.err}` : ''}`);
        }
        if (sw.err) await countError(`잔여석 조회 실패 ${sw.err}건`);
      } catch (e) {
        const msg = (e as Error).message.split('\n')[0];
        log(`잔여석 조회 예외: ${msg}`);
        if (sweepPage.isClosed()) throw new Error('감시 탭이 닫혔습니다.');
        await countError(msg);
      }
      const interval = config.sweepMinMs + Math.random() * (config.sweepMaxMs - config.sweepMinMs);
      await sleep(Math.max(0, interval - (Date.now() - startedAt)));
    }
  };

  // 어느 회차 탭이 언제 좌석표를 열지 정한다
  const scheduleLoop = async () => {
    const routineGap = 60_000 / Math.max(config.scanPerMin, 0.1);
    let nextRoutine = Date.now() + 3000;
    while (!stopped) {
      const targetsNow = live();
      if (!targetsNow.length && !liveRanges().length) {
        log('감시할 회차가 더 없습니다 (모두 지났거나 결제 완료). 종료합니다.');
        stopped = true;
        break;
      }
      if (heldCount === 0 && !blocked && !loginWait) {
        // 1) 잔여석이 늘어나거나 예매가 열린 회차 — 바로, 여러 개면 동시에
        for (const key of [...pendingRises]) {
          const w = workers.get(key);
          if (!w || done.has(key)) { pendingRises.delete(key); continue; }
          if (w.busy) continue;
          if (!takeSlots(costOf(w))) break; // 상한에 걸리면 다음 틈에
          pendingRises.delete(key);
          void walkIn(w, w.lastScan ? '증가' : '오픈');
        }
        // 2) 아직 좌석 화면에 못 들어간 탭 — 들어가서 대기시킨다 (예매가 열린 회차만)
        for (const t of targetsNow) {
          const w = workers.get(t.key);
          if (!w || w.busy || isParked(w) || !seen.has(t.key) || pendingRises.has(t.key) || Date.now() < w.retryAt) continue;
          if (!takeSlots(1)) break;
          void walkIn(w, '입장');
        }
        // 3) 정기 점검 — 대기 중인 탭을 가장 오래 안 본 것부터 새로고침
        if (Date.now() >= nextRoutine) {
          const idle = targetsNow
            .map((t) => workers.get(t.key))
            .filter((w): w is Worker => !!w && !w.busy && isParked(w) && !pendingRises.has(w.t.key))
            .sort((a, b) => a.lastScan - b.lastScan);
          const w = idle[0];
          if (w && takeSlots(costOf(w))) {
            void walkIn(w, '정기');
            nextRoutine = Date.now() + routineGap * (0.85 + Math.random() * 0.3);
          }
        }
      }
      await sleep(300);
    }
  };

  await Promise.all([sweepLoop(), scheduleLoop()]);
}

// ── 진입점 ────────────────────────────────────────────
async function main(): Promise<void> {
  if (args.has('--test-notify')) {
    await notify(`[테스트] ${cinema.name} 알림`, '이 알림이 보이면 설정 완료');
    await sleep(500);
    process.exit(0);
  }
  // 텔레그램 답장이 프로그램까지 오는지 확인: 알림을 보내고 답장(또는 버튼)을 2분 기다린다
  if (args.has('--test-reply')) {
    activeHold = ++holdSeq;
    setWaiting(true);
    listenTelegram(onTelegram);
    await sleep(1500);
    await notify(`[테스트] ${cinema.name} 답장 확인`, '버튼을 누르거나 이 메시지에 ㅇㅇ 이라고 답장해 보세요 (2분 안에)', {
      buttons: [[button('✅ 결제함', activeHold, 'y'), button('↩️ 좌석 놓기', activeHold, 'r')]],
    });
    const got = await nextInput(AbortSignal.timeout(120_000));
    if (got) {
      log(`${got.src} 답장 받음: ${got.line}`);
      await replyTelegram(`받았어요: "${got.line}" — 좌석을 잡으면 이렇게 답하면 알림이 멈춥니다.`);
    } else {
      log('2분 동안 답장이 없었습니다.');
    }
    process.exit(0);
  }

  // 같은 프로필(브라우저)에서 같은 환경을 두 번, 또는 롯데시네마 환경을 두 개 돌리지 않게 막는다
  if (!args.has('--login')) {
    lockProfile(`env-${config.envFile}`, () => `${config.envFile} 가 이미 실행 중입니다 (같은 프로필 ${config.profileDir}).`);
    if (cinema.onePerProfile) {
      lockProfile(`cinema-${cinema.id}`, (other) =>
        `${cinema.name} 환경(${other})이 이미 같은 브라우저(프로필 ${config.profileDir})에서 돌고 있습니다. ` +
        `이 영화관은 예매 상태를 쿠키 하나에 저장해서 한 브라우저에 하나만 돌릴 수 있어요 — 이 환경 파일의 PROFILE_DIR 을 다르게 하세요.`);
    }
  }

  const { tabs, page } = await openBrowser();
  const ctx = tabs.ctx;
  // 끝낼 때: 이 환경의 탭만 닫는다 (결제 중일 수 있는 탭은 남김). 브라우저는 다른 환경이 쓰고 있으면 그대로 둔다
  let closing = false;
  shutdown = async (code) => {
    if (closing) return;
    closing = true;
    rl.close();
    await Promise.race([tabs.closeAll(looksLikePayment).catch(() => {}), sleep(5000)]);
    process.exit(code);
  };
  tabs.browser.on('disconnected', () => {
    if (closing) return;
    log('브라우저가 닫혀 종료합니다.');
    process.exit(0);
  });

  await waitForLogin(ctx, page);
  if (args.has('--login')) {
    log('로그인 저장 완료. 이제 npm start 로 감시를 시작하세요.');
    await shutdown(0);
    return;
  }

  listenTelegram(onTelegram);
  try {
    await watch(tabs, page);
  } finally {
    await shutdown(0);
  }
}

// Ctrl+C: 이 환경의 탭을 닫고 끝낸다. 한 번 더 누르면 바로 끝낸다
let shutdown = async (code: number): Promise<void> => process.exit(code);
let interrupted = false;
process.on('SIGINT', () => {
  if (interrupted) process.exit(130);
  interrupted = true;
  log('종료합니다 — 이 환경의 탭을 닫는 중 (바로 끝내려면 Ctrl+C 한 번 더)');
  void shutdown(130);
});

main().catch((e) => {
  console.error(e);
  void shutdown(1);
});
