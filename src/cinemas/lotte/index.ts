import type { Page } from 'playwright-core';
import { config, type Target } from '../../config.ts';
import type { Cinema, GrabResult, SeatRule, SweepResult } from '../types.ts';
import {
  afterPayInPage, alertTextInPage, gotoTimeInPage, peekSeatsInPage, pickSeatInPage, releaseInPage, saveStateInPage, sweepInPage,
  type LotteShow,
} from './pageScripts.ts';

// 롯데시네마 — www.lottecinema.co.kr (PC 웹 /NLCHS/).
// SITE_NO = 극장 번호 (1016 = 월드타워, 1014 = 용산, 1004 = 건대입구). '1|0001|1016' 처럼 지역코드를 붙여 써도 된다
// SITE_NAME 은 안 쓴다 (극장 이름은 API 에서 받는다)
//
// 흐름: 예매 페이지 바로가기(극장·영화·날짜가 골라진 상태) → 회차 → '인원/좌석 선택' → /Ticketing/PersonSeat
//   → 성인 1 · 명당 클릭 → '결제하기' = 이때 서버에 좌석이 잡히고(SetBooking) 결제 화면(/Ticketing/OrderSettlementEx)으로 간다.
// CGV 와 달리 좌석 화면에서 좌석을 눌러도 아무것도 안 잡힌다. 그래서 HELD = 이미 결제 화면에 도착한 상태다.

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ORIGIN = 'https://www.lottecinema.co.kr';
const scheduleUrl = `${ORIGIN}/NLCHS/Ticketing`;
const seatUrl = `${ORIGIN}/NLCHS/Ticketing/PersonSeat`;
const isPaymentUrl = (url: string) => url.includes('/Ticketing/OrderSettlement');

// '1016' → '1|0001|1016'. GetPlaySequence 는 세 칸이 다 있어야 하지만 앞 두 칸(지역)은 값을 안 본다
const cinemaId = /^\d+$/.test(config.siteNo) ? `1|0001|${config.siteNo}` : config.siteNo;

// 단계 대기(여러 곳)만큼 제한 시간을 늘려서, 느리게 해도 시간 초과로 끊기지 않게 한다
const stepArgs = () => ({ deadlineMs: config.stepTimeoutMs + config.stepDelayMs * 5, stepDelayMs: config.stepDelayMs });

// 예매 상태가 쿠키 하나(ticketingStateCookie)라 탭끼리 덮어쓴다. 회차 고르기 ~ 결제 화면 도착까지는 한 탭씩만
let lock: Promise<unknown> = Promise.resolve();
function serial<V>(fn: () => Promise<V>): Promise<V> {
  const run = lock.then(fn, fn);
  lock = run.catch(() => {});
  return run;
}

// sweep 이 받은 회차 정보 — 바로가기 주소와 회차 버튼(상영관)을 정하는 데 쓴다
const shows = new Map<string, LotteShow>();

async function sweep(page: Page, days: string[]): Promise<SweepResult> {
  const r = await page.evaluate(sweepInPage, { cinemaId, movie: config.movie, screen: config.screen, days });
  for (const [k, v] of Object.entries(r.shows)) shows.set(k, v);
  return { counts: r.counts, err: r.err };
}

// 예매 페이지 바로가기 — 사이트의 영화별 예매 링크와 같은 모양 (movieCd·movieName 이 있어야 쿠키에 남은 이전 선택을 무시한다)
function deepLink(t: Target, s: LotteShow): string {
  const q = new URLSearchParams({
    movieCd: s.movieCd, movieName: s.movieName, screenCd: cinemaId, screenName: s.cinemaName,
    releaseDate: `${t.ymd.slice(0, 4)}-${t.ymd.slice(4, 6)}-${t.ymd.slice(6)}`,
  });
  return `${scheduleUrl}?${q}`;
}

// 결제하기 이후: 결제 화면에 도착하면 HELD. 확인 창은 누르고, 안내문(이미 판매 등)이 뜨면 실패
async function waitHeld(page: Page, r: GrabResult, t0: number): Promise<GrabResult> {
  const done = (extra: Partial<GrabResult>): GrabResult => ({ ...r, ...extra, ms: Date.now() - t0 });
  const DL = Date.now() + config.stepTimeoutMs;
  while (Date.now() < DL) {
    if (isPaymentUrl(page.url())) return done({ status: 'HELD' });
    let a;
    try { a = await page.evaluate(afterPayInPage); } catch { a = { kind: 'wait' as const }; } // 이동 중 끊김
    if (a.kind === 'alert') {
      return done({ status: /이미|판매|선택된|선점|매진/.test(a.msg) ? 'LOST' : 'PARTIAL', msg: a.msg });
    }
    await sleep(a.kind === 'confirm' ? 300 : 150);
  }
  return done({ status: 'PARTIAL', msg: `결제 화면 안 옴 (${new URL(page.url()).pathname})` });
}

// 좌석 화면에서 명당 고르기 → 결제하기 → 결제 화면 도착까지
async function pickAndHold(page: Page, rule: SeatRule, t0: number): Promise<GrabResult> {
  const r = await page.evaluate(pickSeatInPage, { ...rule, ...stepArgs() });
  if (r.status !== 'OK') return { ...r, ms: Date.now() - t0 };
  return waitHeld(page, r, t0);
}

