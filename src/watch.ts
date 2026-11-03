import readline from 'node:readline';
import { chromium, type BrowserContext, type Page } from 'playwright-core';
import { config, loginUrl, scheduleUrl, type Target } from './config.ts';
import { listenTelegram, notify, replyTelegram } from './notify.ts';
import {
  gotoShowtimeInPage, installHelpers, openPickerInPage, payStepInPage, pickSeatInPage, sweepInPage, switchShowtimeInPage,
  type GrabResult,
} from './pageScripts.ts';
import { clearSkips, describeSkips, rememberSkip, skipCount, skippedSeats } from './skipMemory.ts';

const args = new Set(process.argv.slice(2));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ts = () => new Date().toTimeString().slice(0, 8);
const log = (msg: string) => console.log(`[${ts()}] ${msg}`);

// ── 사용자 입력 (콘솔 또는 텔레그램 답장) ─────────────────
type Source = '콘솔' | '텔레그램';
interface Input { line: string; src: Source }
const inputWaiters: ((i: Input) => void)[] = [];
// 좌석 확보 대기 중이 아닐 때 텔레그램으로 뭔가 오면 현재 상태로 답한다 (watch() 가 채운다)
let describeStatus = (): string => '감시 준비 중';
// '정리' 는 watch() 가 채운다
let cleanupTabs = async (): Promise<string> => '감시 준비 중이라 정리할 탭이 없습니다.';
const CLEANUP_CMDS = ['정리', '/정리', 'clean', '/clean'];
const MEMORY_CMDS = ['기억', '/기억', 'memory', '/memory'];
const RESET_CMDS = ['초기화', '/초기화', 'reset', '/reset'];
// 좌석 확보 대기 중에도 바로 처리하는 명령
const instantCommand = (cmd: string): (() => Promise<string>) | null => {
  if (CLEANUP_CMDS.includes(cmd)) {
    return () => cleanupTabs().catch((e) => `탭 정리 실패: ${(e as Error).message.split('\n')[0]}`);
  }
  if (MEMORY_CMDS.includes(cmd)) return async () => describeSkips();
  if (RESET_CMDS.includes(cmd)) {
    return async () => {
      const n = clearSkips();
      return n ? `기억한 좌석 ${n}개를 지웠습니다 — 이제 그 좌석들도 다시 잡습니다.` : '지울 기억이 없습니다.';
    };
  }
  return null;
};
const onInput = (raw: string, src: Source) => {
  const line = raw.trim();
  if (!line) return;
  const run = instantCommand(line.toLowerCase());
  if (run) {
    void run()
      .catch((e) => `명령 실패: ${(e as Error).message.split('\n')[0]}`)
      .then((msg) => {
        log(msg);
        if (src === '텔레그램') void replyTelegram(msg);
      });
    return;
  }
  const w = inputWaiters.shift();
  if (w) { w({ line, src }); return; }
  if (src === '텔레그램') void replyTelegram(describeStatus());
};
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => onInput(line, '콘솔'));
const nextInput = () => new Promise<Input>((r) => inputWaiters.push(r));

// ── 브라우저 ───────────────────────────────────────────
async function openBrowser(): Promise<{ ctx: BrowserContext; page: Page }> {
  const ctx = await chromium.launchPersistentContext(config.profileDir, {
    channel: config.browserPath ? undefined : config.browserChannel,
    executablePath: config.browserPath || undefined,
    headless: config.headless,
    viewport: { width: 1280, height: 900 },
    locale: 'ko-KR',
  });
  // 좌석 화면 조작에 쓰는 공통 헬퍼를 모든 페이지에 미리 심어 둔다
  await ctx.addInitScript(installHelpers);
  // 탭 제목 앞에 라벨을 붙여 봇이 띄운 창인지 바로 알아보게 한다.
  // CGV 가 페이지를 넘길 때마다 제목을 다시 쓰므로 <head> 변화를 지켜보며 다시 붙인다
  if (config.tabLabel) {
    await ctx.addInitScript((label: string) => {
      const prefix = `[${label}] `;
      const fix = () => {
        if (!document.title.startsWith(prefix)) document.title = prefix + document.title;
      };
      document.addEventListener('DOMContentLoaded', () => {
        fix();
        new MutationObserver(fix).observe(document.head, { childList: true, subtree: true, characterData: true });
      });
    }, config.tabLabel);
  }
  const page = ctx.pages()[0] ?? (await ctx.newPage());
  return { ctx, page };
}

