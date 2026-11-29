// src/channels/rasterize/chromeCandidates.ts
// Platform candidate lists for finding a usable Chrome/Chromium. Zero node
// imports (no path/fs/os) — imported by the browser tool and therefore in the
// WebView bundle (see cdpSession.ts for why that matters). The lists are
// literal strings with separators baked in; no join() needed. env reads are
// guarded with a typeof check because the WebView has no `process`.

const MAC_CANDIDATES = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
];

const LINUX_CANDIDATES = [
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/snap/bin/chromium',
];

// Windows 上「装了 Chrome 却找不到」有两个常见来源，都补在这里：
//   1. 非管理员安装落在 %LOCALAPPDATA%，Program Files 里根本没有；
//   2. 机器上只有 Edge（Windows 10/11 常在场），它同样是 Chromium 内核。
// %LOCALAPPDATA% 由宿主端展开（WebView 里没有 process.env），见 find_chrome /
// resolveExecutable；别的平台上这些字面量自然 miss。
const WIN_CANDIDATES = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  '%LOCALAPPDATA%\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe',
  '%LOCALAPPDATA%\\BraveSoftware\\Brave-Browser\\Application\\brave.exe',
];

// 裸名候选交给宿主按 PATH 解析。Windows 侧必须带上 `.exe` 的几种写法：
// 进程内拼路径不会自动套 PATHEXT，`chrome` 在 Windows 上永远不是一个文件。
const WHICH_NAMES = [
  'google-chrome',
  'google-chrome-stable',
  'chromium',
  'chromium-browser',
  'chrome',
  'chrome.exe',
  'msedge',
  'msedge.exe',
  'brave-browser',
  'brave',
];

/** 展开候选里的 `%VAR%`（Windows 用户级安装点）。WebView 里没有 process.env，
 *  展开不出来就原样返回——那条路最终由 Rust 侧的 find_chrome 展开。 */
export function expandEnvTokens(raw: string): string {
  if (typeof process === 'undefined' || !raw.includes('%')) return raw;
  return raw.replace(/%([A-Za-z_][A-Za-z0-9_]*)%/g, (whole, name: string) => {
    const value = process.env[name];
    return typeof value === 'string' && value.length > 0 ? value : whole;
  });
}

/** 平台候选表单源：browser 工具（tools/impl/browser.ts）经 runtime 原语探测
 * 时传的是**全平台并集**——impl 层不碰 process.platform（WebView 里没有
 * process），exists 探测天然平台盲：别的平台的路径在本机自然 miss。env 读
 * 取带 typeof 防御，宿主端之外静默跳过。 */
export function allChromeCandidates(): { paths: string[]; whichNames: string[] } {
  const envPaths = typeof process !== 'undefined'
    ? [process.env.PURE_CHROME_PATH, process.env.CHROME_PATH].filter((p): p is string => Boolean(p))
    : [];
  return {
    paths: [...envPaths, ...MAC_CANDIDATES, ...LINUX_CANDIDATES, ...WIN_CANDIDATES],
    whichNames: [...WHICH_NAMES],
  };
}
