// src/adapter/node/runtime.ts
// 运行时探测与命令辅助：版本/网络摘要/本地时间/系统代理、symlink 检查、
// 命令超时与输出落盘、abort 控制器。从 NodeToolAdapter.ts 原样拆出（P4-1）。

import { basename, dirname, isAbsolute, join, normalize, resolve as pathResolve, relative as pathRelative, sep } from 'node:path';
import { createReadStream, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import * as http from 'node:http';
import * as https from 'node:https';
import { spawn } from 'node:child_process';
import { expandTilde, resolveWorkspacePath, type PathPolicyFs } from '../../tools/impl/pathPolicy';
import { cliFetch, hostMatchesNoProxy, isPrivateHost, parseProxy } from '../../shared/cliFetch';
import { BROWSER_UA } from '../../shared/platformUa';
export const nodePathPolicyFs: PathPolicyFs = {
  canonicalize: (p) => realpathSync(p),
  exists: (p) => existsSync(p),
  symlinkMeta: (p) => {
    const s = lstatSync(p, { throwIfNoEntry: false });
    return s ? { isSymlink: s.isSymbolicLink() } : null;
  },
  isDir: (p) => statSync(p, { throwIfNoEntry: false })?.isDirectory() ?? false,
};

export function isRipgrepUnavailable(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /\brg\b/i.test(message) && /(?:enoent|no such file|not found|executable|failed to spawn)/i.test(message);
}

/** Probe installed runtime versions (node / bun / python3 / rustc / git --version),
 * mirroring detect_runtime_versions in src-tauri/src/lib.rs. python3 prints
 * to stderr, so both streams are checked. Never throws. The result is cached
 * per process: runtimes cannot change mid-run, so repeated sys_info calls
 * must not re-spawn the five subprocesses. */
export function detectRuntimeVersions(): string[] {
  if (cachedRuntimeVersions === null) cachedRuntimeVersions = probeRuntimeVersions();
  return cachedRuntimeVersions;
}

export let cachedRuntimeVersions: string[] | null = null;

/** Directories where user-installed runtimes commonly live, missing from a
 * minimal inherited PATH (GUI-launched processes / IDE terminals). Mirrors
 * Rust probe_extra_path_dirs; missing entries are simply skipped. */
export function extraProbePathDirs(): string[] {
  const home = process.env.HOME ?? '';
  const dirs = [
    '/opt/homebrew/bin',
    '/usr/local/bin',
    `${home}/.bun/bin`,
    `${home}/.volta/bin`,
    `${home}/.local/bin`,
    `${home}/.cargo/bin`,
  ];
  // nvm: ~/.nvm/versions/node/<version>/bin — every installed version.
  try {
    for (const entry of readdirSync(`${home}/.nvm/versions/node`, { withFileTypes: true })) {
      if (entry.isDirectory()) dirs.push(`${home}/.nvm/versions/node/${entry.name}/bin`);
    }
  } catch {}
  // fnm: ~/.local/share/fnm/node-versions/<version>/installation/bin.
  try {
    for (const entry of readdirSync(`${home}/.local/share/fnm/node-versions`, { withFileTypes: true })) {
      if (entry.isDirectory()) dirs.push(`${home}/.local/share/fnm/node-versions/${entry.name}/installation/bin`);
    }
  } catch {}
  // asdf: ~/.asdf/installs/{nodejs,bun}/<version>/bin.
  for (const tool of ['nodejs', 'bun']) {
    try {
      for (const entry of readdirSync(`${home}/.asdf/installs/${tool}`, { withFileTypes: true })) {
        if (entry.isDirectory()) dirs.push(`${home}/.asdf/installs/${tool}/${entry.name}/bin`);
      }
    } catch {}
  }
  return dirs;
}

/** PATH for runtime probes: inherited PATH plus the user-install directories
 * above (deduplicated, extras first so a user's nvm node wins over the system
 * node). Mirrors Rust probe_path. Windows inherits the full system PATH
 * (separated by `;`), so it returns the inherited PATH deduped as-is. */
export function extendedProbePath(): string {
  const sep = process.platform === 'win32' ? ';' : ':';
  const inherited = (process.env.PATH ?? '').split(sep).filter(Boolean);
  // Windows inherits the full system PATH; the per-user runtime dirs below
  // are Unix-only (mirrors Rust probe_extra_path_dirs).
  const extras = process.platform === 'win32' ? [] : extraProbePathDirs();
  const parts: string[] = [];
  for (const dir of extras) {
    if (!inherited.includes(dir) && !parts.includes(dir)) parts.push(dir);
  }
  parts.push(...inherited);
  // Dedupe the whole list — the inherited PATH may already repeat entries.
  return [...new Set(parts)].join(sep);
}

export function probeRuntimeVersions(): string[] {
  const out: string[] = [];
  // The CLI usually inherits a full PATH, but a parent launcher (IDE
  // integrated terminal, GUI-spawned process) may pass a minimal one that
  // misses nvm/bun/volta/fnm/asdf/Homebrew installs (mirrors Rust).
  const probeEnv = process.platform === 'win32'
    ? undefined
    : { ...process.env, PATH: extendedProbePath() };
  for (const [label, args] of [
    ['node', ['--version']],
    ['bun', ['--version']],
    ['python3', ['--version']],
    ['rustc', ['--version']],
    ['git', ['--version']],
  ] as const) {
    let version = 'not installed';
    try {
      const r = Bun.spawnSync({ cmd: [label, ...args], stdout: 'pipe', stderr: 'pipe', env: probeEnv });
      if (r.exitCode === 0) {
        // Collapse internal whitespace/newlines: version output lands in the
        // system prompt verbatim, so multi-line banners must not break out of
        // the context sentence (also mirrors the chat.ts first-line regex).
        const text = (new TextDecoder().decode(r.stdout).trim() || new TextDecoder().decode(r.stderr).trim()).replace(/\s+/g, ' ');
        if (text) version = text;
      }
    } catch {}
    out.push(`${label}: ${version}`);
  }
  return out;
}

// ── Network environment for sys_info / prompt injection ──
// Mirrors the Rust sys_info `network:` line: system proxy (macOS scutil),
// env proxy vars, connected VPNs, and live direct reachability. The sync
// summary is exported for the CLI prompt pre-seed; sys_info additionally
// probes reachability (async fetch) so the on-demand tool reports it fresh.
export const PROXY_ENV_VARS = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy', 'NO_PROXY', 'no_proxy'];

export function spawnSyncOutput(cmd: string, args: string[]): string {
  try {
    const r = Bun.spawnSync({ cmd: [cmd, ...args], stdout: 'pipe', stderr: 'pipe' });
    if (r.exitCode === 0) return new TextDecoder().decode(r.stdout);
  } catch {}
  return '';
}

/** Value of `key:` in macOS `scutil --proxy` / `--nc list` output. */
export function scutilValue(output: string, key: string): string {
  for (const line of output.split('\n')) {
    const idx = line.indexOf(':');
    if (idx < 0) continue;
    if (line.slice(0, idx).trim() === key) return line.slice(idx + 1).trim();
  }
  return '';
}

/** macOS system proxy as `scheme://host:port` (same precedence as the Rust
 * parse_scutil_proxy: HTTPS → HTTP → SOCKS). Non-macOS: "not detected". */
export function detectSystemProxySync(): string {
  if (process.platform !== 'darwin') return 'not detected';
  const out = spawnSyncOutput('scutil', ['--proxy']);
  if (!out) return 'not detected';
  for (const [enable, hostKey, portKey, scheme] of [
    ['HTTPSEnable', 'HTTPSProxy', 'HTTPSPort', 'http://'],
    ['HTTPEnable', 'HTTPProxy', 'HTTPPort', 'http://'],
    ['SOCKSEnable', 'SOCKSProxy', 'SOCKSPort', 'socks5://'],
  ] as const) {
    if (scutilValue(out, enable) !== '1') continue;
    const host = scutilValue(out, hostKey);
    if (!host) continue;
    const port = scutilValue(out, portKey);
    return port ? `${scheme}${host}:${port}` : `${scheme}${host}`;
  }
  return 'none';
}

/** Connected VPN service names (macOS `scutil --nc list`); "not detected" on
 * other platforms. */
export function detectVpnSync(): string {
  if (process.platform !== 'darwin') return 'not detected';
  const out = spawnSyncOutput('scutil', ['--nc', 'list']);
  const names: string[] = [];
  for (const line of out.split('\n')) {
    if (!line.includes('(Connected)')) continue;
    const name = line.split('(Connected)')[1]?.trim();
    if (name) names.push(name);
  }
  return names.length ? `${names.join(', ')} (connected)` : 'none';
}

/** Raw standard proxy env vars as `NAME=value` pairs; "none" when unset. */
export function detectEnvProxySummary(): string {
  const parts: string[] = [];
  for (const name of PROXY_ENV_VARS) {
    const value = process.env[name]?.trim();
    if (value) parts.push(`${name}=${value}`);
  }
  return parts.length ? parts.join(' ') : 'none';
}

/** Sync network summary (no live reachability — that needs async fetch and
 * belongs to sys_info). Exported so the CLI reuses it for its system prompt,
 * keeping the prompt pre-seed and sys_info output consistent. Cached per
 * process: the underlying probes spawn subprocesses (scutil / networksetup),
 * and the summary cannot change mid-run. */
export function detectNetworkSummary(): string {
  if (cachedNetworkSummary === null) {
    cachedNetworkSummary = `proxy: ${detectSystemProxySync()}; env: ${detectEnvProxySummary()}; vpn: ${detectVpnSync()}`;
  }
  return cachedNetworkSummary;
}

export let cachedNetworkSummary: string | null = null;

/** Probe connectivity to a domestic and an international endpoint (2s bound
 * each, in parallel). Note: fetch() honors HTTP(S)_PROXY env vars, so on a
 * machine with env proxies set this reflects the env-proxy-routed view — the
 * CLI normally has none set, and the prompt pre-seed reports them separately.
 * Mirrors Rust probe_reachability. The result is cached for REACH_TTL_MS:
 * reachability is network-state that changes slowly (VPN / proxy toggles),
 * and the 2s probe must not re-run on every sys_info call. */
export async function detectReachability(): Promise<string> {
  const now = Date.now();
  if (cachedReach && now - cachedReach.at < REACH_TTL_MS) return cachedReach.value;
  const probe = async (url: string): Promise<boolean> => {
    try {
      const res = await cliFetch(url, { headers: { 'User-Agent': BROWSER_UA }, signal: AbortSignal.timeout(2000) });
      return res.ok;
    } catch {
      return false;
    }
  };
  const [domestic, international] = await Promise.all([
    probe('https://www.baidu.com/'),
    probe('https://www.google.com/generate_204'),
  ]);
  const value = `domestic ${domestic ? 'ok' : 'blocked'}, international ${international ? 'ok' : 'blocked'}`;
  cachedReach = { at: now, value };
  return value;
}

export let cachedReach: { at: number; value: string } | null = null;
export const REACH_TTL_MS = 300_000;

/** Local time as "YYYY-MM-DD HH:MM:SS TZ" — the Rust sys_info shape
 *  (detect_current_time, `date +%Y-%m-%d %H:%M:%S %Z`), via Intl so no
 *  subprocess is needed. Pure on `now` for the format lock. */
export function detectLocalTimeLine(now: Date, tz: string): string {
  const p2 = (n: number) => String(n).padStart(2, '0');
  const tzAbbr = new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'short' })
    .formatToParts(now).find((part) => part.type === 'timeZoneName')?.value ?? tz;
  return `${now.getFullYear()}-${p2(now.getMonth() + 1)}-${p2(now.getDate())} ${p2(now.getHours())}:${p2(now.getMinutes())}:${p2(now.getSeconds())} ${tzAbbr}`;
}

