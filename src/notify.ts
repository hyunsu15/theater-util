import { spawn } from 'node:child_process';
import { config } from './config.ts';
import { errText, sendPhoto, sendText, tgEnabled, type Buttons } from './telegram.ts';

const ts = (): string => new Date().toTimeString().slice(0, 8);

function windowsToast(title: string, message: string): string {
  if (!config.windowsToast || process.platform !== 'win32') return 'skip';
  // 글자는 환경변수로 넘겨 따옴표·한글 깨짐을 피한다
  const ps = [
    'Add-Type -AssemblyName System.Windows.Forms',
    '$n = New-Object System.Windows.Forms.NotifyIcon',
    '$n.Icon = [System.Drawing.SystemIcons]::Information',
    '$n.Visible = $true',
    '$n.ShowBalloonTip(10000, $env:MW_TOAST_T, $env:MW_TOAST_M, "Info")',
    'Start-Sleep -Seconds 11',
    '$n.Dispose()',
  ].join('; ');
  const child = spawn('powershell.exe', ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', ps], {
    env: { ...process.env, MW_TOAST_T: title, MW_TOAST_M: message },
    detached: true,
    stdio: 'ignore',
  });
  child.unref();
  return 'ok';
}

export interface NotifyOptions {
  buttons?: Buttons; // 텔레그램 인라인 버튼
  photo?: Buffer; // 같이 보낼 화면 (jpeg) — 사진을 못 보내면 글로만 보낸다
}

// 설정된 모든 채널로 보내고, 채널별 결과를 콘솔에 한 줄로 남긴다. 텔레그램 메시지 번호를 돌려준다
export async function notify(title: string, message: string, opts: NotifyOptions = {}): Promise<number | undefined> {
  process.stdout.write('\x07');
  const w = windowsToast(`[${config.envName}] ${title}`, message);
  let t = 'skip';
  let id: number | undefined;
  if (tgEnabled) {
    const text = `${title}\n${message}`;
    try {
      if (opts.photo) {
        try {
          id = await sendPhoto(opts.photo, text, opts.buttons);
          t = 'ok(사진)';
        } catch (e) {
          id = await sendText(text, opts.buttons);
          t = `ok(사진 실패: ${errText(e)})`;
        }
      } else {
        id = await sendText(text, opts.buttons);
        t = 'ok';
      }
    } catch (e) {
      t = `fail(${errText(e)})`;
    }
  }
  console.log(`[${ts()}] 알림 → telegram:${t} windows:${w} | ${title} — ${message.replace(/\n/g, ' / ')}`);
  return id;
}
