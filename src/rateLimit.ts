import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { config } from './config.ts';

// 좌석표 요청 분당 상한(MAX_SEATMAP_PER_MIN)을 같은 영화관 환경끼리 합쳐서 센다.
// CGV 는 좌석표를 너무 자주 열면 24시간 차단하는데, 환경 두 개가 각자 분당 6회씩 열면 합쳐서 12회가 된다.
// 그래서 최근 1분 요청 시각을 임시 폴더의 파일 하나(영화관별)에 같이 적는다. 고칠 때는 잠금 폴더로 한 프로세스씩.

const FILE = path.join(os.tmpdir(), `movie-watcher-seatmap-${config.cinema}.json`);
const LOCK = `${FILE}.lock`;
const pause = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// 파일을 못 쓰는 경우(권한 등)엔 이 프로세스 안에서만 센다
const local: number[] = [];

function locked<V>(fn: () => V): V {
  let got = false;
  for (let i = 0; i < 100 && !got; i++) {
    try {
      fs.mkdirSync(LOCK);
      got = true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') break;
      // 잠근 채 죽은 프로세스가 남긴 잠금
      try { if (Date.now() - fs.statSync(LOCK).mtimeMs > 3000) fs.rmSync(LOCK, { recursive: true, force: true }); } catch { /* 방금 풀림 */ }
      pause(10);
    }
  }
  // 1초 동안 못 잠그면 그냥 진행한다 — 드물게 한두 번 더 세는 것보다 멈추는 게 더 나쁘다
  try {
    return fn();
  } finally {
    if (got) fs.rmSync(LOCK, { recursive: true, force: true });
  }
}

const read = (): number[] => {
  try {
    const j = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    return Array.isArray(j) ? j.filter((n): n is number => typeof n === 'number') : [];
  } catch {
    return [];
  }
};

const take = (times: number[], n: number, max: number, now: number): number[] | null => {
  const recent = times.filter((t) => now - t < 60_000 && t <= now + 5000);
  if (recent.length + n > max) return null;
  for (let i = 0; i < n; i++) recent.push(now);
  return recent;
};

// 좌석표 요청 n 회 분을 예약한다 (같은 영화관 환경 전체의 최근 1분 합계가 max 를 넘지 않게)
export function takeSeatMapSlots(n: number, max: number): boolean {
  const now = Date.now();
  try {
    return locked(() => {
      const next = take(read(), n, max, now);
      if (!next) return false;
      fs.writeFileSync(FILE, JSON.stringify(next));
      return true;
    });
  } catch {
    const next = take(local, n, max, now);
    if (!next) return false;
    local.splice(0, local.length, ...next);
    return true;
  }
}