/** Character encoding implied by the locale (en_US.UTF-8 → UTF-8). Modern
 * macOS/Linux default to UTF-8; Windows ANSI code pages are not probed. */
export function detectLocaleEncoding(locale: string): string {
  const dot = locale.indexOf('.');
  if (dot >= 0) {
    const enc = locale.slice(dot + 1).trim();
    if (enc) return enc.toUpperCase();
  }
  return 'UTF-8';
}

/** Redact the identifying tail of an IP so sys_info never leaks the exact
 * public address to the model backend. IPv4 → last octet; IPv6 → last hextet. */
export function maskIp(ip: string): string {
  if (!ip) return 'unknown';
  if (ip.includes(':')) {
    const first = ip.split(':')[0];
    return first ? `${first}:…` : 'unknown';
  }
  const idx = ip.lastIndexOf('.');
  return idx > 0 ? `${ip.slice(0, idx)}.x` : 'unknown';
}

/** Public IP + city geolocation for sys_info (mirrors Rust detect_ip_geo).
 * Fetched ONCE per process and cached — the public IP is city-stable for the
 * CLI run, so repeated sys_info calls must not re-probe the backends. */
export let cachedIpGeoLine: Promise<string> | null = null;

export function detectIpGeoLine(): Promise<string> {
  if (!cachedIpGeoLine) {
    cachedIpGeoLine = fetchIpGeoLine();
  }
  return cachedIpGeoLine;
}