async function isLoggedIn(ctx: BrowserContext): Promise<boolean> {
  const cookies = await ctx.cookies('https://cgv.co.kr');
  return cookies.some((c) => c.name === 'accessToken' && c.value);
}

// 로그인 폼에 캡차가 있어서 사람이 직접 해야 한다. 열린 창에서 로그인할 때까지 기다린다
async function waitForLogin(ctx: BrowserContext, page: Page): Promise<void> {
  if (await isLoggedIn(ctx)) return;
  // 자동 로그인이면 사이트를 한 번 열 때 토큰이 다시 발급될 수 있다
  await page.goto('https://cgv.co.kr/', { waitUntil: 'domcontentloaded' }).catch(() => {});
  await sleep(3000);
  if (await isLoggedIn(ctx)) return;
  await page.goto(loginUrl, { waitUntil: 'domcontentloaded' }).catch(() => {});
  log('열린 브라우저 창에서 CGV 로그인을 해 주세요 (자동 로그인 체크 권장)...');
  while (!(await isLoggedIn(ctx))) await sleep(3000);
  log('로그인 확인됨');
}

// ── 결제 화면까지 진행 ─────────────────────────────────
async function goToPayment(page: Page): Promise<boolean> {
  for (let i = 0; i < 30; i++) {
    if (page.url().includes('/mpy/')) return true;
    try {
      await page.evaluate(payStepInPage);
    } catch {
      // 클릭으로 페이지가 이동하면 evaluate 가 끊긴다 — 정상
    }
    await sleep(config.payStepMs);
  }
  return page.url().includes('/mpy/');
}

// 좌석을 놓아준다. 결제 화면의 뒤로가기 → 스케줄 페이지 이동이면 예약 세션이 풀린다
async function releaseSeat(page: Page): Promise<void> {
  try {
    await page.evaluate(() => {
      const bk = [...document.querySelectorAll<HTMLElement>('button,a')].find(
        (b) => (b.textContent || '').replace(/\s+/g, '') === '뒤로가기' || b.getAttribute('aria-label') === '뒤로가기',
      );
      bk?.click();
    });
    await sleep(1500);
  } catch { /* 이동 중 끊김 */ }
  await page.goto(scheduleUrl, { waitUntil: 'domcontentloaded' }).catch(() => {});
}

type HoldAction = 'paid' | 'resume' | 'quit';

