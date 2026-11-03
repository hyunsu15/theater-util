// 이 파일의 함수들은 page.evaluate() / addInitScript() 로 CGV 페이지 안에서 실행된다.
// 함수 소스가 그대로 브라우저로 넘어가므로 바깥 스코프(import 등)를 참조하면 안 된다.
// 공통 헬퍼는 installHelpers() 가 페이지마다 window.__cgv 에 미리 심어 둔다.

// ── 타입 ──────────────────────────────────────────────

export interface SweepArgs {
  siteNo: string;
  movie: string;
  screen: string;
  days: string[];
}

export interface SweepResult {
  counts: Record<string, number>; // '20261016_1800' → 잔여석
  err: number;
}

export interface StepArgs {
  deadlineMs: number;
  stepDelayMs: number; // 화면 단계 사이에 쉬는 시간 (사람이 눈으로 따라갈 수 있게)
}

export interface ShowtimeArgs extends StepArgs {
  siteNo: string;
  siteName: string; // 예매 화면에서 골라야 할 극장 이름 (예: 여의도)
  movie: string;
  screen: string;
  ymd: string;
  tgt: string;
}

export interface SwitchArgs extends StepArgs {
  tgt: string;
  toOther: boolean; // true = 대상이 아닌 아무 회차로, false = 대상 회차로
}

export interface PickArgs extends StepArgs {
  rowMin: number; // A=0
  rowMax: number;
  colMin: number;
  colMax: number;
  centerRow: number;
  centerCol: number;
  rowWeight: number;
  allowPreferential: boolean;
  testSeat: string;
  exclude: string[]; // 기억해 둔(ㅇㅇ · r 로 답한) 좌석 — 잡지 않는다
}

export type GrabStatus = 'OK' | 'HELD' | 'NOZ' | 'SOLDOUT' | 'LOST' | 'PARTIAL' | 'NOTHEATER' | 'NOLOGIN' | 'ERR';

export interface GrabResult {
  status: GrabStatus;
  ms: number;
  seat?: string;
  price?: string;
  cands?: string[];
  free?: number;
  near?: string; // 명당이 없을 때, 중심에 가장 가까운 빈자리 (참고용)
  msg?: string;
}

interface CgvHelpers {
  sl: (ms: number) => Promise<void>;
  T: (e: Element | null | undefined) => string;
  vis: (e: Element) => boolean;
  fire: (e: Element) => void;
  buttons: () => HTMLButtonElement[];
  until: <V>(fn: () => V | null | undefined | false, n: number, ms: number, deadline: number) => Promise<V | null>;
}

// ── 헬퍼 (모든 페이지에 미리 설치) ─────────────────────

export function installHelpers(): void {
  const w = window as unknown as { __cgv?: CgvHelpers };
  if (w.__cgv) return;
  const sl = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
  w.__cgv = {
    sl,
    T: (e) => ((e && e.textContent) || '').replace(/\s+/g, ''),
    vis: (e) => {
      const r = e.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && r.top < innerHeight && r.bottom > 0;
    },
    // 일부 버튼은 .click() 이 안 먹어서 포인터 이벤트 순서를 그대로 흉내 낸다.
    // dispatchEvent 는 위에 덮인 레이어와 상관없이 그 요소로 바로 간다
    fire: (el) => {
      const r = el.getBoundingClientRect();
      const o = { bubbles: true, cancelable: true, view: window, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 };
      for (const tp of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
        el.dispatchEvent(tp.startsWith('pointer') ? new PointerEvent(tp, o) : new MouseEvent(tp, o));
      }
    },
    buttons: () => [...document.querySelectorAll<HTMLButtonElement>('button')],
    until: async (fn, n, ms, deadline) => {
      for (let i = 0; i < n; i++) {
        if (Date.now() > deadline) return null;
        let v = null;
        try { v = fn(); } catch { /* 아직 렌더 전 */ }
        if (v) return v as any;
        await sl(ms);
      }
      return null;
    },
  };
}

// ── 잔여석 수 ──────────────────────────────────────────