// 처음 들어가기: 바로가기 → 회차 → 인원/좌석 → 명당 확인 (→ 결제 화면)
async function enter(page: Page, t: Target, rule: SeatRule): Promise<GrabResult> {
  const t0 = Date.now();
  const R = (status: GrabResult['status'], msg?: string): GrabResult => ({ status, ms: Date.now() - t0, msg });
  let s = shows.get(t.key);
  if (!s) {
    // 아직 sweep 전이면 이 탭에서 직접 조회 (API 는 사이트 안에서만 부른다)
    if (!page.url().startsWith(ORIGIN)) await page.goto(`${ORIGIN}/NLCHS/`, { waitUntil: 'domcontentloaded' });
    await sweep(page, [t.ymd]);
    s = shows.get(t.key);
    if (!s) return R('ERR', `회차 없음 ${t.label} (영화 '${config.movie}' · 상영관 '${config.screen || '아무관'}')`);
  }
  return serial(async () => {
    await page.goto(deepLink(t, s), { waitUntil: 'domcontentloaded' });
    if (config.pageSettleMs > 0) await sleep(config.pageSettleMs);
    const g = await page.evaluate(gotoTimeInPage, { tgt: t.tgt, screenName: s.screenName, ...stepArgs() });
    if (g.status !== 'OK') return { ...g, ms: Date.now() - t0 };
    // 로그인이 안 돼 있으면 이동하지 않고 '로그인 후 이용' 안내가 뜬다
    const moved = await page.waitForURL(/\/Ticketing\/PersonSeat|\/Member\/Login/, { timeout: config.stepTimeoutMs }).then(() => true, () => false);
    if (!moved) {
      const note = await page.evaluate(alertTextInPage).catch(() => '');
      return R(note.includes('로그인') ? 'NOLOGIN' : 'ERR', `좌석 화면 안 열림${note ? ` · ${note}` : ''}`);
    }
    if (page.url().includes('/Member/Login')) return R('NOLOGIN');
    if (config.stepDelayMs > 0) await sleep(config.stepDelayMs);
    return pickAndHold(page, rule, t0);
  });
}

// 좌석 화면에 대기 중인 탭: 좌석표 API(GetSeats) 한 번으로 명당이 생겼는지 보고, 생겼을 때만 새로고침해서 잡는다.
// 새 페이지는 쿠키로 회차를 정하므로, 새로고침 전에 이 탭의 상태를 쿠키에 되돌려 둔다
async function refreshParked(page: Page, t: Target, rule: SeatRule): Promise<GrabResult> {
  const t0 = Date.now();
  const p = await page.evaluate(peekSeatsInPage, { ...rule, ymd: t.ymd, tgt: t.tgt });
  if (p.status === 'NOZ') return { status: 'NOZ', ms: Date.now() - t0, free: p.free, near: p.near };
  if (p.status === 'ERR') return { status: 'ERR', ms: Date.now() - t0, msg: p.msg };
  return serial(async () => {
    if (!(await page.evaluate(saveStateInPage))) return { status: 'ERR', ms: Date.now() - t0, msg: '상태 저장 실패' };
    await page.reload({ waitUntil: 'domcontentloaded' });
    const r = await pickAndHold(page, rule, t0);
    return { ...r, msg: [`API ${p.k}`, r.msg].filter(Boolean).join(' · ') };
  });
}

// HELD 면 이미 결제 화면이다 — 도착만 확인
async function goToPayment(page: Page): Promise<boolean> {
  for (let i = 0; i < 30 && !isPaymentUrl(page.url()); i++) await sleep(config.payStepMs);
  return isPaymentUrl(page.url());
}

// 잡은 좌석을 놓아준다: 결제 화면에서 ReleaseBooking 을 보낸 뒤 예매 페이지로
async function releaseSeat(page: Page): Promise<void> {
  await serial(async () => {
    if (isPaymentUrl(page.url())) await page.evaluate(releaseInPage).catch(() => '');
    await page.goto(scheduleUrl, { waitUntil: 'domcontentloaded' }).catch(() => {});
  });
}

export const lotte: Cinema = {
  id: 'lotte',
  name: '롯데시네마',
  onePerProfile: true,
  // 자동 로그인(WMEMBER_AUTH) 이면 아무 페이지나 열 때 MemberInfo 쿠키가 다시 생긴다
  homeUrl: `${ORIGIN}/NLCHS/`,
  loginUrl: `${ORIGIN}/NLCHS/Member/Login?hidUrlReferrer=${encodeURIComponent('/NLCHS/Ticketing')}`,
  scheduleUrl,

  // 로그인하면 MemberInfo 쿠키에 회원 정보 JSON(URL 인코딩)이 담긴다: {"IsLogin":"Y", ...}
  async isLoggedIn(ctx) {
    const cookies = await ctx.cookies(ORIGIN);
    const mi = cookies.find((c) => c.name === 'MemberInfo')?.value ?? '';
    try {
      return decodeURIComponent(mi).includes('"IsLogin":"Y"');
    } catch {
      return false;
    }
  },
  isOwnHost: (host) => host.endsWith('lottecinema.co.kr'),
  isPaymentUrl,
  // 좌석표(GetSeats)도 회차·예매확인도 전부 같은 주소라 주소만으로는 못 가른다 — 롯데 예매 API 응답 전부
  isSeatMapResponse: (url) => url.includes('/LCWS/Ticketing/TicketingData.aspx'),

  sweep,
  enter,
  refresh: {
    // 보통 GetSeats 한 번. 명당이 보일 때만 새로고침(좌석표 한 번 더)
    cost: 1,
    isParked: (page) => page.url().startsWith(seatUrl),
    run: (page, t, rule) => refreshParked(page, t, rule),
  },
  goToPayment,
  releaseSeat,
};
