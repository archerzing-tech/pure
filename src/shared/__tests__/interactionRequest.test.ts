// src/shared/__tests__/interactionRequest.test.ts
// 纯函数锁：请求归一化（丢弃不合法题、补 id、去重、上限）与作答文字化。

import { describe, expect, test } from 'bun:test';
import {
  defaultAnswers,
  formatInteractionAnswer,
  formatInteractionOutcome,
  missingRequiredQuestions,
  normalizeInteractionRequest,
  normalizePresentOptions,
} from '../interactionRequest';

describe('normalizeInteractionRequest', () => {
  test('rejects payloads without a usable question', () => {
    expect(normalizeInteractionRequest(null)).toBeNull();
    expect(normalizeInteractionRequest('x')).toBeNull();
    expect(normalizeInteractionRequest({})).toBeNull();
    expect(normalizeInteractionRequest({ questions: [] })).toBeNull();
    expect(normalizeInteractionRequest({ questions: [{ label: '   ' }] })).toBeNull();
  });

  test('keeps all four interaction kinds', () => {
    const request = normalizeInteractionRequest({
      title: '  配置  ',
      description: '选好就开工',
      submitLabel: '  确定  ',
      questions: [
        { id: 'model', label: '用哪个模型？', type: 'single', options: [{ label: 'A' }, { label: 'B' }] },
        { id: 'platforms', label: '启用哪些平台？', type: 'multi', options: [{ label: '飞书', description: '国内' }, { label: '钉钉' }] },
        { id: 'note', label: '补充说明', type: 'text', placeholder: '可选', multiline: true },
        { id: 'launch', label: '上线日期', type: 'date' },
      ],
    });
    expect(request).not.toBeNull();
    expect(request!.title).toBe('配置');
    expect(request!.description).toBe('选好就开工');
    expect(request!.submitLabel).toBe('确定');
    expect(request!.questions.map((question) => question.type)).toEqual(['single', 'multi', 'text', 'date']);
    expect(request!.questions[1].options).toEqual([{ label: '飞书', description: '国内' }, { label: '钉钉' }]);
    expect(request!.questions[2].multiline).toBe(true);
    expect(request!.questions[3].placeholder).toBeUndefined();
  });

  test('infers single vs text when type is omitted', () => {
    const request = normalizeInteractionRequest({
      questions: [
        { id: 'pick', label: '选一个', options: [{ label: 'A' }, { label: 'B' }] },
        { id: 'free', label: '随便说' },
      ],
    });
    expect(request!.questions[0].type).toBe('single');
    expect(request!.questions[1].type).toBe('text');
  });

  test('drops single/multi questions with fewer than two options', () => {
    expect(normalizeInteractionRequest({
      questions: [{ label: '只有一个选项', type: 'single', options: [{ label: 'A' }] }],
    })).toBeNull();
    const request = normalizeInteractionRequest({
      questions: [
        { label: '只有一个选项', type: 'single', options: [{ label: 'A' }] },
        { label: '文本题', type: 'text' },
      ],
    });
    expect(request!.questions.map((question) => question.label)).toEqual(['文本题']);
  });

  test('generates ids and de-duplicates collisions', () => {
    const request = normalizeInteractionRequest({
      questions: [
        { label: 'A', type: 'text' },
        { label: 'B', type: 'date' },
        { id: 'dup', label: 'C', type: 'text' },
        { id: 'dup', label: 'D', type: 'text' },
      ],
    });
    expect(request!.questions.map((question) => question.id)).toEqual(['q1', 'q2', 'dup', 'dup_2']);
  });

  test('caps question count and sanitizes ids', () => {
    const questions = Array.from({ length: 20 }, (_, index) => ({
      id: `bad id/${index}`,
      label: `题 ${index}`,
      type: 'text',
    }));
    const request = normalizeInteractionRequest({ questions });
    expect(request!.questions).toHaveLength(8);
    expect(request!.questions[0].id).toBe('bad_id_0');
  });

  test('falls back to default title and submit label', () => {
    const request = normalizeInteractionRequest({ questions: [{ label: 'Q', type: 'text' }] });
    expect(request!.title).toBe('需要你的选择');
    expect(request!.submitLabel).toBe('提交');
  });
});

