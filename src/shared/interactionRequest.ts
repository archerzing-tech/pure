// src/shared/interactionRequest.ts
// ask_user 的请求/作答契约（2026-11-30）：模型给出问题，桌面端画成内联
// 卡片，用户提交后还原成纯文字。校验与「作答 → 文字」都放在这里，UI 只做
// DOM——这样工具结果、历史回放和测试读的是同一份口径。
//
// 四种题型是同一张表单的四种控件：single（单选）/ multi（多选）/ text
// （文本输入，可多行）/ date（日历，值恒为 YYYY-MM-DD）。

export type InteractionQuestionType = 'single' | 'multi' | 'text' | 'date';

export interface InteractionOption {
  label: string;
  description?: string;
}

export interface InteractionQuestion {
  /** DOM name；模型可省略，归一化时补 q1..qN 并对重名去重。 */
  id: string;
  label: string;
  type: InteractionQuestionType;
  options?: InteractionOption[];
  placeholder?: string;
  multiline?: boolean;
  required?: boolean;
}

export interface InteractionRequest {
  title: string;
  description?: string;
  questions: InteractionQuestion[];
  submitLabel: string;
}

/** 题 id → 作答：单选/文本/日历是 string，多选是 string[]。 */
export type InteractionAnswers = Record<string, string | string[]>;

const MAX_QUESTIONS = 8;
const MAX_OPTIONS = 12;
const MAX_LABEL_CHARS = 200;
const MAX_TITLE_CHARS = 120;
const MAX_DESCRIPTION_CHARS = 500;
const MAX_ANSWER_CHARS = 4000;
const ID_UNSAFE = /[^A-Za-z0-9_-]+/g;

function text(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function normalizeId(raw: unknown, index: number): string {
  const cleaned = text(raw, 64).replace(ID_UNSAFE, '_').replace(/^_+|_+$/g, '');
  return cleaned || `q${index + 1}`;
}

function normalizeOptions(raw: unknown): InteractionOption[] {
  if (!Array.isArray(raw)) return [];
  const options: InteractionOption[] = [];
  for (const item of raw.slice(0, MAX_OPTIONS)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const row = item as Record<string, unknown>;
    const label = text(row.label, MAX_LABEL_CHARS);
    if (!label) continue;
    const description = text(row.description, MAX_LABEL_CHARS);
    options.push(description ? { label, description } : { label });
  }
  return options;
}

function normalizeType(raw: unknown, optionCount: number): InteractionQuestionType {
  if (raw === 'single' || raw === 'multi' || raw === 'text' || raw === 'date') return raw;
  // 省略 type 时按形状推断：有选项 = 单选，没有 = 文本。日历必须显式声明，
  // 否则一个写着「日期」的普通输入会被猜成日历。
  return optionCount >= 2 ? 'single' : 'text';
}

/**
 * 把模型给的 JSON 归一化成可渲染的请求；不合法返回 null（工具层据此回一条
 * 可行动的错误，而不是画一张空卡片）。
 */
export function normalizeInteractionRequest(raw: unknown): InteractionRequest | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const rawQuestions = Array.isArray(obj.questions) ? obj.questions : [];
  const questions: InteractionQuestion[] = [];
  const usedIds = new Set<string>();
  for (const [index, item] of rawQuestions.slice(0, MAX_QUESTIONS).entries()) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const row = item as Record<string, unknown>;
    const label = text(row.label, MAX_LABEL_CHARS);
    if (!label) continue;
    const options = normalizeOptions(row.options);
    const type = normalizeType(row.type, options.length);
    // 单选/多选少于两个选项没有「选择」可言：不画只有一个按钮的列表，直接
    // 丢弃该题，让模型按工具错误重发。
    if ((type === 'single' || type === 'multi') && options.length < 2) continue;
    let id = normalizeId(row.id, index);
    if (usedIds.has(id)) {
      let suffix = 2;
      while (usedIds.has(`${id}_${suffix}`)) suffix += 1;
      id = `${id}_${suffix}`;
    }
    usedIds.add(id);
    const question: InteractionQuestion = { id, label, type };
    if (type === 'single' || type === 'multi') question.options = options;
    if (type === 'text' || type === 'date') {
      const placeholder = text(row.placeholder, MAX_LABEL_CHARS);
      if (placeholder) question.placeholder = placeholder;
    }
    if (type === 'text' && row.multiline === true) question.multiline = true;
    if (row.required === true) question.required = true;
    questions.push(question);
  }
  if (questions.length === 0) return null;
  const title = text(obj.title, MAX_TITLE_CHARS);
  const description = text(obj.description, MAX_DESCRIPTION_CHARS);
  const submitLabel = text(obj.submitLabel, 20);
  return {
    title: title || '需要你的选择',
    ...(description ? { description } : {}),
    questions,
    submitLabel: submitLabel || '提交',
  };
}

/** 必填题里还没答的题：UI 在提交前拦一次，不把空答案交回模型。 */
export function missingRequiredQuestions(
  request: InteractionRequest,
  answers: InteractionAnswers,
): InteractionQuestion[] {
  return request.questions.filter((question) => {
    if (!question.required) return false;
    const value = answers[question.id];
    if (Array.isArray(value)) return value.length === 0;
    return typeof value !== 'string' || value.trim().length === 0;
  });
}

/**
 * 作答 → 对话里的文字。单选/日历/文本原样，多选用顿号连接；没答的可选题
 * 明确写「（未填写）」，让模型知道那是跳过而不是空字符串。
 */
export function formatInteractionAnswer(
  request: InteractionRequest,
  answers: InteractionAnswers,
): string {
  const lines = request.questions.map((question) => {
    const raw = answers[question.id];
    const value = Array.isArray(raw)
      ? raw.join('、')
      : typeof raw === 'string'
        ? raw.trim().slice(0, MAX_ANSWER_CHARS)
        : '';
    return `- ${question.label}：${value || '（未填写）'}`;
  });
  return `用户已回答：\n${lines.join('\n')}`;
}
