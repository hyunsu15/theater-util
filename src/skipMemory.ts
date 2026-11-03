import fs from 'node:fs';
import { config, type Target } from './config.ts';

// ㅇㅇ(결제함) · r(필요 없음) 으로 답한 좌석을 상영 정보(날짜/회차/상영관)와 함께 파일에 기억한다.
// 기억한 좌석은 같은 상영에서 다시 잡지 않는다. 프로그램을 껐다 켜도 남아 있고, 텔레그램 '초기화' 로 지운다
export interface SkipEntry {
  ymd: string; // 20261016
  tgt: string; // 18:00
  screen: string; // IMAX
  movie: string;
  seat: string; // H22
  reason: 'ㅇㅇ' | 'r';
  savedAt: string;
}

const load = (): SkipEntry[] => {
  try {
    const j = JSON.parse(fs.readFileSync(config.skipFile, 'utf8'));
    return Array.isArray(j) ? j : [];
  } catch {
    return []; // 아직 파일이 없음
  }
};
let entries = load();
const save = () => fs.writeFileSync(config.skipFile, JSON.stringify(entries, null, 2));

const sameShow = (e: SkipEntry, t: Target) =>
  e.ymd === t.ymd && e.tgt === t.tgt && e.screen.toUpperCase() === config.screen.toUpperCase();

// 이 회차에서 잡지 말아야 할 좌석들
export const skippedSeats = (t: Target): string[] => entries.filter((e) => sameShow(e, t)).map((e) => e.seat);

export function rememberSkip(t: Target, seat: string, reason: SkipEntry['reason']): void {
  if (entries.some((e) => sameShow(e, t) && e.seat === seat)) return;
  entries.push({ ymd: t.ymd, tgt: t.tgt, screen: config.screen, movie: config.movie, seat, reason, savedAt: new Date().toISOString() });
  save();
}

export function clearSkips(): number {
  const n = entries.length;
  entries = [];
  save();
  return n;
}

export const skipCount = () => entries.length;

// '기억' 명령 답장용: 10/16 18:00 IMAX — H22(ㅇㅇ), H23(r)
export function describeSkips(): string {
  if (!entries.length) return '기억한 좌석이 없습니다.';
  const groups = new Map<string, string[]>();
  for (const e of entries) {
    const k = `${e.ymd.slice(4, 6)}/${e.ymd.slice(6)} ${e.tgt} ${e.screen}`;
    groups.set(k, [...(groups.get(k) ?? []), `${e.seat}(${e.reason})`]);
  }
  return [`기억한 좌석 ${entries.length}개 (다시 안 잡음):`, ...[...groups].map(([k, seats]) => `${k} — ${seats.join(', ')}`)].join('\n');
}
