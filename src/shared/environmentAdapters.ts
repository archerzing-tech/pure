// src/shared/environmentAdapters.ts
// P3-4：环境适配层开关清单。
//
// 为什么集中：WorkBuddy 本机桥、GitHub 下载加速、网络路由脑都是面向特定
// 本机环境或特定网络环境的适配，不属于核心会话回路。这里统一登记适配项
// 与显式环境开关，核心运行时只问「这个适配是否启用」，不再把环境假设散
// 落在各处。默认保持现状（不翻硬默认值，见产品收敛计划纪律）；需要纯净
// 环境或排查故障时，用环境变量显式关闭，调用点回退到直连/最简行为。

export type EnvironmentAdapterId =
  | 'workbuddy-bridge'
  | 'github-acceleration'
  | 'network-routing';

export interface EnvironmentAdapterSpec {
  id: EnvironmentAdapterId;
  /** 显式关闭用的环境变量：值为 0/false/off 时禁用，其余（含未设置）按启用。 */
  switch: string;
  defaultEnabled: boolean;
  summary: string;
  fallback: string;
}

export const ENVIRONMENT_ADAPTERS: readonly EnvironmentAdapterSpec[] = [
  {
    id: 'workbuddy-bridge',
    switch: 'PURE_ENV_WORKBUDDY_BRIDGE',
    defaultEnabled: true,
    summary: '本机 WorkBuddy Hy4 免费模型桥（外部脚本 + launchd，不进核心进程）',
    fallback: '桥不启动；普通自定义 provider 仍按既有配置工作',
  },
  {
    id: 'github-acceleration',
    switch: 'PURE_ENV_GITHUB_ACCEL',
    defaultEnabled: true,
    summary: 'GitHub 下载前缀镜像回退链、auto 选路与节点健康学习',
    fallback: '所有 GitHub 下载回退为官方直连，不再改写或重试镜像',
  },
  {
    id: 'network-routing',
    switch: 'PURE_ENV_NET_ROUTING',
    defaultEnabled: true,
    summary: '网络路由脑：host 分类、双路时延学习与代理健康记忆',
    fallback: '直连优先，仅保留通用反向代理兜底；不写入学习表',
  },
] as const;

function envOf(env?: Record<string, string | undefined>): Record<string, string | undefined> | undefined {
  return env ?? (typeof process !== 'undefined' ? process.env : undefined);
}

/** 关闭开关口径与仓库其他 kill switch 一致：只认 0/false/off，非法值按默认。 */
export function envAdapterFlagDisabled(
  switchName: string,
  env = envOf(),
): boolean {
  const raw = String(env?.[switchName] ?? '').trim().toLowerCase();
  return raw === '0' || raw === 'false' || raw === 'off';
}

export function environmentAdapterEnabled(
  id: EnvironmentAdapterId,
  env = envOf(),
): boolean {
  const spec = ENVIRONMENT_ADAPTERS.find((adapter) => adapter.id === id);
  if (!spec) return false;
  if (!spec.defaultEnabled) return false;
  return !envAdapterFlagDisabled(spec.switch, env);
}

export function environmentAdapterSpec(id: EnvironmentAdapterId): EnvironmentAdapterSpec {
  const spec = ENVIRONMENT_ADAPTERS.find((adapter) => adapter.id === id);
  if (!spec) throw new Error(`Unknown environment adapter: ${id}`);
  return spec;
}

export function environmentAdapterStatus(env = envOf()): Array<{
  id: EnvironmentAdapterId;
  switch: string;
  enabled: boolean;
  summary: string;
  fallback: string;
}> {
  return ENVIRONMENT_ADAPTERS.map((adapter) => ({
    id: adapter.id,
    switch: adapter.switch,
    enabled: environmentAdapterEnabled(adapter.id, env),
    summary: adapter.summary,
    fallback: adapter.fallback,
  }));
}

export function workbuddyBridgeEnabled(env = envOf()): boolean {
  return environmentAdapterEnabled('workbuddy-bridge', env);
}

export function githubAccelerationEnabled(env = envOf()): boolean {
  return environmentAdapterEnabled('github-acceleration', env);
}

export function networkRoutingEnabled(env = envOf()): boolean {
  return environmentAdapterEnabled('network-routing', env);
}
