// src/shared/environmentProbe.ts
// 静态机器环境事实的纯归一化与渲染（阶段 1 固定上下文可测性）。
//
// 为什么单独拆出：GUI 的 sys_info 探针结果原来在 chat.ts 里用正则现场解析，
// 无法在不启动 Tauri 的情况下验证「重启后同一台机器产出逐字节相同」。
// 这里只做确定性归一化（空白折叠 + 固定字段顺序），不改探针内容、不把任何
// 环境内容搬回 system——结果仍由宿主放进 user-turn 的 environmentFacts 分区。

import { buildShellContext } from './shellEnv';

/** 折叠空白并去首尾空格：探针输出里的换行/多空格不能影响环境事实的字节形状。 */
export function normalizeProbeValue(value: string | undefined | null): string {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

export interface ParsedSysInfoEnvironment {
  runtimes: string;
  network: string;
  os: string;
}

/** 从 Rust `sys_info` 文本提取稳定字段（runtimes / network / os）。
 *  time/ip/location 等易变字段刻意不取；它们每回合变化，混进静态环境事实
 *  会打断跨会话的稳定文本。 */
export function parseSysInfoEnvironment(raw: string): ParsedSysInfoEnvironment {
  const read = (label: string): string => {
    const match = raw.match(new RegExp(`^${label}:\\s*(.+)$`, 'm'));
    return normalizeProbeValue(match?.[1]);
  };
  return {
    runtimes: read('runtimes'),
    network: read('network'),
    os: read('os'),
  };
}

/** 运行时清单环境事实（与历史 chat.ts 文案逐字一致，仅去掉外层换行）。 */
export function formatEnvironmentRuntimesContext(runtimes: string): string {
  const value = normalizeProbeValue(runtimes);
  return value
    ? `Environment runtimes (installed on this machine): ${value}. Use the actual versions above when the task depends on a runtime or tool version (e.g. writing a package.json engines field, a requirements.txt, or a CI/git workflow), and assume a tool is NOT installed when it is absent from this list.`
    : '';
}

/** 网络环境事实（文案与历史 chat.ts 逐字一致；CLI 无设置页，用无后缀变体）。 */
export function formatEnvironmentNetworkContext(
  network: string,
  surface: 'gui' | 'cli' = 'gui',
): string {
  const value = normalizeProbeValue(network);
  if (!value) return '';
  const proxyHint = surface === 'cli'
    ? 'when proxy is enabled.'
    : 'when proxy is enabled in Settings → 网络代理.';
  return `Environment network (this machine): ${value}. Use it to choose what will actually work: if international is blocked, prefer domestic search engines (cn.bing.com / sogou / baidu / 360) and domestic sources, and expect Google/DuckDuckGo to fail; if a system/env proxy is listed, requests route through it ${proxyHint}`;
}

export interface StaticEnvironmentFactsInput {
  runtimes?: string;
  network?: string;
  os?: string;
}

export interface StaticEnvironmentFactsOptions {
  surface?: 'gui' | 'cli';
}

/** 静态机器环境事实的固定顺序拼装：runtime → network → shell。 */
export function formatStaticEnvironmentFacts(
  input: StaticEnvironmentFactsInput,
  options: StaticEnvironmentFactsOptions = {},
): string {
  const parts: string[] = [];
  const runtimes = formatEnvironmentRuntimesContext(input.runtimes ?? '');
  const network = formatEnvironmentNetworkContext(input.network ?? '', options.surface ?? 'gui');
  const shell = buildShellContext(normalizeProbeValue(input.os)).trim();
  if (runtimes) parts.push(runtimes);
  if (network) parts.push(network);
  if (shell) parts.push(shell);
  return parts.join('\n\n');
}

/** 从组装后的 user turn 里抽出静态机器环境分区文本（供前缀观测哈希）。
 *  <task_context> 里还有逐回合时间行/事件 facts；只取以静态环境三行开头的
 *  块。后续回合被 WorldStateRenderer 替换成指针时返回 undefined（无新事实）。 */
export function extractStaticEnvironmentFacts(userPrompt: string): string | undefined {
  const match = userPrompt.match(/<task_context>([\s\S]*?)<\/task_context>/);
  if (!match) return undefined;
  const chunks = match[1]!.split(/\n{2,}/)
    .map((chunk) => chunk.trim())
    .filter((chunk) =>
      chunk.startsWith('Environment runtimes (')
      || chunk.startsWith('Environment network (')
      || chunk.startsWith('Environment shell ('));
  if (chunks.length === 0) return undefined;
  return chunks.join('\n\n');
}
