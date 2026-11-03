import { spawn } from 'node:child_process';
import { config } from './config.ts';

const ts = (): string => new Date().toTimeString().slice(0, 8);

// 'fetch failed' 의 진짜 원인(ETIMEDOUT, ECONNRESET, ENOTFOUND …)은 cause 안에 있다
const errText = (e: unknown): string => {
  const err = e as Error & { cause?: { code?: string; message?: string } };
  return [err.name === 'TimeoutError' ? 'timeout' : err.message, err.cause?.code ?? err.cause?.message].filter(Boolean).join('/');
};

// 네트워크가 잠깐 끊겨도 놓치지 않게 최대 3번까지 다시 보낸다 (2초, 4초 간격)
async function telegram(title: string, message: string): Promise<string> {
  if (!config.telegramToken || !config.telegramChatId) return 'skip';
  let last = '';
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(`https://api.telegram.org/bot${config.telegramToken}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: config.telegramChatId, text: `${title}\n${message}` }),
        signal: AbortSignal.timeout(10_000),
      });
      if (res.ok) return attempt === 1 ? 'ok' : `ok(재시도 ${attempt - 1}회)`;
      last = `HTTP ${res.status}`;
      if (res.status >= 400 && res.status < 500 && res.status !== 429) return last; // 설정 문제 — 다시 보내도 안 됨
    } catch (e) {
      last = `fail(${errText(e)})`;
    }
    if (attempt < 3) await new Promise((r) => setTimeout(r, attempt * 2000));
  }
  return last;
}

function windowsToast(title: string, message: string): string {
  if (!config.windowsToast || process.platform !== 'win32') return 'skip';
  // 글자는 환경변수로 넘겨 따옴표·한글 깨짐을 피한다
  const ps = [
    'Add-Type -AssemblyName System.Windows.Forms',
    '$n = New-Object System.Windows.Forms.NotifyIcon',
    '$n.Icon = [System.Drawing.SystemIcons]::Information',
    '$n.Visible = $true',
    '$n.ShowBalloonTip(10000, $env:CGV_TOAST_T, $env:CGV_TOAST_M, "Info")',
    'Start-Sleep -Seconds 11',
    '$n.Dispose()',
  ].join('; ');
  const child = spawn('powershell.exe', ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', ps], {
    env: { ...process.env, CGV_TOAST_T: title, CGV_TOAST_M: message },
    detached: true,
    stdio: 'ignore',
  });
  child.unref();
  return 'ok';
}

// 텔레그램으로 짧은 답장만 보낸다 (Windows 알림 없이)
export async function replyTelegram(text: string): Promise<void> {
  if (!config.telegramToken || !config.telegramChatId) return;
  await fetch(`https://api.telegram.org/bot${config.telegramToken}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: config.telegramChatId, text }),
    signal: AbortSignal.timeout(10_000),
  }).catch(() => {});
}

// 텔레그램 봇으로 온 메시지를 받아 onText 로 넘긴다 (설정된 채팅 ID 에서 온 것만).
// 롱 폴링: 메시지가 올 때까지 최대 25초 기다리는 요청을 계속 반복한다
export async function listenTelegram(onText: (text: string) => void): Promise<void> {
  if (!config.telegramToken || !config.telegramChatId) return;
  const api = (method: string, q = '') => `https://api.telegram.org/bot${config.telegramToken}/${method}${q}`;
  let offset = 0;
  // 켜기 전에 와 있던 옛 메시지는 무시한다
  try {
    const j = await (await fetch(api('getUpdates', '?offset=-1&timeout=0'), { signal: AbortSignal.timeout(10_000) })).json();
    const last = j.result?.at(-1)?.update_id;
    if (typeof last === 'number') offset = last + 1;
  } catch { /* 아래 루프에서 다시 시도 */ }
  console.log(`[${ts()}] 텔레그램 명령 수신 시작 (ㅇㅇ / r / q / 상태 / 정리 / 기억 / 초기화)`);
  for (;;) {
    try {
      const res = await fetch(api('getUpdates', `?offset=${offset}&timeout=25`), { signal: AbortSignal.timeout(35_000) });
      const j = await res.json();
      if (!j.ok) throw new Error(j.description ?? `HTTP ${res.status}`);
      for (const u of j.result as any[]) {
        offset = u.update_id + 1;
        const m = u.message;
        if (!m?.text || String(m.chat?.id) !== String(config.telegramChatId)) continue;
        onText(String(m.text).trim());
      }
    } catch (e) {
      console.log(`[${ts()}] 텔레그램 수신 오류: ${errText(e)} — 5초 뒤 다시 연결`);
      await new Promise((r) => setTimeout(r, 5000));
    }
  }
}

// 설정된 모든 채널로 보내고, 채널별 결과를 콘솔에 한 줄로 남긴다
export async function notify(title: string, message: string): Promise<void> {
  process.stdout.write('\x07');
  const results = await Promise.allSettled([
    telegram(title, message),
    Promise.resolve(windowsToast(title, message)),
  ]);
  const [t, w] = results.map((r) => (r.status === 'fulfilled' ? r.value : `fail(${errText(r.reason)})`));
  console.log(`[${ts()}] 알림 → telegram:${t} windows:${w} | ${title} — ${message.replace(/\n/g, ' / ')}`);
}
