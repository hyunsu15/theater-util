// 이 파일의 함수들은 page.evaluate() 로 메가박스 페이지 안에서 실행된다.
// 함수 소스가 그대로 브라우저로 넘어가므로 바깥 스코프(import 등)를 참조하면 안 된다 (타입 import 는 괜찮다).
// 공통 헬퍼는 installHelpers() 가 페이지마다 window.__mw 에 미리 심어 둔다 (../pageHelpers.ts).
//
// 메가박스 예매(/booking)는 한 페이지 안에 같은 출처 iframe 세 개를 두고 보였다 숨겼다 한다.
//   #frameBokdMBooking (빠른예매: 극장·날짜·회차) / #frameBokdMSeat (인원·좌석) / #framePayBooking (결제)
//   감싸는 div 는 #bokdMBooking / #bokdMSeat / #bokdMPayBooking. 주소는 끝까지 /booking 그대로다.
// 같은 출처라 바깥 페이지에서 contentDocument 로 들어가 조작한다 (Frame 을 따로 잡지 않아도 된다).
// /booking?playSchdlNo=회차번호 로 열면 빠른예매를 건너뛰고 바로 좌석 화면이 뜬다 (사이트가 원래 받는 파라미터).

import type { MwWindow } from '../pageHelpers.ts';
import type { GrabResult, GrabStatus, SeatRule } from '../types.ts';

// ── 타입 ──────────────────────────────────────────────

export interface ShowsArgs {
  siteNo: string;
  movie: string;
  screen: string;
  days: string[];
}

export interface Show {
  key: string; // 20261016_1800
  no: string; // playSchdlNo (회차 번호 — 좌석 화면 주소에 쓴다)
  rest: number;
  hall: string; // 상영관 · 상영 종류 (로그용)
}

export interface StepArgs {
  deadlineMs: number;
  stepDelayMs: number; // 화면 단계 사이에 쉬는 시간 (사람이 눈으로 따라갈 수 있게)
}

export interface PickArgs extends StepArgs, SeatRule {
  no: string; // 이 회차 좌석표인지 확인용 (빈 값이면 확인 안 함)
  brchNo: string;
}

// ── 회차 목록 · 잔여석 수 ───────────────────────────────
// 지점 상영시간표 API. 로그인 없이도 되지만 사이트 안에서 쿠키와 함께 부른다.
// movieNm·theabExpoNm 은 괄호 등이 &#40; 처럼 HTML 엔티티로 온다

export async function showsInPage({ siteNo, movie, screen, days }: ShowsArgs): Promise<{ shows: Show[]; err: number }> {
  const dec = (s: unknown) => String(s ?? '')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"');
  const norm = (s: string) => s.replace(/\s+/g, '').toUpperCase();
  const mv = norm(movie);
  const sc = norm(screen);
  const shows: Show[] = [];
  let err = 0;
  for (const ymd of days) {
    try {
      const res = await fetch('/on/oh/ohc/Brch/schedulePage.do', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json;charset=UTF-8', 'X-Requested-With': 'XMLHttpRequest' },
        body: JSON.stringify({ masterType: 'brch', detailType: 'area', brchNo: siteNo, brchNo1: siteNo, firstAt: 'N', crtDe: ymd, playDe: ymd }),
      });
      if (res.status !== 200) { err++; continue; }
      const j = await res.json();
      if (j.statCd !== 0 && j.statCd !== '0') { err++; continue; }
      for (const r of j.megaMap?.movieFormList || []) {
        if (String(r.playDe) !== ymd) continue;
        if (!norm(dec(`${r.movieNm}|${r.rpstMovieNm}|${r.movieEngNm}`)).includes(mv)) continue;
        // 상영관 이름(예: DOLBY CINEMA [Laser], MEGA | MX4D관, 컴포트8관) · 상영 종류(2D(자막)) · 영문 이름 아무 데나
        const hall = dec(`${r.theabExpoNm} · ${r.playKindNm}`);
        if (sc && !norm(`${hall}|${dec(r.theabEngNm)}`).includes(sc)) continue;
        shows.push({ key: `${ymd}_${String(r.playStartTime).replace(':', '')}`, no: String(r.playSchdlNo), rest: Number(r.restSeatCnt), hall });
      }
    } catch {
      err++;
    }
  }
  return { shows, err };
}

