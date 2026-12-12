// src/adapter/channels/telegram/types.ts
// Telegram Bot API 传输层接缝。适配器只依赖这个接口；真实运行用 httpTransport
// （纯 REST：getUpdates 长轮询收、sendMessage 发——出站连接、无需公网回调，
// 与钉钉 Stream / QQ websocket 同型的「零公网依赖」接入方式），单测用 mock。
// 协议要点（2026-11 快照，https://core.telegram.org/bots/api）：
//   - 鉴权：单一 bot token（@BotFather 发放），所有端点形如
//     /bot<token>/<method>；token 即全部凭据。
//   - 入站：getUpdates 长轮询（timeout 参数挂服务器，秒级回包）；启动先
//     deleteWebhook(drop_pending_updates) 清积压防老消息重灌；offset =
//     上条 update_id + 1 确认消费。
//   - 出站：POST /bot<token>/sendMessage {chat_id, text}（不设 parse_mode，
//     纯文本投递）。

/** getMe 捕获的 bot 身份；群聊 addressed 判定（text 含 @botUsername）用。 */
export interface TelegramChat {
  id: number;
  type: 'private' | 'group' | 'supergroup' | 'channel';
  title?: string;
  username?: string;
}

export interface TelegramFrom {
  id: number;
  username?: string;
  firstName?: string;
  lastName?: string;
}

/** 归一前的入站消息：transport 从 getUpdates 的 message 载荷裁出。 */
export interface TelegramRawMessage {
  /** telegram message_id（会话内递增）；与 chat.id 组成全局幂等键。 */
  messageId: number;
  chat: TelegramChat;
  from?: TelegramFrom;
  /** unix 秒（telegram 的 date 字段），归一化时 ×1000。 */
  date: number;
  text?: string;
  /** start 时 getMe 捕获的 bot 用户名（不带 @）；群聊 addressed 判定用。 */
  botUsername?: string;
}

export interface TelegramTransportHandlers {
  onMessage(message: TelegramRawMessage): void;
  log(message: string): void;
}

export interface TelegramInlineButton {
  label: string;
  /** 回调数据（点击后作为入站文本回到适配器；源为按钮的斜杠命令）。 */
  data: string;
}

export interface TelegramTransport {
  start(handlers: TelegramTransportHandlers): Promise<void>;
  stop(): Promise<void>;
  /** 发一条文本到 chat.id。buttons 非空时附 inline_keyboard。返回平台 message_id。 */
  sendText(chatId: string, text: string, buttons?: TelegramInlineButton[]): Promise<string>;
  /**
   * 富消息（Rich Messages，2026-06 起 Bot API）：GFM + 表格 + 32k 字符。
   * 旧版 Bot API / 自建服务器可能没有这个方法——适配器必须在失败时回退到
   * sendText，不能让一条回答因为渲染升级而丢失。
   */
  sendRich?(chatId: string, markdown: string, buttons?: TelegramInlineButton[]): Promise<string>;
  /**
   * 出站图片（Bot API sendPhoto，multipart 上传）：返回平台 message_id。
   * 适配器据此声明 canDeliverImages——实现即宣称，没实现就如实降级为文本，
   * 与飞书/钉钉/QQ 的 sendImage 同一接缝语义。
   */
  sendImage?(chatId: string, image: Uint8Array, name: string): Promise<string>;
}

export interface TelegramAdapterOptions {
  accountId?: string;
  transport: TelegramTransport;
  log?: (message: string) => void;
}

