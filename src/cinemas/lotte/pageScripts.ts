// 이 파일의 함수들은 page.evaluate() 로 롯데시네마 페이지 안에서 실행된다.
// 함수 소스가 그대로 브라우저로 넘어가므로 바깥 스코프(import 등)를 참조하면 안 된다 (타입 import 는 괜찮다).
// 공통 헬퍼는 installHelpers() 가 페이지마다 window.__mw 에 미리 심어 둔다 (../pageHelpers.ts).
//
// 롯데시네마 API 는 전부 POST /LCWS/Ticketing/TicketingData.aspx, 폼 필드 paramList = JSON({ MethodName, ... }).
// 예매 진행 상태(극장·회차·좌석·transNo)는 사이트가 ticketingStateCookie 쿠키 하나에 담고,
// 각 페이지는 열릴 때 그 쿠키를 window.cookieJson 으로 읽어 들인 뒤 바뀔 때마다 통째로 다시 쓴다.
// → 탭이 여러 개면 서로 덮어쓴다. 그래서 Node 쪽(index.ts)에서 롯데 탭 조작을 한 번에 하나씩만 한다.

import type { MwWindow } from '../pageHelpers.ts';
import type { GrabResult, GrabStatus, SeatRule, SweepResult } from '../types.ts';

// ── 타입 ──────────────────────────────────────────────

export interface SweepArgs {
  cinemaId: string; // '1|0001|1016' (지역|세부지역|극장) — 앞 두 자리는 서버가 안 본다
  movie: string;
  screen: string;
  days: string[];
}

// 예매 화면 바로가기·회차 버튼 찾기에 쓰는 회차 정보 (sweep 이 같이 모아 둔다)
export interface LotteShow {
  movieCd: string; // RepresentationMovieCode
  movieName: string;
  cinemaName: string; // 월드타워
  screenName: string; // 19관 — 회차 버튼의 상영관 글자와 똑같다
  screenId: number;
  playSeq: number;
  left: number;
}

export interface LotteSweep extends SweepResult {
  shows: Record<string, LotteShow>; // Target.key → 회차
}

export interface StepArgs {
  deadlineMs: number;
  stepDelayMs: number; // 화면 단계 사이에 쉬는 시간 (사람이 눈으로 따라갈 수 있게)
}

export interface TimeArgs extends StepArgs {
  tgt: string; // 18:00
  screenName: string; // 19관 (비우면 시각만 본다)
}

export interface PickArgs extends StepArgs, SeatRule {
  dry?: boolean; // true = 좌석표만 읽고 아무것도 누르지 않는다 (점검용)
}

export interface PeekArgs extends SeatRule {
  ymd: string;
  tgt: string;
}

export interface PeekResult {
  status: 'HIT' | 'NOZ' | 'ERR';
  free?: number;
  near?: string;
  k?: string;
  msg?: string;
}

export type AfterPay = { kind: 'wait' } | { kind: 'confirm' } | { kind: 'alert'; msg: string };

// ── 잔여석 수 (회차 정보도 같이) ──────────────────────
// GetPlaySequence: 극장·날짜의 모든 회차. BookingSeatCount = 잔여석, IsBookingYN = Y 예매가능 / E 매진 / N 마감 / J 준비중.
// 잔여석에는 남이 잡고 결제 중인 좌석(SeatStatusCode 20)도 들어 있다 — 그 좌석이 풀려도 숫자는 안 바뀐다