/** The raw IP is masked; city/region/country/timezone are the useful parts. */
export async function fetchIpGeoLine(): Promise<string> {
  const backends = [
    'https://ipwho.is/',
    'https://ipinfo.io/json',
    'http://ip-api.com/json/?lang=zh-CN',
  ];
  for (const url of backends) {
    let data: any;
    try {
      const res = await cliFetch(url, { headers: { 'User-Agent': BROWSER_UA }, signal: AbortSignal.timeout(3000) });
      if (!res.ok) continue;
      data = await res.json();
    } catch {
      continue;
    }
    const get = (keys: string[]): string => {
      for (const k of keys) {
        const v = data?.[k];
        if (typeof v === 'string' && v.trim() && v !== 'unknown') return v.trim();
      }
      return '';
    };
    const city = get(['city']);
    const region = get(['region', 'regionName']);
    const country = get(['country', 'country_name']);
    const timezone = get(['timezone']);
    const ip = get(['ip', 'query']);
    if (!city && !timezone) continue;
    const parts = [maskIp(ip)];
    const loc = [city, region, country].filter(Boolean);
    if (loc.length) parts.push(loc.join(', '));
    if (timezone) parts.push(timezone);
    return parts.join(' · ');
  }
  return 'unknown (offline or all geolocation backends blocked)';
}

