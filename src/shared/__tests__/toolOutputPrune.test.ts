import { describe, expect, it, afterEach } from 'bun:test';
import {
  TOOL_PRUNE_ABSOLUTE_TRIGGER_TOKENS,
  TOOL_PRUNE_HEAD_CHARS,
  TOOL_PRUNE_KEEP_RECENT_MESSAGES,
  TOOL_PRUNE_MIN_CHARS,
  TOOL_PRUNE_TAIL_CHARS,
  TOOL_PRUNE_TRIGGER_SHARE,
  estimateTranscriptTokens,
  pruneOldToolOutputs,
  toolPruneEnabled,
} from '../toolOutputPrune';
import type { Message } from '../types';

function toolMsg(content: string, toolName = 'execute_command'): Message {
  return { role: 'tool', content, toolName, toolCallId: `t_${Math.random()}` };
}

function transcriptWithBigOutputs(): Message[] {
  const messages: Message[] = [{ role: 'system', content: 'sys' }, { role: 'user', content: '做这个任务' }];
  // 4 条旧的超大输出 + 若干小消息，再加尾巴（最近 N 条不动）
  for (let i = 0; i < 4; i++) messages.push(toolMsg('H'.repeat(6_000) + 'M'.repeat(30_000) + 'T'.repeat(6_000)));
  for (let i = 0; i < TOOL_PRUNE_KEEP_RECENT_MESSAGES; i++) messages.push({ role: 'assistant', content: `step ${i}` });
  return messages;
}

