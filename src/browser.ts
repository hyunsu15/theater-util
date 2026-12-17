import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { chromium, type Browser, type BrowserContext, type Page, type Worker } from 'playwright-core';
import { config } from './config.ts';

// 브라우저 하나를 환경 여러 개가 같이 쓴다.
// PROFILE_DIR 이 같은 환경들은 같은 Edge 에 붙고, 각자 띄운 탭을 환경 이름(TAB_GROUP)의 탭 그룹으로 묶는다.
//  - 먼저 켠 쪽이 Edge 를 따로(이 프로그램과 상관없이 살아 있게) 띄우고, 디버깅 포트로 붙는다.
//    Edge 가 포트 번호를 프로필 폴더의 DevToolsActivePort 에 적어 두므로 나중에 켠 쪽은 그걸 읽고 붙는다.
//  - 탭 그룹은 확장 API 로만 만들 수 있어서 extension/ 의 작은 확장을 같이 띄운다.
//  - 각 환경은 자기가 띄운 탭(과 그 탭이 연 팝업)만 건드린다. 끝날 때 자기 탭만 닫고,
//    브라우저에 남은 탭이 없으면 브라우저도 닫는다.

const ts = () => new Date().toTimeString().slice(0, 8);
const log = (msg: string) => console.log(`[${ts()}] ${msg}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const EXT_DIR = path.resolve(import.meta.dirname, '../extension');
const EXT_WORKER = '/mw-tabgroups.js';
const PORT_FILE = path.join(config.profileDir, 'DevToolsActivePort');

// Playwright 가 브라우저를 띄울 때 쓰던 옵션 중 이 프로그램에 필요한 것 —
// 특히 창을 최소화하거나 다른 탭을 보고 있어도 타이머·화면 갱신이 느려지지 않게 하는 것들
const LAUNCH_ARGS = [
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-sync',
  '--disable-search-engine-choice-screen',
  '--disable-background-timer-throttling',
  '--disable-backgrounding-occluded-windows',
  '--disable-renderer-backgrounding',
  '--disable-ipc-flooding-protection',
  '--disable-hang-monitor',
  '--disable-back-forward-cache',
  '--disable-popup-blocking', // 결제(PG) 창이 팝업으로 뜬다
  '--disable-prompt-on-repost',
  '--disable-features=Translate,PaintHolding,HttpsUpgrades,ThirdPartyStoragePartitioning,IntensiveWakeUpThrottling,CalculateNativeWinOcclusion',
  '--edge-skip-compat-layer-relaunch',
  '--lang=ko-KR',
  '--accept-lang=ko-KR,ko',
  '--window-size=1300,1000',
];

// BROWSER_CHANNEL(msedge / chrome) → 설치된 실행 파일 (Playwright 와 같은 위치를 찾는다)
function browserExecutable(): string {
  if (config.browserPath) return config.browserPath;
  const ch = config.browserChannel.toLowerCase();
  const win: Record<string, string> = {
    msedge: '\\Microsoft\\Edge\\Application\\msedge.exe',
    chrome: '\\Google\\Chrome\\Application\\chrome.exe',
  };
  const other: Record<string, Record<string, string>> = {
    darwin: {
      msedge: '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      chrome: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    },
    linux: { msedge: '/opt/microsoft/msedge/msedge', chrome: '/opt/google/chrome/chrome' },
  };
  const candidates = process.platform === 'win32'
    ? [process.env.LOCALAPPDATA, process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)']]
      .filter(Boolean).map((dir) => win[ch] && dir + win[ch])
    : [other[process.platform]?.[ch]];
  if (ch === 'chromium') candidates.push(chromium.executablePath());
  const found = candidates.find((f) => f && fs.existsSync(f));
  if (!found) throw new Error(`브라우저(${config.browserChannel})를 찾지 못했습니다. 환경 파일에 BROWSER_PATH 로 실행 파일 위치를 적어 주세요.`);
  return found;
}

// 이 프로그램(과 터미널)이 끝나도 브라우저는 살아 있어야 다른 환경이 계속 쓴다.
// Windows 에선 Git Bash 등이 터미널을 닫거나 Ctrl+C 할 때 자식 프로세스까지 통째로 끝내므로
// WMI(Win32_Process.Create)로 띄워 터미널과 완전히 떼어 놓는다
function startDetached(exe: string, args: string[]): void {
  if (process.platform !== 'win32') {
    spawn(exe, args, { detached: true, stdio: 'ignore' }).unref();
    return;
  }
  const quote = (a: string) => (/[\s"]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a);
  const ps = 'Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $env:MW_CMDLINE } | Out-Null';
  spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
    env: { ...process.env, MW_CMDLINE: [exe, ...args].map(quote).join(' ') },
    stdio: 'ignore',
    windowsHide: true,
  });
}

async function tryConnect(): Promise<Browser | null> {
  let port = '';
  let wsPath = '';
  try {
    [port, wsPath] = fs.readFileSync(PORT_FILE, 'utf8').split(/\r?\n/);
  } catch {
    return null; // 아직 띄운 적 없음
  }
  if (!port || !wsPath) return null;
  // 지난번 브라우저가 남긴 파일이면 연결이 안 된다 — 그땐 새로 띄운다
  return chromium.connectOverCDP(`ws://127.0.0.1:${port.trim()}${wsPath.trim()}`, { timeout: 3000 }).catch(() => null);
}

