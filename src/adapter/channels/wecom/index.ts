// src/adapter/channels/wecom/index.ts
// 企业微信「智能机器人」适配器（docs/cn-im-channels.md §3）。接入方式是长连接，
// 因此和飞书/钉钉同型：无需公网回调，凭 BotID + 长连接 Secret 即可双向。
// 出站走 aibot_send_msg：不依赖回调的 req_id，也不受 5 秒首响约束（平台对
// 回调回复才要求 5 秒；主动推送在用户先说过话后会话内可用，28 小时窗口内）。
// markdown 支持表格与列表（正文按字节限长，中文保守按 6000 字符分片）。
import type {
  ChannelAdapter,
  ChannelCapabilities,
  ChannelRuntimeContext,
  ChannelTarget,
  OutboundMessage,
  SendOptions,
  SendResult,
} from '../../../channels/types';
import { chunkText } from '../../../channels/chunk';
import type { WeComAdapterOptions, WeComChatType, WeComSendTarget } from './types';
import { buildCommandCard, toInboundEvent } from './normalize';

export const WECOM_CAPABILITIES: ChannelCapabilities = {
  chatTypes: ['dm', 'group'],
  // 附件能力尚未接入（媒体需按每条 URL 的 aeskey 自行解密）。
  media: {},
  streaming: 'stream',
  // 平台 markdown 上限 20480 字节；中文 3 字节/字，6000 字符留足余量。
  maxTextLength: 6000,
  markdown: 'full',
  markdownTables: true,
  canDeliverImages: false,
  typing: false,
  editMessages: true,
  buttons: true,
  requiresMentionInGroup: true,
};

/** 审批文字双轨（与钉钉/QQ/Telegram 同一套词表）。 */
function approvalHint(buttons?: Array<{ id: string; label: string }>): string {
  const labels = buttons?.length ? buttons.map((b) => `[${b.label}]`).join('  ') : '[批准]  [拒绝]  [总是允许]';
  return `\n\n${labels}\n（回复 y 批准 / n 拒绝 / a 本次会话总是允许）`;
}

export function createWeComAdapter(deps: WeComAdapterOptions): ChannelAdapter {
  const accountId = deps.accountId ?? 'main';
  const transport = deps.transport;
  const capabilities = WECOM_CAPABILITIES;

  function targetOf(target: ChannelTarget): WeComSendTarget {
    const chatType: WeComChatType = target.peerKind === 'group' ? 'group' : 'single';
    return { chatId: target.peerId, chatType };
  }

  /**
   * 流式帧投递；返回 undefined = 这帧不适合或开不了流，交回普通 markdown。
   * 只有 progress/final 进气泡：notice（遥控回执）要可靠且可带按钮，走普通推送。
   */
  async function streamFrame(t: WeComSendTarget, msg: OutboundMessage): Promise<string | undefined> {
    if (msg.kind !== 'progress' && msg.kind !== 'final') return undefined;
    // 带按钮的帧要模板卡片，气泡里放不下交互按钮。
    if (msg.buttons?.length) return undefined;
    if (!transport.openStream || !transport.updateStream) return undefined;
    if (msg.messageId) {
      try {
        await transport.updateStream(msg.messageId, msg.text, msg.kind === 'final');
        return msg.messageId;
      } catch {
        // 气泡过期 / 这个 id 其实是 markdown 伪 id：退回普通消息。
        return undefined;
      }
    }
    if (msg.kind === 'progress') {
      try {
        return await transport.openStream(t, msg.text);
      } catch {
        return undefined;
      }
    }
    return undefined;
  }

  return {
    id: 'wecom',
    capabilities,

    async start(context: ChannelRuntimeContext): Promise<void> {
      await transport.start({
        log: context.log,
        onMessage: (raw) => {
          const event = toInboundEvent(raw, accountId);
          if (!event) {
            // enter_chat / feedback / 非命令按钮：不触发回合，但要留痕。
            if (raw.eventType) context.log(`wecom event ${raw.eventType} ignored`);
            return;
          }
          context.onInbound(event);
        },
      });
      context.log('wecom long connection ready (aibot)');
    },

    async stop(): Promise<void> {
      await transport.stop();
    },

    async send(target: ChannelTarget, msg: OutboundMessage, _opts?: SendOptions): Promise<SendResult> {
      const t = targetOf(target);
      // 流式气泡：同一轮的首个 progress 用回调 req_id 开流（占位即 5 秒首响），
      // 后续节流快照全量替换同一条气泡，final 收尾（finish:true）。开不了流
      // （主动推送/超过 5 分钟）就退回 markdown，内容永远不丢。
      const streamId = await streamFrame(t, msg);
      if (streamId !== undefined) return { messageId: streamId };

      const text = msg.kind === 'approval' ? `${msg.text}${approvalHint(msg.buttons)}` : msg.text;
      let last = '';
      for (const chunk of chunkText(text, capabilities.maxTextLength)) {
        if (!chunk.trim()) continue;
        last = await transport.sendMarkdown(t, chunk);
      }
      // 遥控列表的按钮单独一张模板卡片：正文（表格/长列表）留在 markdown 里，
      // 卡片只承载「点一下等于发命令」。按钮失败不能拖垮正文投递。
      if (msg.kind !== 'approval' && msg.buttons?.length) {
        try {
          await transport.sendTemplateCard(t, buildCommandCard(msg.buttons));
        } catch {
          // 卡片是增强面：正文已送达，失败只影响快捷点击。
        }
      }
      return { messageId: last };
    },

    async editMessage(target: ChannelTarget, messageId: string, msg: OutboundMessage): Promise<void> {
      // 续帧/收尾优先走流式气泡；老气泡过期就按普通消息重发（send 内部兜底）。
      const result = await this.send(target, { ...msg, messageId }, { edit: true });
      void result;
    },

    listAccountIds(): string[] {
      return [accountId];
    },
  };
}