export async function sweepInPage({ cinemaId, movie, screen, days }: SweepArgs): Promise<LotteSweep> {
  const counts: Record<string, number> = {};
  const shows: Record<string, LotteShow> = {};
  let err = 0;
  const mv = movie.replace(/\s+/g, '');
  const sc = screen.toUpperCase();
  for (const ymd of days) {
    try {
      const fd = new FormData();
      fd.append('paramList', JSON.stringify({
        MethodName: 'GetPlaySequence', channelType: 'HO', osType: (window as any).deviceType || 'W', osVersion: navigator.userAgent,
        playDate: `${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6)}`, cinemaID: cinemaId, representationMovieCode: '',
      }));
      const res = await fetch('/LCWS/Ticketing/TicketingData.aspx', { method: 'POST', body: fd, credentials: 'include' });
      if (res.status !== 200) { err++; continue; }
      const j = await res.json();
      if (j.IsOK !== 'true') { err++; continue; }
      for (const r of j.PlaySeqs?.Items || []) {
        if (!String(r.MovieNameKR || '').replace(/\s+/g, '').includes(mv)) continue;
        // 상영관 이름: '19관' + 관 종류('수퍼MX4D') + 브랜드('19관 수퍼MX4D LASER') + 상영방식('2D') 중 어디든
        const hall = `${r.ScreenNameKR} ${r.ScreenDivisionNameKR} ${r.BrandNm_KR} ${r.FilmNameKR}`.toUpperCase();
        if (!hall.includes(sc)) continue;
        // 심야는 '25:10' 처럼 그 날짜 기준으로 온다 — Target 의 표기와 같다
        const key = `${ymd}_${String(r.StartTime).replace(':', '')}`;
        const left = r.IsBookingYN === 'Y' ? Number(r.BookingSeatCount) : 0;
        // 같은 시각이 상영관 둘에 걸리면(SCREEN 비움) 남은 자리가 많은 쪽 하나로 정한다
        if (shows[key] && shows[key].left >= left) continue;
        counts[key] = left;
        shows[key] = {
          movieCd: String(r.RepresentationMovieCode), movieName: r.MovieNameKR, cinemaName: r.CinemaNameKR,
          screenName: r.ScreenNameKR, screenId: Number(r.ScreenID), playSeq: Number(r.PlaySequence), left,
        };
      }
    } catch {
      err++;
    }
  }
  return { counts, err, shows };
}

// ── 1) 예매 페이지(바로가기로 극장·영화·날짜가 골라진 상태) → 회차 → '인원/좌석 선택' ──
// 누르면 PersonSeat 로 이동하므로 OK 는 '눌렀다'까지. 도착 확인은 Node 쪽에서 주소로 한다