// 좌석을 잡은 뒤: 사용자가 콘솔에 답할 때까지 알림을 반복한다
async function holdLoop(target: Target, r: GrabResult): Promise<HoldAction> {
  const title = `CGV 좌석 확보! ${r.seat} · ${target.label}`;
  const body = [
    `좌석: ${r.seat}`,
    `시간: ${target.label}`,
    `상영: ${config.movie} ${config.screen}${r.price ? ` · ${r.price}` : ''}`,
    '결제화면 대기중 — 바로 결제하세요',
  ].join('\n');
  console.log('\n' + '='.repeat(60));
  console.log(` ${title}`);
  console.log(body.split('\n').map((l) => '   ' + l).join('\n'));
  console.log(' 열린 브라우저 창에서 결제하세요. 그 다음 콘솔이나 텔레그램에 답장:');
  console.log('   ㅇㅇ / y : 확인 (알림 중지 → 결제 탭은 두고 새 탭으로 다시 자리 잡기)');
  console.log('   r        : 결제 안 함 → 좌석 놓고 이 회차도 다시 감시');
  console.log('   (ㅇㅇ · r 로 답한 좌석은 기억해 두고 다시 안 잡음 — 텔레그램 초기화 로 지움)');
  console.log('   q        : 종료');
  console.log('='.repeat(60) + '\n');

  await notify(title, `${body}
텔레그램에 ㅇㅇ 답장하면 알림 중지 · r = 좌석 놓기 · q = 종료`);
  const reminder = `${body}
(응답 대기중 — 텔레그램에 ㅇㅇ 답장하면 알림 중지 · r = 좌석 놓기 · q = 종료)`;
  const timer = setInterval(() => void notify(title, reminder), config.remindMs);
  try {
    for (;;) {
      const { line, src } = await nextInput();
      const cmd = line.toLowerCase();
      log(`${src} 응답: ${line}`);
      if (['ㅇㅇ', 'ㅇ', 'y', 'yes', 'ok'].includes(cmd)) {
        const next = config.afterPaid === 'stop' ? '감시를 끝냅니다.'
          : config.afterPaid === 'continue' ? '이 회차는 빼고 나머지 회차를 계속 감시합니다.'
          : '결제 탭은 그대로 두고, 새 탭으로 이 회차도 다시 자리를 잡으러 갑니다.';
        if (r.seat) rememberSkip(target, r.seat, 'ㅇㅇ');
        void replyTelegram(`확인 — ${target.label} ${r.seat} 알림 중지 (이 좌석은 기억해 두고 다시 안 잡음). ${next}`);
        return 'paid';
      }
      if (cmd === 'r') {
        if (r.seat) rememberSkip(target, r.seat, 'r');
        void replyTelegram(`${target.label} ${r.seat} 좌석을 놓고 다시 감시합니다 (이 좌석은 기억해 두고 다시 안 잡음).`);
        return 'resume';
      }
      if (cmd === 'q') { void replyTelegram('감시를 종료합니다.'); return 'quit'; }
      const help = 'ㅇㅇ(확인) / r(좌석 놓고 다시 감시) / q(종료) 중 하나로 답해 주세요.';
      console.log(help);
      if (src === '텔레그램') void replyTelegram(help);
    }
  } finally {
    clearInterval(timer);
  }
}

// ── 감시 ──────────────────────────────────────────────
// 맨 앞 '감시' 탭이 잔여석 수를 자주 확인하고, 회차마다 하나씩 있는 '회차' 탭이 좌석표를 열어 잡는다.
// 좌석표 요청은 CGV 가 너무 잦으면 24시간 차단하므로 전체 합계를 분당 상한으로 묶는다.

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