async function connectOrLaunch(): Promise<{ browser: Browser; launched: boolean }> {
  const running = await tryConnect();
  if (running) {
    log(`이미 열린 브라우저(${path.basename(config.profileDir)})에 붙었습니다.`);
    return { browser: running, launched: false };
  }
  const exe = browserExecutable();
  const args = [
    `--user-data-dir=${config.profileDir}`,
    '--remote-debugging-port=0', // 빈 포트를 골라 DevToolsActivePort 에 적는다
    `--load-extension=${EXT_DIR}`,
    ...LAUNCH_ARGS,
    ...(config.headless ? ['--headless=new'] : []),
  ];
  // 동시에 켠 환경들이 둘 다 띄우지 않게, 띄우는 건 한 환경만 (나머지는 뜰 때까지 기다렸다 붙는다)
  const launching = claimMark('launching');
  try {
    if (launching) startDetached(exe, args);
    for (let i = 0; i < 60; i++) {
      await sleep(500);
      const browser = await tryConnect();
      if (browser) return { browser, launched: launching };
    }
  } finally {
    if (launching) dropMark('launching');
  }
  throw new Error(`브라우저를 띄웠는데 연결이 안 됩니다. 같은 프로필(${config.profileDir})로 열린 창이 이미 있으면(예전 버전이 띄운 창 등) 닫고 다시 실행하세요.`);
}

// ── 프로필 폴더의 표시 파일 ──────────────────────────────
// .mw-<이름> 파일에 pid 와 환경 파일을 적어 둔다. 그 pid 가 살아 있는 동안만 유효하고, 끝날 때 지운다
const alive = (pid: number) => {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
};
const markPath = (name: string) => path.join(config.profileDir, `.mw-${name}`);
// 다른 (살아 있는) 프로세스가 쓴 표시면 그 환경 파일 이름, 아니면 null
function otherMark(name: string): string | null {
  try {
    const [pid, env] = fs.readFileSync(markPath(name), 'utf8').split('\n');
    return Number(pid) !== process.pid && alive(Number(pid)) ? env || '?' : null;
  } catch {
    return null; // 없음
  }
}
const myMark = () => `${process.pid}\n${config.envFile}`;
function dropMark(name: string): void {
  try {
    if (fs.readFileSync(markPath(name), 'utf8') === myMark()) fs.unlinkSync(markPath(name));
  } catch { /* 이미 없음 */ }
}
function writeMark(name: string): void {
  fs.mkdirSync(config.profileDir, { recursive: true });
  fs.writeFileSync(markPath(name), myMark());
  process.on('exit', () => dropMark(name));
}
// 아무도 안 갖고 있으면(또는 가진 프로세스가 죽었으면) 가져온다
function claimMark(name: string): boolean {
  fs.mkdirSync(config.profileDir, { recursive: true });
  try {
    fs.writeFileSync(markPath(name), myMark(), { flag: 'wx' });
    return true;
  } catch {
    if (otherMark(name) !== null) return false;
    fs.writeFileSync(markPath(name), myMark());
    return true;
  }
}

