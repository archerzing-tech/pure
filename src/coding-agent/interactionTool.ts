// src/coding-agent/interactionTool.ts
// ask_user（2026-11-30）：把「需要用户拍板」的交互做成一次工具调用。
// 结构同 request_plan：清单面只由宿主注入（桌面端），执行面在 ToolRegistry
// 按名转发宿主的 UserInteractionPort；CLI / 通道不注入 → 工具不在场，终端
// 没有可交互的卡片，也不会凭空多出一个调不通的工具。

import type { ToolCall, ToolDefinition, ToolResult } from '../shared/types';

export const ASK_USER_TOOL_NAME = 'ask_user';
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
