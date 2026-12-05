#!/usr/bin/env bun
// scripts/verify-update-e2e.ts
// 旧版 → 目标版本的端到端自动更新验证。
//
// 为什么有这一步：此前旧版（如 4.11.8）能真实安装到 4.11.9 的更新，
// 靠的是「真实旧版安装包 + 真实 GitHub/relay 上的 latest.json + 实际点击
// 检查更新」。人工跑一次只能靠人记得步骤，下次新版本发布就没有东西可
// 复跑。这个脚本把整条链路固化：下载指定版本的 macOS 安装包 → 解包 →
// 校验版本 → 启动 → Cmd+, 打开设置 → 切到「更新」页 → 点「检查更新」→
// 轮询 #updater-status 与 Info.plist 版本，直到版本变成目标版。
//
// 固定工作目录 /private/tmp/pure-update-e2e：/tmp 是符号链接，Tauri 会
// 因「non-allowed platform」拒绝以 /tmp 路径启动的二进制，所以必须用
// /private/tmp 这一条真实路径。
//
// 用法：
//   bun run scripts/verify-update-e2e.ts [--from 4.11.8] [--to 4.11.9] [--proxy http://127.0.0.1:18888] [--timeout-min 30] [--keep]

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const argv = process.argv.slice(2);
const argValue = (flag: string): string | undefined => {
  const index = argv.indexOf(flag);
  if (index === -1) return undefined;
  const value = argv[index + 1];
  if (!value || value.startsWith('--')) return undefined;
  return value;
};

// 固定工作目录：/private/tmp 是真实路径，/tmp 是符号链接，Tauri 启动
// 校验会因此拒绝。换路径要显式传 --workdir。
const DEFAULT_WORKDIR = '/private/tmp/pure-update-e2e';

const RELAY_LATEST_URL = 'https://update-relay.vercel.app/latest.json';
const GITHUB_LATEST_URL = 'https://github.com/archerzing-tech/pure/releases/latest/download/latest.json';
// darwin x86_64 的安装包资产名（mac 内部产物名 pure.app，与资产名一致）。
const OLD_ASSET_NAME = 'pure_x64.app.tar.gz';
const OLD_ASSET_URL = (version: string) =>
  `https://github.com/archerzing-tech/pure/releases/download/v${version}/${OLD_ASSET_NAME}`;

const fromVersion = argValue('--from') ?? '4.11.8';
const toVersion = argValue('--to');
const proxy = argValue('--proxy');
const timeoutMin = Number(argValue('--timeout-min') ?? '30');
const keepRunning = argv.includes('--keep');
const workdir = argValue('--workdir') ?? DEFAULT_WORKDIR;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const log = (message: string): void => console.log(message);