// 같은 프로필(브라우저)에서 같이 돌면 안 되는 것 막기 —
// 같은 환경 파일을 두 번 켜거나, 롯데시네마처럼 예매 상태를 쿠키 하나에 두는 영화관을 두 개 켜는 것
export function lockProfile(name: string, why: (otherEnv: string) => string): void {
  const other = otherMark(`lock-${name}`);
  if (other !== null) throw new Error(why(other));
  writeMark(`lock-${name}`);
}

// 같은 브라우저의 환경 여럿 중 하나만 해야 하는 일(로그인 창 띄우기 등)의 차례를 잡는다.
// 잡으면 놓는 함수를, 다른 (살아 있는) 환경이 잡고 있으면 null 을 준다
export function takeTurn(name: string): (() => void) | null {
  if (!claimMark(`turn-${name}`)) return null;
  const release = () => dropMark(`turn-${name}`);
  process.once('exit', release);
  return release;
}

// 이 브라우저를 쓰고 있는 다른 환경이 있는지 (있으면 끝날 때 브라우저를 닫지 않는다)
const othersUsing = (): boolean => {
  try {
    return fs.readdirSync(config.profileDir)
      .filter((f) => f.startsWith('.mw-user-'))
      .some((f) => otherMark(f.slice('.mw-'.length)) !== null);
  } catch {
    return false;
  }
};

// ── 이 환경의 탭 ─────────────────────────────────────
export interface BotTabs {
  ctx: BrowserContext;
  browser: Browser;
  // 탭 그룹을 쓸 수 있는지 (확장을 못 띄우는 브라우저면 false — 대신 탭 제목 앞에 그룹 이름을 붙인다)
  grouping: boolean;
  newPage(): Promise<Page>;
  // 이 환경이 띄운 탭과 그 탭들이 연 팝업 (지금 열려 있는 것)
  pages(): Page[];
  // 이 환경의 탭을 닫는다 (keep 이 참이면 남김). 그 뒤 브라우저에 빈 탭만 남으면 브라우저도 닫는다
  closeAll(keep?: (p: Page) => Promise<boolean>): Promise<void>;
}

const isBlank = (p: Page) => {
  const url = p.url();
  return url === 'about:blank' || /^(edge|chrome):\/\/newtab/.test(url) || /^https:\/\/ntp\.msn\.com\//.test(url);
};

// 탭 제목 앞에 라벨. 사이트가 제목을 다시 쓰므로 <head> 변화를 지켜보며 다시 붙인다
function titleLabel(label: string): void {
  const prefix = `[${label}] `;
  const fix = () => {
    if (!document.title.startsWith(prefix)) document.title = prefix + document.title;
  };
  document.addEventListener('DOMContentLoaded', () => {
    fix();
    new MutationObserver(fix).observe(document.head, { childList: true, subtree: true, characterData: true });
  });
}