export async function sweepInPage({ siteNo, movie, screen, days }: SweepArgs): Promise<SweepResult> {
  const counts: Record<string, number> = {};
  let err = 0;
  for (const ymd of days) {
    try {
      const res = await fetch(
        `/api/v1/booking/searchMovScnInfo?coCd=A420&siteNo=${siteNo}&scnYmd=${ymd}&rtctlScopCd=08`,
        { credentials: 'include' },
      );
      if (res.status !== 200) { err++; continue; }
      const j = await res.json();
      for (const r of j.data || []) {
        if (!JSON.stringify(r).includes(movie)) continue;
        if (!String(r.scnsNm || '').toUpperCase().includes(screen.toUpperCase())) continue;
        counts[`${ymd}_${r.scnsrtTm}`] = Number(r.frSeatCnt);
      }
    } catch {
      err++;
    }
  }
  return { counts, err };
}

// ── 1) 스케줄 페이지 → 회차 선택 → 인원 페이지 (처음 들어갈 때) ─────

export async function gotoShowtimeInPage(a: ShowtimeArgs): Promise<GrabResult> {
  const H = (window as unknown as { __cgv: CgvHelpers }).__cgv;
  const { T, fire, until } = H;
  const t0 = Date.now();
  const DL = t0 + a.deadlineMs;
  const R = (status: GrabStatus, extra: Partial<GrabResult> = {}): GrabResult => ({ status, ms: Date.now() - t0, ...extra });
  const pause = () => (a.stepDelayMs > 0 ? H.sl(a.stepDelayMs) : Promise.resolve());
  const noTheater = () => document.body.textContent?.includes('선택 된 극장이 없습니다');

  // 로그인이 서버에서 만료되면 예매 페이지가 로그인 페이지로 튕긴다
  if (location.pathname.includes('/mem/login')) return R('NOLOGIN');
  if (!location.pathname.includes('movieBook')) return R('ERR', { msg: `wrongpage ${location.pathname}` });

  // 극장 선택 — 주소의 siteNo 만으로는 안 바뀌고, 서버에 기억된 극장(예: 용산)이 그대로 뜬다.
  // 위쪽 극장 탭이 이미 그 극장이면 넘어가고, 아니면 사람처럼 극장 검색창에서 골라 준다
  if (a.siteName) {
    const tabs = () => [...document.querySelectorAll<HTMLButtonElement>('button[class*=roundtab_tabTitle]')];
    const isActive = () => tabs().some((b) => /tabTitleActive/.test(b.className) && T(b) === a.siteName);
    if (!(await until(() => tabs().length > 0 || noTheater(), 40, 100, DL))) return R('ERR', { msg: '극장 탭 없음' });
    // 새로고침하면 다시 원래 극장으로 돌아가므로 들어갈 때마다 고른다. 자주가는 CGV 탭에 있으면 그게 제일 빠르다
    const chip = tabs().find((b) => T(b) === a.siteName);
    if (!isActive() && chip) {
      chip.click();
      await until(isActive, 30, 100, DL);
    }
    if (!isActive()) {
      // 극장 검색창 열기 — '+' 버튼 또는 '자주가는 CGV 목록 수정'
      const opener = H.buttons().find((b) => /^\+$|추가/.test(T(b) + (b.getAttribute('aria-label') ?? '')) && H.vis(b))
        ?? H.buttons().find((b) => T(b) === '자주가는CGV목록수정');
      if (!opener) return R('ERR', { msg: '극장 검색 버튼 없음' });
      opener.click();
      const input = await until(
        () => [...document.querySelectorAll<HTMLInputElement>('.cgv-modal.active input[placeholder*=극장명]')][0],
        30, 100, DL,
      );
      if (!input) return R('ERR', { msg: '극장 검색창 안 열림' });
      // React 가 값을 알아채도록 네이티브 setter 로 넣고 input 이벤트를 쏜다
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, a.siteName);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await H.sl(150);
      input.closest('.cgv-modal')?.querySelector<HTMLButtonElement>('button.btn-sch')?.click();
      // 검색 결과는 지역 목록 아래에 그려져 화면 밖일 수 있다 — 크기만 있으면 누를 수 있다
      const pick = await until(() => {
        const bs = [...document.querySelectorAll<HTMLButtonElement>('.cgv-modal.active button')]
          .filter((b) => T(b) === a.siteName && b.getBoundingClientRect().width > 0);
        return bs[bs.length - 1];
      }, 30, 100, DL);
      if (!pick) return R('ERR', { msg: `극장 검색 결과에 ${a.siteName} 없음` });
      pick.click();
      // 확인 버튼이 뜨는 경우(극장 선택 창이 아직 열려 있을 때)만 누른다
      await H.sl(300);
      const ok = [...document.querySelectorAll<HTMLButtonElement>('.cgv-modal.active button')].find((b) => T(b) === '확인' && H.vis(b));
      if (ok) ok.click();
      if (!(await until(isActive, 40, 100, DL))) return R('ERR', { msg: `극장 ${a.siteName} 선택 실패` });
      await pause();
    }
  }

  // 이 날짜의 회차 목록 — 아코디언이 직전 날짜 것을 잠시 보여주는 함정을 걸러내는 데 쓴다
  let exp = '';
  try {
    const res = await fetch(
      `/api/v1/booking/searchMovScnInfo?coCd=A420&siteNo=${a.siteNo}&scnYmd=${a.ymd}&rtctlScopCd=08`,
      { credentials: 'include' },
    );
    if (res.status !== 200) return R('ERR', { msg: `schedule HTTP ${res.status}` });
    const j = await res.json();
    exp = (j.data || [])
      .filter((r: any) => JSON.stringify(r).includes(a.movie) && String(r.scnsNm || '').toUpperCase().includes(a.screen.toUpperCase()))
      .map((r: any) => r.scnsrtTm)
      .sort()
      .join(',');
  } catch (e) {
    return R('ERR', { msg: `schedule ${(e as Error).message}` });
  }
  if (!exp) return R('ERR', { msg: `회차 없음 ${a.ymd}` });

  // 날짜 버튼 — 라벨이 '금16' / '오늘16' 처럼 바뀌므로 끝 두 자리로 매칭 (첫 번째가 가까운 날짜)
  const dn = a.ymd.slice(6);
  const dayBtn = await until(
    () => [...document.querySelectorAll<HTMLButtonElement>('button[class*=dayScroll_scrollItem]')].find((b) => T(b).slice(-2) === dn),
    40, 100, DL,
  );
  if (!dayBtn) return noTheater() ? R('NOTHEATER') : R('ERR', { msg: 'no day button' });
  if (!/itemActive/.test(dayBtn.className)) dayBtn.click();
  if (!(await until(() => /itemActive/.test(dayBtn.className), 20, 100, DL))) fire(dayBtn);
  if (!(await until(() => /itemActive/.test(dayBtn.className), 30, 100, DL))) return R('ERR', { msg: 'day not active' });
  await pause();

  // 영화·상영관 블록 — 회차 구성이 API 와 똑같을 때만 인정
  // T() 는 띄어쓰기를 지우므로 영화 제목도 똑같이 지우고 비교한다 ('진격의 거인' → '진격의거인')
  const mv = a.movie.replace(/\s+/g, '');
  const findWrap = (): HTMLButtonElement[] | null => {
    for (const ac of document.querySelectorAll('[class*=accordion_container]')) {
      if (!T(ac).includes(mv)) continue;
      for (const w of ac.querySelectorAll('[class*=screenInfo_contentWrap]')) {
        if (!T(w).toUpperCase().includes(a.screen.toUpperCase())) continue;
        const bs = [...w.querySelectorAll<HTMLButtonElement>('button[class*=screenInfo_timeLink]')];
        const sig = bs.map((b) => T(b).slice(0, 5).replace(':', '')).sort().join(',');
        if (sig === exp) return bs;
      }
    }
    return null;
  };
  if (!(await until(findWrap, 60, 100, DL))) {
    if (noTheater()) return R('NOTHEATER');
    // 무엇을 봤는지 같이 남긴다 — 영화 블록 / 상영관 블록 / 그 안의 회차 구성 vs API 회차 구성
    const seen = [...document.querySelectorAll('[class*=accordion_container]')]
      .filter((ac) => T(ac).includes(mv))
      .map((ac) => `${T(ac).slice(0, 15)}{${[...ac.querySelectorAll('[class*=screenInfo_contentWrap]')]
        .map((w) => `${T(w).slice(0, 10)}:${[...w.querySelectorAll('button[class*=screenInfo_timeLink]')].map((b) => T(b).slice(0, 5).replace(':', '')).sort().join(',')}`)
        .join(' / ')}}`);
    const acs = document.querySelectorAll('[class*=accordion_container]').length;
    return R('ERR', { msg: `no screen block · API ${exp} · 영화블록 ${acs}개 중 ${seen.length}개 일치 ${seen.join(' ; ')}` });
  }

  // 회차 버튼 — 막 로드된 페이지는 잠깐 전부 매진처럼 보이므로 한 번에 판단하지 않는다
  const enabled = (b: Element) => b.getAttribute('aria-disabled') !== 'true';
  const timeBtn = await until(() => {
    const b = findWrap()?.find((x) => T(x).startsWith(a.tgt));
    return b && enabled(b) ? b : null;
  }, 30, 100, DL);

  // 대상 회차가 매진이면 같은 날 열려 있는 다른 회차로 들어간 뒤, 위쪽 회차 전환 탭으로 바꾼다
  const door = timeBtn ?? findWrap()?.find((x) => !T(x).startsWith(a.tgt) && enabled(x));
  if (!door) return R('SOLDOUT', { msg: '들어갈 회차 없음' });
  await pause();
  fire(door);
  if (!(await until(() => location.pathname.includes('selectVisitorCnt'), 60, 100, DL))) {
    return R('ERR', { msg: `route ${location.pathname}` });
  }
  await pause();
  if (timeBtn) return R('OK');

  const via = T(door).slice(0, 5);
  const tabs = () => [...document.querySelectorAll<HTMLButtonElement>('button[class*=cinemaSchedule_scrollItemBtn]')];
  const tab = await until(() => tabs().find((b) => T(b).startsWith(a.tgt)), 30, 100, DL);
  if (!tab) return R('SOLDOUT', { msg: `${via} 로 들어갔지만 전환 목록에 ${a.tgt} 없음` });
  fire(tab);
  const active = await until(() => tabs().find((b) => /active/i.test(b.className) && T(b).startsWith(a.tgt)), 40, 100, DL);
  if (!active) return R('ERR', { msg: `${via} → ${a.tgt} 전환 실패` });
  await pause();
  return R('OK', { msg: `${via} 경유` });
}

