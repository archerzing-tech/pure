// src/ui/streamingUiSync.ts
// 流式 UI 对账的纯判据（2026-12-24 复测判例）。
//
// 现象（session_1798097680311_3）：回合已经落定（turn_settled 写入、setStreaming(false)
// 同步执行），界面却停在「正在生成…」+ 停止按钮 + 凝固的思考计时，直到强退。
// 收尾清理本身没漏——页面在后台被系统节流/挂起时，DOM 更新与画面呈现可以脱钩，
// 回调也只落在「上一次」的状态上。唯一可信的「还在跑」来源是控制器状态
// （chat.isStreaming()），不是上一次回调留在 DOM 上的样子。
//
// 这里只回答「要不要重画」这一个问题；DOM 接线与巡检节奏留在 main.ts。

/** DOM 当前呈现的流态（停止按钮 .stopping）与控制器真实流态不一致 → 需要重画。 */
export function needsStreamingUiSync(domShowsStreaming: boolean, actualStreaming: boolean): boolean {
  return domShowsStreaming !== actualStreaming;
}
