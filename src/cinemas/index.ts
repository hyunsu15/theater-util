import type { Cinema, CinemaId } from './types.ts';

// 영화관 구현 목록. 쓰는 것 하나만 불러온다 (나머지 사이트 코드는 읽지도 않음)
const loaders: Record<CinemaId, () => Promise<Cinema>> = {
  cgv: async () => (await import('./cgv/index.ts')).cgv,
  lotte: async () => (await import('./lotte/index.ts')).lotte,
  megabox: async () => (await import('./megabox/index.ts')).megabox,
};

export const CINEMA_IDS = Object.keys(loaders) as CinemaId[];

export const isCinemaId = (id: string): id is CinemaId => (CINEMA_IDS as string[]).includes(id);

export async function loadCinema(id: string): Promise<Cinema> {
  if (!isCinemaId(id)) throw new Error(`알 수 없는 영화관: "${id}" (${CINEMA_IDS.join(' / ')} 중 하나)`);
  return loaders[id]();
}
