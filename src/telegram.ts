import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { isHoldCmd, parseCmd } from './commands.ts';
import { config } from './config.ts';

// 텔레그램 봇 — 보내기(글 · 사진 · 버튼)와 받기.
//
// 받기(getUpdates)는 봇 하나에 한 곳만 할 수 있다. 같은 봇 토큰을 쓰는 환경이 여럿 돌면 서로 409 로 끊고
// 메시지도 나눠 가져서, 'ㅇㅇ' 가 좌석을 안 잡은 환경으로 가 버린다.
// 그래서 먼저 켠 프로세스가 '허브'가 되어 받기를 맡고, 받은 것을 이 PC 안의 파이프로 다른 환경들에 그대로 나눠 준다.
// 허브가 끝나면 남은 환경 중 하나가 이어받는다.
//
// 받은 메시지가 어느 환경 몫인지 (각 환경이 스스로 정한다):
//   1) 버튼 — 버튼 안에 환경 번호가 들어 있다
//   2) 봇 메시지에 '답장' — 봇이 보내는 메시지는 모두 [환경 이름] 으로 시작한다
//   3) 'cgv-yongsan ㅇㅇ' / 'yongsan ㅇㅇ' 처럼 앞에 환경 이름
//   4) 이름 없는 ㅇㅇ · r · q (와 그 별칭, commands.ts) — 답을 기다리는 환경이 하나뿐이면 그쪽 (환경이 하나만 돌면 언제나 그쪽)
//   5) 그 밖의 명령(상태 · 정리 · 기억 · 초기화 · 화면) — 모든 환경이 각자 답한다

const ts = () => new Date().toTimeString().slice(0, 8);
const log = (msg: string) => console.log(`[${ts()}] ${msg}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export const tgEnabled = !!(config.telegramToken && config.telegramChatId);
const CHAT = String(config.telegramChatId);
const ENV = config.envName;
const ENV_ID = crypto.createHash('sha1').update(ENV).digest('hex').slice(0, 8);
const TAG = `[${ENV}]`;
const HASH = crypto.createHash('sha1').update(config.telegramToken).digest('hex').slice(0, 12);
const PIPE = process.platform === 'win32'
  ? `\\\\.\\pipe\\movie-watcher-tg-${HASH}`
  : path.join(os.tmpdir(), `movie-watcher-tg-${HASH}.sock`);


// 'fetch failed' 의 진짜 원인(ETIMEDOUT, ECONNRESET, ENOTFOUND …)은 cause 안에 있다
export const errText = (e: unknown): string => {
  const err = e as Error & { cause?: { code?: string; message?: string } };
  return [err.name === 'TimeoutError' ? 'timeout' : err.message, err.cause?.code ?? err.cause?.message].filter(Boolean).join('/');
};

// ── 보내기 ─────────────────────────────────────────────

class TgError extends Error {
  status: number;
  constructor(msg: string, status: number) {
    super(msg);
    this.status = status;
  }
}

async function call(method: string, body: object | FormData, timeoutMs = 10_000): Promise<any> {
  const res = await fetch(`https://api.telegram.org/bot${config.telegramToken}/${method}`, body instanceof FormData
    ? { method: 'POST', body, signal: AbortSignal.timeout(timeoutMs) }
    : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
  const j = await res.json().catch(() => ({}));
  if (!res.ok || !j.ok) throw new TgError(j.description ?? `HTTP ${res.status}`, res.status);
  return j.result;
}

// 네트워크가 잠깐 끊겨도 놓치지 않게 최대 3번까지 다시 보낸다 (2초, 4초 간격). 설정 문제(4xx)는 다시 안 보낸다
async function retry<V>(fn: () => Promise<V>): Promise<V> {
  let last: unknown;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      return await fn();
    } catch (e) {
      last = e;
      const st = e instanceof TgError ? e.status : 0;
      if (st >= 400 && st < 500 && st !== 429) break;
      if (attempt < 3) await sleep(attempt * 2000);
    }
  }
  throw last;
}

// 인라인 버튼. data 는 'mw|환경번호|알림번호|동작' — 텔레그램 제한(64바이트) 안에 든다
export type Buttons = { text: string; data: string }[][];
export const button = (text: string, seq: number, act: string) => ({ text, data: `mw|${ENV_ID}|${seq}|${act}` });
const markup = (b?: Buttons) => (b ? { inline_keyboard: b.map((row) => row.map((x) => ({ text: x.text, callback_data: x.data }))) } : undefined);

// 글 보내기 → 메시지 번호. 앞에 [환경 이름] 을 붙인다 (답장이 어느 환경 몫인지 알 수 있게)
export async function sendText(text: string, buttons?: Buttons): Promise<number> {
  const r = await retry(() => call('sendMessage', { chat_id: CHAT, text: `${TAG} ${text}`.slice(0, 4096), reply_markup: markup(buttons) }));
  return r.message_id;
}

