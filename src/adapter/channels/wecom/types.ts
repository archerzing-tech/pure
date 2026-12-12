// src/adapter/channels/wecom/types.ts
// 企业微信「智能机器人」长连接的传输层接缝（docs/cn-im-channels.md §3）。
// 协议是裸 JSON cmd 帧：订阅、消息/事件回调、回复与主动推送共用一条 WS，
// 因此适配器只依赖这个接口，单测用假 transport，不碰网络。
// 关键平台事实（2026-12 快照）：
//   - WS 地址 wss://openws.work.weixin.qq.com，建连后必须 aibot_subscribe；
//   - 每个机器人同一时刻只能有一条有效连接，新连接会踢掉旧连接；
//   - 回复/推送按会话限频 30 条/分钟、1000 条/小时；
//   - 长连接模式无需公网 IP，也不需要 EncodingAESKey 解密。

/** 会话形态：单聊用 userid 当 chatid，群聊用回调里的 chatid。 */
export type WeComChatType = 'single' | 'group';

/**
 * 媒体引用：长连接回调里的 URL 是加密的，且**每个 URL 一个 aeskey**
 * （区别于 webhook 模式统一的 EncodingAESKey），下载后自行 AES-256-CBC 解密。
 * URL 5 分钟内有效，所以必须收到就下，不能排队。
 */
export interface WeComMediaRef {
  url: string;
  aeskey: string;
  /** file 类型的原文件名；图片/语音/视频平台不提供。 */
  name?: string;
  /** transport 按 msgtype 给的默认类型；适配器解出字节后会按魔数修正。 */
  mimeType: string;
}

/** 归一前的回调：transport 从 aibot_msg_callback / aibot_event_callback 裁出。 */
export interface WeComRawMessage {
  /** 回调唯一 id（body.msgid），网关按它去重。 */
  msgId: string;
  /** 回调请求 id：官方要求回复/更新卡片时透传（本适配器用主动推送，保留备查）。 */
  reqId: string;
  userId: string;
  chatType: WeComChatType;
  chatId?: string;
  /** text / image / mixed / voice / file / video / event */
  msgType: string;
  /** 文本正文（非文本消息为占位说明）。 */
  text: string;
  /** 模板卡片事件：eventtype / EventKey。 */
  eventType?: string;
  eventKey?: string;
  /** 事件时间戳（秒）。 */
  createTime?: number;
  /** 附件（图片/文件/语音/视频），已解密前的下载引用；群聊只有 text/mixed。 */
  media?: WeComMediaRef[];
}

export interface WeComTransportHandlers {
  onMessage(message: WeComRawMessage): void;
  log(message: string): void;
}

export interface WeComSendTarget {
  chatId: string;
  chatType: WeComChatType;
}

export interface WeComTransport {
  start(handlers: WeComTransportHandlers): Promise<void>;
  stop(): Promise<void>;
  /** markdown 消息（支持表格/列表/代码块，正文上限 20480 字节）。 */
  sendMarkdown(target: WeComSendTarget, content: string): Promise<string>;
  /** 模板卡片（按钮交互型）；返回 req_id 作为平台的伪 messageId。 */
  sendTemplateCard(target: WeComSendTarget, card: unknown): Promise<string>;
  /**
   * 开一条流式气泡：必须回在「刚收到的那次回调」上（同 req_id），
   * 5 秒首响时限靠它占位。返回 streamId（后续帧的句柄）。
   * 没有新鲜回调（主动推送/超时）时抛错，调用方回退到 sendMarkdown。
   */
  openStream?(target: WeComSendTarget, content: string): Promise<string>;
  /** 全量替换一条流式气泡的内容；finish=true 收尾（10 分钟内必须收）。 */
  updateStream?(streamId: string, content: string, finish: boolean): Promise<void>;
}

export interface WeComTransportOptions {
  botId: string;
  /** 长连接专用 Secret（与回调模式的 Token/EncodingAESKey 不同）。 */
  secret: string;
  /** 测试注入本地 WS 地址。 */
  wsUrl?: string;
  fetchImpl?: typeof fetch;
  /** 测试注入假 WebSocket；生产用运行时内置实现。 */
  webSocketImpl?: typeof WebSocket;
  log?: (message: string) => void;
  /** 心跳间隔（默认 30s；测试调小）。 */
  pingIntervalMs?: number;
  /** 首次订阅超时（默认 10s）。 */
  subscribeTimeoutMs?: number;
}

export interface WeComAdapterOptions {
  accountId?: string;
  transport: WeComTransport;
  /** 测试注入：下载加密附件（默认真实 fetch）。 */
  fetchImpl?: typeof fetch;
  /** 测试注入：附件落地目录（默认系统临时目录下的 pure-wecom-media）。 */
  mediaDir?: string;
  log?: (message: string) => void;
}
