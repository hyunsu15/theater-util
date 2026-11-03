import path from 'node:path';

export interface Target {
  ymd: string; // 20261016
  tgt: string; // 18:00
  key: string; // 20261016_1800
  at: Date; // 상영 시작 시각 (KST)
  label: string; // 10/16(금) 18:00
}

const env = process.env;
const str = (k: string, d = ''): string => (env[k] ?? '').trim() || d;
const num = (k: string, d: number): number => {
  const raw = str(k);
  const v = Number(raw);
  return raw !== '' && Number.isFinite(v) ? v : d;
};
const bool = (k: string, d: boolean): boolean => {
  const v = str(k).toLowerCase();
  return v ? ['1', 'true', 'yes', 'y', 'on'].includes(v) : d;
};
const rowIndex = (letter: string): number => letter.toUpperCase().charCodeAt(0) - 65; // A=0

// "20261016 18:00" / "2026-10-16 18:00" → Target
function parseTarget(raw: string): Target {
  const m = raw.trim().match(/^(\d{4})-?(\d{2})-?(\d{2})\s+(\d{1,2}):(\d{2})$/);
  if (!m) throw new Error(`CGV_TARGETS 형식 오류: "${raw}" (예: 20261016 18:00)`);
  const [, y, mo, d, hh, mm] = m;
  const tgt = `${hh.padStart(2, '0')}:${mm}`;
  // 25:00 같은 심야 표기도 그 날 00:00(KST)에 더해서 계산
  const dayStart = Date.parse(`${y}-${mo}-${d}T00:00:00+09:00`);
  const at = new Date(dayStart + (Number(hh) * 60 + Number(mm)) * 60_000);
  const ymd = `${y}${mo}${d}`;
  const dow = '일월화수목금토'[new Date(dayStart + 9 * 3600_000).getUTCDay()]; // KST 기준 요일
  return { ymd, tgt, key: `${ymd}_${tgt.replace(':', '')}`, at, label: `${mo}/${d}(${dow}) ${tgt}` };
}

const targetsRaw = str('CGV_TARGETS');
if (!targetsRaw) throw new Error('CGV_TARGETS 가 비어 있습니다. .env 를 확인하세요.');

const rowMin = rowIndex(str('CGV_ZONE_ROW_MIN', 'E'));
const rowMax = rowIndex(str('CGV_ZONE_ROW_MAX', 'L'));
const colMin = num('CGV_ZONE_COL_MIN', 16);
const colMax = num('CGV_ZONE_COL_MAX', 29);
const centerRowRaw = str('CGV_CENTER_ROW');

export const config = {
  siteNo: str('CGV_SITE_NO', '0013'),
  // 극장 이름 — 예매 주소에 siteNm 으로 같이 넘겨야 그 극장이 선택된다 (번호만으로는 안 됨)
  siteName: str('CGV_SITE_NAME', '용산아이파크몰'),
  movie: str('CGV_MOVIE', '오디세이'),
  screen: str('CGV_SCREEN', 'IMAX'),
  targets: targetsRaw.split(',').filter((s) => s.trim()).map(parseTarget),

  // 명당 범위와 중심. 중심은 비워 두면 범위의 한가운데 (E~L → H/I 사이, 16~29 → 22.5)
  rowMin,
  rowMax,
  colMin,
  colMax,
  centerRow: centerRowRaw ? (/^[A-Za-z]$/.test(centerRowRaw) ? rowIndex(centerRowRaw) : Number(centerRowRaw)) : (rowMin + rowMax) / 2,
  centerCol: num('CGV_CENTER_COL', (colMin + colMax) / 2),
  rowWeight: num('CGV_ROW_WEIGHT', 2),
  allowPreferential: bool('CGV_ALLOW_PREFERENTIAL', false),
  testSeat: str('CGV_TEST_SEAT').toUpperCase(),

  // 잔여석 수 확인 간격 — 가벼운 요청 하나라 짧게 잡아도 된다
  sweepMinMs: num('CGV_SWEEP_MIN_SEC', 9) * 1000,
  sweepMaxMs: num('CGV_SWEEP_MAX_SEC', 11) * 1000,
  // 잔여석 변화 없이 회차를 돌아가며 좌석표를 열어 보는 정기 점검 횟수 (전체, 분당)
  scanPerMin: num('CGV_SCAN_PER_MIN', 4),
  // 좌석표 요청 상한 (전체, 분당). CGV 는 좌석표를 너무 자주 열면 24시간 차단(429)한다
  maxSeatMapPerMin: num('CGV_MAX_SEATMAP_PER_MIN', 6),
  stepTimeoutMs: num('CGV_STEP_TIMEOUT_MS', 38_000),
  // 화면 진행 속도: 페이지가 열린 뒤 첫 동작까지 / 화면 단계 사이 / 결제화면으로 넘어가는 클릭 사이 (ms)
  pageSettleMs: num('CGV_PAGE_SETTLE_MS', 0),
  stepDelayMs: num('CGV_STEP_DELAY_MS', 0),
  payStepMs: num('CGV_PAY_STEP_MS', 700),

  remindMs: num('CGV_REMIND_SEC', 60) * 1000,
  // ㅇㅇ 답장 후: rewatch = 결제 탭은 두고 새 탭으로 그 회차도 다시 감시, continue = 그 회차만 빼고 계속, stop = 종료
  afterPaid: str('CGV_AFTER_PAID', 'rewatch').toLowerCase() as 'rewatch' | 'continue' | 'stop',
  // ㅇㅇ · r 로 답한 좌석을 기억해 두는 파일 (다시 안 잡음)
  skipFile: path.resolve(str('CGV_SKIP_FILE', './skipped-seats.json')),

  browserChannel: str('CGV_BROWSER_CHANNEL', 'msedge'),
  browserPath: str('CGV_BROWSER_PATH'),
  profileDir: path.resolve(str('CGV_PROFILE_DIR', './.profile')),
  headless: bool('CGV_HEADLESS', false),
  tabLabel: str('CGV_TAB_LABEL', 'cgv_bot'),

  telegramToken: str('TELEGRAM_BOT_TOKEN'),
  telegramChatId: str('TELEGRAM_CHAT_ID'),
  windowsToast: bool('CGV_WINDOWS_TOAST', true),
};

export type Config = typeof config;

export const scheduleUrl =
  `https://cgv.co.kr/cnm/movieBook/cinema?siteNo=${config.siteNo}` +
  (config.siteName ? `&siteNm=${encodeURIComponent(config.siteName)}` : '');
export const loginUrl = 'https://cgv.co.kr/mem/login';
