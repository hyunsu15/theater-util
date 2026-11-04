import type { Page } from 'playwright-core';
import { config, type Target } from '../../config.ts';
import type { Cinema, GrabResult, SeatRule } from '../types.ts';
import { payStateInPage, pickSeatInPage, releaseInPage, resetSeatMapInPage, showsInPage } from './pageScripts.ts';

// 메가박스 — www.megabox.co.kr. SITE_NO = 지점 번호 (1372 = 강남, 1351 = 코엑스, 1371 = 센트럴), SITE_NAME 은 로그용.
// 예매는 /booking 한 페이지 안의 iframe(빠른예매 · 좌석 · 결제)이라 주소가 바뀌지 않는다 → pageScripts.ts 머리말.
// 로그인은 서버 세션(SESSION 쿠키, 브라우저를 닫으면 사라짐)이라 쿠키 이름만으로는 알 수 없어 세션 확인 API 를 부른다.

const ORIGIN = 'https://www.megabox.co.kr';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const scheduleUrl = `${ORIGIN}/booking?brchNo1=${encodeURIComponent(config.siteNo)}`;
const seatUrl = (no: string) => `${ORIGIN}/booking?playSchdlNo=${encodeURIComponent(no)}`;

const stepArgs = () => ({ deadlineMs: config.stepTimeoutMs + config.stepDelayMs * 5, stepDelayMs: config.stepDelayMs });
const showsArgs = (days: string[]) => ({ siteNo: config.siteNo, movie: config.movie, screen: config.screen, days });
const onSite = (page: Page) => page.url().startsWith(ORIGIN);

// 회차 번호(playSchdlNo) 찾기 → /booking?playSchdlNo= 로 좌석 화면 바로 열기 → 명당 확인
async function enter(page: Page, t: Target, rule: SeatRule): Promise<GrabResult> {
  const t0 = Date.now();
  // 시간표 API 를 사이트 안에서 부르려면 메가박스 페이지여야 한다 (회차 탭은 보통 이미 /booking 에 있다)
  if (!onSite(page)) await page.goto(scheduleUrl, { waitUntil: 'domcontentloaded' });
  const { shows } = await page.evaluate(showsInPage, showsArgs([t.ymd]));
  const hit = shows.filter((s) => s.key === t.key);
  if (!hit.length) {
    const seen = shows.map((s) => s.key.slice(9)).join(',');
    return { status: 'ERR', ms: Date.now() - t0, msg: `회차 없음 ${t.key}${seen ? ` (있는 회차 ${seen})` : ''}` };
  }
  const show = hit[0];
  await page.goto(seatUrl(show.no), { waitUntil: 'domcontentloaded' });
  if (config.pageSettleMs > 0) await sleep(config.pageSettleMs);
  const r = await page.evaluate(pickSeatInPage, { ...rule, ...stepArgs(), no: show.no, brchNo: config.siteNo });
  const msg = [hit.length > 1 && `같은 시각 ${hit.length}개 중 ${show.hall}`, r.msg].filter(Boolean).join(' · ');
  return { ...r, ms: Date.now() - t0, msg: msg || undefined };
}

// 좌석 화면에 대기 중인 탭: '초기화' → 새 좌석표가 올 때까지 기다렸다가 명당 확인
async function refreshParked(page: Page, _t: Target, rule: SeatRule, seatLoads: () => number): Promise<GrabResult> {
  const before = seatLoads();
  const s = await page.evaluate(resetSeatMapInPage, stepArgs());
  if (s.status !== 'OK') return s;
  // 새 좌석표 응답까지 (최대 8초) — pickSeatInPage 도 옛 좌석이 지워질 때까지 기다린다
  for (let i = 0; i < 80 && seatLoads() <= before; i++) await sleep(100);
  if (seatLoads() <= before) return { status: 'ERR', ms: s.ms, msg: '초기화 후 좌석표 응답 없음' };
  return page.evaluate(pickSeatInPage, { ...rule, ...stepArgs(), no: '', brchNo: config.siteNo });
}

// 메가박스는 '다음' 을 누르면 바로 결제 화면에서 선점된다 (HELD = 이미 결제 화면). 화면이 떠 있는지만 확인
async function goToPayment(page: Page): Promise<boolean> {
  for (let i = 0; i < 10; i++) {
    if ((await page.evaluate(payStateInPage).catch(() => 'none')) === 'pay') return true;
    await sleep(config.payStepMs);
  }
  return false;
}

// 결제 화면 '이전' → 선점 취소(initOccupSeat.do) 후 좌석 화면으로 돌아온다. 안 되면 페이지를 떠난다
// (결제 프레임이 beforeunload 때도 선점을 취소한다)
async function releaseSeat(page: Page): Promise<void> {
  try {
    if (await page.evaluate(releaseInPage)) {
      for (let i = 0; i < 30; i++) {
        await sleep(200);
        if ((await page.evaluate(payStateInPage)) === 'seat') return;
      }
    }
  } catch { /* 이동 중 끊김 */ }
  await page.goto(scheduleUrl, { waitUntil: 'domcontentloaded' }).catch(() => {});
}

export const megabox: Cinema = {
  id: 'megabox',
  name: '메가박스',
  homeUrl: `${ORIGIN}/`,
  // loginUrl 없음 — 홈 화면 위쪽 '로그인' 버튼(레이어)으로 직접 로그인한다
  scheduleUrl,

  async isLoggedIn(ctx) {
    // context.request 는 브라우저와 쿠키를 같이 쓴다. {"resultMap":{"result":"Y"|"N"}}
    try {
      const res = await ctx.request.post(`${ORIGIN}/on/oh/ohg/MbLogin/selectLoginSession.do`, {
        headers: { 'Content-Type': 'application/json;charset=UTF-8', 'X-Requested-With': 'XMLHttpRequest' },
        data: '{}',
      });
      if (!res.ok()) return false;
      return (await res.json())?.resultMap?.result === 'Y';
    } catch {
      return false;
    }
  },
  isOwnHost: (host) => host.endsWith('megabox.co.kr'),
  // 좌석·결제 화면 모두 /booking?playSchdlNo=… 의 iframe 이라 주소로는 둘을 못 가른다.
  // '정리' 가 결제 중인 탭을 닫지 않게, 회차로 들어간 예매 탭은 전부 결제 화면으로 본다
  isPaymentUrl: (url) => /megabox\.co\.kr\/booking\?(.*&)?playSchdlNo=/.test(url) || url.includes('/on/oh/ohz/PayBooking/'),
  isSeatMapResponse: (url) => url.includes('/on/oh/ohz/PcntSeatChoi/selectSeatList.do'),

  sweep: async (page, days) => {
    const { shows, err } = await page.evaluate(showsInPage, showsArgs(days));
    const counts: Record<string, number> = {};
    for (const s of shows) counts[s.key] = s.rest;
    return { counts, err };
  },
  enter,
  refresh: {
    // 초기화 한 번 = selectSeatList.do 한 번
    cost: 1,
    isParked: (page) => /megabox\.co\.kr\/booking\?(.*&)?playSchdlNo=/.test(page.url()),
    run: refreshParked,
  },
  goToPayment,
  isAtPayment: async (page) => (await page.evaluate(payStateInPage).catch(() => 'none')) === 'pay',
  releaseSeat,
};