export async function openBotTabs(): Promise<BotTabs> {
  // 강제로 끝난 프로세스가 남긴 표시 파일은 지운다
  try {
    for (const f of fs.readdirSync(config.profileDir)) {
      if (!/^\.mw-(user|lock)-/.test(f)) continue;
      const pid = Number(fs.readFileSync(path.join(config.profileDir, f), 'utf8').split('\n')[0]);
      if (!alive(pid)) fs.rmSync(path.join(config.profileDir, f), { force: true });
    }
  } catch { /* 프로필 폴더가 아직 없음 */ }
  writeMark(`user-${process.pid}`);
  const { browser, launched } = await connectOrLaunch();
  const ctx = browser.contexts()[0];
  // 막 띄운 브라우저의 첫 '새 탭' — 이 환경 탭을 하나 띄운 뒤 닫는다
  const startTabs = launched ? ctx.pages().filter(isBlank) : [];

  // 확장의 서비스 워커. 꺼졌다 다시 켜질 수 있어서 쓸 때마다 살아 있는 것을 찾는다
  let worker: Worker | null = null;
  const findWorker = async (): Promise<Worker | null> => {
    if (worker) return worker;
    const match = (w: Worker) => w.url().startsWith('chrome-extension://') && w.url().endsWith(EXT_WORKER);
    worker = ctx.serviceWorkers().find(match)
      ?? await ctx.waitForEvent('serviceworker', { predicate: match, timeout: 5000 }).catch(() => null);
    worker?.once('close', () => { worker = null; });
    return worker;
  };
  const grouping = !!(await findWorker());
  // 탭 그룹을 못 쓰면 어느 환경 탭인지 알아보게 제목 앞에 그룹 이름이라도 붙인다
  const label = config.tabLabel || (grouping ? '' : config.tabGroup);
  if (!grouping) {
    log(`탭 그룹 확장을 못 띄웠습니다 (${config.browserChannel}) — 탭 그룹 대신 탭 제목 앞에 [${label}] 를 붙입니다.`);
  }

  let groupId: number | null = null;
  let warned = false;
  const group = async (p: Page, quiet = false) => {
    if (!grouping || !config.tabGroup) return;
    let err = '';
    for (let attempt = 0; attempt < 2; attempt++) {
      const w = await findWorker();
      if (!w) { err = '확장 서비스 워커 없음'; break; }
      try {
        const cdp = await ctx.newCDPSession(p);
        const { targetInfo } = await cdp.send('Target.getTargetInfo');
        await cdp.detach().catch(() => {});
        const r = await w.evaluate(
          (a) => (self as any).mwGroup(a),
          { targetId: targetInfo.targetId, groupId, title: config.tabGroup, color: config.tabColor },
        ) as { groupId?: number; err?: string };
        if (r.groupId != null) { groupId = r.groupId; return; }
        err = r.err ?? '?';
        break;
      } catch (e) {
        err = (e as Error).message.split('\n')[0];
        worker = null; // 꺼진 워커였을 수 있다 — 다시 찾아서 한 번 더
      }
    }
    if (!quiet && !warned && !p.isClosed()) {
      warned = true;
      log(`탭 그룹에 넣지 못함: ${err} (감시에는 지장 없음)`);
    }
  };

  const owned = new Set<Page>();
  const own = (p: Page) => {
    owned.add(p);
    p.once('close', () => owned.delete(p));
  };
  // 이 환경 탭이 연 팝업(결제 창 등)도 이 환경 것 — 같은 그룹에 넣는다 (팝업 창이면 그룹이 안 돼서 그냥 둔다)
  ctx.on('page', (p) => {
    void p.opener().then((op) => {
      if (!op || !owned.has(op)) return;
      own(p);
      void group(p, true).catch(() => {});
    }).catch(() => {});
  });

  const newPage = async () => {
    const p = await ctx.newPage();
    own(p);
    if (label) await p.addInitScript(titleLabel, label);
    await group(p);
    for (const s of startTabs.splice(0)) await s.close().catch(() => {});
    return p;
  };

  const closeAll = async (keep?: (p: Page) => Promise<boolean>) => {
    for (const p of [...owned]) {
      if (keep && await keep(p).catch(() => false)) continue;
      await p.close().catch(() => {});
    }
    if (!browser.isConnected()) return;
    // 다른 환경이나 사용자가 쓰는 탭이 없으면 브라우저도 닫는다
    if (ctx.pages().every(isBlank) && !othersUsing()) {
      const cdp = await browser.newBrowserCDPSession().catch(() => null);
      await cdp?.send('Browser.close').catch(() => {});
    }
  };

  return { ctx, browser, grouping, newPage, pages: () => [...owned].filter((p) => !p.isClosed()), closeAll };
}
