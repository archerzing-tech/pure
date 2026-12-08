// src/ui/statsNarrative.ts
// 统计面板顶部「本会话小结」的渲染层。句子在 shared/sessionNarrative 里生成
// （纯函数，可断言），这里只套壳与转义——与进化仪表盘那段摘要同一分工。
//
// 面板很窄（右侧 ~220px），所以不复制仪表盘那张大卡：一行标题 + 一枚徽标 + 短
// 要点，字号比面板里其他标签高一档，靠语气色而不是字号抢注意力。

import { escapeHtml } from '../shared/html';
import type { SessionNarrative } from '../shared/sessionNarrative';

export function renderSessionNarrative(narrative: SessionNarrative): string {
  const bullets = narrative.bullets.map((line) => `<li>${escapeHtml(line)}</li>`).join('');
  return `<div class="stats-story" data-tone="${narrative.tone}">
    <div class="stats-story-head">
      <span class="stats-story-headline">${escapeHtml(narrative.headline)}</span>
      <span class="stats-story-verdict">${escapeHtml(narrative.verdict)}</span>
    </div>
    <ul class="stats-story-list">${bullets}</ul>
  </div>`;
}
