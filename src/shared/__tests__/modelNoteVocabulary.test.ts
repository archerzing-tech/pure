// src/shared/__tests__/modelNoteVocabulary.test.ts
// 方言的字段词表测试：锁定每个域实际产出的 key 与顺序。
//
// 为什么需要这一刀：界面按同名 key 取文案参数（ui/modelNoteLabel 的 field('path')
// 这类），生产端把 path 改成 file、把 kb 改成 size，界面不会报错，只会静默渲染出
// 一句带空占位的人话。词法测试（modelVoice.test.ts）只锁「一行 + k=v + 无空白」，
// 锁不住字段名。这里按真实生产者逐域比对整张 key 表，改哪边都会先红。
//
// 表的左列是唯一的期望来源：新增字段必须先改这张表，再改生产者与渲染器。

import { describe, expect, it } from 'bun:test';
import { createWriteFeedbackWatch } from '../writeFeedback';
import { beginParallelNudgeTurn, recordMainThreadWriteBytes } from '../parallelNudge';
import {
  DEDUPE_NOTE,
  REPEAT_COMMAND_NOTE,
  REPEAT_READ_NOTE,
  SESSION_REPEAT_COMMAND_NOTE,
  WHOLE_FILE_READ_NOTE,
} from '../reuseNotes';
import type { ModelNote } from '../modelVoice';

const keysOf = (note: ModelNote): string[] => note.fields.map(([key]) => key);

const REUSE_KEYS = ['executed', 'reason', 'scope', 'workspace_changed', 'next'];
const WRITE_KEYS = ['path', 'chars', 'kb', 'kind', 'cost', 'next'];
const WRITE_REWRITE_KEYS = ['path', 'chars', 'kb', 'kind', 'previous_chars', 'shrink', 'next'];
const WRITE_VERIFY_KEYS = ['path', 'chars', 'kb', 'kind', 'next'];
const WRITE_TRUNCATED_KEYS = ['path', 'chars', 'kb', 'kind', 'signal', 'next'];
const PARALLEL_KEYS = ['main_writes', 'main_bytes', 'delegations', 'cost', 'action', 'if_split', 'if_coupled'];

const writeFacts = (path: string, content: string) => ({
  toolName: 'write_file',
  args: JSON.stringify({ path, content }),
  success: true,
});

describe('方言词表：每个域产出的字段名与顺序', () => {
  it('reuse：五种复用原因共用一张字段表，只有值不同', () => {
    for (const note of [DEDUPE_NOTE, REPEAT_COMMAND_NOTE, SESSION_REPEAT_COMMAND_NOTE, REPEAT_READ_NOTE, WHOLE_FILE_READ_NOTE]) {
      expect(note.tag).toBe('reuse');
      expect(keysOf(note)).toEqual(REUSE_KEYS);
    }
  });

  it('write 首次大写入：path/chars/kb/kind/cost/next', () => {
    const watch = createWriteFeedbackWatch();
    const note = watch.noteModel(writeFacts('src/a.ts', 'x'.repeat(7_000)));
    expect(note).not.toBeNull();
    expect(keysOf(note!)).toEqual(WRITE_KEYS);
  });

  it('write 整篇重写：在首次字段后追加 previous_chars/shrink', () => {
    const watch = createWriteFeedbackWatch();
    watch.noteModel(writeFacts('src/a.ts', 'x'.repeat(7_000)));
    const rewrite = watch.noteModel(writeFacts('src/a.ts', 'y'.repeat(3_000)));
    expect(rewrite).not.toBeNull();
    expect(keysOf(rewrite!)).toEqual(WRITE_REWRITE_KEYS);
  });

  it('write 路径含空白：path_encoding 紧随 path，不改变其余字段', () => {
    const watch = createWriteFeedbackWatch();
    const note = watch.noteModel(writeFacts('docs/My Design.md', 'x'.repeat(7_000)));
    expect(note).not.toBeNull();
    expect(keysOf(note!)).toEqual(['path', 'path_encoding', 'chars', 'kb', 'kind', 'cost', 'next']);
  });

  it('write 验证脚本过大：path/chars/kb/kind/next', () => {
    const watch = createWriteFeedbackWatch();
    const note = watch.noteModel(writeFacts('tests/verify.js', 'x'.repeat(8_500)));
    expect(note).not.toBeNull();
    expect(keysOf(note!)).toEqual(WRITE_VERIFY_KEYS);
  });

  it('write 截断启发式：path/chars/kb/kind/signal/next', () => {
    const watch = createWriteFeedbackWatch();
    const note = watch.noteModel(writeFacts('data.json', '{"a":'));
    expect(note).not.toBeNull();
    expect(keysOf(note!)).toEqual(WRITE_TRUNCATED_KEYS);
  });

  it('parallel：主线直写越阈值且零委派时，字段表固定', () => {
    beginParallelNudgeTurn();
    const note = recordMainThreadWriteBytes(30_000, 4);
    expect(note).not.toBeNull();
    expect(note!.tag).toBe('parallel');
    expect(keysOf(note!)).toEqual(PARALLEL_KEYS);
  });
});