export async function gotoTimeInPage(a: TimeArgs): Promise<GrabResult> {
  const H = (window as unknown as MwWindow).__mw;
  const { T, until, vis } = H;
  const t0 = Date.now();
  const DL = t0 + a.deadlineMs;
  const R = (status: GrabStatus, extra: Partial<GrabResult> = {}): GrabResult => ({ status, ms: Date.now() - t0, ...extra });
  const pause = () => (a.stepDelayMs > 0 ? H.sl(a.stepDelayMs) : Promise.resolve());
  const alertText = () => [...document.querySelectorAll('.layer_wrap200.active')].filter(vis).map((e) => T(e).slice(0, 80)).join(' / ');

  if (location.pathname.includes('/Member/Login')) return R('NOLOGIN');
  if (!/\/NLCHS\/Ticketing\/?$/i.test(location.pathname)) return R('ERR', { msg: `wrongpage ${location.pathname}` });

  // '전체' 탭의 회차 버튼. 상영관 글자는 '상영관: 19관' (앞은 화면에 안 보이는 안내문)
  const sn = a.screenName.replace(/\s+/g, '');
  const btns = () => [...document.querySelectorAll<HTMLButtonElement>('.tab_wrap > li.active button.schedule_box')];
  const timeOf = (b: Element) => (b.querySelector('time')?.getAttribute('datetime') || '').split('/')[0];
  const hallOf = (b: Element) => T(b.querySelector('.schedule_box--screen')).replace(/^상영관:?/, '');
  const isT = (b: Element) => timeOf(b) === a.tgt && (!sn || hallOf(b) === sn);
  const btn = await until(() => btns().find(isT), 80, 100, DL);
  if (!btn) {
    if (document.body.textContent?.includes('상영 시간표를 준비하고')) return R('ERR', { msg: '이 날짜 시간표 없음' });
    const seen = btns().map((b) => `${timeOf(b)}(${hallOf(b)})`).join(',');
    return R('ERR', { msg: `회차 버튼 없음 ${a.tgt}(${sn || '아무관'}) · 보인 회차 ${seen || '없음'}` });
  }
  // 롯데는 회차마다 좌석 화면이 따로라 다른 회차를 거쳐 들어갈 방법이 없다
  if (btn.disabled) return R('SOLDOUT', { msg: T(btn.querySelector('.schedule_box--seat')) || '선택 불가' });
  await pause();

  // 회차를 누르면 예매 가능 확인(GetBookPossible) → 미니 좌석표 팝업. 팝업 머리글이 '21:00~22:57(4관)'
  const layer = () => {
    const L = document.querySelector('#layerReserveStep01.active');
    return L && T(document.getElementById('stepOnePopupHeaderScreen')).startsWith(a.tgt) ? L : null;
  };
  btn.click();
  let L = await until(layer, 30, 100, DL);
  if (!L) {
    // 회차 안내 팝업(무대인사 등)이 먼저 뜨면 확인을 누르고 다시 기다린다
    const ok = [...document.querySelectorAll<HTMLElement>('.layer_wrap.active a, .layer_wrap.active button, .layer_wrap200.active a, .layer_wrap200.active button')]
      .find((b) => T(b) === '확인' && vis(b));
    const note = alertText();
    if (ok) { ok.click(); L = await until(layer, 30, 100, DL); }
    if (!L) return R('ERR', { msg: `좌석 팝업 안 열림${note ? ` · ${note}` : ''}` });
  }
  const go = [...L.querySelectorAll<HTMLAnchorElement>('a')].find((x) => T(x) === '인원/좌석선택');
  if (!go) return R('ERR', { msg: '인원/좌석 선택 버튼 없음' });

  // PersonSeat 는 열릴 때 쿠키에 transNo(잡아 둔 좌석)가 있으면 그 좌석을 놓아 버린다(ReleaseBooking).
  // 다른 탭이 잡아 둔 좌석이 이 탭 때문에 풀리지 않게, 이 탭의 쿠키 상태에서 transNo 를 지우고 넘어간다
  try {
    const w = window as any;
    const st = w.cookieJson?.ticketingState;
    if (st?.seatSelect) {
      st.seatSelect.transNo = '';
      st.BookingStatus = '';
      w.$.cookie('ticketingStateCookie', JSON.stringify(w.cookieJson), { path: '/' });
    }
  } catch { /* 쿠키 구조가 바뀌었으면 그냥 진행 */ }
  await pause();
  go.click();
  return R('OK');
}

// ── 2) 좌석 화면: 좌석표 읽기 → 성인 1 → 명당 클릭 → 결제하기 ──
// 롯데는 좌석을 눌러도 서버에 아무것도 안 잡힌다. '결제하기'(SetBooking) 가 성공해야 잡히고 바로 결제 화면으로 넘어간다.
// 그래서 OK = 결제하기까지 눌렀다. 잡혔는지(HELD)는 Node 쪽에서 결제 화면 도착으로 판단한다

