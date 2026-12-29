// src/shared/hostEnv.ts
// 运行时环境变量读取：Vite 在 GUI 构建时把源码里的字面量 `process.env` 替换成
// 构建期常量 `{}`，所以桌面端即使启动前垫了 globalThis.process.env 也读不到
// PURE_* 开关（2026-12-29 真机判例：PURE_DESKTOP_APP_TOOLKIT=1 未被读取）。
// 统一经 globalThis.process 访问，绕开构建期替换；CLI / Node / 测试里
// globalThis.process 就是真 process，行为不变。

export type HostEnv = Record<string, string | undefined>;

export function hostEnv(): HostEnv | undefined {
  const g = globalThis as { process?: { env?: HostEnv } };
  return g.process?.env;
}
