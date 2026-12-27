// src/ui/__tests__/modelNoteLabel.test.ts
// 模型方言到界面人话的映射：每个域一条固定文案，未知域给占位而不是静默丢弃。
// 文案本身会改，所以断言只看「翻出来了、说明里点到了关键事实」。

import { describe, it, expect } from 'bun:test';
import { buildModelNote, MODEL_NOTE_TAGS, modelNote } from '../../shared/modelVoice';
import { describeModelNote, LABELED_NOTE_TAGS } from '../modelNoteLabel';

const reuse = (reason: string) => modelNote('reuse', [['executed', 'false'], ['reason', reason]]);

describe('describeModelNote', () => {
  it('复用原因各有一句人话', () => {
    expect(describeModelNote(reuse('identical-call'))).toContain('完全相同');
    expect(describeModelNote(reuse('ran-this-turn'))).toContain('本回合');
    expect(describeModelNote(reuse('ran-earlier-turn'))).toContain('上一回合');
    expect(describeModelNote(reuse('read-this-turn'))).toContain('刚读过');
    expect(describeModelNote(reuse('whole-file-read-this-turn'))).toContain('整读');
  });

  it('没见过的原因退回一句泛化说明，仍然说清「没真执行」', () => {
    expect(describeModelNote(reuse('unknown-reason'))).toContain('没有真执行');
  });

  it('写入通知翻成成本事实，含空白路径可读', () => {
    const first = buildModelNote('write', [
      ['path', 'docs/My%20Design.md'],
      ['kb', '7KB'],
      ['kind', 'first'],
    ]);
    expect(describeModelNote(first)).toContain('大写入');
    expect(describeModelNote(first)).toContain('docs/My Design.md');
    const rewrite = buildModelNote('write', [
      ['path', 'a.ts'],
      ['kb', '3KB'],
      ['kind', 'rewrite'],
    ]);
    expect(describeModelNote(rewrite)).toContain('整篇重写');
  });

  it('验证脚本过大与截断提示各有专属人话', () => {
    const verify = buildModelNote('write', [
      ['path', 'tests/verify.js'],
      ['kb', '8.5KB'],
      ['kind', 'verify-script'],
    ]);
    expect(describeModelNote(verify)).toContain('验证脚本偏大');
    const truncated = buildModelNote('write', [
      ['path', 'index.html'],
      ['kb', '12KB'],
      ['kind', 'truncated'],
      ['signal', 'html-unclosed'],
    ]);
    expect(describeModelNote(truncated)).toContain('可能缺尾');
    expect(describeModelNote(truncated)).toContain('html-unclosed');
  });

  it('并行通知翻成「直写了几个文件、零委派」', () => {
    const note = buildModelNote('parallel', [['main_writes', '4'], ['main_bytes', '28KB']]);
    const text = describeModelNote(note);
    expect(text).toContain('4 个文件');
    expect(text).toContain('零委派');
  });

  it('未知域给可辨认占位，不静默丢弃（结构化与字符串两条路径）', () => {
    const note = buildModelNote('future-domain', [['x', '1']]);
    for (const text of [describeModelNote(note), describeModelNote(note.raw)]) {
      expect(text).toContain('系统提示');
      expect(text).toContain('future-domain');
    }
  });

  it('audience=model 的通知界面保持安静', () => {
    const note = buildModelNote('write', [['path', 'a.ts'], ['kind', 'first']], 'model');
    expect(describeModelNote(note)).toBe('');
  });

  it('每个白名单域都有渲染器：新增 tag 不补译文会在这里先红', () => {
    for (const tag of MODEL_NOTE_TAGS) {
      expect(LABELED_NOTE_TAGS).toContain(tag);
      // 字段缺失也要给出一句可读的话，而不是空串。
      expect(describeModelNote(buildModelNote(tag, [['x', '1']])).length).toBeGreaterThan(0);
    }
  });

  it('写入域没见过的 kind 退回泛提示，不丢这条通知', () => {
    const note = buildModelNote('write', [['path', 'a.ts'], ['kb', '2KB'], ['kind', 'append']]);
    expect(describeModelNote(note)).toContain('a.ts');
  });
});