// 사진(jpeg) 보내기 → 메시지 번호
export async function sendPhoto(jpeg: Buffer, caption: string, buttons?: Buttons): Promise<number> {
  const r = await retry(() => {
    const fd = new FormData();
    fd.append('chat_id', CHAT);
    fd.append('caption', `${TAG} ${caption}`.slice(0, 1024));
    if (buttons) fd.append('reply_markup', JSON.stringify(markup(buttons)));
    fd.append('photo', new Blob([new Uint8Array(jpeg)], { type: 'image/jpeg' }), 'screen.jpg');
    return call('sendPhoto', fd, 30_000);
  });
  return r.message_id;
}

// 짧은 답장 (실패해도 조용히)
export async function replyTelegram(text: string): Promise<void> {
  if (!tgEnabled) return;
  await sendText(text).catch(() => {});
}

// 끝난 알림의 버튼을 없앤다 (지난 버튼을 잘못 누르지 않게)
export async function clearButtons(ids: number[]): Promise<void> {
  for (const id of ids) {
    await call('editMessageReplyMarkup', { chat_id: CHAT, message_id: id, reply_markup: { inline_keyboard: [] } }).catch(() => {});
  }
}

// 버튼을 누르면 텔레그램이 응답을 기다리며 버튼에 시계를 띄운다 — 받았다고 알려 준다
export async function answerButton(queryId: string, text?: string): Promise<void> {
  await call('answerCallbackQuery', { callback_query_id: queryId, text }).catch(() => {});
}

// ── 받기 ─────────────────────────────────────────────

export interface Incoming {
  text: string; // 메시지 글, 또는 버튼 동작(y / r / q / shot)
  seq?: number; // 버튼이면 그 버튼이 달린 알림 번호
  queryId?: string; // 버튼이면 answerButton 에 넘길 번호
}

// 허브가 업데이트와 같이 나눠 주는 지금 상황: 돌고 있는 환경들, 그중 좌석 확보 답을 기다리는 환경들
interface Peers { envs: string[]; waiting: string[] }

let deliver: ((i: Incoming) => void) | null = null;
let waiting = false;
let lastUpdateId: number | undefined;
let tellHub: ((v: boolean) => void) | null = null;

// 좌석 확보 알림에 답을 기다리는 중인지 — 이름 없는 ㅇㅇ · r · q 를 누가 받을지 정하는 데 쓴다
export function setWaiting(v: boolean): void {
  waiting = v;
  tellHub?.(v);
}

const nameIs = (env: string, word: string) => {
  const e = env.toLowerCase();
  const w = word.toLowerCase();
  return w === e || w === e.replace(/^[a-z]+-/, '');
};

function route(u: any, peers: Peers): void {
  if (typeof u.update_id === 'number') lastUpdateId = u.update_id;
  if (!deliver) return;
  const cq = u.callback_query;
  if (cq) {
    if (String(cq.message?.chat?.id) !== CHAT) return;
    const [tag, id, seq, act] = String(cq.data ?? '').split('|');
    if (tag === 'mw' && id === ENV_ID && act) deliver({ text: act, seq: Number(seq), queryId: String(cq.id) });
    return;
  }
  const m = u.message;
  if (!m?.text || String(m.chat?.id) !== CHAT) return;
  const text = String(m.text).trim();
  // 봇 메시지에 답장 → 그 메시지 앞 [환경 이름]
  const to = /^\[([^\]]+)\]/.exec(String(m.reply_to_message?.text ?? m.reply_to_message?.caption ?? ''))?.[1];
  if (to) {
    if (to === ENV) deliver({ text });
    return;
  }
  // 'cgv-yongsan ㅇㅇ'
  const named = /^(\S+)\s+([\s\S]+)$/.exec(text);
  if (named && peers.envs.some((e) => nameIs(e, named[1]))) {
    if (nameIs(ENV, named[1])) deliver({ text: named[2].trim() });
    return;
  }
  if (isHoldCmd(parseCmd(text))) {
    const mine = peers.waiting.length ? peers.waiting.length === 1 && peers.waiting[0] === ENV : peers.envs.length <= 1;
    if (mine) deliver({ text });
    // 누구 몫인지 모르면 한 환경(이름순 첫째)만 안내한다
    else if (peers.envs[0] === ENV) {
      void replyTelegram(peers.waiting.length
        ? `답을 기다리는 곳이 ${peers.waiting.length}개입니다 (${peers.waiting.join(', ')}). 알림의 버튼을 누르거나, 알림 메시지에 '답장'으로 보내거나, "${peers.waiting[0]} ${text}" 처럼 이름을 붙여 보내세요.`
        : `지금 답을 기다리는 곳이 없습니다. 한 곳을 끄려면 "${peers.envs[0]} q" 처럼 이름을 붙여 보내세요 (돌고 있는 곳: ${peers.envs.join(', ')}).`);
    }
    return;
  }
  deliver({ text });
}

// 봇으로 온 메시지를 받아 이 환경 몫만 onInput 으로 넘긴다
export function listenTelegram(onInput: (i: Incoming) => void): void {
  if (!tgEnabled || deliver) return;
  deliver = onInput;
  void join();
}

async function join(): Promise<void> {
  for (;;) {
    if (await serve()) return;
    if (await connect()) return;
    await sleep(300 + Math.random() * 700); // 허브가 막 바뀌는 중
  }
}