// ── 1') 이미 들어와 있는 탭: 위쪽 회차 탭으로 다른 회차 ↔ 대상 회차 전환 ──
// 열린 좌석표는 그려진 순간의 사진이라 다시 열어도 안 바뀐다. 회차를 바꿨다 돌아와야 새로 받아온다

export async function switchShowtimeInPage(a: SwitchArgs): Promise<GrabResult> {
  const H = (window as unknown as { __cgv: CgvHelpers }).__cgv;
  const { T, fire, until } = H;
  const t0 = Date.now();
  const DL = t0 + a.deadlineMs;
  const R = (status: GrabStatus, extra: Partial<GrabResult> = {}): GrabResult => ({ status, ms: Date.now() - t0, ...extra });

  if (!location.pathname.includes('selectVisitorCnt')) return R('ERR', { msg: `not parked ${location.pathname}` });
  const tabs = () => [...document.querySelectorAll<HTMLButtonElement>('button[class*=cinemaSchedule_scrollItemBtn]')];
  const isTarget = (b: Element) => T(b).startsWith(a.tgt);
  const btn = await until(() => tabs().find((b) => (a.toOther ? !isTarget(b) : isTarget(b))), 20, 100, DL);
  if (!btn) return R('ERR', { msg: a.toOther ? '다른 회차 없음' : '대상 회차 없음' });
  const label = T(btn).slice(0, 5);
  fire(btn);
  const active = await until(() => tabs().find((b) => /active/i.test(b.className) && T(b).startsWith(label)), 40, 100, DL);
  if (!active) return R('ERR', { msg: `회차 전환 실패 ${label}` });
  return R('OK', { msg: label });
}

