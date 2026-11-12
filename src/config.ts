import path from 'node:path';
import type { CinemaId } from './cinemas/types.ts';

// 설정은 환경 파일(cgv-yongsan.env 같은)에서 온다. main.ts 가 파일을 골라 읽은 뒤 이 모듈을 불러온다.

export interface Target {
  ymd: string; // 20261016
  tgt: string; // 18:00
  key: string; // 20261016_1800
  at: Date; // 상영 시작 시각 (KST)
  label: string; // 10/16(금) 18:00
}

const env = process.env;
// 예전 이름(CGV_ 접두사)도 그대로 읽는다 — 옛 환경 파일을 고치지 않아도 돌아가게
const str = (k: string, d = ''): string => (env[k] ?? env[`CGV_${k}`] ?? '').trim() || d;
const num = (k: string, d: number): number => {
  const raw = str(k);
  const v = Number(raw);
  return raw !== '' && Number.isFinite(v) ? v : d;
};
const bool = (k: string, d: boolean): boolean => {
  const v = str(k).toLowerCase();
  return v ? ['1', 'true', 'yes', 'y', 'on'].includes(v) : d;
};
const required = (k: string): string => {
  const v = str(k);
  if (!v) throw new Error(`${k} 가 비어 있습니다. 환경 파일(${env.ENV_FILE ?? '?'})을 확인하세요.`);
  return v;
};
const rowIndex = (letter: string): number => letter.toUpperCase().charCodeAt(0) - 65; // A=0

// 시간대 — 회차 시각을 모를 때(예매 열리기 전 등). 이 날짜·시간대에 맞는 회차가 보이면 그때 감시 대상(Target)이 된다
export interface TargetRange {
  ymd: string; // 20261016
  from: number; // 시작 시각 범위 (그 날 00:00 부터 분). 심야 25:00 = 1500
  to: number;
  label: string; // 10/16(금) 18:00~23:00 / 10/16(금) 전체
  end: Date; // 이 시각이 지나면 더 볼 회차가 없다
}

