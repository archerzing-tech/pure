// src/adapter/channels/feishu/normalize.ts
// 飞书的纯归一化逻辑（无 IO、无 SDK）：mention 清洗、入站事件映射、分片、卡片
// 构造、按钮回调解析。全部可单测 —— 适配器里只剩「调 transport」。
import { decisionToReplyText, type ApprovalAnswer } from '../../../channels/approvals';
import type { InboundEvent, OutboundButton } from '../../../channels/types';
import { chunkText } from '../../../channels/chunk';
import type { FeishuCardAction, FeishuRawMessage } from './types';

export { chunkText, decisionToReplyText };

/** 飞书 @ 占位符形如 `@_user_1`，出现在 text 里，需要剥掉再进模型。 */
const MENTION_TOKEN = /@_user_\d+/g;

export function stripMentions(text: string): string {
  return text.replace(MENTION_TOKEN, ' ').replace(/[ \t]{2,}/g, ' ').replace(/\s+\n/g, '\n').trim();
}

export function toInboundEvent(raw: FeishuRawMessage, accountId: string): InboundEvent {
  return {
    kind: 'message',
    channelId: 'feishu',
    accountId,
    peer: { id: raw.chatId, kind: raw.chatType === 'p2p' ? 'dm' : 'group', name: raw.senderName },
    threadId: raw.threadId,
    messageId: raw.messageId,
    text: stripMentions(raw.text),
    attachments: [],
    receivedAt: raw.createTime ?? Date.now(),
    // 群聊触发判定用平台事实（是否 @ 了我），而不是对清洗后的文本做正则猜测。
    addressed: raw.mentionsBot,
  };
}


export function buildMarkdownCard(text: string, buttons?: OutboundButton[]): unknown {
  const elements: unknown[] = [{ tag: 'markdown', content: text }];
  // 遥控列表的可点会话：每行三颗，避免长标题把一行挤成豆腐块。按钮 value
  // 带 cmd（斜杠命令原文），点一下等于把那条命令发回本会话。
  const actions = (buttons ?? []).filter((button) => button.id.trim() !== '');
  for (let i = 0; i < actions.length; i += 3) {
    elements.push({
      tag: 'action',
      actions: actions.slice(i, i + 3).map((button) => ({
        tag: 'button',
        text: { tag: 'plain_text', content: button.label },
        type: 'default',
        value: { cmd: button.id },
      })),
    });
  }
  return {
    config: { wide_screen_mode: true, update_multi: true },
    elements,
  };
}

/** 非审批卡片按钮：value.cmd 是遥控面收回来的命令原文。 */
export function cardActionCommand(action: FeishuCardAction): string | null {
  const cmd = action.actionValue?.cmd;
  if (typeof cmd !== 'string') return null;
  const trimmed = cmd.trim();
  return trimmed.startsWith('/') ? trimmed : null;
}

/** 命令按钮回调 → 入站事件（等价于用户把这条命令打了一遍）。 */
export function commandToInboundEvent(action: FeishuCardAction, command: string, accountId: string): InboundEvent {
  return {
    kind: 'message',
    channelId: 'feishu',
    accountId,
    peer: { id: action.chatId, kind: action.chatType === 'p2p' ? 'dm' : 'group', name: undefined },
    // 同一张卡片的同一按钮重试必须去重（飞书回调超时会重推）；换一条消息
    // 或另一次点击就是新事件。
    messageId: `feishu_card_${action.messageId}_${command.slice(0, 40)}_${action.createTime ?? Date.now()}`,
    text: command,
    attachments: [],
    receivedAt: action.createTime ?? Date.now(),
    addressed: true,
  };
}

export const APPROVAL_BUTTONS: OutboundButton[] = [
  { id: 'allow', label: '批准' },
  { id: 'always', label: '本次会话总是允许' },
  { id: 'deny', label: '拒绝' },
];

export function buildApprovalCard(text: string, approvalId: string): unknown {
  return {
    config: { wide_screen_mode: true, update_multi: true },
    elements: [
      { tag: 'markdown', content: text },
      {
        tag: 'action',
        actions: APPROVAL_BUTTONS.map((button) => ({
          tag: 'button',
          text: { tag: 'plain_text', content: button.label },
          type: button.id === 'deny' ? 'danger' : button.id === 'allow' ? 'primary' : 'default',
          value: { approvalId, decision: button.id },
        })),
      },
    ],
  };
}

const DECISIONS: ApprovalAnswer[] = ['allow', 'always', 'deny'];

/** 从卡片按钮回调里取出决定；不认识的 value 返回 null（当普通消息处理）。 */
export function approvalDecisionFromAction(value: Record<string, unknown>): ApprovalAnswer | null {
  const decision = value.decision;
  if (typeof decision === 'string' && (DECISIONS as string[]).includes(decision)) return decision as ApprovalAnswer;
  return null;
}

/** 卡片回调 → 与文字回复同形的入站事件（同 chatId，sessionKey 才一致）。 */
export function actionToInboundEvent(action: FeishuCardAction, decision: ApprovalAnswer, accountId: string): InboundEvent {
  return {
    kind: 'message',
    channelId: 'feishu',
    accountId,
    peer: { id: action.chatId, kind: action.chatType === 'p2p' ? 'dm' : 'group', name: undefined },
    messageId: `feishu_card_${action.messageId}_${decision}`,
    text: decisionToReplyText(decision),
    attachments: [],
    receivedAt: action.createTime ?? Date.now(),
    addressed: true,
  };
}