// ── 2) 인원 (일반 1) → 좌석 선택 화면 열기 → 그 안에서 인원 다시 적용 ──

export async function openPickerInPage(a: StepArgs): Promise<GrabResult> {
  const H = (window as unknown as { __cgv: CgvHelpers }).__cgv;
  const { T, fire, until, vis, buttons } = H;
  const t0 = Date.now();
  const DL = t0 + a.deadlineMs;
  const R = (status: GrabStatus, extra: Partial<GrabResult> = {}): GrabResult => ({ status, ms: Date.now() - t0, ...extra });
  const pause = () => (a.stepDelayMs > 0 ? H.sl(a.stepDelayMs) : Promise.resolve());

  if (location.pathname.includes('/mem/login')) return R('NOLOGIN');
  const one = await until(() => {
    const w = [...document.querySelectorAll('[class*=numberChoice_NumberWrap]')].find((x) => T(x).startsWith('일반'));
    return w ? [...w.querySelectorAll('button')].find((b) => T(b) === '1') : null;
  }, 30, 100, DL);
  if (one && one.getAttribute('aria-pressed') !== 'true') fire(one);
  await H.sl(150);
  const sel = await until(() => buttons().find((b) => T(b) === '선택' && !b.disabled), 40, 100, DL);
  if (!sel) return R('ERR', { msg: 'no 선택 button' });
  await pause();
  fire(sel);

  // 바깥에서 고른 인원이 좌석 화면으로 넘어오지 않는다.
  // '인원선택(1)' 은 값이 바뀌어야만 반영되므로 1 → 해제 → 1 순서로 누른다
  const lab = () => buttons().find((b) => T(b) === '인원변경' && vis(b));
  const ch = await until(lab, 40, 100, DL);
  if (!ch) return R('ERR', { msg: 'no 인원변경' });
  if (!T(ch.parentElement).includes('일반1')) {
    ch.click();
    const ap = await until(() => buttons().find((b) => /^인원선택\(\d\)$/.test(T(b)) && vis(b)), 30, 100, DL);
    if (!ap) return R('ERR', { msg: 'no 인원선택' });
    let sheet: Element | null = ap.parentElement;
    while (sheet && ![...sheet.querySelectorAll('button')].some((b) => T(b) === '1')) sheet = sheet.parentElement;
    const o1 = () => [...(sheet?.querySelectorAll<HTMLButtonElement>('button') ?? [])].find((b) => T(b) === '1' && vis(b));
    if (T(ap) === '인원선택(1)') { o1()?.click(); await until(() => T(ap) === '인원선택(0)', 20, 50, DL); }
    if (T(ap) !== '인원선택(1)') { o1()?.click(); await until(() => T(ap) === '인원선택(1)', 20, 50, DL); }
    ap.click();
    if (!(await until(() => { const c = lab(); return c && T(c.parentElement).includes('일반1'); }, 30, 100, DL))) {
      return R('ERR', { msg: '인원 적용 실패' });
    }
  }
  await pause();
  return R('OK');
}

