// src/shared/evolutionSwitch.ts
// P3-3：自进化/睡眠反思从默认常驻改为 opt-in。
//
// 为什么改默认：后台反思、睡眠编排、记忆写入与生成物装载会在每个会话里
// 持续产生成本与隐性状态变化；多数用户没有主动要求，也难以事后审计。
// 默认关闭后，显式技能沉淀（「把这个做法沉淀成技能」）仍是用户可触发、
// 产物可读可删的默认路径；记忆健康分与归因/回滚保留不动。
//
// CLI 侧 opt-in 有两个来源：config.skills.evolution === true（GUI 设置同源）
// 或环境变量 PURE_EVOLUTION_ENABLED=1；旧的 PURE_EVOLUTION_DISABLED=1
// 继续作为强制关闭（优先级最高）。

export const EVOLUTION_ENABLED_ENV = 'PURE_EVOLUTION_ENABLED';
export const EVOLUTION_DISABLED_ENV = 'PURE_EVOLUTION_DISABLED';

function envOf(): Record<string, string | undefined> | undefined {
  return typeof process !== 'undefined' ? process.env : undefined;
}

/** 环境变量是否显式要求关闭进化层（兼容旧 kill switch）。 */
export function evolutionForceDisabled(env = envOf()): boolean {
  return env?.[EVOLUTION_DISABLED_ENV] === '1';
}

/** 环境变量是否显式 opt-in 进化层。 */
export function evolutionEnvOptedIn(env = envOf()): boolean {
  if (evolutionForceDisabled(env)) return false;
  return env?.[EVOLUTION_ENABLED_ENV] === '1';
}

/** 统一判据：显式关闭 > 配置开启 > 环境变量开启 > 默认关闭。 */
export function evolutionOptedIn(
  configValue: boolean | undefined,
  env = envOf(),
): boolean {
  if (evolutionForceDisabled(env)) return false;
  if (configValue === true) return true;
  return env?.[EVOLUTION_ENABLED_ENV] === '1';
}
