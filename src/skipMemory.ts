import fs from 'node:fs';
import { config, type Target } from './config.ts';

// ㅇㅇ(결제함) · r(필요 없음) 으로 답한 좌석을 상영 정보(영화관/극장/날짜/회차/상영관)와 함께 파일에 기억한다.
// 기억한 좌석은 같은 상영에서 다시 잡지 않는다. 프로그램을 껐다 켜도 남아 있고, 텔레그램 '초기화' 로 지운다.
// 환경 파일 여러 개가 같은 파일을 같이 쓸 수 있어서, 고칠 때마다 파일을 새로 읽고 '이 영화관·극장' 것만 다룬다
export interface SkipEntry {
  cinema?: string; // cgv / lotte / megabox — 없으면 예전 기록(CGV)
  site?: string; // 극장 코드 — 없으면 예전 기록(극장 상관없이 적용)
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

const mine = (e: SkipEntry) => (e.cinema ?? 'cgv') === config.cinema && (!e.site || e.site === config.siteNo);
const sameShow = (e: SkipEntry, t: Target) =>
  mine(e) && e.ymd === t.ymd && e.tgt === t.tgt && e.screen.toUpperCase() === config.screen.toUpperCase();

// 이 회차에서 잡지 말아야 할 좌석들
export const skippedSeats = (t: Target): string[] => (entries = load()).filter((e) => sameShow(e, t)).map((e) => e.seat);

// seats = 'H22' 또는 여러 자리 'H21,H22' — 한 자리씩 따로 기억한다
export function rememberSkip(t: Target, seats: string, reason: SkipEntry['reason']): void {
  entries = load();
  let added = false;
  for (const seat of seats.split(',').map((s) => s.trim()).filter(Boolean)) {
    if (entries.some((e) => sameShow(e, t) && e.seat === seat)) continue;
    entries.push({
      cinema: config.cinema, site: config.siteNo, ymd: t.ymd, tgt: t.tgt, screen: config.screen, movie: config.movie,
      seat, reason, savedAt: new Date().toISOString(),
    });
    added = true;
  }
  if (added) save();
}

export function clearSkips(): number {
  entries = load();
  const n = entries.filter(mine).length;
  entries = entries.filter((e) => !mine(e));
  save();
  return n;
}

export const skipCount = () => entries.filter(mine).length;

// '기억' 명령 답장용: 10/16 18:00 IMAX — H22(ㅇㅇ), H23(r)
export function describeSkips(): string {
  entries = load();
  const list = entries.filter(mine);
  if (!list.length) return '기억한 좌석이 없습니다.';
  const groups = new Map<string, string[]>();
  for (const e of list) {
    const k = `${e.ymd.slice(4, 6)}/${e.ymd.slice(6)} ${e.tgt} ${e.screen}`;
    groups.set(k, [...(groups.get(k) ?? []), `${e.seat}(${e.reason})`]);
  }
  return [`기억한 좌석 ${list.length}개 (다시 안 잡음):`, ...[...groups].map(([k, seats]) => `${k} — ${seats.join(', ')}`)].join('\n');
}