// ── 3) 좌석표 읽기 → 명당이 있으면 클릭 → 선택완료 → 'N원 결제하기' 확인 ──

export async function pickSeatInPage(a: PickArgs): Promise<GrabResult> {
  const H = (window as unknown as { __cgv: CgvHelpers }).__cgv;
  const { T, until, vis, buttons } = H;
  const t0 = Date.now();
  const DL = t0 + a.deadlineMs;
  const R = (status: GrabStatus, extra: Partial<GrabResult> = {}): GrabResult => ({ status, ms: Date.now() - t0, ...extra });

  // 다 그려질 때까지(좌석 수가 연속 두 번 같을 때까지) 기다린 뒤,
  // 같은 번호의 작은 복제본이 있어 가장 큰 버튼만 사용
  let lastLen = -1;
  const grid = await until(() => {
    const g = [...document.querySelectorAll<HTMLButtonElement>('button[class*=seatMap_seatNumber]')];
    const stable = g.length >= 100 && g.length === lastLen;
    lastLen = g.length;
    return stable ? g : null;
  }, 40, 100, DL);
  if (!grid) return R('ERR', { msg: 'no seat grid' });
  const byLabel: Record<string, { b: HTMLButtonElement; w: number }> = {};
  for (const b of grid) {
    const w = b.getBoundingClientRect().width;
    const k = T(b);
    if (!byLabel[k] || w > byLabel[k].w) byLabel[k] = { b, w };
  }
  const free = Object.values(byLabel).map((o) => o.b).filter((b) => !/seatDisabled/.test(b.className));

  // 명당 점수: 중심(열 알파벳 중앙, 번호 중앙)에서의 거리. 작을수록 좋다
  const cand: { b: HTMLButtonElement; k: string; s: number }[] = [];
  for (const b of free) {
    const k = T(b);
    const m = /^([A-Z])(\d+)$/.exec(k);
    if (!m || a.exclude.includes(k)) continue;
    if (a.testSeat) {
      if (k === a.testSeat) cand.push({ b, k, s: 0 });
      continue;
    }
    if (/seatPreferential/.test(b.className) && !a.allowPreferential) continue;
    const row = m[1].charCodeAt(0) - 65;
    const col = Number(m[2]);
    if (row < a.rowMin || row > a.rowMax || col < a.colMin || col > a.colMax) continue;
    cand.push({ b, k, s: Math.hypot((row - a.centerRow) * a.rowWeight, col - a.centerCol) });
  }
  cand.sort((x, y) => x.s - y.s);
  if (!cand.length) {
    // 참고용: 범위 밖이라도 중심에 가장 가까운 빈자리 (우선석 제외)
    let near = '';
    let best = Infinity;
    for (const b of free) {
      const m = /^([A-Z])(\d+)$/.exec(T(b));
      if (!m || /seatPreferential/.test(b.className) || a.exclude.includes(m[0])) continue;
      const s = Math.hypot((m[1].charCodeAt(0) - 65 - a.centerRow) * a.rowWeight, Number(m[2]) - a.centerCol);
      if (s < best) { best = s; near = m[0]; }
    }
    return R('NOZ', { free: free.length, near });
  }

  // 좌석 클릭 → (장애인석이면 확인) → 선택완료 — 이 구간은 남이 채 가지 않게 쉬지 않는다
  const c = cand[0];
  c.b.click();
  const ok = await until(() => [...document.querySelectorAll<HTMLElement>('button,a,[role=button]')].find((b) => T(b) === '확인' && vis(b)), 4, 80, DL);
  ok?.click();
  const done = await until(() => buttons().find((b) => T(b) === '선택완료' && vis(b) && !b.disabled), 25, 80, DL);
  if (!done) {
    // 왜 막혔는지 남긴다 — 좌석이 선택됐는지, 선택완료 상태, 떠 있는 안내 문구(누가 먼저 잡았을 때 등)
    const sel = /seatMap_active/.test(c.b.className) ? '선택됨' : '선택 안 됨';
    const btn = buttons().find((b) => T(b) === '선택완료');
    const note = [...document.querySelectorAll('[class*=toast],[class*=Toast],[class*=alert],[role=alert],[role=dialog]')]
      .filter(vis).map((e) => T(e).slice(0, 60)).filter((x) => x && !x.includes('screen')).slice(0, 2).join(' / ');
    return R('PARTIAL', { seat: c.k, msg: `no 선택완료 · ${sel} · 버튼 ${btn ? (btn.disabled ? '꺼짐' : '숨김') : '없음'}${note ? ` · ${note}` : ''}` });
  }
  done.click();
  const pay = await until(() => buttons().find((b) => /^[1-9][\d,]*원결제하기$/.test(T(b)) && vis(b)), 40, 100, DL);
  if (!pay) {
    if (document.body.textContent?.includes('이미 다른 고객')) return R('LOST', { seat: c.k });
    return R('PARTIAL', { seat: c.k, msg: 'no 결제하기' });
  }
  return R('HELD', { seat: c.k, price: T(pay).replace('결제하기', ''), cands: cand.slice(0, 5).map((x) => x.k) });
}

// ── 4) 'N원 결제하기' → 확인 시트의 '결제하기' 를 한 단계 누른다 ──
// 누르면 페이지가 이동하므로 Node 쪽에서 /mpy/ 에 도착할 때까지 반복 호출한다.

export function payStepInPage(): 'sheet' | 'pay' | 'none' {
  const T = (e: Element) => (e.textContent || '').replace(/\s+/g, '');
  const vis = (e: Element) => {
    const r = e.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && r.top < innerHeight && r.bottom > 0;
  };
  const bs = [...document.querySelectorAll<HTMLButtonElement>('button')];
  // 같은 위치에 버튼 세 개가 겹쳐 있어서 좌표 클릭은 안 되고, 흰 글씨(c-white)가 시트의 진짜 버튼
  const sheet = bs.find((b) => T(b) === '결제하기' && /c-white/.test(b.className) && vis(b));
  if (sheet) { sheet.click(); return 'sheet'; }
  const pay = bs.find((b) => /^[1-9][\d,]*원결제하기$/.test(T(b)) && vis(b) && !b.disabled);
  if (pay) { pay.click(); return 'pay'; }
  return 'none';
}
