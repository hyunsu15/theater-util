import type { BrowserContext, Page } from 'playwright-core';
import type { Target } from '../config.ts';

// 영화관(CGV · 롯데시네마 · 메가박스)마다 하나씩 구현하는 인터페이스.
// 감시 본체(watch.ts)는 이것만 보고 움직이고, 사이트별 화면 조작은 각 구현 안에 숨긴다.

export type CinemaId = 'cgv' | 'lotte' | 'megabox';

export type GrabStatus = 'OK' | 'HELD' | 'NOZ' | 'SOLDOUT' | 'LOST' | 'PARTIAL' | 'NOTHEATER' | 'NOLOGIN' | 'ERR';

export interface GrabResult {
  status: GrabStatus;
  ms: number;
  seat?: string; // H22, 여러 자리면 H21,H22
  price?: string;
  cands?: string[];
  free?: number;
  near?: string; // 명당이 없을 때, 중심에 가장 가까운 빈자리 (참고용)
  msg?: string;
}

export interface SweepResult {
  counts: Record<string, number>; // Target.key('20261016_1800') → 잔여석
  err: number;
}

// 명당 고르는 기준 — 모든 영화관 공통. 페이지 안에서 __mw.rankSeats 가 이 기준으로 줄 세운다
export interface SeatRule {
  rowMin: number; // A=0
  rowMax: number;
  colMin: number;
  colMax: number;
  centerRow: number;
  centerCol: number;
  rowWeight: number;
  allowPreferential: boolean;
  testSeat: string; // 'A17' 또는 'A17,A18'
  people: number; // 2 이상이면 같은 열에 붙은 자리 N개를 한 묶음으로 고른다
  exclude: string[]; // 기억해 둔(ㅇㅇ · r 로 답한) 좌석 — 잡지 않는다
}

export interface Cinema {
  id: CinemaId;
  name: string; // 알림·로그에 쓰는 이름 (CGV / 롯데시네마 / 메가박스)
  homeUrl: string; // 자동 로그인 토큰을 다시 받으려고 한 번 여는 곳
  // 로그인 페이지. 비워 두면 홈 화면에 둔 채 사이트의 '로그인' 버튼으로 로그인하게 한다
  loginUrl?: string;
  // 감시 탭·회차 탭이 처음 여는 예매(스케줄) 페이지
  scheduleUrl: string;
  // 한 프로필(브라우저)에서 이 영화관 환경을 하나만 돌릴 수 있는지 — 예매 상태를 쿠키 하나에 두는 사이트(롯데시네마)
  onePerProfile?: boolean;

  isLoggedIn(ctx: BrowserContext): Promise<boolean>;
  // 이 영화관 사이트 주소인지 — '정리' 때 사이트 밖 탭(PG·카드사 창)을 결제 중으로 본다
  isOwnHost(hostname: string): boolean;
  // 결제 화면(좌석을 잡고 넘어간 곳) 주소인지
  isPaymentUrl(url: string): boolean;
  // 좌석표를 받아오는 응답인지 — 새 좌석표가 왔는지 확인하고, 429(차단)를 감지하는 데 쓴다
  isSeatMapResponse(url: string): boolean;

  // 잔여석 수 (감시 탭에서 자주 부른다 — 가벼운 요청만). days = 'YYYYMMDD' 목록
  sweep(page: Page, days: string[]): Promise<SweepResult>;
  // 처음 들어가기: 예매 페이지 → 날짜·회차 → 인원 → 좌석표 → 명당이 있으면 잡고 결제 직전(HELD)까지.
  // 좌석표는 열었는데 명당이 없으면 NOZ — 이때 탭은 좌석 화면에 그대로 둔다 (refresh 가 있으면 거기서 새로고침)
  enter(page: Page, t: Target, rule: SeatRule): Promise<GrabResult>;

  // (선택) 좌석 화면에 대기 중인 탭에서 좌석표만 새로 받아 명당 확인. 없으면 매번 enter 로 처음부터 들어간다
  refresh?: {
    // 좌석표 요청이 몇 번 드는지 (분당 상한 계산용)
    cost: number;
    isParked(page: Page): boolean;
    // seatLoads() = 이 탭이 지금까지 받은 좌석표 응답 수. 옛 좌석표를 읽지 않게 새로 올 때까지 기다리는 데 쓴다
    run(page: Page, t: Target, rule: SeatRule, seatLoads: () => number): Promise<GrabResult>;
  };

  // HELD 이후 결제 화면까지 넘어간다. 도착하면 true
  goToPayment(page: Page): Promise<boolean>;
  // 결제 화면(선점됨)이 떠 있는지 — 있으면 '확인 필요' 로 멈춘 뒤에도 지켜보다가,
  // 사람이 리캡차 등을 풀고 넘어가면 '확보' 로 바꿔 알린다
  isAtPayment?(page: Page): Promise<boolean>;
  // 잡은 좌석을 놓아준다 (r 답장)
  releaseSeat(page: Page): Promise<void>;
}
