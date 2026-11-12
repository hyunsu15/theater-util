import type { Page } from 'playwright-core';
import { config, type Target } from '../../config.ts';
import type { Cinema, GrabResult, SeatRule } from '../types.ts';
import {
  gotoShowtimeInPage, openPickerInPage, payStepInPage, pickSeatInPage, sweepInPage, switchShowtimeInPage,
} from './pageScripts.ts';

// CGV — cgv.co.kr. 좌석표(searchIfSeatData)를 너무 자주 열면 24시간 차단(429)한다.
// SITE_NO = 극장 코드 (0013 = 용산아이파크몰, 0112 = 여의도), SITE_NAME = 예매 화면의 극장 이름

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const scheduleUrl =
  `https://cgv.co.kr/cnm/movieBook/cinema?siteNo=${config.siteNo}` +
  (config.siteName ? `&siteNm=${encodeURIComponent(config.siteName)}` : '');

// 단계 대기(여러 곳)만큼 제한 시간을 늘려서, 느리게 해도 시간 초과로 끊기지 않게 한다
const stepArgs = () => ({ deadlineMs: config.stepTimeoutMs + config.stepDelayMs * 5, stepDelayMs: config.stepDelayMs });
const pickArgs = (rule: SeatRule) => ({ ...rule, ...stepArgs() });
const pickerArgs = () => ({ ...stepArgs(), people: config.people });

// 처음 들어가기: 스케줄 → (매진이면 다른 회차 경유) → 인원 → 좌석 화면 → 명당 확인
async function enter(page: Page, t: Target, rule: SeatRule): Promise<GrabResult> {
  await page.goto(scheduleUrl, { waitUntil: 'domcontentloaded' });
  if (config.pageSettleMs > 0) await sleep(config.pageSettleMs);
  const g = await page.evaluate(gotoShowtimeInPage, {
    siteNo: config.siteNo, siteName: config.siteName, movie: config.movie, screen: config.screen, ymd: t.ymd, tgt: t.tgt, ...stepArgs(),
  });
  if (g.status !== 'OK') return g;
  const o = await page.evaluate(openPickerInPage, pickerArgs());
  if (o.status !== 'OK') return o;
  const r = await page.evaluate(pickSeatInPage, pickArgs(rule));
  return g.msg ? { ...r, msg: [g.msg, r.msg].filter(Boolean).join(' ') } : r;
}

// 좌석 화면에 들어와 있는 탭: 다른 회차 → 대상 회차로 바꿔 좌석표를 새로 받은 뒤 바로 명당 확인.
// 열린 좌석표는 그려진 순간의 사진이라 다시 열어도 안 바뀐다. 회차를 바꿨다 돌아와야 새로 받아온다
async function refreshParked(page: Page, t: Target, rule: SeatRule, seatLoads: () => number): Promise<GrabResult> {
  const s1 = await page.evaluate(switchShowtimeInPage, { tgt: t.tgt, toOther: true, ...stepArgs() });
  if (s1.status !== 'OK') return s1;
  const before = seatLoads();
  const s2 = await page.evaluate(switchShowtimeInPage, { tgt: t.tgt, toOther: false, ...stepArgs() });
  if (s2.status !== 'OK') return s2;
  const o = await page.evaluate(openPickerInPage, pickerArgs());
  if (o.status !== 'OK') return o;
  // 대상 회차 좌석표가 새로 도착할 때까지 (최대 5초) — 옛 좌석표를 읽으면 빈자리를 놓친다
  for (let i = 0; i < 50 && seatLoads() <= before; i++) await sleep(100);
  return page.evaluate(pickSeatInPage, pickArgs(rule));
}

// 'N원 결제하기' → 확인 시트 → 결제화면(/mpy/). 누를 때마다 페이지가 이동하므로 도착할 때까지 반복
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

export const cgv: Cinema = {
  id: 'cgv',
  name: 'CGV',
  homeUrl: 'https://cgv.co.kr/',
  loginUrl: 'https://cgv.co.kr/mem/login',
  scheduleUrl,

  async isLoggedIn(ctx) {
    const cookies = await ctx.cookies('https://cgv.co.kr');
    return cookies.some((c) => c.name === 'accessToken' && c.value);
  },
  isOwnHost: (host) => host.endsWith('cgv.co.kr'),
  isPaymentUrl: (url) => url.includes('/mpy/'),
  isSeatMapResponse: (url) => url.includes('searchIfSeatData'),

  sweep: (page, days) =>
    page.evaluate(sweepInPage, { siteNo: config.siteNo, movie: config.movie, screen: config.screen, days }),
  enter,
  refresh: {
    // 다른 회차를 거쳐 돌아오므로 좌석표를 두 번 받는다
    cost: 2,
    isParked: (page) => page.url().includes('selectVisitorCnt'),
    run: refreshParked,
  },
  goToPayment,
  releaseSeat,
};