async function watch(ctx: BrowserContext, sweepPage: Page): Promise<void> {
  const done = new Set<string>(); // 결제 완료로 뺀 회차
  const history = new Map<string, number[]>(); // 회차별 최근 잔여석 3개
  const pendingRises = new Set<string>(); // 잔여석이 늘어 바로 들어가 봐야 하는 회차
  const seatMapTimes: number[] = []; // 최근 1분 좌석표 요청 시각
  const alerted = { errors: false, theater: false, login: false };
  let errStreak = 0;
  let heldCount = 0; // 좌석을 잡고 결제 대기 중인 수 — 0 이 아니면 다른 진입을 멈춘다
  let stopped = false;
  let blocked = false; // CGV 가 좌석표를 막았으면(429) 진입을 멈춘다

  const live = () => config.targets.filter((t) => t.at.getTime() > Date.now() && !done.has(t.key));

  // 좌석표 응답을 지켜본다: 새로 받았는지 확인하고, 429(차단)이면 바로 멈춘다
  const onBlocked = async () => {
    if (blocked) return;
    blocked = true;
    log('좌석표 요청이 차단됨(429) — 좌석표 열기를 멈추고 잔여석 수만 확인합니다.');
    await notify('CGV 좌석표 차단(429)', '좌석표 요청이 막혔습니다. 잔여석 수만 계속 확인합니다. 보통 24시간 뒤 풀립니다.');
  };
  const watchSeatLoads = (w: Worker) => {
    w.page.on('response', (res) => {
      if (!res.url().includes('searchIfSeatData')) return;
      w.seatLoads++;
      if (res.status() === 429) void onBlocked();
    });
  };

  // 회차 탭 만들기 (감시 탭은 첫 번째 탭)
  const workers = new Map<string, Worker>();
  for (const t of live()) {
    const page = await ctx.newPage();
    await page.goto(scheduleUrl, { waitUntil: 'domcontentloaded' }).catch(() => {});
    const w: Worker = { t, page, busy: false, lastScan: 0, parked: false, retryAt: 0, seatLoads: 0, lastText: '아직 확인 전' };
    watchSeatLoads(w);
    workers.set(t.key, w);
  }
  await sweepPage.bringToFront();

  // 텔레그램에 아무 말이나(예: 상태) 보내면 지금 상황으로 답한다
  describeStatus = () => {
    const lines = live().map((t) => {
      const w = workers.get(t.key);
      const n = history.get(t.key)?.at(-1);
      return `${t.label} · 잔여 ${n ?? '-'} · ${w?.lastText ?? '-'}`;
    });
    return [
      heldCount ? '좌석 확보 — 결제 대기 중' : blocked ? '좌석표 차단(429) — 잔여석 수만 확인 중' : '감시 중',
      ...lines,
      `기억한 좌석 ${skipCount()}개 (기억 = 목록, 초기화 = 지우기)`,
    ].join('\n');
  };

  // '정리': 감시 탭, 자리를 보고 있는 회차 탭, 결제 화면으로 보이는 탭만 남기고 나머지를 닫는다.
  // 결제 화면 = CGV /mpy/ 페이지, CGV 밖 사이트(PG·카드사 창), 그런 탭이 띄운 팝업
  const looksLikePayment = async (p: Page, depth = 0): Promise<boolean> => {
    const url = p.url();
    if (/^https?:/.test(url) && (!new URL(url).hostname.endsWith('cgv.co.kr') || url.includes('/mpy/'))) return true;
    const opener = depth < 5 ? await p.opener().catch(() => null) : null;
    return !!opener && looksLikePayment(opener, depth + 1);
  };
  cleanupTabs = async () => {
    const watching = new Set<Page>();
    for (const w of workers.values()) {
      // 지난 회차·결제 완료로 뺀 회차의 탭은 지금 쓰는 중(busy)이 아니면 정리 대상
      if (w.busy || live().some((t) => t.key === w.t.key)) watching.add(w.page);
    }
    let paying = 0;
    let closed = 0;
    for (const p of ctx.pages()) {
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
  log(`감시 시작: ${live().map((t) => t.label).join(', ')} / ${config.movie} ${config.screen} — 탭 ${workers.size + 1}개`);
  log(`명당: ${rowName(config.rowMin)}~${rowName(config.rowMax)}열 ${config.colMin}~${config.colMax}번, 중심 ${centerLabel}열 ${config.centerCol}번` +
    (config.testSeat ? ` | 테스트 좌석 ${config.testSeat}` : ''));
  log(`주기: 잔여석 ${config.sweepMinMs / 1000}~${config.sweepMaxMs / 1000}초, 정기 점검 분당 ${config.scanPerMin}회, 좌석표 상한 분당 ${config.maxSeatMapPerMin}회`);

  // 좌석표 요청 n 회 분을 예약한다 (최근 1분 합계가 상한을 넘지 않게)
  const takeSeatMapSlots = (n: number): boolean => {
    const now = Date.now();
    while (seatMapTimes.length && now - seatMapTimes[0] > 60_000) seatMapTimes.shift();
    if (seatMapTimes.length + n > config.maxSeatMapPerMin) return false;
    for (let i = 0; i < n; i++) seatMapTimes.push(now);
    return true;
  };
  const isParked = (w: Worker) => w.parked && w.page.url().includes('selectVisitorCnt');
  // 들어와 있는 탭은 다른 회차를 거쳐 돌아오므로 좌석표를 두 번 받는다
  const costOf = (w: Worker) => (isParked(w) ? 2 : 1);

  const countError = async (msg: string) => {
    errStreak++;
    if (errStreak >= 5 && !alerted.errors) {
      alerted.errors = true;
      await notify('CGV 감시 오류 반복', `연속 ${errStreak}회 실패
${msg}`);
    }
  };
  const clearErrors = () => {
    errStreak = 0;
    alerted.errors = false;
  };

  // 좌석을 잡은 뒤의 처리 (결제 화면 → 알림 반복 → 사용자 응답).
  // 두 탭이 거의 동시에 잡으면 하나씩 차례로 물어본다 (콘솔 입력이 섞이지 않게)
  let heldChain: Promise<void> = Promise.resolve();
  const handleHeld = (w: Worker, r: GrabResult): Promise<void> => {
    heldCount++;
    const run = heldChain.then(() => handleHeldOne(w, r)).finally(() => { heldCount--; });
    heldChain = run.catch(() => {});
    return run;
  };
  const handleHeldOne = async (w: Worker, r: GrabResult) => {
    if (stopped) { await releaseSeat(w.page); return; }
    try {
      await w.page.bringToFront().catch(() => {});
      if (!(await goToPayment(w.page))) log(`결제화면 진입 실패 (${r.status} ${r.seat}). 브라우저 창에서 직접 확인하세요.`);
      const action = await holdLoop(w.t, r);
      if (action === 'quit') { stopped = true; return; }
      if (action === 'paid') {
        if (config.afterPaid === 'stop') { log('확인 — 종료합니다.'); stopped = true; return; }
        if (config.afterPaid === 'continue') {
          done.add(w.t.key);
          log(`확인 — ${w.t.label} 제외하고 계속 감시`);
        } else {
          // 결제 중일 수 있는 탭은 건드리지 않고, 이 회차는 새 탭에서 처음부터 다시 들어간다
          w.page = await ctx.newPage();
          watchSeatLoads(w);
          w.parked = false;
          w.retryAt = 0;
          w.lastText = '다시 들어가는 중';
          log(`확인 — 결제 탭은 그대로 두고 ${w.t.label} 새 탭으로 다시 감시`);
        }
      } else {
        log('좌석을 놓고 감시를 재개합니다.');
        await releaseSeat(w.page);
        w.parked = false;
      }
    } finally {
      await sweepPage.bringToFront().catch(() => {});
    }
  };

  // 단계 대기(여러 곳)만큼 제한 시간을 늘려서, 느리게 해도 시간 초과로 끊기지 않게 한다
  const stepArgs = () => ({ deadlineMs: config.stepTimeoutMs + config.stepDelayMs * 5, stepDelayMs: config.stepDelayMs });
  const pickArgs = (t: Target) => ({
    rowMin: config.rowMin, rowMax: config.rowMax, colMin: config.colMin, colMax: config.colMax,
    centerRow: config.centerRow, centerCol: config.centerCol, rowWeight: config.rowWeight,
    allowPreferential: config.allowPreferential, testSeat: config.testSeat,
    exclude: skippedSeats(t),
    ...stepArgs(),
  });

  // 처음 들어가기: 스케줄 → (매진이면 다른 회차 경유) → 인원 → 좌석 화면 → 명당 확인
  const coldEnter = async (w: Worker): Promise<GrabResult> => {
    await w.page.goto(scheduleUrl, { waitUntil: 'domcontentloaded' });
    if (config.pageSettleMs > 0) await sleep(config.pageSettleMs);
    const g = await w.page.evaluate(gotoShowtimeInPage, {
      siteNo: config.siteNo, siteName: config.siteName, movie: config.movie, screen: config.screen, ymd: w.t.ymd, tgt: w.t.tgt, ...stepArgs(),
    });
    if (g.status !== 'OK') return g;
    const o = await w.page.evaluate(openPickerInPage, stepArgs());
    if (o.status !== 'OK') return o;
    const r = await w.page.evaluate(pickSeatInPage, pickArgs(w.t));
    return g.msg ? { ...r, msg: [g.msg, r.msg].filter(Boolean).join(' ') } : r;
  };

  // 좌석 화면에 들어와 있는 탭: 다른 회차 → 대상 회차로 바꿔 좌석표를 새로 받은 뒤 바로 명당 확인
  const refreshParked = async (w: Worker): Promise<GrabResult> => {
    const s1 = await w.page.evaluate(switchShowtimeInPage, { tgt: w.t.tgt, toOther: true, ...stepArgs() });
    if (s1.status !== 'OK') return s1;
    const before = w.seatLoads;
    const s2 = await w.page.evaluate(switchShowtimeInPage, { tgt: w.t.tgt, toOther: false, ...stepArgs() });
    if (s2.status !== 'OK') return s2;
    const o = await w.page.evaluate(openPickerInPage, stepArgs());
    if (o.status !== 'OK') return o;
    // 대상 회차 좌석표가 새로 도착할 때까지 (최대 5초) — 옛 좌석표를 읽으면 빈자리를 놓친다
    for (let i = 0; i < 50 && w.seatLoads <= before; i++) await sleep(100);
    return w.page.evaluate(pickSeatInPage, pickArgs(w.t));
  };

  // 한 회차 탭에서 좌석표 확인
  const walkIn = async (w: Worker, reason: '증가' | '정기' | '입장') => {
    w.busy = true;
    w.lastScan = Date.now();
    const t0 = Date.now();
    try {
      const mode = isParked(w) ? '새로고침' : '입장';
      const r = mode === '새로고침' ? await refreshParked(w) : await coldEnter(w);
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
        await handleHeld(w, r);
        return;
      }
      if (r.status === 'NOLOGIN') {
        if (!alerted.login) {
          alerted.login = true;
          await notify('CGV 로그인 풀림', `${w.t.label} 확인 중 로그인 페이지로 이동됨
열린 브라우저 창에서 다시 로그인해 주세요`);
          await w.page.bringToFront().catch(() => {});
        }
        return;
      }
      alerted.login = false;
      if (r.status === 'NOTHEATER') {
        if (!alerted.theater) {
          alerted.theater = true;
          await notify('CGV 극장 선택 풀림', `${w.t.label} 확인 중 극장 선택이 비어 있음
브라우저 창에서 예매 → 극장(siteNo ${config.siteNo})을 한 번 선택해 주세요`);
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
        w.page = await ctx.newPage();
        watchSeatLoads(w);
      }
      await countError(`${w.t.label}: ${msg}`);
    } finally {
      w.busy = false;
      // 좌석 화면에 못 들어갔으면(매진 등) 한동안 쉬었다가 다시 시도 — 좌석표 요청을 아끼려고
      if (!w.parked) w.retryAt = Date.now() + Math.max(60_000 / Math.max(config.scanPerMin, 0.1), 30_000);
    }
  };

  // 잔여석 수 확인 (감시 탭)
  const sweepLoop = async () => {
    let n = 0;
    while (!stopped) {
      const startedAt = Date.now();
      const targets = live();
      try {
        // 오래 켜 둔 페이지는 가끔 새로 고친다
        if (n % 30 === 0 || !sweepPage.url().startsWith('https://cgv.co.kr')) {
          await sweepPage.goto(scheduleUrl, { waitUntil: 'domcontentloaded' });
        }
        n++;
        if (!(await isLoggedIn(ctx))) {
          if (!alerted.login) {
            alerted.login = true;
            await notify('CGV 로그인 풀림', '열린 브라우저 창에서 다시 로그인해 주세요');
          }
          await waitForLogin(ctx, sweepPage);
          alerted.login = false;
          n = 0;
          continue;
        }
        const sw = await sweepPage.evaluate(sweepInPage, {
          siteNo: config.siteNo, movie: config.movie, screen: config.screen,
          days: [...new Set(targets.map((t) => t.ymd))],
        });
        const rises: Target[] = [];
        for (const t of targets) {
          const c = sw.counts[t.key];
          if (c === undefined) continue;
          const h = history.get(t.key) ?? [];
          if (h.length && c > Math.max(...h)) rises.push(t);
          history.set(t.key, [...h, c].slice(-3));
        }
        for (const t of rises) pendingRises.add(t.key);
        // 평소엔 조용히, 증가·오류가 있거나 1분에 한 번만 현황을 찍는다
        if (rises.length || sw.err || n % 6 === 1) {
          log(`잔여석 ${targets.map((t) => `${t.label}:${sw.counts[t.key] ?? '-'}`).join(' ')}` +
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
      const targets = live();
      if (!targets.length) {
        log('감시할 회차가 더 없습니다 (모두 지났거나 결제 완료). 종료합니다.');
        stopped = true;
        break;
      }
      if (heldCount === 0 && !blocked) {
        // 1) 잔여석이 늘어난 회차 — 바로, 여러 개면 동시에
        for (const key of [...pendingRises]) {
          const w = workers.get(key);
          if (!w || done.has(key)) { pendingRises.delete(key); continue; }
          if (w.busy) continue;
          if (!takeSeatMapSlots(costOf(w))) break; // 상한에 걸리면 다음 틈에
          pendingRises.delete(key);
          void walkIn(w, '증가');
        }
        // 2) 아직 좌석 화면에 못 들어간 탭 — 들어가서 대기시킨다
        for (const t of targets) {
          const w = workers.get(t.key);
          if (!w || w.busy || isParked(w) || pendingRises.has(t.key) || Date.now() < w.retryAt) continue;
          if (!takeSeatMapSlots(1)) break;
          void walkIn(w, '입장');
        }
        // 3) 정기 점검 — 대기 중인 탭을 가장 오래 안 본 것부터 새로고침
        if (Date.now() >= nextRoutine) {
          const idle = targets
            .map((t) => workers.get(t.key))
            .filter((w): w is Worker => !!w && !w.busy && isParked(w) && !pendingRises.has(w.t.key))
            .sort((a, b) => a.lastScan - b.lastScan);
          const w = idle[0];
          if (w && takeSeatMapSlots(costOf(w))) {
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
    await notify('[테스트] CGV 알림', '이 알림이 보이면 설정 완료');
    await sleep(500);
    process.exit(0);
  }
  // 텔레그램 답장이 프로그램까지 오는지 확인: 알림을 보내고 답장을 2분 기다린다
  if (args.has('--test-reply')) {
    void listenTelegram((text) => onInput(text, '텔레그램'));
    await sleep(1500);
    await notify('[테스트] CGV 답장 확인', '이 메시지에 ㅇㅇ 이라고 답장해 보세요 (2분 안에)');
    const got = await Promise.race([nextInput(), sleep(120_000).then(() => null)]);
    if (got) {
      log(`${got.src} 답장 받음: ${got.line}`);
      await replyTelegram(`받았어요: "${got.line}" — 좌석을 잡으면 이렇게 답장하면 알림이 멈춥니다.`);
    } else {
      log('2분 동안 답장이 없었습니다.');
    }
    process.exit(0);
  }

  const { ctx, page } = await openBrowser();
  ctx.on('close', () => { log('브라우저가 닫혀 종료합니다.'); process.exit(0); });

  await waitForLogin(ctx, page);
  if (args.has('--login')) {
    log('로그인 저장 완료. 이제 npm start 로 감시를 시작하세요.');
    await ctx.close();
    return;
  }

  void listenTelegram((text) => onInput(text, '텔레그램'));
  try {
    await watch(ctx, page);
  } finally {
    rl.close();
    await ctx.close().catch(() => {});
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
