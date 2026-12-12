// src/adapter/channels/telegram/index.ts
// Telegram 适配器（通道族新成员）。能力声明按降级矩阵诚实表达：纯 REST 长
// 轮询接入（无需公网 IP 与 TLS 回调，与钉钉 Stream / QQ websocket 同型），
// 无卡片流式（streaming 'none'——只发最终结果）、sendMessage 不设 parse_mode
// 即纯文本（markdown 'none'）、群聊依赖 privacy mode 默认只推 @ 消息。
// 审批按钮降级为文字双轨（教用户回短指令，词表与钉钉/QQ 降级话术同一套）。
import type {
  ChannelAdapter,
  ChannelCapabilities,
  ChannelRuntimeContext,
  ChannelTarget,
  OutboundMessage,
  SendResult,
} from '../../../channels/types';
import { chunkText } from '../../../channels/chunk';
import type { TelegramAdapterOptions, TelegramInlineButton, TelegramTransport } from './types';
import { approvalHint, isRoutableChatType, toInboundEvent } from './normalize';

export function telegramCapabilities(canDeliverImages = false): ChannelCapabilities {
  return {
    chatTypes: ['dm', 'group'],
    media: { images: true, audio: false, video: false, files: false },
    streaming: 'none',
    // sendMessage 纯文本上限 4096，保守 4000，超长由 chunkText 分帧。
    maxTextLength: 4000,
    markdown: 'none',
    // 出站图片能力由 transport 决定（实现 sendImage 才宣称能投递附件，与
    // 飞书/钉钉/QQ 同型）；真实 httpTransport 已实现 sendPhoto，在 create 时传入 true。
    canDeliverImages,
    threads: false,
    reactions: false,
    typing: false,
    editMessages: false,
    // 内联键盘：遥控列表「看 2」可点即用（审批仍走文字双轨，不混入 command 按钮）。
    buttons: true,
    requiresMentionInGroup: true,
  };
}

export function createTelegramAdapter(deps: TelegramAdapterOptions): ChannelAdapter {
  const accountId = deps.accountId ?? 'default';
  const transport: TelegramTransport = deps.transport;
  const log = deps.log ?? (() => {});
  const capabilities = telegramCapabilities(typeof transport.sendImage === 'function');
  /** Rich Messages 的硬上限 32768 字符；留余量，超长直接走分片纯文本。 */
  const RICH_MAX_CHARS = 30_000;

  async function sendChunked(chatId: string, text: string, buttons?: TelegramInlineButton[]): Promise<string> {
    const chunks = chunkText(text, capabilities.maxTextLength);
    let last = '';
    for (let i = 0; i < chunks.length; i += 1) {
      // 键盘只挂在最后一帧：分块时前几帧挂一次就是重复按钮墙。
      last = await transport.sendText(chatId, chunks[i], i === chunks.length - 1 ? buttons : undefined);
    }
    return last;
  }

  /** 投附件，返回最后一条图片消息的 id（投影只发图不发文本时用它当 messageId）。 */
  async function deliverAttachments(chatId: string, msg: OutboundMessage): Promise<string | undefined> {
    if (!msg.attachments?.length || !transport.sendImage) return undefined;
    let last: string | undefined;
    for (const attachment of msg.attachments) {
      last = await transport.sendImage(chatId, attachment.data, attachment.name);
    }
    return last;
  }

  return {
    id: 'telegram',
    capabilities,

    async start(context: ChannelRuntimeContext): Promise<void> {
      await transport.start({
        onMessage: (raw) => {
          // channel 型广播频道纯单向（bot 无发言资格），收到不触发回合。
          if (!isRoutableChatType(raw.chat.type)) return;
          context.onInbound(toInboundEvent(raw, accountId));
        },
        log: context.log,
      });
    },

    async stop(): Promise<void> {
      await transport.stop();
    },

    async send(target: ChannelTarget, msg: OutboundMessage): Promise<SendResult> {
      const text = msg.kind === 'approval' ? `${msg.text}${approvalHint(msg.buttons)}` : msg.text;
      // 只有附件的帧（通道投影里富块单独发的图）不该再发一条空消息。
      const hasText = text.trim() !== '';
      // 审批卡的按钮 id 是决定名（allow/always/deny），不是命令；审批继续走
      // 文字双轨，只有遥控面的命令按钮才上内联键盘。
      const inline = msg.kind !== 'approval' && msg.buttons?.length
        ? msg.buttons.map((button) => ({ label: button.label, data: button.id }))
        : undefined;
      let result: SendResult = { messageId: msg.messageId ?? '' };
      if (hasText) {
        // 最终回答走 Rich Messages：GFM 表格/长 markdown 在手机上才不是裸竖线。
        // 失败（旧版 Bot API、自建服务器不支持）必须回退纯文本——升级渲染不能
        // 让一条回答丢失。
        if (msg.kind === 'final' && transport.sendRich && text.length <= RICH_MAX_CHARS) {
          try {
            result = { messageId: await transport.sendRich(target.peerId, text, inline) };
          } catch (err) {
            log(`telegram sendRich failed, falling back to plain text: ${err instanceof Error ? err.message : String(err)}`);
            result = { messageId: await sendChunked(target.peerId, text, inline) };
          }
        } else {
          result = { messageId: await sendChunked(target.peerId, text, inline) };
        }
      }
      const attachmentId = await deliverAttachments(target.peerId, msg);
      return hasText ? result : { messageId: attachmentId ?? '' };
    },

    listAccountIds(): string[] {
      return [accountId];
    },
  };
}
