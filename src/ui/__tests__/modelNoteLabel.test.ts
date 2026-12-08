// src/ui/__tests__/modelNoteLabel.test.ts
// 模型方言到界面人话的映射：每条 reason 一句固定文案，认不出的标签不占位。
// 文案本身会改，所以断言只看「翻出来了、说明里点到了关键事实」。

import { describe, it, expect } from 'bun:test';
import { modelNote } from '../../shared/modelVoice';
import { describeModelNote } from '../modelNoteLabel';

const reuse = (reason: string) => modelNote('reuse', [['executed', 'false'], ['reason', reason]]);

describe('describeModelNote', () => {
  it('四种复用原因各有一句人话', () => {
    expect(describeModelNote(reuse('identical-call'))).toContain('完全相同');
    expect(describeModelNote(reuse('ran-this-turn'))).toContain('本回合');
    expect(describeModelNote(reuse('ran-earlier-turn'))).toContain('上一回合');
    expect(describeModelNote(reuse('read-this-turn'))).toContain('刚读过');
  });

  it('没见过的原因退回一句泛化说明，仍然说清「没真执行」', () => {
    expect(describeModelNote(reuse('unknown-reason'))).toContain('没有真执行');
  });

  it('非复用域的通知不占位（写入/并行的通知不进卡片）', () => {
    expect(describeModelNote(modelNote('write', [['path', 'a.ts']]))).toBe('');
    expect(describeModelNote(modelNote('parallel', [['main_writes', '3']]))).toBe('');
  });
});