const EXACT_RE = /^(\d{4})-?(\d{2})-?(\d{2})\s+(\d{1,2}):(\d{2})$/;
const RANGE_RE = /^(\d{4})-?(\d{2})-?(\d{2})(?:\s+(?:\*|(\d{1,2}):(\d{2})\s*[-~]\s*(\d{1,2}):(\d{2})))?$/;
const dayStartOf = (y: string, mo: string, d: string) => Date.parse(`${y}-${mo}-${d}T00:00:00+09:00`);
const dowOf = (dayStart: number) => '일월화수목금토'[new Date(dayStart + 9 * 3600_000).getUTCDay()]; // KST 기준 요일
const hhmm = (min: number) => `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;

// "20261016 18:00" / "2026-10-16 18:00" → Target
export function parseTarget(raw: string): Target {
  const m = raw.trim().match(EXACT_RE);
  if (!m) throw new Error(`TARGETS 형식 오류: "${raw}" (예: 20261016 18:00)`);
  const [, y, mo, d, hh, mm] = m;
  const tgt = `${hh.padStart(2, '0')}:${mm}`;
  // 25:00 같은 심야 표기도 그 날 00:00(KST)에 더해서 계산
  const dayStart = dayStartOf(y, mo, d);
  const at = new Date(dayStart + (Number(hh) * 60 + Number(mm)) * 60_000);
  const ymd = `${y}${mo}${d}`;
  return { ymd, tgt, key: `${ymd}_${tgt.replace(':', '')}`, at, label: `${mo}/${d}(${dowOf(dayStart)}) ${tgt}` };
}

// "20261016" / "20261016 *" (그 날 전체, 심야 포함) / "20261016 18:00-23:00" → TargetRange
function parseRange(raw: string): TargetRange | null {
  const m = raw.trim().match(RANGE_RE);
  if (!m) return null;
  const [, y, mo, d, h1, m1, h2, m2] = m;
  const all = h1 === undefined;
  const from = all ? 0 : Number(h1) * 60 + Number(m1);
  const to = all ? 30 * 60 : Number(h2) * 60 + Number(m2);
  if (to < from) throw new Error(`TARGETS 시간대 오류: "${raw}" — 끝이 시작보다 빠릅니다 (심야는 26:00 처럼)`);
  const dayStart = dayStartOf(y, mo, d);
  return {
    ymd: `${y}${mo}${d}`, from, to,
    label: `${mo}/${d}(${dowOf(dayStart)}) ${all ? '전체' : `${hhmm(from)}~${hhmm(to)}`}`,
    end: new Date(dayStart + to * 60_000),
  };
}

// 잔여석 조회의 회차 키(20261016_1800, 심야 20261016_2510) → Target
export function targetFromKey(key: string): Target | null {
  const m = /^(\d{8})_(\d{1,2})(\d{2})$/.exec(key);
  return m ? parseTarget(`${m[1]} ${m[2]}:${m[3]}`) : null;
}

// 회차 키가 시간대에 드는지
export function inRange(r: TargetRange, key: string): boolean {
  const m = /^(\d{8})_(\d{1,2})(\d{2})$/.exec(key);
  if (!m || m[1] !== r.ymd) return false;
  const min = Number(m[2]) * 60 + Number(m[3]);
  return min >= r.from && min <= r.to;
}

// TARGETS: 정확한 회차(20261016 18:00)와 시간대(20261016 * / 20261016 18:00-23:00)를 섞어 쓸 수 있다
function parseTargets(raw: string): { targets: Target[]; ranges: TargetRange[] } {
  const targets: Target[] = [];
  const ranges: TargetRange[] = [];
  for (const s of raw.split(',').map((x) => x.trim()).filter(Boolean)) {
    if (EXACT_RE.test(s)) { targets.push(parseTarget(s)); continue; }
    const r = parseRange(s);
    if (!r) throw new Error(`TARGETS 형식 오류: "${s}" (예: 20261016 18:00 / 20261016 * / 20261016 18:00-23:00)`);
    ranges.push(r);
  }
  return { targets, ranges };
}

const cinema = (str('CINEMA', 'cgv').toLowerCase()) as CinemaId;
const rowMin = rowIndex(str('ZONE_ROW_MIN', 'E'));
const rowMax = rowIndex(str('ZONE_ROW_MAX', 'L'));
const colMin = num('ZONE_COL_MIN', 16);
const colMax = num('ZONE_COL_MAX', 29);
const centerRowRaw = str('CENTER_ROW');
const { targets, ranges } = parseTargets(required('TARGETS'));
// 테스트 좌석은 여러 개(A17,A18)도 된다 — 그러면 인원도 그 수만큼
const testSeat = str('TEST_SEAT').toUpperCase().replace(/\s+/g, '');
const testCount = testSeat.split(',').filter(Boolean).length;
const afterPaid = str('AFTER_PAID', 'rewatch').toLowerCase();
if (!['rewatch', 'continue', 'stop'].includes(afterPaid)) {
  throw new Error(`AFTER_PAID="${afterPaid}" — rewatch / continue / stop 중 하나여야 합니다. 환경 파일(${env.ENV_FILE ?? '?'})을 확인하세요.`);
}
const envName = (env.ENV_FILE ?? '').replace(/\.env$/i, '') || cinema;

export const config = {
  // 어느 영화관인지 — 환경 파일 이름 앞부분(cgv-, lotte-, megabox-)에서 정해지고, 파일 안 CINEMA= 로 바꿀 수 있다
  cinema,
  envFile: env.ENV_FILE ?? '',
  // 환경 이름 (cgv-yongsan) — 텔레그램 메시지 앞 [cgv-yongsan], 여러 환경이 봇 하나를 같이 쓸 때 구분에 쓴다
  envName,
  // 극장 코드 / 이름. 영화관마다 코드 모양이 다르다 (README 참고)
  siteNo: required('SITE_NO'),
  siteName: str('SITE_NAME'),
  // 영화 제목에 들어간 단어 / 상영관 이름에 들어간 단어 (비우면 상영관 상관없음)
  movie: required('MOVIE'),
  screen: str('SCREEN'),
  // 정확한 회차들, 그리고 회차 시각 대신 적은 시간대들 (맞는 회차가 보이면 그때 감시 대상이 된다)
  targets,
  ranges,
  // 인원 — 2 이상이면 같은 열에 붙어 있는 자리 N개를 한 번에 잡는다
  people: testCount || Math.min(8, Math.max(1, Math.round(num('PEOPLE', 1)))),

  // 명당 범위와 중심. 중심은 비워 두면 범위의 한가운데 (E~L → H/I 사이, 16~29 → 22.5)
  rowMin,
  rowMax,
  colMin,
  colMax,
  centerRow: centerRowRaw ? (/^[A-Za-z]$/.test(centerRowRaw) ? rowIndex(centerRowRaw) : Number(centerRowRaw)) : (rowMin + rowMax) / 2,
  centerCol: num('CENTER_COL', (colMin + colMax) / 2),
  rowWeight: num('ROW_WEIGHT', 2),
  allowPreferential: bool('ALLOW_PREFERENTIAL', false),
  testSeat,

  // 잔여석 수 확인 간격 — 가벼운 요청 하나라 짧게 잡아도 된다
  sweepMinMs: num('SWEEP_MIN_SEC', 9) * 1000,
  sweepMaxMs: num('SWEEP_MAX_SEC', 11) * 1000,
  // 잔여석 변화 없이 회차를 돌아가며 좌석표를 열어 보는 정기 점검 횟수 (전체, 분당)
  scanPerMin: num('SCAN_PER_MIN', 4),
  // 좌석표 요청 상한 (전체, 분당). CGV 는 좌석표를 너무 자주 열면 24시간 차단(429)한다
  maxSeatMapPerMin: num('MAX_SEATMAP_PER_MIN', 6),
  stepTimeoutMs: num('STEP_TIMEOUT_MS', 38_000),
  // 화면 진행 속도: 페이지가 열린 뒤 첫 동작까지 / 화면 단계 사이 / 결제화면으로 넘어가는 클릭 사이 (ms)
  pageSettleMs: num('PAGE_SETTLE_MS', 0),
  stepDelayMs: num('STEP_DELAY_MS', 0),
  payStepMs: num('PAY_STEP_MS', 700),

  remindMs: num('REMIND_SEC', 60) * 1000,
  // 결제화면까지 못 간 '확인 필요' 상태로 이만큼 응답이 없으면 좌석을 놓고 다시 감시한다
  checkTimeoutMs: num('CHECK_TIMEOUT_MIN', 10) * 60_000,
  // ㅇㅇ 답장 후: rewatch = 결제 탭은 두고 새 탭으로 그 회차도 다시 감시, continue = 그 회차만 빼고 계속, stop = 종료
  afterPaid: afterPaid as 'rewatch' | 'continue' | 'stop',
  // ㅇㅇ · r 로 답한 좌석을 기억해 두는 파일 (다시 안 잡음)
  skipFile: path.resolve(str('SKIP_FILE', './skipped-seats.json')),

  browserChannel: str('BROWSER_CHANNEL', 'msedge'),
  browserPath: str('BROWSER_PATH'),
  // 로그인 정보가 저장되는 전용 프로필. 영화관 여러 곳 로그인을 한 프로필에 같이 둬도 된다.
  // 프로필이 같은 환경들은 브라우저 하나를 같이 쓰고, 환경마다 탭 그룹으로 나뉜다
  profileDir: path.resolve(str('PROFILE_DIR', './.profile')),
  headless: bool('HEADLESS', false),
  // 탭 그룹 이름 (비우면 환경 파일 이름, 예: cgv-yongsan) — 같은 브라우저에서 환경마다 그룹이 나뉜다
  tabGroup: str('TAB_GROUP', envName),
  // 탭 제목 앞에 붙는 라벨 [cgv_bot] (비우면 안 붙임. 탭 그룹을 못 쓰는 브라우저면 비워 둬도 그룹 이름을 붙인다)
  tabLabel: str('TAB_LABEL'),
  tabColor: str('TAB_COLOR', ({ cgv: 'red', lotte: 'orange', megabox: 'purple' } as Record<string, string>)[cinema] ?? 'grey').toLowerCase(),

  telegramToken: str('TELEGRAM_BOT_TOKEN'),
  telegramChatId: str('TELEGRAM_CHAT_ID'),
  windowsToast: bool('WINDOWS_TOAST', true),
};

export type Config = typeof config;