function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map((n) => Number(n) || 0);
  const pb = b.split('.').map((n) => Number(n) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

function run(command: string[], options: { env?: NodeJS.ProcessEnv; cwd?: string; input?: string } = {}): {
  stdout: string;
  stderr: string;
  status: number;
} {
  const result = spawnSync(command[0], command.slice(1), {
    encoding: 'utf8',
    env: options.env ?? process.env,
    cwd: options.cwd,
    input: options.input,
  });
  return {
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    status: result.status ?? -1,
  };
}

function proxyEnv(): NodeJS.ProcessEnv | undefined {
  if (!proxy) return undefined;
  return {
    ...process.env,
    HTTPS_PROXY: proxy,
    HTTP_PROXY: proxy,
    ALL_PROXY: proxy,
    NO_PROXY: 'localhost,127.0.0.1,::1',
  };
}

async function curlText(url: string, timeoutMs: number): Promise<string | null> {
  try {
    const result = run(['curl', '-sSL', '-m', String(timeoutMs), url], { env: proxyEnv() });
    if (result.status !== 0 || result.stdout.length === 0) return null;
    return result.stdout;
  } catch {
    return null;
  }
}

async function fetchJson(url: string): Promise<any | null> {
  const text = await curlText(url, 20_000);
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function resolveTargetVersion(): Promise<string> {
  for (const url of [RELAY_LATEST_URL, GITHUB_LATEST_URL]) {
    const manifest = await fetchJson(url);
    if (manifest && typeof manifest.version === 'string') return manifest.version;
  }
  throw new Error(`无法从 ${RELAY_LATEST_URL} / ${GITHUB_LATEST_URL} 解析 latest.json`);
}

async function downloadFile(url: string, dest: string): Promise<boolean> {
  try {
    const result = run(['curl', '-sSL', '-m', '180', '-o', dest, url], { env: proxyEnv() });
    if (result.status !== 0 || !existsSync(dest)) return false;
    return true;
  } catch {
    return false;
  }
}

function extractArchive(archive: string, destDir: string): void {
  const result = run(['tar', '-xzf', archive, '-C', destDir]);
  if (result.status !== 0) throw new Error(`tar 解压失败：${result.stderr}`);
}

function findAppBundle(dir: string): string {
  const info = join(dir, 'pure.app', 'Contents', 'Info.plist');
  if (!existsSync(info)) throw new Error(`${dir}: pure.app/Contents/Info.plist 不存在`);
  return join(dir, 'pure.app');
}

async function prepareOldApp(from: string, workDir: string): Promise<string> {
  const cacheDir = join(workDir, 'cache');
  const archivePath = join(cacheDir, OLD_ASSET_NAME);
  mkdirSync(cacheDir, { recursive: true });
  if (!existsSync(archivePath)) {
    log(`[e2e] 下载旧版安装包 ${OLD_ASSET_URL(from)}`);
    if (!(await downloadFile(OLD_ASSET_URL(from), archivePath))) {
      throw new Error(`下载旧版安装包失败：${OLD_ASSET_URL(from)}`);
    }
  }
  const unpackDir = join(workDir, 'unpack');
  mkdirSync(unpackDir, { recursive: true });
  extractArchive(archivePath, unpackDir);
  const appPath = findAppBundle(unpackDir);
  const version = readAppVersion(appPath);
  if (version !== from) {
    throw new Error(`旧版安装包版本是 ${version}，期望 ${from}`);
  }
  return appPath;
}

function readAppVersion(appPath: string): string | null {
  try {
    const result = run(['plutil', '-extract', 'CFBundleShortVersionString', 'raw', join(appPath, 'Contents', 'Info.plist')]);
    if (result.status !== 0) return null;
    return result.stdout.trim();
  } catch {
    return null;
  }
}

function pureProcessPattern(appPath: string): string {
  return `${appPath}/Contents/MacOS/pure`;
}

function hasPureProcess(appPath: string): boolean {
  const pattern = pureProcessPattern(appPath);
  const result = run(['pgrep', '-f', pattern]);
  return result.status === 0 && result.stdout.trim().length > 0;
}

// 默认结束当前运行中的 pure 进程：旧版安装包与本机版本共用 bundle id，
// 第二个实例会被 single-instance 拦截，直接卡在「进程未启动」。
function killPureProcesses(): void {
  run(['pkill', '-f', 'MacOS/pure']);
}

function launchApp(appPath: string): void {
  const result = run(['open', appPath]);
  if (result.status !== 0) throw new Error(`open ${appPath} 失败：${result.stderr}`);
}

// ---- AppleScript 辅助 -------------------------------------------------------

function runAppleScript(source: string): { stdout: string; status: number } {
  const scriptPath = join(workdir, 'driver.applescript');
  writeFileSync(scriptPath, source);
  const result = run(['osascript', scriptPath]);
  return { stdout: result.stdout, status: result.status };
}

const OPEN_SETTINGS_SCRIPT = `
tell application "System Events"
  keystroke "comma" using command down
end tell
`;

const CLICK_NAV_OLD_VERSIONS = `
tell application "System Events"
  tell process "pure"
    set w to front window
    set btns to (buttons of w)
    repeat with b in btns
      set n to name of b
      if n is "更新" or n is "Updates" then click b
    end repeat
  end tell
end tell
`;

const CLICK_CHECK_UPDATES = `
tell application "System Events"
  tell process "pure"
    set w to front window
    set btns to (buttons of w)
    repeat with b in btns
      set n to name of b
      if n is "检查更新" or n is "Check for updates" then click b
    end repeat
  end tell
end tell
`;

const READ_UPDATER_STATUS = `
tell application "System Events" to tell process "pure"
  set queue to {window 1}
  set found to ""
  set seen to 0
  repeat while (count of queue) > 0 and seen < 300 and found is ""
    set node to item 1 of queue
    set queue to rest of queue
    try
      set seen to seen + 1
      if (role of node as text) is "AXStaticText" then
        set v to value of node as text
        if v contains "Checking" or v contains "Downloading" or v contains "Found" or v contains "Installing" or v contains "Update failed" or v contains "up to date" or v contains "installed" then set found to v
      end if
      set queue to queue & (UI elements of node)
    end try
  end repeat
  return found
end tell
`;

async function readUpdaterStatus(): Promise<string> {
  const result = runAppleScript(READ_UPDATER_STATUS);
  if (result.status !== 0) return '';
  return result.stdout.trim();
}

async function waitForSettingsWindow(timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = runAppleScript(`
tell application "System Events" to tell process "pure"
  return (count of (windows of process "pure")) > 0
end tell
`);
    if (result.status === 0 && /true/.test(result.stdout.trim())) return;
    await sleep(500);
  }
  throw new Error(`等待设置窗口出现超时（${timeoutMs}ms）`);
}

async function runUpdateFlow(appPath: string, targetVersion: string, timeoutMin: number): Promise<void> {
  log('[e2e] 打开设置（Cmd+,）');
  runAppleScript(OPEN_SETTINGS_SCRIPT);
  await waitForSettingsWindow(timeoutMin * 60_000);
  log('[e2e] 切到「更新」页');
  runAppleScript(CLICK_NAV_OLD_VERSIONS);
  await sleep(500);
  log('[e2e] 点「检查更新」');
  runAppleScript(CLICK_CHECK_UPDATES);
  log('[e2e] 轮询更新状态与版本');
  const timeoutMs = timeoutMin * 60_000;
  const deadline = Date.now() + timeoutMs;
  let sawStatus = '';
  while (Date.now() < deadline) {
    const status = await readUpdaterStatus();
    sawStatus = status;
    if (status.includes('Update installed')) break;
    if (hasPureProcess(appPath) && readAppVersion(appPath) === targetVersion) break;
    await sleep(2000);
  }
  const version = readAppVersion(appPath);
  if (version !== targetVersion) {
    throw new Error(`更新后版本仍是 ${version}，期望 ${targetVersion}；最后状态：${sawStatus || '(无状态文本)'}`);
  }
  log(`[e2e] 通过：旧版已更新到 ${version}`);
}

async function main(): Promise<void> {
  if (process.platform !== 'darwin') {
    throw new Error('本脚本只在 macOS 上跑（需要 osascript / Tauri mac 安装包）');
  }
  const targetVersion = toVersion ?? (await resolveTargetVersion());
  if (compareVersions(targetVersion, fromVersion) <= 0) {
    throw new Error(`目标版本 ${targetVersion} 不大于旧版本 ${fromVersion}`);
  }
  log(`[e2e] 目标版本 ${targetVersion}，旧版本 ${fromVersion}，工作目录 ${workdir}`);
  mkdirSync(workdir, { recursive: true });
  const appPath = await prepareOldApp(fromVersion, workdir);
  log(`[e2e] 旧版安装包就绪：${appPath}（版本 ${readAppVersion(appPath)}）`);
  if (!keepRunning) {
    killPureProcesses();
    await sleep(1000);
  }
  launchApp(appPath);
  // 等待旧版进程起来
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (hasPureProcess(appPath)) break;
    await sleep(500);
  }
  if (!hasPureProcess(appPath)) {
    throw new Error('旧版 app 进程未启动');
  }
  await runUpdateFlow(appPath, targetVersion, timeoutMin);
}

main().catch((err) => {
  console.error(`[e2e] FAILED: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