describe('missingRequiredQuestions', () => {
  const request = normalizeInteractionRequest({
    questions: [
      { id: 'single', label: '单选', type: 'single', required: true, options: [{ label: 'A' }, { label: 'B' }] },
      { id: 'multi', label: '多选', type: 'multi', required: true, options: [{ label: 'A' }, { label: 'B' }] },
      { id: 'text', label: '文本', type: 'text', required: true },
      { id: 'date', label: '日期', type: 'date', required: true },
      { id: 'optional', label: '可选', type: 'text' },
    ],
  })!;

  test('reports every unanswered required question', () => {
    expect(missingRequiredQuestions(request, {}).map((question) => question.id))
      .toEqual(['single', 'multi', 'text', 'date']);
  });

  test('treats whitespace and empty arrays as unanswered', () => {
    expect(missingRequiredQuestions(request, {
      single: '', multi: [], text: '   ', date: '',
    }).map((question) => question.id)).toEqual(['single', 'multi', 'text', 'date']);
  });

  test('passes once required answers are present', () => {
    expect(missingRequiredQuestions(request, {
      single: 'A', multi: ['A'], text: '说明', date: '2026-12-01',
    })).toEqual([]);
  });
});

describe('formatInteractionAnswer', () => {
  const request = normalizeInteractionRequest({
    questions: [
      { id: 'model', label: '用哪个模型？', type: 'single', options: [{ label: 'A' }, { label: 'B' }] },
      { id: 'platforms', label: '启用哪些平台？', type: 'multi', options: [{ label: '飞书' }, { label: '钉钉' }] },
      { id: 'note', label: '补充说明', type: 'text' },
      { id: 'launch', label: '上线日期', type: 'date' },
    ],
  })!;

  test('renders answers as plain text lines', () => {
    expect(formatInteractionAnswer(request, {
      model: 'A',
      platforms: ['飞书', '钉钉'],
      note: '',
      launch: '2026-12-01',
    })).toBe('用户已回答：\n- 用哪个模型？：A\n- 启用哪些平台？：飞书、钉钉\n- 补充说明：（未填写）\n- 上线日期：2026-12-01');
  });

  test('keeps model-supplied text literal (no markup interpretation)', () => {
    const text = formatInteractionAnswer(request, {
      model: '<b>A</b>',
      platforms: ['<img src=x>'],
      note: 'a\nb',
      launch: '2026-12-01',
    });
    expect(text).toContain('<b>A</b>');
    expect(text).toContain('<img src=x>');
    expect(text).toContain('a\nb');
  });
});

describe('interaction outcome', () => {
  const request = normalizeInteractionRequest({
    title: '默认值',
    questions: [
      { id: 'os', label: '平台', type: 'single', default: 'macOS', options: [{ label: 'macOS' }, { label: 'Windows' }] },
      { id: 'channel', label: '渠道', type: 'multi', default: ['GitHub'], options: [{ label: 'GitHub' }, { label: '飞书' }, { label: '不存在' }] },
      { id: 'name', label: '代号', type: 'text', default: '默认代号' },
    ],
  })!;

  test('normalization keeps only defaults that match the declared options', () => {
    expect(request.questions[0].default).toBe('macOS');
    expect(request.questions[1].default).toEqual(['GitHub']);
    expect(request.questions[2].default).toBe('默认代号');
  });

  test('cancel falls back to defaults and close means no config needed', () => {
    expect(defaultAnswers(request)).toEqual({ os: 'macOS', channel: ['GitHub'], name: '默认代号' });
    expect(formatInteractionOutcome(request, { kind: 'defaults' })).toContain('按卡片默认值继续');
    expect(formatInteractionOutcome(request, { kind: 'defaults' })).toContain('macOS');
    expect(formatInteractionOutcome(request, { kind: 'closed' })).toContain('不需要这些配置');
  });
});

describe('normalizePresentOptions', () => {
  const options = [
    { label: '方案 A', description: '改动小', recommended: true },
    { label: '方案 B', description: '扩展性好' },
  ];

  test('turns options, recommendation and context into one required single-choice card', () => {
    const result = normalizePresentOptions({
      title: '落地方案',
      context: '两种可行做法',
      recommendation: '先小步上线',
      options,
    });
    expect('request' in result).toBe(true);
    if (!('request' in result)) return;
    expect(result.request.title).toBe('落地方案');
    expect(result.request.description).toContain('两种可行做法');
    expect(result.request.description).toContain('我的推荐：先小步上线');
    expect(result.request.questions).toHaveLength(1);
    expect(result.request.questions[0].type).toBe('single');
    expect(result.request.questions[0].required).toBe(true);
    expect(result.request.questions[0].options).toEqual([
      { label: '方案 A', description: '改动小', recommended: true },
      { label: '方案 B', description: '扩展性好' },
    ]);
  });

  test('requires at least two options and exactly one recommendation', () => {
    expect('error' in normalizePresentOptions({ options: [{ label: '只有一个', recommended: true }] })).toBe(true);
    expect('error' in normalizePresentOptions({ options: [{ label: 'A' }, { label: 'B' }] })).toBe(true);
    expect('error' in normalizePresentOptions({
      options: [{ label: 'A', recommended: true }, { label: 'B', recommended: true }],
    })).toBe(true);
  });
});
