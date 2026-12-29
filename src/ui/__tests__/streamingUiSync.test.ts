// src/ui/__tests__/streamingUiSync.test.ts
// 回合落定后界面停在「正在生成…」的对账接线（2026-12-24 复测新增问题 1）。
// main.ts 是副作用大模块，按 composerStopButton.test.ts 先例用源码锚定锁结构。

import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { needsStreamingUiSync } from '../streamingUiSync';

const main = readFileSync(new URL('../main.ts', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const watchdog = readFileSync(new URL('../frameWatchdog.ts', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const chat = readFileSync(new URL('../chat.ts', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const rustLib = readFileSync(new URL('../../../src-tauri/src/desktop_shell.rs', import.meta.url), 'utf8').replaceAll('\r\n', '\n');

describe('流式 UI 对账判据', () => {
  it('DOM 呈现与控制器绝对状态不一致才重画', () => {
    expect(needsStreamingUiSync(true, false)).toBe(true);
    expect(needsStreamingUiSync(false, true)).toBe(true);
    expect(needsStreamingUiSync(true, true)).toBe(false);
    expect(needsStreamingUiSync(false, false)).toBe(false);
  });
});

describe('界面停在「正在生成…」的对账接线（2026-12-24 复测判例）', () => {
  it('main.ts：以停止按钮 .stopping 对照 chat.isStreaming()，回前台/焦点/巡检都触发', () => {
    expect(main).toContain("import { needsStreamingUiSync } from './streamingUiSync';");
    expect(main).toContain("btn.classList.contains('stopping')");
    expect(main).toContain('chat.onStreamingStateChange(applyStreamingUi)');
    expect(main).toMatch(/window\.addEventListener\('focus', reconcileStreamingUi\)/);
    expect(main).toMatch(/visibilitychange[\s\S]{0,200}reconcileStreamingUi\(\)/);
    expect(main).toMatch(/setInterval\([\s\S]{0,160}reconcileStreamingUi\(\)[\s\S]{0,60}\}, 2000\)/);
  });

  it('frameWatchdog.ts：回到前台重置停帧基准并立即发原生重绘请求', () => {
    expect(watchdog).toContain('export function nudgeFrameNow()');
    expect(watchdog).toMatch(/visibilitychange[\s\S]{0,260}nudgeFrameNow\(\)/);
  });

  it('chat.ts：流式 UI 回调抛错不得打断收尾链，并进错误台账', () => {
    const body = chat.match(/private setStreaming\(v: boolean\) \{[\s\S]*?\n  \}/)?.[0] ?? '';
    expect(body).toContain('try {');
    expect(body).toContain('this.onStreamingChange?.(v);');
    expect(body).toContain('recordGuiLedgerEntry({');
    expect(body).toContain('if (!v) this.roundClose.scheduleDispatch();');
  });

  it('lib.rs：运行中始终持有 App Nap 断言（不再等窗口隐藏才持有）', () => {
    const fn = rustLib.match(/fn update_nap_guard[\s\S]*?\n\}/)?.[0] ?? '';
    expect(fn).toContain('if running > 0 {');
    expect(fn).not.toContain('hidden');
  });
});