// ── 좌석표 읽기 → 인원(성인 1) → 명당 클릭 → 다음 → 결제 화면(HELD) ──
// 좌석 클릭·인원은 화면 안에서만 바뀌고, 실제 선점은 '다음' 뒤 결제 프레임이 preCompleteSeat.do 를 부를 때 일어난다.
// 그래서 메가박스는 HELD = 이미 결제 화면이다

export async function pickSeatInPage(a: PickArgs): Promise<GrabResult> {
  const H = (window as unknown as MwWindow).__mw;
  const { T, until } = H;
  const t0 = Date.now();
  const DL = t0 + a.deadlineMs;
  const R = (status: GrabStatus, extra: Partial<GrabResult> = {}): GrabResult => ({ status, ms: Date.now() - t0, ...extra });
  const pause = () => (a.stepDelayMs > 0 ? H.sl(a.stepDelayMs) : Promise.resolve());
  const doc = (id: string) => (document.getElementById(id) as HTMLIFrameElement | null)?.contentDocument ?? null;
  const shown = (id: string) => { const e = document.getElementById(id); return !!e && getComputedStyle(e).display !== 'none'; };
  // iframe 안 요소는 그 iframe 기준 좌표라 __mw.vis 대신 크기만 본다
  const has = (e: Element | null | undefined): e is HTMLElement => !!e && e.getBoundingClientRect().width > 0 && e.getBoundingClientRect().height > 0;
  const alerts = (d: Document | null) => [...(d?.querySelectorAll<HTMLElement>('section.alert-popup') ?? [])].filter(has);

  if (!location.pathname.startsWith('/booking')) return R('ERR', { msg: `wrongpage ${location.pathname}` });
  const sd = () => doc('frameBokdMSeat');

  // 좌석표가 다 그려질 때까지 — 좌석 수가 연속 두 번 같고, 새로고침 전 표시(data-mw-old)가 남아 있지 않을 때
  let lastLen = -1;
  const grid = await until(() => {
    const d = sd();
    if (!d || !shown('bokdMSeat')) return null;
    if (a.no && d.querySelector<HTMLInputElement>('#playSchdlNo')?.value !== a.no) return null;
    const g = [...d.querySelectorAll<HTMLButtonElement>('button.seat-condition[rowNm]')];
    const stable = g.length > 0 && g.length === lastLen && !d.querySelector('[data-mw-old]');
    lastLen = g.length;
    return stable ? g : null;
  }, 80, 100, DL);
  if (!grid) {
    const d = sd();
    const n = d?.querySelectorAll('button.seat-condition[rowNm]').length ?? 0;
    const pno = d?.querySelector<HTMLInputElement>('#playSchdlNo')?.value;
    // 접속 대기(넷퍼넬) 화면이 떠 있으면 그것도 남긴다
    const nf = [...document.querySelectorAll<HTMLElement>('[id^=NetFunnel], .netfunnel, #mask_area')].some(has);
    return R('ERR', { msg: `no seat grid · 좌석영역 ${shown('bokdMSeat') ? '보임' : '숨김'} · 좌석 ${n} · 회차 ${pno || '-'}${a.no && pno !== a.no ? `≠${a.no}` : ''}${nf ? ' · 접속대기' : ''}` });
  }
  const d = sd()!;

  // 첫 진입 때 뜨는 관람등급 안내(#layer_age_alert) — 클릭을 막지는 않지만 사람이 볼 화면이라 닫아 둔다
  d.querySelector<HTMLButtonElement>('#layer_age_alert.on button.close-layer')?.click();

  // 인원: 성인(TKA) N. 좌석표를 새로 받으면 0 으로 돌아간다.
  // 인원을 넣어야 혼자 남는 자리·우대석이 '선택 불가(impossible)' 로 바뀌므로 빈자리는 그 뒤에 센다
  const want = Math.max(1, a.people || 1);
  const cell = [...d.querySelectorAll('div.seat-count div.cell')].find((c) => c.querySelector('button.now[ticketGrpCd=TKA]'));
  if (!cell) return R('ERR', { msg: '성인 인원 칸 없음' });
  const now = () => Number(T(cell.querySelector('button.now')));
  for (let i = 0; i < 12 && now() !== want; i++) {
    cell.querySelector<HTMLButtonElement>(now() > want ? 'button.down' : 'button.up')?.click();
    // 첫 인원 선택 때 권종 안내가 뜨는 지점이 있다 — 확인
    for (const p of alerts(d)) p.querySelector<HTMLElement>('.confirm, .btn-layer-close')?.click();
  }
  if (now() !== want) return R('ERR', { msg: `인원 ${want} 설정 실패 (${now()})` });
  await pause();

  // 빈자리 = 매진(finish)·선택불가(impossible)가 아닌 1인 좌석. 소파·커플처럼 여러 명분인 자리는 뺀다
  const seats = [...d.querySelectorAll<HTMLButtonElement>('button.seat-condition[rowNm]')];
  const free = seats.filter((b) => !b.classList.contains('finish') && !b.classList.contains('impossible') && (b.getAttribute('seatToCnt') ?? '1') === '1');
  const { cands, near } = H.rankSeats(
    free.map((b) => {
      const r = b.getBoundingClientRect();
      return {
        seat: b,
        k: `${b.getAttribute('rowNm')}${b.getAttribute('seatNo')}`,
        pref: b.getAttribute('seatClassCd') === 'DISABLED_CLS' || b.classList.contains('disabled'),
        x: r.left,
        w: r.width,
      };
    }),
    a,
  );
  if (!cands.length) return R('NOZ', { free: free.length, near });

  // 바로가기로 열면 좌석 프레임의 지점 번호가 비어 있다 — 평소 경로(회차 클릭)처럼 채워 둔다
  const br = d.querySelector<HTMLInputElement>('#brchNo');
  if (br && !br.value && a.brchNo) br.value = a.brchNo;

  // 좌석 클릭 → 다음 — 이 구간은 남이 채 가지 않게 쉬지 않는다
  const c = cands[0];
  const isOn = (b: Element) => b.classList.contains('choice');
  for (const s of c.seats) {
    if (isOn(s)) continue; // 앞 자리를 누를 때 사이트가 같이 골라 줬으면 그대로 둔다 (다시 누르면 풀린다)
    s.click();
    for (const p of alerts(d)) p.querySelector<HTMLElement>('.confirm')?.click(); // 좌석 안내 문구(seatNotiMsg)
  }
  const next = d.querySelector<HTMLElement>('#pageNext');
  if (!c.seats.every(isOn) || !next?.classList.contains('active')) {
    const sel = c.seats.map((s, i) => `${c.ks[i]} ${isOn(s) ? '선택됨' : '선택 안 됨'}`).join(', ');
    return R('ERR', { seat: c.k, msg: `좌석 선택 안 됨 · ${sel} · 다음 ${next?.className ?? '없음'}` });
  }
  const price = T(d.querySelector('div.pay-area div.money em'));
  next.click();

  // 결과 기다리기: 결제 화면(선점 완료) / 로그인 창 / 이미 팔린 자리 / 리캡차 / 안내창
  // 봇이 누른 '다음' 은 사이트가 받아 주지 않는 때가 많다 (사람이 누르면 바로 넘어감).
  // 그래서 오래 기다리지 않고 좌석을 골라 둔 채 알린다 — 사람이 '다음' 을 누르면 watch.ts 가 결제 화면을 보고 '확보' 로 다시 알린다
  const payDL = Math.min(DL, Date.now() + 4000);
  const notes: string[] = [];
  const confirmed = new Set<Element>();
  const lostRe = /이미|선점|판매가\s*진행|다른\s*고객|already/i;
  for (;;) {
    if (Date.now() > payDL) {
      return R('PARTIAL', { seat: c.k, msg: `좌석 골라 둠 — 브라우저 창에서 '다음' 을 직접 눌러 주세요${notes.length ? ` · ${notes.join(' / ')}` : ''}` });
    }
    const pd = doc('framePayBooking');
    if (shown('bokdMPayBooking') && pd?.querySelector<HTMLInputElement>('#prepareYn')?.value === 'Y') {
      return R('HELD', { seat: c.k, price: price ? `${price}원` : undefined, cands: cands.slice(0, 5).map((x) => x.k) });
    }
    if (document.querySelector('#layer_login_select.on') || [...document.querySelectorAll('#layer_login_select')].some(has)) {
      return R('NOLOGIN', { seat: c.k, msg: '다음 → 로그인 창' });
    }
    // 바깥 페이지 안내창 — 선점 좌석 확인(selectOccupSeat) · 블랙리스트 등
    for (const p of [...alerts(document), ...alerts(pd)]) {
      const txt = T(p.querySelector('.layer-con')) || T(p);
      if (lostRe.test(txt)) {
        p.querySelector<HTMLElement>('.confirm')?.click();
        return R('LOST', { seat: c.k, msg: txt.slice(0, 60) });
      }
      if (!confirmed.has(p) && txt) { confirmed.add(p); notes.push(txt.slice(0, 60)); }
    }
    // 좌석 프레임 안내창 — 회차 안내(playTimesDivPopupMsg) 확인을 눌러야 다음으로 넘어간다
    for (const p of alerts(sd())) {
      if (confirmed.has(p)) continue;
      const txt = T(p.querySelector('.layer-con')) || T(p);
      confirmed.add(p);
      if (lostRe.test(txt)) return R('LOST', { seat: c.k, msg: txt.slice(0, 60) });
      notes.push(txt.slice(0, 60));
      p.querySelector<HTMLElement>('.confirm')?.click();
    }
    // 보이지 않는 리캡차가 문제를 내면 사람이 풀어야 한다 (자리는 아직 안 잡힘).
    // 문제 창(bframe)은 평소에도 화면 밖(top:-10000px, visibility:hidden)에 깔려 있다 — 실제로 떠 있을 때만 본다.
    // 문제 없이 통과하면 결제 화면까지 10~20초 걸리기도 하니 그동안은 그냥 기다린다
    const rc = [...(sd()?.querySelectorAll<HTMLIFrameElement>('iframe[src*="recaptcha"][src*="bframe"]') ?? [])]
      .some((f) => has(f) && getComputedStyle(f).visibility === 'visible' && f.getBoundingClientRect().bottom > 0);
    if (rc) return R('PARTIAL', { seat: c.k, msg: '리캡차 — 브라우저에서 직접 풀면 결제화면에서 선점됩니다 (안 넘어가면 다음을 한 번 더)' });
    await H.sl(100);
  }
}