describe('pruneOldToolOutputs — 过半窗口的旧大输出裁剪', () => {
  it('窗口充裕且转录不大时不动（返回原数组身份）', () => {
    const messages = transcriptWithBigOutputs();
    const out = pruneOldToolOutputs(messages, 1_000_000);
    expect(out.messages).toBe(messages);
    expect(out.prunedCount).toBe(0);
  });

  it('大窗口也按绝对水位裁旧大输出：1M 窗口不等于 50 万 token 才动手', () => {
    // 149 轮会话的形状：1M 窗口里每发 7 万 token，旧输出每轮重发。
    const messages: Message[] = [{ role: 'system', content: 'sys' }, { role: 'user', content: '任务' }];
    // 每发 ≈6.36 万 est token（分字符类估算）；旧 /4 口径下的 52k 字符只值 13k。
    for (let i = 0; i < 5; i++) messages.push(toolMsg('H'.repeat(8_000) + 'M'.repeat(54_000) + 'T'.repeat(8_000)));
    for (let i = 0; i < TOOL_PRUNE_KEEP_RECENT_MESSAGES; i++) messages.push({ role: 'assistant', content: `step ${i}` });
    expect(estimateTranscriptTokens(messages)).toBeGreaterThan(TOOL_PRUNE_ABSOLUTE_TRIGGER_TOKENS);

    const out = pruneOldToolOutputs(messages, 1_000_000);

    expect(out.prunedCount).toBe(5);
    expect(String(out.messages[2].content)).toContain('were pruned from the middle');
  });

  it('过半窗口时把旧大输出裁成头尾，保留骨架', () => {
    const messages = transcriptWithBigOutputs();
    const est = estimateTranscriptTokens(messages);
    const windowTokens = Math.ceil(est / TOOL_PRUNE_TRIGGER_SHARE) - 1; // 刚好过半
    const out = pruneOldToolOutputs(messages, windowTokens);
    expect(out.prunedCount).toBe(4);
    expect(out.messages).not.toBe(messages);
    const pruned = out.messages[2] as Message;
    const body = String(pruned.content);
    expect(body.startsWith('H'.repeat(TOOL_PRUNE_HEAD_CHARS))).toBe(true);
    expect(body.endsWith('T'.repeat(TOOL_PRUNE_TAIL_CHARS))).toBe(true);
    expect(body).toContain('were pruned from the middle');
    expect(body.length).toBeLessThan(messages[2].content.length);
    expect(out.reclaimedChars).toBeGreaterThan(0);
  });

  it('小于体量线的工具输出不动', () => {
    const messages: Message[] = [
      { role: 'system', content: 'sys' },
      toolMsg('x'.repeat(TOOL_PRUNE_MIN_CHARS)),
      ...Array.from({ length: TOOL_PRUNE_KEEP_RECENT_MESSAGES }, () => ({ role: 'user' as const, content: 'y'.repeat(40_000) })),
    ];
    const out = pruneOldToolOutputs(messages, 100); // 必然过半
    expect(out.prunedCount).toBe(0);
    expect(out.messages).toBe(messages);
  });

  it('最近几条消息里的工具输出不动', () => {
    const messages: Message[] = [
      { role: 'system', content: 'sys' },
      ...Array.from({ length: TOOL_PRUNE_KEEP_RECENT_MESSAGES }, () => ({ role: 'user' as const, content: 'z'.repeat(40_000) })),
      toolMsg('big'.repeat(3_000)),
    ];
    const out = pruneOldToolOutputs(messages, 100);
    expect(out.prunedCount).toBe(0);
  });

  it('读取/检索类工具的旧大输出不做头尾裁剪（留给 L1 占位 + 大纲回填）', () => {
    const readMsg = toolMsg('R'.repeat(10_000), 'read_file');
    const searchMsg = toolMsg('{"matches":[' + 'S'.repeat(6_000) + ']}', 'code_searcher');
    const cmdMsg = toolMsg('C'.repeat(10_000), 'execute_command');
    const messages: Message[] = [
      { role: 'system', content: 'sys' },
      readMsg,
      searchMsg,
      cmdMsg,
      ...Array.from({ length: TOOL_PRUNE_KEEP_RECENT_MESSAGES }, () => ({ role: 'assistant' as const, content: 'step' })),
    ];
    const out = pruneOldToolOutputs(messages, 100);
    expect(out.prunedCount).toBe(1);
    expect(out.messages[1]).toBe(readMsg);
    expect(out.messages[2]).toBe(searchMsg);
    expect(String(out.messages[3].content)).toContain('were pruned from the middle');
  });

  it('窗口未知/为零时不动', () => {
    const messages = transcriptWithBigOutputs();
    expect(pruneOldToolOutputs(messages, 0).messages).toBe(messages);
    expect(pruneOldToolOutputs(messages, Number.NaN).messages).toBe(messages);
  });

  it('旧的图片附件会被摘掉（read_file 截图也摘），最近的消息不动', () => {
    const img = { dataUrl: 'data:image/png;base64,' + 'A'.repeat(8_000), mimeType: 'image/png' };
    const oldShot: Message = { role: 'tool', content: 'Screenshot saved', toolName: 'read_file', toolCallId: 't_img', images: [img] };
    const recentShot: Message = { role: 'tool', content: 'Screenshot saved', toolName: 'read_file', toolCallId: 't_img2', images: [img] };
    const messages: Message[] = [
      { role: 'system', content: 'sys' },
      oldShot,
      ...Array.from({ length: TOOL_PRUNE_KEEP_RECENT_MESSAGES - 1 }, () => ({ role: 'assistant' as const, content: 'step' })),
      recentShot,
    ];
    const out = pruneOldToolOutputs(messages, 100);
    expect(out.prunedCount).toBe(1);
    const pruned = out.messages[1] as Message;
    expect(pruned.images).toBeUndefined();
    expect(String(pruned.content)).toContain('image attachment(s)');
    expect((out.messages[out.messages.length - 1] as Message).images).toHaveLength(1);
  });
});

describe('阶段 4 开关', () => {
  const orig = process.env.PURE_TOOL_PRUNE;
  afterEach(() => {
    if (orig === undefined) delete process.env.PURE_TOOL_PRUNE; else process.env.PURE_TOOL_PRUNE = orig;
  });

  it('默认开，PURE_TOOL_PRUNE=0 关', () => {
    delete process.env.PURE_TOOL_PRUNE;
    expect(toolPruneEnabled()).toBe(true);
    process.env.PURE_TOOL_PRUNE = '0';
    expect(toolPruneEnabled()).toBe(false);
  });
});
