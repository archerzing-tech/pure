// src/ui/__tests__/modelSwitchNoticeUi.test.ts
// 会话内模型切换披露 + 恢复入口的接线锚定（2026-12-24 审计 backlog 五.3）。
// chat.ts/main.ts 是副作用大模块，按 composerStopButton.test.ts 先例锁结构事实；
// 判据本身由 modelSwitchNotice.test.ts 覆盖。

import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';

const chat = readFileSync(new URL('../chat.ts', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const main = readFileSync(new URL('../main.ts', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const styles = readFileSync(new URL('../styles.css', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const i18n = readFileSync(new URL('../../shared/i18n.ts', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const store = readFileSync(new URL('../store.ts', import.meta.url), 'utf8').replaceAll('\r\n', '\n');

describe('模型/供应商切换的会话内披露 + 恢复入口（2026-12-24）', () => {
  it('chat.ts：每回合按实际发出的 (provider, model) 判定切换并披露，首回合不提示', () => {
    expect(chat).toContain("import { detectModelSwitch, type ModelIdentity, type ModelSwitch } from '../shared/modelSwitchNotice';");
    expect(chat).toMatch(/const sentModel: ModelIdentity = \{ provider: config\.provider, model: config\.model \};[\s\S]{0,200}const modelSwitch = detectModelSwitch\(this\.lastSentModel, sentModel\);[\s\S]{0,120}if \(modelSwitch\) this\.showModelSwitchNotice\(modelSwitch\);/);
    expect(chat).toContain('private showModelSwitchNotice(sw: ModelSwitch): void');
    expect(chat).toContain("t('chat.modelSwitched'");
    expect(chat).toContain("button.className = 'model-restore-btn';");
    expect(chat).toContain("t('chat.modelRestore'");
  });

  it('chat.ts：提醒显示 4s 后自动消失，并从状态行账上同步摸走（2026-12-26 要求）', () => {
    expect(chat).toContain('const MODEL_SWITCH_NOTICE_MS = 4_000;');
    // 先播淡出动画，再摘 DOM（removeStatusLine 只销账）并销 statusLines 记录。
    expect(chat).toContain('const STATUS_ROW_FADE_MS = 320;');
    expect(chat).toMatch(/setTimeout\(\(\) => \{[\s\S]{0,600}row\.classList\.add\('status-row-fade-out'\);[\s\S]{0,200}row\.remove\(\);\s*this\.removeStatusLine\(bubble\);[\s\S]{0,60}\}, STATUS_ROW_FADE_MS\);/);
    expect(styles).toContain('.bubble-row.status.status-row-fade-out {');
    expect(styles).toContain('prefers-reduced-motion: reduce');
    // 4s 到点前已落盘的快照也不能带着它复活：入账即标 transient，快照/载入都过滤。
    expect(chat).toMatch(/this\.addStatusBubble\(text, false, false, 'info'\);[\s\S]{0,180}noticeRecord\.transient = true;/);
    expect(store).toContain('transient?: boolean;');
    expect(store).toMatch(/statusLines\.filter\(line => !line\.transient\)/);
    expect(store).toMatch(/snapshot\.statusLines \?\? \[\]\)\.filter\(line => !line\.transient/);
  });

  it('chat.ts：恢复按钮写回本会话覆盖表（不经全局配置），基准同步回切换前', () => {
    expect(chat).toMatch(/this\.lastSentModel = \{ \.\.\.sw\.from \};[\s\S]{0,120}this\.applySessionModel\?\.\(sw\.from\.provider, sw\.from\.model\);/);
    expect(chat).toMatch(/applySessionModel: \(provider, model\) => \{[\s\S]{0,140}this\.sessionModels\.set\(sessionId, \{ provider, model \}\);[\s\S]{0,120}this\.modelChangedCb\?\.\(provider, model\);/);
    expect(chat).toContain('onSessionModelChanged(fn: (provider: string, model: string) => void): void');
  });

  it('main.ts：恢复落地后刷新选择器/侧栏并 toast 确认', () => {
    expect(main).toMatch(/chat\.onSessionModelChanged\(\(_provider, model\) => \{[\s\S]{0,200}populateComposerSelects\(\);[\s\S]{0,80}updateSidebarModel\(\);[\s\S]{0,160}chat\.modelRestored/);
  });

  it('中英文案精简（同供应商只列模型名）且按钮样式到位', () => {
    expect(i18n).toContain("'chat.modelSwitched': '模型已切换：{from} → {to}'");
    expect(i18n).toContain("'chat.modelSwitched': 'Model switched: {from} → {to}'");
    expect(i18n).toContain("'chat.modelRestore': '恢复 {model}'");
    expect(i18n).toContain("'chat.modelRestore': 'Restore {model}'");
    expect(i18n).toContain("'chat.modelRestored': '已恢复：{model}'");
    expect(i18n).not.toContain('本会话模型已切换');
    expect(chat).toContain('const providerChanged = sw.from.provider !== sw.to.provider;');
    expect(chat).toMatch(/providerChanged\s*\? `\$\{customProviderLabel[^\n]+\} · \$\{id\.model\}`\s*:\s*id\.model/);
    expect(styles).toContain('.model-restore-btn {');
  });
});