// ── 좌석 화면에 대기 중인 탭: '초기화' 버튼으로 좌석표만 다시 받는다 ──
// 초기화 = 사이트의 fn_search('N') (selectSeatList.do 한 번, 첫 진입 안내창 없음). 누른 뒤 5초 동안 꺼진다.
// 옛 좌석 버튼에 표시를 남겨 두고, pickSeatInPage 가 새로 그려진 것만 읽게 한다

export async function resetSeatMapInPage(a: StepArgs): Promise<GrabResult> {
  const H = (window as unknown as MwWindow).__mw;
  const t0 = Date.now();
  const DL = t0 + a.deadlineMs;
  const R = (status: GrabStatus, extra: Partial<GrabResult> = {}): GrabResult => ({ status, ms: Date.now() - t0, ...extra });
  const shown = (id: string) => { const e = document.getElementById(id); return !!e && getComputedStyle(e).display !== 'none'; };
  const d = (document.getElementById('frameBokdMSeat') as HTMLIFrameElement | null)?.contentDocument;

  if (!location.pathname.startsWith('/booking') || !d || !shown('bokdMSeat') || shown('bokdMPayBooking')) {
    return R('ERR', { msg: `not parked ${location.pathname}` });
  }
  const first = d.querySelector('button.seat-condition[rowNm]');
  if (!first) return R('ERR', { msg: 'not parked · 좌석 없음' });
  const btn = await H.until(() => {
    const b = d.querySelector<HTMLButtonElement>('#seatMemberCntInit');
    return b && !b.disabled ? b : null;
  }, 80, 100, DL);
  if (!btn) return R('ERR', { msg: '초기화 버튼 꺼짐' });
  first.setAttribute('data-mw-old', '1');
  btn.click();
  return R('OK');
}

// ── 결제 화면(선점 완료) 상태 ──

export function payStateInPage(): 'pay' | 'seat' | 'none' {
  const shown = (id: string) => { const e = document.getElementById(id); return !!e && getComputedStyle(e).display !== 'none'; };
  const pd = (document.getElementById('framePayBooking') as HTMLIFrameElement | null)?.contentDocument;
  if (shown('bokdMPayBooking') && pd?.querySelector<HTMLInputElement>('#prepareYn')?.value === 'Y') return 'pay';
  if (shown('bokdMSeat')) return 'seat';
  return 'none';
}

// ── 좌석 놓기: 결제 화면의 '이전' (initOccupSeat.do 로 선점 취소 → 좌석 화면으로) ──

export function releaseInPage(): boolean {
  const pd = (document.getElementById('framePayBooking') as HTMLIFrameElement | null)?.contentDocument;
  const bk = pd?.querySelector<HTMLElement>('#btn_booking_back');
  if (!bk) return false;
  bk.click();
  return true;
}
