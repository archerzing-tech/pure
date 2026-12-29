// src/ui/boot.ts
// 为什么先垫 process.env 再加载主模块：Tauri WebView 没有 Node 的 process 全局，
// shared/ 里用 `typeof process !== 'undefined'` 守卫的 PURE_* 开关在 GUI 里全是
// 默认值，只有 CLI/Node 生效（2026-12-29 真机判例：open --env
// PURE_DESKTOP_APP_TOOLKIT=1 启动后工作档工具数仍是 36，未出现 7 个可选工具）。
// 启动时先经 IPC 取回 Rust 进程的 PURE_* 变量挂到 globalThis.process.env 上，
// 保证 TauriToolAdapter / toolDefs 等模块首次求值时就读到。
// 不依赖 isTauriRuntime 预探测（它的缓存/注入时机可能早于 __TAURI_INTERNALS__
// 就绪）：直接尝试 invoke，非 Tauri（浏览器 dev/测试）失败就按默认值继续。
// 已有 process 垫片时只合并 env，不覆盖其他字段。
// 只补 env 不补 platform：现有代码在没有 process 时走的是跨平台兜底分支，
// 补 platform 会改变既有 UI 行为。

async function boot(): Promise<void> {
  const g = globalThis as unknown as {
    process?: { env?: Record<string, string>; [key: string]: unknown };
  };
  try {
    const core = await import('@tauri-apps/api/core');
    const env = await core.invoke<Record<string, string>>('pure_env_flags');
    if (g.process && typeof g.process === 'object') {
      g.process.env = { ...(g.process.env ?? {}), ...env };
    } else {
      g.process = { env };
    }
  } catch {
    // 非 Tauri 运行时（浏览器 dev/测试）或 IPC 不可用：按默认值启动。
  }
  await import('./main');
}

void boot();
