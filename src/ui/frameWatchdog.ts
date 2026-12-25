// src/ui/frameWatchdog.ts
// 帧停自愈（2026-11-21 画面冻结判例；2026-11-28 拆掉取证写入，只留自愈）。
//
// 背景：真机上出现过「DOM 一直在更新、屏幕停在旧帧」的冻结——进程全活、CPU 0、
// 窗口 resize 生效，AX 读到的新内容比画面多。occlusion 补丁缺位时窗口被覆盖后
// 停帧 368s 不恢复，四进程全活全空闲：帧不呈现但事件链活着。这里用 rAF 计数
// 判定停帧，超过阈值就发一次原生 frame nudge（强制重布局重绘制），连发到上限
// 仍停就停手——剩下的路只有重启，不替用户做破坏性决定。
//
// 刻意不做自动重载：GUI 的引擎与转录都住在渲染进程里，重载等于杀掉进行中的回合。

import { loadTauriCore } from '../shared/tauri';

const TICK_MS = 2_000;
/** 帧停自愈阈值：rAF 连续停超过这个时长且从没 nudge 过，就发一次原生
 *  frame nudge（强制 WKWebView 重布局重绘制）。 */
export const FRAME_NUDGE_AFTER_MS = 12_000;
/** 两次 nudge 的最小间隔。 */
export const FRAME_NUDGE_EVERY_MS = 15_000;

/** nudge 决策（纯函数，测试缝）：帧停够久、且距上次 nudge 超过节流窗。
 *  不看 mut：更新了却不画恰是最强的呈现断链信号。 */
export function shouldNudge(
  deltaFrames: number,
  stalledMs: number,
  msSinceLastNudge: number,
): boolean {
  return deltaFrames === 0 && stalledMs >= FRAME_NUDGE_AFTER_MS && msSinceLastNudge >= FRAME_NUDGE_EVERY_MS;
}

/** 发一次原生重布局重绘请求（尽力而为；非 Tauri 环境静默跳过）。
 *  帧停巡检与「回到前台」补拍共用同一条路。 */
export function nudgeFrameNow(): void {
  void (async () => {
    try {
      const core = await loadTauriCore();
      await core?.invoke('webview_frame_nudge');
    } catch { /* 尽力而为 */ }
  })();
}

export function startFrameWatchdog(): void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;

  let frames = 0;
  let lastFrames = -1;
  let stalledSince = 0;
  let lastNudgeAt = 0;

  const raf = (): void => {
    frames += 1;
    requestAnimationFrame(raf);
  };
  requestAnimationFrame(raf);

  // 回到前台补一拍（2026-12-24 复测判例）：页面在后台被系统节流/挂起时，
  // 回合可能已经落定、DOM 已经翻面，画面却停在旧帧。回前台先重置停帧基准，
  // 立刻发一次原生重绘请求，不等 12s 阈值（那时可能已经过了用户紧盯的窗口）。
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    lastFrames = frames;
    stalledSince = 0;
    lastNudgeAt = 0;
    nudgeFrameNow();
  });

  setInterval(() => {
    const visible = document.visibilityState === 'visible';
    const focused = document.hasFocus();
    // 首拍只立基准就返回：没有上一拍可比时 deltaFrames 恒为 0，会被当成停帧
    // 开一段 stall。
    if (lastFrames < 0) {
      lastFrames = frames;
      return;
    }
    const deltaFrames = frames - lastFrames;
    lastFrames = frames;

    if (deltaFrames === 0 && visible && focused) {
      if (stalledSince === 0) stalledSince = Date.now();
      const stalledMs = Date.now() - stalledSince;
      const sinceLast = lastNudgeAt === 0 ? Number.MAX_SAFE_INTEGER : Date.now() - lastNudgeAt;
      if (!shouldNudge(deltaFrames, stalledMs, sinceLast)) return;
      lastNudgeAt = Date.now();
      nudgeFrameNow();
      return;
    }
    if (stalledSince !== 0) {
      stalledSince = 0;
      lastNudgeAt = 0;
    }
  }, TICK_MS);
}