export async function pickSeatInPage(a: PickArgs): Promise<GrabResult> {
  const H = (window as unknown as MwWindow).__mw;
  const { T, until, vis } = H;
  const t0 = Date.now();
  const DL = t0 + a.deadlineMs;
  const R = (status: GrabStatus, extra: Partial<GrabResult> = {}): GrabResult => ({ status, ms: Date.now() - t0, ...extra });
  const alertText = () => [...document.querySelectorAll('.layer_wrap200.active')].filter(vis).map((e) => T(e).slice(0, 80)).join(' / ');

  if (location.pathname.includes('/Member/Login')) return R('NOLOGIN');
  // 로그인이 풀린 채 좌석 화면을 열면 메인(/NLCHS)으로 튕긴다
  if (!location.pathname.includes('/Ticketing/PersonSeat')) {
    return /^\/NLCHS\/?$/i.test(location.pathname) ? R('NOLOGIN', { msg: '메인으로 튕김' }) : R('ERR', { msg: `wrongpage ${location.pathname}` });
  }

  // 좌석은 jQuery 로 한 번에 그려진다: <a class="sel recliner p2 [completed|on|no_select]" data-seat="H12" seat-code="1H12">.
  // 판매된 좌석에 completed 가 붙은 상태까지 연속 세 번 같아야 다 그려진 것으로 본다
  let last = '';
  let same = 0;
  const grid = await until(() => {
    const g = [...document.querySelectorAll<HTMLAnchorElement>('.seat_area a.sel')];
    const sig = `${g.length}/${g.filter((x) => x.classList.contains('completed')).length}`;
    same = g.length > 0 && sig === last ? same + 1 : 0;
    last = sig;
    return same >= 2 && document.querySelector('#person_10 .btn_plus') ? g : null;
  }, 60, 120, DL);
  if (!grid) return R('ERR', { msg: `no seat grid (${last || '0'})` });

  // 못 누르는 좌석: completed 판매/선점, disabled 판매불가, no_select 장애인석(장애인 인원 없이), on 이미 고름.
  // 커플·패밀리·묶음·프라이빗은 1명으로 못 고르므로 뺀다
  const free = grid.filter((b) => !/\b(completed|disabled|no_select|on)\b/.test(b.className));
  const one = free.filter((b) => !/\b(cine_couple|cine_family|related_seat|private2|private4)\b/.test(b.className));
  const { cands, near } = H.rankSeats(
    one.map((b) => {
      const r = b.getBoundingClientRect();
      return { seat: b, k: b.getAttribute('data-seat') || '', pref: /\bhandicapped\b/.test(b.className), x: r.left, w: r.width };
    }),
    a,
  );
  if (a.dry) return R(cands.length ? 'OK' : 'NOZ', { free: free.length, near, cands: cands.slice(0, 5).map((x) => x.k), msg: 'dry' });
  if (!cands.length) return R('NOZ', { free: free.length, near });

  // 인원 성인 N → 좌석 → 결제하기 — 이 구간은 남이 채 가지 않게 쉬지 않는다
  const want = Math.max(1, a.people || 1);
  const cnt = () => Number(T(document.querySelector('#person_10 .txt_num')) || 0);
  const total = () => [...document.querySelectorAll('.count_people li .txt_num')].reduce((s, e) => s + Number(T(e) || 0), 0);
  for (let i = 0; i < 12 && cnt() !== want; i++) {
    const before = cnt();
    document.querySelector<HTMLButtonElement>(`#person_10 ${before < want ? '.btn_plus' : '.btn_minus'}`)?.click();
    if (!(await until(() => cnt() !== before, 20, 50, DL))) break;
  }
  if (cnt() !== want || total() !== want) return R('ERR', { msg: `성인 ${want} 안 됨 (성인 ${cnt()} · 전체 ${total()}) ${alertText()}` });
  const c = cands[0];
  for (const s of c.seats) {
    if (s.classList.contains('on')) continue; // 앞 자리를 누를 때 사이트가 같이 골라 줬으면 그대로 둔다
    // 사이트는 마우스를 올렸을 때(mouseover) 붙는 'over' 좌석만 클릭으로 고른다 — 올리지 않고 누르면 아무 일도 없다
    s.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    s.click();
    if (!(await until(() => s.classList.contains('on'), 20, 50, DL))) {
      const note = alertText();
      if (s.classList.contains('completed') || /이미|판매/.test(note)) return R('LOST', { seat: c.k, msg: note });
      return R('PARTIAL', { seat: c.k, msg: `좌석 ${s.getAttribute('data-seat')} 선택 안 됨 · ${s.className}${note ? ` · ${note}` : ''}` });
    }
  }
  const pay = document.querySelector<HTMLAnchorElement>('#link_rpay');
  if (!pay) return R('PARTIAL', { seat: c.k, msg: 'no 결제하기' });
  // 총 합계가 아직 안 바뀌었으면(0원) 비워 둔다
  const sum = T(document.querySelector('.total_price dd'));
  const price = /^[1-9]/.test(sum) ? sum : undefined;
  pay.click();
  return R('OK', { seat: c.k, price, cands: cands.slice(0, 5).map((x) => x.k) });
}

