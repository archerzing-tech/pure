// src/shared/__tests__/modelVoice.test.ts
// 模型侧方言的形状是契约：一行、标签、键值对、值里没有空白。界面拆解只认白名单
// 标签，否则工具输出里恰好长得像通知的行会被从卡片上吞掉。

import { describe, it, expect } from 'bun:test';
import {
  buildModelNote,
  isModelNote,
  modelNote,
  modelNoteField,
  parseModelNoteLine,
  parseNoteLineShape,
  splitModelNotes,
  stripTrailingModelNotes,
  stripTrailingNoteLines,
} from '../modelVoice';

describe('modelNote', () => {
  it('一行一事实：标签 + 键值对，字段用 · 分隔', () => {
    const note = modelNote('reuse', [
      ['executed', 'false'],
      ['reason', 'identical-call'],
    ]);
    expect(note).toBe('[reuse] executed=false · reason=identical-call');
    expect(note.split('\n')).toHaveLength(1);
  });

  it('值里出现空白直接报错，不静默改写', () => {
    expect(() => modelNote('reuse', [['next', 'change the call']])).toThrow();
  });

  it('标签只允许小写与连字符', () => {
    expect(() => modelNote('Reuse', [['executed', 'false']])).toThrow();
  });
});

describe('modelNoteField', () => {
  it('按 key 取值，取不到返回 undefined', () => {
    const note = modelNote('write', [['path', 'src/a.ts'], ['kind', 'rewrite']]);
    expect(modelNoteField(note, 'kind')).toBe('rewrite');
    expect(modelNoteField(note, 'chars')).toBeUndefined();
  });
});

describe('splitModelNotes', () => {
  it('把尾部通知与正文拆开，正文保持原样', () => {
    const note = modelNote('reuse', [['executed', 'false'], ['reason', 'ran-this-turn']]);
    const { body, notes } = splitModelNotes(`hello\nworld\n\n${note}`);
    expect(body).toBe('hello\nworld');
    expect(notes).toEqual([note]);
  });

  it('只有通知没有正文时不留下空行', () => {
    const note = modelNote('reuse', [['executed', 'false']]);
    const { body, notes } = splitModelNotes(`\n\n${note}`);
    expect(body).toBe('');
    expect(notes).toHaveLength(1);
  });

  it('标签不在白名单里的「像通知」的行不拆（工具输出可能恰好长这样）', () => {
    const { body, notes } = splitModelNotes('[info] code=0\nreal output');
    expect(notes).toHaveLength(0);
    expect(body).toContain('[info] code=0');
  });

  it('isModelNote 只认白名单标签', () => {
    expect(isModelNote('[reuse] executed=false')).toBe(true);
    expect(isModelNote('[info] executed=false')).toBe(false);
    expect(isModelNote('[reuse] 这条没有键值对')).toBe(false);
  });
});

describe('stripTrailingModelNotes（回放路径）', () => {
  it('落盘正文尾部的通知原文被去掉，回放不把方言漏给人', () => {
    const note = modelNote('reuse', [['executed', 'false'], ['reason', 'ran-this-turn']]);
    const stored = `file now 1200 bytes\n\n${note}`;
    expect(stripTrailingModelNotes(stored)).toBe('file now 1200 bytes');
  });

  it('正文中间同形行与白名单外标签都保留', () => {
    const mid = '[write] path=a.ts · kind=first';
    const stored = `${mid}\nreal output\n\n[info] code=0`;
    expect(stripTrailingModelNotes(stored)).toBe(stored);
  });

  it('没有通知时原样返回（不重排空白）', () => {
    expect(stripTrailingModelNotes('plain output\n')).toBe('plain output\n');
  });
});

describe('结构化通知', () => {
  it('buildModelNote 保留 tag/字段顺序/原文，默认 audience=user', () => {
    const note = buildModelNote('reuse', [['executed', 'false'], ['reason', 'identical-call']]);
    expect(note.tag).toBe('reuse');
    expect(note.fields).toEqual([['executed', 'false'], ['reason', 'identical-call']]);
    expect(note.raw).toBe('[reuse] executed=false · reason=identical-call');
    expect(note.audience).toBe('user');
    expect(buildModelNote('reuse', [['a', '1']], 'model').audience).toBe('model');
  });

  it('parseModelNoteLine 还原白名单通知，非白名单返回 undefined', () => {
    const parsed = parseModelNoteLine('[write] path=a.ts · kb=3KB · kind=rewrite');
    expect(parsed?.tag).toBe('write');
    expect(parsed?.fields).toEqual([['path', 'a.ts'], ['kb', '3KB'], ['kind', 'rewrite']]);
    expect(parseModelNoteLine('[info] code=0')).toBeUndefined();
    expect(parseModelNoteLine('not a note')).toBeUndefined();
  });

  it('parseNoteLineShape 认形状不认白名单，给字符串兜底翻占位', () => {
    const note = parseNoteLineShape('[future-domain] x=1 · y=2');
    expect(note?.tag).toBe('future-domain');
    expect(note?.fields).toEqual([['x', '1'], ['y', '2']]);
    expect(parseNoteLineShape('not a note')).toBeUndefined();
  });

  it('stripTrailingNoteLines 只去尾部通知，正文中间同形行保留', () => {
    const note = buildModelNote('reuse', [['executed', 'false'], ['reason', 'identical-call']]);
    const text = `[reuse] executed=false · reason=identical-call\nreal body\n\n${note.raw}`;
    const stripped = stripTrailingNoteLines(text, [note]);
    // 中间那行是工具真实输出，不能被当成通知删掉。
    expect(stripped).toContain('[reuse] executed=false · reason=identical-call\nreal body');
    expect(stripped.endsWith(note.raw)).toBe(false);
  });
});
