import type { SeatRule } from './types.ts';

// 모든 영화관 페이지에 addInitScript 로 미리 심어 두는 공통 헬퍼 (window.__mw).
// installHelpers 는 소스 그대로 브라우저로 넘어가므로 바깥 스코프(import 등)를 참조하면 안 된다.
// 각 영화관의 page.evaluate 스크립트는 (window as unknown as MwWindow).__mw 로 꺼내 쓴다.

export interface RankedSeat<S> {
  seat: S;
  k: string; // H22
  s: number; // 중심에서의 거리 — 작을수록 좋다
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
  // 빈 좌석들을 명당 순서로 줄 세운다. k = 'H22' 같은 좌석 이름, pref = 장애인/우선석.
  // 후보가 없으면 near 에 범위 밖이라도 중심에 가장 가까운 빈자리를 준다 (참고용)
  rankSeats: <S>(seats: { seat: S; k: string; pref?: boolean }[], rule: SeatRule) => { cands: RankedSeat<S>[]; near: string };
}

export type MwWindow = Window & { __mw: MwHelpers };

export function installHelpers(): void {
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
      const cands: RankedSeat<any>[] = [];
      let near = '';
      let best = Infinity;
      for (const x of seats) {
        const m = /^([A-Z])(\d+)$/.exec(x.k);
        if (!m || rule.exclude.includes(x.k)) continue;
        if (rule.testSeat) {
          if (x.k === rule.testSeat) cands.push({ seat: x.seat, k: x.k, s: 0 });
          continue;
        }
        const row = m[1].charCodeAt(0) - 65;
        const col = Number(m[2]);
        const s = score(row, col);
        if (!x.pref && s < best) { best = s; near = x.k; }
        if (x.pref && !rule.allowPreferential) continue;
        if (row < rule.rowMin || row > rule.rowMax || col < rule.colMin || col > rule.colMax) continue;
        cands.push({ seat: x.seat, k: x.k, s });
      }
      cands.sort((a, b) => a.s - b.s);
      return { cands, near };
    },
  };
}