// ── 2') 결제하기 누른 뒤: 확인 창(청불·연령 안내)이면 확인, 안내문만 있으면 실패 사유 ──
// 결제 화면으로 넘어가면 evaluate 가 끊긴다 — Node 쪽에서 정상으로 본다

export function afterPayInPage(): AfterPay {
  const T = (e: Element | null) => ((e && e.textContent) || '').replace(/\s+/g, '');
  const vis = (e: Element) => {
    const r = e.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  for (const L of document.querySelectorAll('.layer_wrap200.active, .layer_wrap.active')) {
    if (!vis(L) || L.id === 'layerPopupMulti') continue;
    const bs = [...L.querySelectorAll<HTMLElement>('a,button')].filter((b) => vis(b) && T(b));
    const ok = bs.find((b) => /^(확인|예)$/.test(T(b)));
    const cancel = bs.find((b) => /^(취소|아니오)$/.test(T(b)));
    if (ok && cancel) { ok.click(); return { kind: 'confirm' }; }
    const msg = T(L.querySelector('.layer_contents') ?? L).slice(0, 120);
    if (ok && msg) { ok.click(); return { kind: 'alert', msg }; }
  }
  return { kind: 'wait' };
}

// ── 3) 대기 중인 좌석 화면: 좌석표 API 만 다시 받아 명당이 생겼는지 (화면은 그대로) ──
// 이 탭이 열릴 때 읽은 상태(window.cookieJson)의 회차로 GetSeats 를 부른다. 판매 = BookingSeats 에 있거나 상태코드 ≠ 0

export async function peekSeatsInPage(a: PeekArgs): Promise<PeekResult> {
  const H = (window as unknown as MwWindow).__mw;
  if (!location.pathname.includes('/Ticketing/PersonSeat')) return { status: 'ERR', msg: `not parked ${location.pathname}` };
  const w = window as any;
  const st = w.cookieJson?.ticketingState?.ticketing;
  const ps = st?.playSequenceCode?.[0];
  if (!ps) return { status: 'ERR', msg: '회차 상태 없음' };
  const day = `${a.ymd.slice(0, 4)}-${a.ymd.slice(4, 6)}-${a.ymd.slice(6)}`;
  if (st.playDate !== day || ps.startTime !== a.tgt) return { status: 'ERR', msg: `다른 회차 ${st.playDate} ${ps.startTime}` };
  try {
    const fd = new FormData();
    fd.append('paramList', JSON.stringify({
      MethodName: 'GetSeats', channelType: 'HO', osType: w.deviceType || 'W', osVersion: navigator.userAgent,
      cinemaId: Number(ps.cinemaCode), screenId: Number(ps.screenCode), playDate: st.playDate,
      playSequence: Number(ps.playSequence), screenDivisionCode: Number(ps.screenDiv),
    }));
    const res = await fetch('/LCWS/Ticketing/TicketingData.aspx', { method: 'POST', body: fd, credentials: 'include' });
    if (res.status !== 200) return { status: 'ERR', msg: `GetSeats HTTP ${res.status}` };
    const j = await res.json();
    if (j.IsOK !== 'true') return { status: 'ERR', msg: `GetSeats ${j.ResultMessage}` };
    const sold = new Set((j.BookingSeats?.Items || []).map((s: any) => s.SeatNo));
    const seats: { seat: null; k: string; pref: boolean }[] = [];
    let free = 0;
    for (const s of j.Seats?.Items || []) {
      if (Number(s.SeatStatusCode) !== 0 || sold.has(s.SeatNo)) continue;
      free++;
      // SeatBlockSet 'N,N,N,Y,...' 의 Y 위치 = 좌석 종류 (화면 그리는 코드와 같은 표). 0·7 커플, 1·11 패밀리, 20·21 프라이빗
      const blk = String(s.SeatBlockSet || '').replace(/,/g, '').indexOf('Y');
      if ([0, 1, 7, 11, 20, 21].includes(blk) || Number(s.RelatedSeatCount) > 1) continue;
      seats.push({ seat: null, k: `${s.ShowSeatRow}${s.ShowSeatColumn}`, pref: blk === 3 || blk === 8 });
    }
    const { cands, near } = H.rankSeats(seats, a);
    return cands.length ? { status: 'HIT', free, k: cands[0].k } : { status: 'NOZ', free, near };
  } catch (e) {
    return { status: 'ERR', msg: `GetSeats ${(e as Error).message}` };
  }
}

// 새로고침 직전: 이 탭의 상태를 쿠키에 되돌려 둔다 (다른 탭이 덮어썼을 수 있다). 새 페이지는 쿠키로 회차를 정한다
export function saveStateInPage(): boolean {
  const w = window as any;
  const st = w.cookieJson?.ticketingState;
  if (!st?.seatSelect || !w.$?.cookie) return false;
  st.seatSelect.transNo = '';
  st.BookingStatus = '';
  w.$.cookie('ticketingStateCookie', JSON.stringify(w.cookieJson), { path: '/' });
  return true;
}

// ── 4) 잡은 좌석 놓기 (결제 화면에서) ──
// 사이트는 좌석 화면이 다시 열릴 때 쿠키의 transNo 로 ReleaseBooking 을 부른다. 같은 요청을 이 탭의 상태로 직접 보낸다

export async function releaseInPage(): Promise<string> {
  const w = window as any;
  let cj = w.cookieJson;
  try { if (!cj?.ticketingState) cj = JSON.parse(w.$.cookie('ticketingStateCookie')); } catch { /* 없음 */ }
  const st = cj?.ticketingState;
  const ps = st?.ticketing?.playSequenceCode?.[0];
  const transNo = st?.seatSelect?.transNo;
  if (!ps || !transNo) return 'transNo 없음';
  let memberOnNo = '0';
  try { memberOnNo = (w.lcMemberInfo || JSON.parse(decodeURIComponent(w.$.cookie('MemberInfo')))).MemberNoOn || '0'; } catch { /* 비로그인 */ }
  const fd = new FormData();
  fd.append('paramList', JSON.stringify({
    MethodName: 'ReleaseBooking', channelType: 'HO', osType: typeof w.BrowserAgent === 'function' ? w.BrowserAgent() : 'Chrome',
    osVersion: navigator.userAgent, multiLanguageID: w.Language || 'KR', playDate: st.ticketing.playDate,
    playSequence: ps.playSequence, screenId: ps.screenCode, transNo, memberOnNo,
  }));
  const res = await fetch('/LCWS/Ticketing/TicketingData.aspx', { method: 'POST', body: fd, credentials: 'include' });
  const j = await res.json().catch(() => ({}));
  // 쿠키에 아직 이 transNo 가 있으면 지운다 (다음 좌석 화면이 또 놓으려 하지 않게)
  try {
    const now = JSON.parse(w.$.cookie('ticketingStateCookie'));
    if (now?.ticketingState?.seatSelect?.transNo === transNo) {
      now.ticketingState.seatSelect.transNo = '';
      now.ticketingState.BookingStatus = '';
      w.$.cookie('ticketingStateCookie', JSON.stringify(now), { path: '/' });
    }
  } catch { /* 무시 */ }
  return `ReleaseBooking ${res.status} ${j.IsOK ?? ''} ${j.ResultMessage ?? ''}`.trim();
}

export function alertTextInPage(): string {
  return [...document.querySelectorAll('.layer_wrap200.active')]
    .map((e) => (e.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 100))
    .filter(Boolean)
    .join(' / ');
}
