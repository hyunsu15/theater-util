import fs from 'node:fs';
import path from 'node:path';
import { parseEnv } from 'node:util';
import { CINEMA_IDS, isCinemaId } from './cinemas/index.ts';

// 진입점: 환경 파일을 골라 읽은 뒤 감시를 시작한다.
//   npm start cgv-yongsan          → cgv-yongsan.env  (CGV)
//   npm start lotte-worldtower     → lotte-worldtower.env  (롯데시네마)
//   npm start megabox-coex         → megabox-coex.env  (메가박스)
// 파일 이름 앞부분(cgv / lotte / megabox)이 영화관이다. 환경 파일이 하나뿐이면 이름을 안 써도 된다.

const ENV_RE = /^([a-z]+)-[^.\\/]+\.env$/i;
const envFiles = () => fs.readdirSync('.').filter((f) => ENV_RE.test(f)).sort();

function pickEnvFile(): string {
  const name = process.argv.slice(2).find((a) => !a.startsWith('--'));
  if (name) {
    const file = [name, `${name}.env`].find((f) => fs.existsSync(f) && fs.statSync(f).isFile());
    if (!file) throw new Error(`환경 파일 "${name}" 이 없습니다. 있는 파일: ${envFiles().join(', ') || '(없음)'}`);
    return file;
  }
  const files = envFiles();
  if (files.length === 1) return files[0];
  if (!files.length) {
    throw new Error('환경 파일이 없습니다. example.env 를 복사해 cgv-<이름>.env 처럼 만드세요 (README 참고).');
  }
  throw new Error(`환경 파일이 여러 개입니다. 하나를 골라 주세요: ${files.map((f) => `npm start ${f.replace(/\.env$/, '')}`).join(' | ')}`);
}

try {
  const file = pickEnvFile();
  const base = path.basename(file);
  const fromFile = parseEnv(fs.readFileSync(file, 'utf8')).CINEMA?.trim().toLowerCase();
  const cinema = fromFile || ENV_RE.exec(base)?.[1].toLowerCase() || '';
  if (!isCinemaId(cinema)) {
    throw new Error(`${base}: 어느 영화관인지 모르겠습니다. 파일 이름을 ${CINEMA_IDS.map((c) => `${c}-이름.env`).join(' / ')} 로 하거나 CINEMA= 를 적어 주세요.`);
  }
  process.loadEnvFile(file);
  process.env.CINEMA = cinema;
  process.env.ENV_FILE = base;
} catch (e) {
  console.error((e as Error).message);
  process.exit(1);
}

// 설정(config.ts)이 환경변수를 읽어야 하므로 파일을 읽은 뒤에 불러온다
await import('./watch.ts');
