// 支级写账 overlay 的桌面开关（B-P3a-2b/3）：CLI 侧只有 PURE_BRANCH_OVERLAY=1，
// 这里锁桌面端同样的一跳——设置页控件 → config.branchOverlay → CodingAgent，
// 且缺省必须是关（写透），否则既有委派行为会被悄悄改掉。

import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';

const read = (rel: string): string => readFileSync(new URL(rel, import.meta.url), 'utf8');

describe('设置页 · 支级写账 overlay 开关', () => {
  it('控件在通用页，带中英文文案', () => {
    const html = read('../../../index.html');
    const general = html.indexOf('data-page="general"');
    const block = html.indexOf('data-i18n="general.branchOverlay"');
    expect(general).toBeGreaterThan(-1);
    expect(block).toBeGreaterThan(general);
    expect(html).toContain('id="cfg-branch-overlay"');
    expect(html).toContain('data-i18n="general.branchOverlay.hint"');

    const i18n = read('../../shared/i18n.ts');
    // 两个语言各两个键；少一个就会出现 data-i18n 原样显示。
    expect(i18n).toContain("'general.branchOverlay':");
    expect(i18n).toContain("'general.branchOverlay.hint':");
  });

  it('设置页读回、保存都接上 branchOverlay，且缺省为 false', () => {
    const src = read('../settings.ts');
    expect(src).toContain("'#cfg-branch-overlay'");
    expect(src).toContain("branchOverlayEl.checked = cfg.branchOverlay === true");
    expect(src).toContain("branchOverlay: (document.getElementById('cfg-branch-overlay') as HTMLInputElement | null)?.checked ?? false");

    const config = read('../config.ts');
    expect(config).toContain('branchOverlay?: boolean;');
    expect(config).toContain('branchOverlay: false,');
  });

  it('GUI 的工具包装层透传两个支级端口（读基线 + 合并原子写）', () => {
    const chat = read('../chat.ts');
    // 包装层只转发显式写出的方法；漏一个，CodingAgent 的运行时探测就失败。
    expect(chat).toContain('readBranchFile: (pathArg, maxBytes) => inner.readBranchFile(pathArg, maxBytes),');
    expect(chat).toContain('readCurrent: (pathArg) => inner.readCurrent(pathArg),');
    expect(chat).toContain('atomicWrite: (pathArg, content) => inner.atomicWrite(pathArg, content),');
    expect(chat).toContain('atomicRemove: (pathArg) => inner.atomicRemove(pathArg),');
  });

  it('桌面端把开关传给 CodingAgent，与 CLI 环境变量是同一语义', () => {
    const chat = read('../chat.ts');
    const start = chat.indexOf('const codingAgent = new CodingAgent({');
    const end = chat.indexOf('this.codingAgentRef = codingAgent;', start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    expect(chat.slice(start, end)).toContain('branchOverlay: config.branchOverlay === true,');
  });
});
