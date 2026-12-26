// src/ui/__tests__/artifactRevisionWiring.test.ts
// 2026-12-26 用户反馈的接线锚定：修订回合产物校正必须发生在渲染/落盘前，
// 且恢复会话要回灌历史产物，否则重载后的修订回合识别不出网页项目或上一版文档。

import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';

const chat = readFileSync(new URL('../chat.ts', import.meta.url), 'utf8').replaceAll('\r\n', '\n');

describe('修订回合产物卡接线', () => {
  it('回合开始快照历史产物，Completed 收尾先 reconcile 再决定是否显示/落盘', () => {
    expect(chat).toContain('const priorSessionArtifacts: ArtifactItem[] = this.sessionArtifacts.map((a) => ({ ...a }));');
    expect(chat).toMatch(/const reconciled = reconcileTurnArtifacts\(turnArtifacts, \{[\s\S]{0,180}userRequest: userText,[\s\S]{0,120}priorArtifacts: priorSessionArtifacts,/);
    expect(chat).toContain('turnArtifacts.splice(0, turnArtifacts.length, ...reconciled);');
    const reconcileAt = chat.indexOf('const reconciled = reconcileTurnArtifacts(turnArtifacts,');
    const renderAt = chat.indexOf('const turnHasNewArtifacts =');
    expect(reconcileAt).toBeGreaterThan(-1);
    expect(renderAt).toBeGreaterThan(reconcileAt);
  });

  it('恢复会话时从 events 与 transcript 两条通道回灌 sessionArtifacts 并避免重复显示目录卡', () => {
    expect(chat).toMatch(/for \(const event of snapshot\.events \?\? \[\]\) hydrateArtifacts\(event\.artifacts\);/);
    expect(chat).toMatch(/for \(const entry of snapshot\.transcript \?\? \[\]\) hydrateArtifacts\(entry\.artifacts\);/);
    expect(chat).toContain('this.projectDirectoryShown = this.sessionArtifacts.length > 0;');
  });
});
