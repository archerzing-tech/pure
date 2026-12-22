// src/ui/__tests__/interjectUxPolish.test.ts
// 插话提交的即时手感补丁（2026-12-22，docs/interject-ux-polish-2026-12.md）。
// 只锁「附加手感」与「原处理流程不被改动」：裁决/回显时机与接收闸门保持
// 原样，反馈只存在于输入框自身（文案 + 短动画），不进对话流。

import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';

const main = readFileSync(new URL('../main.ts', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const styles = readFileSync(new URL('../styles.css', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const i18n = readFileSync(new URL('../../shared/i18n.ts', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const orch = readFileSync(new URL('../../coding-agent/interjectOrchestrator.ts', import.meta.url), 'utf8').replaceAll('\r\n', '\n');

describe('插话提交的输入框手感（不改处理流程）', () => {
  it('提交时 placeholder 说真话，结束后按流态收回', () => {
    expect(i18n).toContain("'input.interjectSent': '已收到，正在理解…'");
    expect(i18n).toContain("'input.interjectSent': 'Received — reading it now…'");
    expect(main).toContain("promptEl.placeholder = t('input.interjectSent');");
    // 插话路径不再误用 input.queued（那句话的含义是「等生成结束再跑」）。
    const interjectStart = main.indexOf("promptEl.placeholder = t('input.interjectSent');");
    expect(main.slice(interjectStart, interjectStart + 1600)).not.toContain("t('input.queued')");
    expect(main).toContain("promptEl.placeholder = chat.isStreaming() ? t('input.streaming') : t('input.placeholder');");
  });

  it('接收成功轻亮、闸门内二次回车轻推，且闸门本身保持原样', () => {
    expect(main).toContain('function pulseComposer(kind: \'sent\' | \'busy\'): void');
    expect(main).toContain("pulseComposer('sent');");
    expect(main).toContain("pulseComposer('busy');");
    // 接收闸门与串行语义未被移除：仍由 interjectPreparing 守门，裁决仍 await。
    expect(main).toContain('if (interjectPreparing) {');
    expect(main).toContain('interjectPreparing = true;');
    expect(main).toContain('await chat.interject(payload.fullText, payload.imagesWithThumbs, payload.attachmentDisplayText);');
  });

  it('裁决与回显时机保持原样：echo 仍在 decide 之后由各臂触发', () => {
    const decide = orch.indexOf('const decision = await this.deps.decider.decide(');
    const firstCall = orch.indexOf('echoUserBubble();');
    expect(decide).toBeGreaterThan(-1);
    expect(firstCall).toBeGreaterThan(decide);
    // 回显不提前到 interject() 入口：入口仍是「建 ack → 挂链」。
    const interjectFn = orch.slice(orch.indexOf('async interject('), orch.indexOf('private async classifyAndApply('));
    expect(interjectFn).not.toContain('this.deps.echoUser(');
    expect(interjectFn).toContain('this.chain.then(');
  });

  it('动画只在输入框自身，带 reduced-motion 关闭', () => {
    for (const cls of ['interject-sent', 'interject-busy']) {
      expect(styles).toContain(`#composer-box.${cls}`);
    }
    expect(styles).toContain('@keyframes composer-interject-sent');
    expect(styles).toContain('@keyframes composer-interject-busy');
    const reduceBlock = styles.slice(styles.indexOf('@media (prefers-reduced-motion: reduce) {\n  #composer-box.interject-sent'));
    expect(styles).toContain('  #composer-box.interject-sent,\n  #composer-box.interject-busy { animation: none; }');
    expect(reduceBlock.length).toBeGreaterThan(0);
    // 不加「处理中」状态行/队列卡之类对话流 UI（呈现层契约）。
    expect(main).not.toContain('插话处理中');
    expect(styles).not.toContain('.interject-status');
  });
});