// 줄 단위 JSON
function lines(sock: net.Socket, onMsg: (m: any) => void): void {
  let buf = '';
  sock.setEncoding('utf8');
  sock.on('data', (d: string) => {
    buf += d;
    for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      try { onMsg(JSON.parse(line)); } catch { /* 깨진 줄 */ }
    }
  });
}

const canConnect = () => new Promise<boolean>((resolve) => {
  const s = net.connect(PIPE);
  s.once('connect', () => { s.destroy(); resolve(true); });
  s.once('error', () => resolve(false));
});

// 허브 되기 — 파이프를 먼저 연 쪽이 허브다 (이미 있으면 false)
function serve(): Promise<boolean> {
  return new Promise((resolve) => {
    const clients = new Map<net.Socket, { env: string; waiting: boolean }>();
    const server = net.createServer((sock) => {
      sock.on('error', () => {});
      sock.on('close', () => clients.delete(sock));
      lines(sock, (m) => {
        if (m.t === 'hello') clients.set(sock, { env: String(m.env), waiting: !!m.waiting });
        else if (m.t === 'wait' && clients.has(sock)) clients.get(sock)!.waiting = !!m.v;
      });
    });
    server.once('error', async (e: NodeJS.ErrnoException) => {
      // 유닉스 소켓 파일은 죽은 허브가 남기고 갈 수 있다
      if (e.code === 'EADDRINUSE' && process.platform !== 'win32' && !(await canConnect())) {
        fs.rmSync(PIPE, { force: true });
        resolve(serve());
        return;
      }
      resolve(false);
    });
    server.listen(PIPE, () => {
      server.unref();
      tellHub = null; // 허브는 자기 상태를 바로 읽는다
      const peers = (): Peers => {
        const all = [{ env: ENV, waiting }, ...clients.values()];
        return {
          envs: [...new Set(all.map((c) => c.env))].sort(),
          waiting: [...new Set(all.filter((c) => c.waiting).map((c) => c.env))].sort(),
        };
      };
      void poll((u) => {
        const p = peers();
        const line = `${JSON.stringify({ t: 'u', u, p })}\n`;
        for (const s of clients.keys()) s.write(line);
        route(u, p);
      });
      resolve(true);
    });
  });
}

// 허브에 붙기 — 허브가 끝나면 다시 join (누군가 허브를 이어받는다)
function connect(): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = net.connect(PIPE);
    let ok = false;
    sock.on('error', () => {});
    sock.once('connect', () => {
      ok = true;
      sock.unref();
      sock.write(`${JSON.stringify({ t: 'hello', env: ENV, waiting })}\n`);
      tellHub = (v) => { sock.write(`${JSON.stringify({ t: 'wait', v })}\n`); };
      log('텔레그램 명령 수신 — 같은 봇을 쓰는 다른 환경이 받은 것을 나눠 받습니다');
      resolve(true);
    });
    lines(sock, (m) => { if (m.t === 'u') route(m.u, m.p); });
    sock.on('close', () => {
      if (!ok) { resolve(false); return; }
      tellHub = null;
      void join();
    });
  });
}

// 롱 폴링: 메시지가 올 때까지 최대 25초 기다리는 요청을 계속 반복한다
async function poll(onUpdate: (u: any) => void): Promise<void> {
  let offset = lastUpdateId !== undefined ? lastUpdateId + 1 : 0;
  // 처음 허브가 될 때는 켜기 전에 와 있던 옛 메시지를 무시한다 (이어받을 때는 받던 곳부터)
  if (lastUpdateId === undefined) {
    try {
      const last = (await call('getUpdates', { offset: -1, timeout: 0 })).at(-1)?.update_id;
      if (typeof last === 'number') offset = last + 1;
    } catch { /* 아래 루프에서 다시 시도 */ }
  }
  log('텔레그램 명령 수신 시작 (버튼 / ㅇㅇ / r / q / 상태 / 정리 / 기억 / 초기화 / 화면 — 별칭은 README)');
  let conflicts = 0;
  for (;;) {
    try {
      const r = await call('getUpdates', { offset, timeout: 25, allowed_updates: ['message', 'callback_query'] }, 35_000);
      conflicts = 0;
      for (const u of r) {
        offset = u.update_id + 1;
        try { onUpdate(u); } catch (e) { log(`텔레그램 메시지 처리 오류: ${errText(e)}`); }
      }
    } catch (e) {
      // 409 = 다른 곳도 받는 중. 허브가 막 바뀐 때는 끝난 허브의 요청이 잠깐 남아 있을 수 있어서 몇 번은 조용히 다시 한다
      if (e instanceof TgError && e.status === 409) {
        if (++conflicts === 5) log('텔레그램: 같은 봇을 다른 프로그램(예전 버전 movie-watcher 등)이 받고 있습니다 (409) — 그 프로그램을 끄세요');
        await sleep(conflicts < 5 ? 1000 : 5000);
      } else {
        log(`텔레그램 수신 오류: ${errText(e)} — 5초 뒤 다시 연결`);
        await sleep(5000);
      }
    }
  }
}
