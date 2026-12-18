// src/coding-agent/interactionTool.ts
// ask_user（2026-11-30）：把「需要用户拍板」的交互做成一次工具调用。
// 结构同 request_plan：清单面只由宿主注入（桌面端），执行面在 ToolRegistry
// 按名转发宿主的 UserInteractionPort；CLI / 通道不注入 → 工具不在场，终端
// 没有可交互的卡片，也不会凭空多出一个调不通的工具。

import type { ToolCall, ToolDefinition, ToolResult } from '../shared/types';

export const ASK_USER_TOOL_NAME = 'ask_user';
export const PRESENT_OPTIONS_TOOL_NAME = 'present_options';
/** 用户可能离开一会：给足作答时间，但别无限挂住一个回合。 */
export const ASK_USER_TIMEOUT_MS = 15 * 60_000;

export interface UserInteractionPort {
  defs(): ToolDefinition[];
  execute(toolCall: ToolCall, signal?: AbortSignal): Promise<ToolResult>;
}

export const ASK_USER_TOOL_DEF: ToolDefinition = {
  name: ASK_USER_TOOL_NAME,
  description: 'Ask the user to decide or fill in something the conversation cannot infer, and get the answer back as plain text. The chat renders an interactive card: single (radio), multi (checkboxes), text (input, optionally multiline) and date (calendar picker). Use it when the choice genuinely belongs to the user — which option to take, which platforms to enable, a launch date, a required name — not for trivial confirmation, facts you can read yourself, or asking the user to paste source code. Put every question the decision needs in ONE call. After the user submits, the card disappears and the answers appear in the transcript as text; the same text comes back as this tool result, so do not call ask_user again to repeat or confirm — act on the answers.',
  input_schema: {
    type: 'object',
    properties: {
      title: { type: 'string', description: 'Card title shown above the questions (default: 需要你的选择).' },
      description: { type: 'string', description: 'Optional one or two sentences explaining why you are asking.' },
      submitLabel: { type: 'string', description: 'Submit button label (default: 提交).' },
      questions: {
        type: 'array',
        description: 'Up to 8 questions. single/multi need 2+ options; text is a free input (multiline:true for a box); date opens a calendar and returns YYYY-MM-DD. required:true blocks submit until answered.',
        items: {
          type: 'object',
          properties: {
            id: { type: 'string', description: 'Stable answer key (letters/digits/underscore); generated when omitted.' },
            label: { type: 'string', description: 'Question text shown to the user.' },
            type: {
              type: 'string',
              enum: ['single', 'multi', 'text', 'date'],
              description: 'single = pick one option; multi = pick several; text = free input; date = calendar picker.',
            },
            options: {
              type: 'array',
              description: 'Choices for single/multi (2–12).',
              items: {
                type: 'object',
                properties: {
                  label: { type: 'string', description: 'Option text.' },
                  description: { type: 'string', description: 'Optional second line explaining the option.' },
                },
                required: ['label'],
              },
            },
            placeholder: { type: 'string', description: 'Placeholder for a text input (ignored for date).' },
            multiline: { type: 'boolean', description: 'Render the text input as a multi-line box.' },
            required: { type: 'boolean', description: 'Block submit until this question is answered (default false).' },
          },
          required: ['label', 'type'],
        },
      },
    },
    required: ['questions'],
  },
};

/**
 * present_options（2026-12-18）：把「多方案让用户拍板」做成一次工具调用。
 * 和 ask_user 共用同一张交互卡与等待/作答链路，但入参是方案清单 + 模型自己的
 * 推荐，且在用户选之前不返回（回合停在这里等），选完才拿到结果继续施工。
 */
export const PRESENT_OPTIONS_TOOL_DEF: ToolDefinition = {
  name: PRESENT_OPTIONS_TOOL_NAME,
  description: 'Present several viable approaches or implementation plans to the user, state your own recommendation, and wait for the user to choose before continuing. Use this whenever a task has multiple reasonable directions the user should decide (design proposals, architecture trade-offs, rollout plans, UX directions) instead of silently picking one. The chat renders an interactive choice card: title/context, your recommendation, and 2–12 options where exactly one option is marked recommended:true (your pick). The call does not return until the user selects an option and submits; the tool result carries the chosen option and anything else the user filled in, and then you MUST proceed with that choice. Do not call it for trivial yes/no confirmations or when the user already specified the direction.',
  input_schema: {
    type: 'object',
    properties: {
      title: { type: 'string', description: 'Short card title, e.g. 落地方案选择.' },
      context: { type: 'string', description: 'Brief analysis of the problem and the constraints that shape the options.' },
      recommendation: { type: 'string', description: 'Why you recommend the marked option (1–3 sentences).' },
      question: { type: 'string', description: 'The question shown above the options (default: 选择落地方案).' },
      submitLabel: { type: 'string', description: 'Submit button label (default: 按所选方案继续).' },
      options: {
        type: 'array',
        description: '2–12 viable options. Exactly one must have recommended:true (your recommendation).',
        items: {
          type: 'object',
          properties: {
            label: { type: 'string', description: 'Option title.' },
            description: { type: 'string', description: 'What this option means, its trade-offs or implementation outline.' },
            recommended: { type: 'boolean', description: 'Mark exactly one option true as your recommendation.' },
          },
          required: ['label'],
        },
      },
    },
    required: ['options'],
  },
};
