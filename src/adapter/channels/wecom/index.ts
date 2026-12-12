// src/adapter/channels/wecom/index.ts
// 企业微信「智能机器人」适配器（docs/cn-im-channels.md §3）。接入方式是长连接，
// 因此和飞书/钉钉同型：无需公网回调，凭 BotID + 长连接 Secret 即可双向。
// 出站走 aibot_send_msg：不依赖回调的 req_id，也不受 5 秒首响约束（平台对
// 回调回复才要求 5 秒；主动推送在用户先说过话后会话内可用，28 小时窗口内）。
// markdown 支持表格与列表（正文按字节限长，中文保守按 6000 字符分片）。
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  ChannelAdapter,
  ChannelCapabilities,
  ChannelRuntimeContext,
  ChannelTarget,
  InboundEvent,
  OutboundMessage,
  SendOptions,
  SendResult,
} from '../../../channels/types';
import { chunkText } from '../../../channels/chunk';
import type { WeComAdapterOptions, WeComChatType, WeComRawMessage, WeComSendTarget } from './types';
import { buildCommandCard, toInboundEvent } from './normalize';
import { decryptWeComMedia, safeMediaName, sniffMediaMime } from './media';

export const WECOM_CAPABILITIES: ChannelCapabilities = {
  chatTypes: ['dm', 'group'],
  // 入站附件走「每条 URL 独立 aeskey」解密（群聊只支持 text/mixed，媒体仅在单聊）；
  // 出站发图尚未接，所以 canDeliverImages 仍为 false。
  media: { images: true, audio: true, video: true, files: true },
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
  const fetchImpl = deps.fetchImpl ?? fetch;
  const mediaDir = deps.mediaDir ?? join(tmpdir(), 'pure-wecom-media');
  const log = deps.log ?? (() => {});

  /**
   * 入站附件：解密后就地落盘，把 localPath 交给 agent。下载/解密失败只降级成
   * 一行提示（回调 URL 5 分钟失效，失败重试也没意义），不影响文字回合。
   */
  async function withMedia(raw: WeComRawMessage, event: InboundEvent): Promise<InboundEvent> {
    if (!raw.media?.length) return event;
    mkdirSync(mediaDir, { recursive: true });
    const attachments = [...event.attachments];
    const notes: string[] = [];
    const idBase = raw.msgId.replace(/[^A-Za-z0-9_-]/g, '') || 'msg';
    for (const [index, media] of raw.media.entries()) {
      try {
        const res = await fetchImpl(media.url);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = decryptWeComMedia(new Uint8Array(await res.arrayBuffer()), media.aeskey);
        const mimeType = sniffMediaMime(data, media.mimeType);
        const name = safeMediaName(media.name, `${idBase}-${index + 1}`, mimeType);
        const localPath = join(mediaDir, `${idBase}-${index + 1}-${name}`);
        writeFileSync(localPath, data);
        attachments.push({ name, mimeType, localPath });
        notes.push(`附件已解密保存：${localPath}`);
      } catch (err) {
        // 日志里不带 URL/aeskey（URL 本身就是一次性凭据）。
        const message = (err instanceof Error ? err.message : String(err)).split(media.url).join('<url>');
        log(`wecom media failed: ${message}`);
        notes.push('附件下载/解密失败（详见 gateway 日志）');
      }
    }
    return { ...event, attachments, text: [event.text, ...notes].filter(Boolean).join('\n') };
  }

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
          if (!raw.media?.length) {
            context.onInbound(event);
            return;
          }
          void withMedia(raw, event).then(
            (withFiles) => context.onInbound(withFiles),
            (err) => {
              context.log(`wecom media pipeline failed: ${err instanceof Error ? err.message : String(err)}`);
              context.onInbound(event);
            },
          );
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
