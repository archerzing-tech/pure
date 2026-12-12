// src/adapter/channels/wecom/normalize.ts
// 企业微信智能机器人的纯归一化逻辑（无 IO、无 WS）：回调 → 规范入站事件、
// 群聊 @ 前缀清洗、遥控按钮 → 模板卡片。全部可单测。
import type { InboundEvent, OutboundButton } from '../../../channels/types';
import type { WeComChatType, WeComRawMessage } from './types';

/** 群聊里正文会带「@机器人名 」前缀；只剥开头那一个，不动正文里的 @。 */
export function stripLeadingMention(text: string): string {
  return text.replace(/^\s*@[^\s@]{1,40}\s+/u, '').trim();
}

export function toPeerKind(chatType: WeComChatType): 'dm' | 'group' {
  return chatType === 'single' ? 'dm' : 'group';
}

/**
 * 回调 → InboundEvent。返回 null 表示这条回调没有可处理的用户输入
 * （enter_chat / 连接被踢等事件，由 transport 记录日志）。
 */
export function toInboundEvent(raw: WeComRawMessage, accountId: string): InboundEvent | null {
  if (raw.eventType) {
    // 模板卡片按钮：按钮 key 就是遥控命令原文（如 /attach session_x）。
    if (raw.eventType !== 'template_card_event') return null;
    const key = (raw.eventKey ?? '').trim();
    if (!key.startsWith('/')) return null;
    return {
      kind: 'message',
      channelId: 'wecom',
      accountId,
      peer: {
        id: raw.chatType === 'group' ? (raw.chatId ?? raw.userId) : raw.userId,
        kind: toPeerKind(raw.chatType),
      },
      messageId: raw.msgId,
      text: key,
      attachments: [],
      receivedAt: (raw.createTime ?? Math.floor(Date.now() / 1000)) * 1000,
      addressed: true,
    };
  }

  // 长连接入站目前只消费文本；其它类型给一句诚实的占位，让用户知道
  // 机器人收到了但附件能力尚未接入（沉默比占位更像坏了）。
  const text = raw.msgType === 'text' ? stripLeadingMention(raw.text) : raw.text.trim();
  if (!text) return null;
  const isGroup = raw.chatType === 'group';
  return {
    kind: 'message',
    channelId: 'wecom',
    accountId,
    peer: { id: isGroup ? (raw.chatId ?? raw.userId) : raw.userId, kind: toPeerKind(raw.chatType) },
    messageId: raw.msgId,
    text,
    attachments: [],
    receivedAt: (raw.createTime ?? Math.floor(Date.now() / 1000)) * 1000,
    // 群聊回调只会在 @ 机器人时到来，平台事实直接当 addressed。
    addressed: true,
  };
}

/** 平台限频与卡片排版：按钮文案短、数量 ≤6。 */
const MAX_CARD_BUTTONS = 6;

function clipLabel(label: string, max = 12): string {
  return label.length > max ? `${label.slice(0, max)}…` : label;
}

/**
 * 遥控列表的按钮卡片（按钮交互型）。正文走单独的 markdown 消息（表格/长列表
 * 在卡片里放不下），卡片只负责「点一下等于发命令」。
 */
export function buildCommandCard(buttons: OutboundButton[], subtitle?: string): unknown {
  const actions = buttons.filter((button) => button.id.trim() !== '').slice(0, MAX_CARD_BUTTONS);
  return {
    card_type: 'button_interaction',
    source: { desc: 'pure' },
    main_title: { title: '选择要监督的会话' },
    sub_title_text: subtitle ?? '点按钮进入；也可以直接回复「看 2」。',
    button_list: actions.map((button, index) => ({
      text: clipLabel(button.label),
      // 1=primary（蓝色） 2=default；「退出监督」放最后一颗并用默认色。
      style: button.id === '/detach' || index === actions.length - 1 ? 2 : 1,
      key: button.id,
    })),
  };
}