export function hasSymlinkComponent(base: string, filePath: string): boolean {
  const candidate = pathResolve(base, filePath);
  // Workspace confinement removed: outside-workspace paths are allowed, so only
  // an ACTUAL symlink component within the path is a reason to refuse. Paths
  // inside the workspace walk their relative components (catches middle-component
  // symlinks like workspace/link -> elsewhere); outside paths only check the
  // deepest existing ancestor itself, so harmless system symlink ancestors
  // (/var -> /private/var on macOS) are never flagged.
  const rel = pathRelative(base, candidate);
  if (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) {
    let current = base;
    for (const component of rel.split(sep)) {
      if (!component || component === '.') continue;
      current = join(current, component);
      try {
        if (lstatSync(current).isSymbolicLink()) return true;
      } catch {
        break;
      }
    }
    return false;
  }
  // Outside the workspace: only the deepest existing ancestor can be a symlink.
  let existing = candidate;
  while (!existsSync(existing)) {
    const parent = dirname(existing);
    if (parent === existing) break;
    existing = parent;
  }
  try {
    return lstatSync(existing).isSymbolicLink();
  } catch {
    return false;
  }
}

// ── execute_command 强化（2026-11-08 电脑端操作能力 P1）──

export const COMMAND_TIMEOUT_DEFAULT_MS = 120_000;
export const COMMAND_TIMEOUT_MAX_MS = 600_000;
/** >30k 的 stdout/stderr 全文落盘，返回体只带头尾预览+路径（CC 同款形态）。 */
export const OUTPUT_INLINE_LIMIT = 30_000;
export const OUTPUT_PREVIEW_CHARS = 2_000;

export function clampCommandTimeoutMs(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return COMMAND_TIMEOUT_DEFAULT_MS;
  return Math.min(Math.max(Math.round(raw), 1000), COMMAND_TIMEOUT_MAX_MS);
}

/** cwd 解析：绝对路径直接用（绝对性判 isAbsolute——startsWith('/') 在
 * Windows 把 C:\ 误判为相对，bun-windows 判例）；相对路径拼 workspace。
 * 返回 string=校验错误文案，返回对象=可用 cwd。 */
export function resolveCommandCwd(raw: unknown, workspace: string): { value: string } | string {
  const arg = typeof raw === 'string' ? raw.trim() : '';
  if (!arg) return { value: workspace };
  const expanded = expandTilde(arg);
  const cwd = isAbsolute(expanded) ? pathResolve(expanded) : pathResolve(workspace, expanded);
  try {
    if (!statSync(cwd).isDirectory()) return `cwd is not a directory: ${cwd}`;
  } catch {
    return `cwd does not exist: ${cwd}`;
  }
  return { value: cwd };
}

export function spillOversizeOutput(text: string, label: string): { text: string; spillFile?: string } {
  if (text.length <= OUTPUT_INLINE_LIMIT) return { text };
  const spillFile = join(tmpdir(), `pure-tool-output-${Date.now()}-${label}.log`);
  try {
    writeFileSync(spillFile, text);
    return {
      text: `${text.slice(0, OUTPUT_PREVIEW_CHARS)}\n...[snip]...\n${text.slice(-OUTPUT_PREVIEW_CHARS)}\n[${label} truncated: ${text.length} chars total — full output saved to ${spillFile} (read_file to see all)]`,
      spillFile,
    };
  } catch {
    // 落盘失败退化为头尾预览：可用性优先，不让 spill 失败丢掉整段输出。
    return { text: `${text.slice(0, OUTPUT_PREVIEW_CHARS)}\n...[snip]...\n${text.slice(-OUTPUT_PREVIEW_CHARS)}\n[${label} truncated: ${text.length} chars total (spill failed)]` };
  }
}

export function createAbortController(parent: AbortSignal | undefined, timeoutMs: number): {
  signal: AbortSignal;
  abort: () => void;
  cleanup: () => void;
} {
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (parent?.aborted) controller.abort();
  else parent?.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return {
    signal: controller.signal,
    abort: () => controller.abort(),
    cleanup: () => {
      clearTimeout(timer);
      parent?.removeEventListener('abort', onAbort);
    },
  };
}
