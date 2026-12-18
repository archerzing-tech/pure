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
  /** 模型自荐选项：卡片上加「推荐」徽标，用户仍可改选其他项。 */
  recommended?: boolean;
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
  /** 用户取消（不是关闭）时采用的默认值；单选/多选是选项 label，文本/日历是字符串。 */
  default?: string | string[];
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
    const option: InteractionOption = description ? { label, description } : { label };
    if (row.recommended === true) option.recommended = true;
    options.push(option);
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
    const rawDefault = row.default;
    if (type === 'multi' && Array.isArray(rawDefault)) {
      const valid = rawDefault.filter((v): v is string => typeof v === 'string' && options.some((o) => o.label === v));
      if (valid.length) question.default = valid;
    } else if (typeof rawDefault === 'string') {
      if (type === 'single' && options.some((o) => o.label === rawDefault)) question.default = rawDefault;
      if (type === 'text' || type === 'date') question.default = rawDefault;
    }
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

/**
 * present_options 的入参 → 统一的单选卡请求。
 * 模型必须列出至少两个方案，并把恰好一个标为 recommended（自己的推荐）；
 * 缺推荐或标了多个都拒掉，让模型重新组织，而不是把没有倾向的清单丢给用户。
 */
export function normalizePresentOptions(
  raw: unknown,
): { request: InteractionRequest } | { error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { error: 'present_options 参数必须是 JSON 对象。' };
  }
  const obj = raw as Record<string, unknown>;
  const options = normalizeOptions(obj.options);
  if (options.length < 2) {
    return { error: 'present_options 至少需要 2 个带 label 的选项。' };
  }
  const recommendedCount = options.filter((option) => option.recommended).length;
  if (recommendedCount !== 1) {
    return { error: 'present_options 必须且只能把 1 个选项标为 recommended: true（你的推荐）。' };
  }
  const title = text(obj.title, MAX_TITLE_CHARS) || '请选择方案';
  const context = text(obj.context ?? obj.description, MAX_DESCRIPTION_CHARS);
  const recommendation = text(obj.recommendation, MAX_DESCRIPTION_CHARS);
  const questionLabel = text(obj.question, MAX_LABEL_CHARS) || '选择落地方案';
  const submitLabel = text(obj.submitLabel, 20) || '按所选方案继续';
  const parts = [context, recommendation ? `我的推荐：${recommendation}` : ''].filter(Boolean);
  return {
    request: {
      title,
      ...(parts.length ? { description: parts.join('\n\n') } : {}),
      submitLabel,
      questions: [{
        id: 'choice',
        label: questionLabel,
        type: 'single',
        options,
        required: true,
      }],
    },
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

/**
 * 卡片的三种收场：提交作答、取消（按上游给的默认值）、关闭（这些配置不需要）。
 * 取消与关闭是两种语义，必须分开回给模型；否则用户「关掉这张卡」会被误读成
 * 「用户选了默认项」，模型照默认跑，而用户本意是不用这些参数。
 */
export type InteractionOutcome =
  | { kind: 'answers'; answers: InteractionAnswers }
  | { kind: 'defaults' }
  | { kind: 'closed' };

/** 取消时采用的默认值：没给默认的题留空，由 formatInteractionAnswer 写「未填写」。 */
export function defaultAnswers(request: InteractionRequest): InteractionAnswers {
  const answers: InteractionAnswers = {};
  for (const question of request.questions) {
    answers[question.id] = question.default ?? (question.type === 'multi' ? [] : '');
  }
  return answers;
}

/** 把任一收场翻译成进对话的工具结果文字，历史回放与实时链路同一份口径。 */
export function formatInteractionOutcome(request: InteractionRequest, outcome: InteractionOutcome): string {
  if (outcome.kind === 'answers') return formatInteractionAnswer(request, outcome.answers);
  if (outcome.kind === 'defaults') {
    return `用户取消了这次选择，按卡片默认值继续。\n${formatInteractionAnswer(request, defaultAnswers(request))}`;
  }
  return `用户关闭了卡片，表示这次不需要这些配置参数，请按其余信息继续。`;
}
