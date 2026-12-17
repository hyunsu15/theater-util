import type { SeatRule } from './types.ts';

// 모든 영화관 페이지에 addInitScript 로 미리 심어 두는 공통 헬퍼 (window.__mw).
// installHelpers 는 소스 그대로 브라우저로 넘어가므로 바깥 스코프(import 등)를 참조하면 안 된다.
// 각 영화관의 page.evaluate 스크립트는 (window as unknown as MwWindow).__mw 로 꺼내 쓴다.

// 고를 자리 한 묶음 (인원 1이면 한 자리)
export interface RankedSeat<S> {
  seats: S[]; // 왼쪽부터
  ks: string[]; // ['H21', 'H22']
  k: string; // 'H21,H22'
  s: number; // 묶음 가운데가 중심에서 떨어진 거리 — 작을수록 좋다
}

// 좌석 하나. x · w = 화면에서의 왼쪽 위치와 폭 — 있으면 통로를 사이에 둔 자리를 붙은 자리로 보지 않는다
export interface SeatIn<S> {
  seat: S;
  k: string; // H22
  pref?: boolean; // 장애인/우선석
  x?: number;
  w?: number;
}

export interface MwHelpers {
  sl: (ms: number) => Promise<void>;
  // 글자만 (공백 전부 제거)
  T: (e: Element | null | undefined) => string;
  vis: (e: Element) => boolean;
  // .click() 이 안 먹는 버튼용 — 포인터 이벤트 순서를 그대로 흉내 낸다
  fire: (e: Element) => void;
  buttons: () => HTMLButtonElement[];
  // fn 이 참 값을 줄 때까지 ms 간격으로 최대 n 번 (deadline 을 넘기면 null)
  until: <V>(fn: () => V | null | undefined | false, n: number, ms: number, deadline: number) => Promise<V | null>;
  // React 가 값 변화를 알아채도록 네이티브 setter 로 넣고 input 이벤트를 쏜다
  setInput: (el: HTMLInputElement, value: string) => void;
  // 빈 좌석들을 명당 순서로 줄 세운다. 인원(rule.people)이 2 이상이면 같은 열에 붙은 N자리 묶음으로.
  // 후보가 없으면 near 에 범위 밖이라도 중심에 가장 가까운 빈자리를 준다 (참고용)
  rankSeats: <S>(seats: SeatIn<S>[], rule: SeatRule) => { cands: RankedSeat<S>[]; near: string };
}

export type MwWindow = Window & { __mw: MwHelpers };

export function installHelpers(): void {
  // 영화관 사이트에만 심는다 — 같은 브라우저의 네이버·카카오 로그인 창 등에 낯선 전역 변수가 보이면
  // 자동화로 의심해 로그인을 한 번 더 시키는 일이 있다
  if (!/(^|\.)(cgv|lottecinema|megabox)\.co\.kr$/.test(location.hostname)) return;
  const w = window as unknown as { __mw?: MwHelpers };
  if (w.__mw) return;
  const sl = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
  w.__mw = {
    sl,
    T: (e) => ((e && e.textContent) || '').replace(/\s+/g, ''),
    vis: (e) => {
      const r = e.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && r.top < innerHeight && r.bottom > 0;
    },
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
    setInput: (el, value) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    },
    rankSeats: (seats, rule) => {
      // 명당 점수: 중심(열 알파벳 중앙, 번호 중앙)에서의 거리
      const score = (row: number, col: number) => Math.hypot((row - rule.centerRow) * rule.rowWeight, col - rule.centerCol);
      const n = Math.max(1, rule.people || 1);
      const tests = (rule.testSeat || '').split(',').filter(Boolean);
      type P = { seat: any; k: string; row: number; col: number; x?: number; w?: number };
      const ok: P[] = [];
      let near = '';
      let best = Infinity;
      for (const x of seats) {
        const m = /^([A-Z])(\d+)$/.exec(x.k);
        if (!m || rule.exclude.includes(x.k)) continue;
        const row = m[1].charCodeAt(0) - 65;
        const col = Number(m[2]);
        const p = { seat: x.seat, k: x.k, row, col, x: x.x, w: x.w };
        if (tests.length) {
          if (tests.includes(x.k)) ok.push(p);
          continue;
        }
        const s = score(row, col);
        if (!x.pref && s < best) { best = s; near = x.k; }
        if (x.pref && !rule.allowPreferential) continue;
        if (row < rule.rowMin || row > rule.rowMax || col < rule.colMin || col > rule.colMax) continue;
        ok.push(p);
      }
      const pack = (g: P[], s: number): RankedSeat<any> => ({ seats: g.map((p) => p.seat), ks: g.map((p) => p.k), k: g.map((p) => p.k).join(','), s });
      // 테스트 좌석: 적은 자리가 모두 비어 있을 때만 그대로
      if (tests.length) return { cands: ok.length === tests.length ? [pack(tests.map((k) => ok.find((p) => p.k === k)!), 0)] : [], near };

      const cands: RankedSeat<any>[] = [];
      if (n === 1) {
        for (const p of ok) cands.push(pack([p], score(p.row, p.col)));
      } else {
        // 같은 열에서 왼쪽부터 N자리씩 — 화면 위치가 있으면 그 사이 틈(통로·팔린 자리)이 좌석 폭 절반보다 작아야 붙은 자리,
        // 없으면 번호가 1씩 이어져야 붙은 자리로 본다
        const rows = new Map<number, P[]>();
        for (const p of ok) rows.set(p.row, [...(rows.get(p.row) ?? []), p]);
        for (const list of rows.values()) {
          const pos = list.every((p) => Number.isFinite(p.x) && Number.isFinite(p.w) && p.w! > 0);
          list.sort((a, b) => (pos ? a.x! - b.x! : a.col - b.col));
          const adj = (a: P, b: P) => (pos ? b.x! > a.x! && b.x! - (a.x! + a.w!) < a.w! * 0.5 : Math.abs(b.col - a.col) === 1);
          for (let i = 0; i + n <= list.length; i++) {
            const g = list.slice(i, i + n);
            if (!g.every((p, j) => j === 0 || adj(g[j - 1], p))) continue;
            cands.push(pack(g, score(g[0].row, g.reduce((sum, p) => sum + p.col, 0) / n)));
          }
        }
      }
      cands.sort((a, b) => a.s - b.s);
      return { cands, near };
    },
  };
}
