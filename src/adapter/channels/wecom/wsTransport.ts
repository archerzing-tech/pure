// src/adapter/channels/wecom/wsTransport.ts
// 企业微信智能机器人「长连接」传输（docs/cn-im-channels.md §3.2）：
// 一条 WS 承载订阅、入站回调、心跳与出站（主动推送），无需公网 URL，也不
// 需要 EncodingAESKey 解密——这是三家国内 IM 里唯一被踢连接语义的平台
// （每个机器人同时只能有一条连接），所以重连退避必须老实。
import type {
  WeComChatType,
  WeComMediaRef,
  WeComRawMessage,
  WeComSendTarget,
  WeComTransport,
  WeComTransportHandlers,
  WeComTransportOptions,
} from './types';

const DEFAULT_WS_URL = 'wss://openws.work.weixin.qq.com';
const RECONNECT_MAX_MS = 30_000;
/** 被新连接踢掉后不要立刻抢回来：主备切换需要时间，抢快了会来回踢。 */
const KICKED_RECONNECT_MS = 15_000;

interface WeComFrame {
  cmd?: string;
  headers?: { req_id?: string };
  errcode?: number;
  errmsg?: string;
  body?: Record<string, unknown> | null;
}

interface PendingRequest {
  resolve: (frame: WeComFrame) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const MSG_LABEL: Record<string, string> = {
  image: '图片',
  mixed: '图文',
  file: '文件',
  video: '视频',
  voice: '语音',
};

function textOf(value: unknown): string {
  const record = value as { content?: unknown } | undefined;
  return typeof record?.content === 'string' ? record.content : '';
}

/** 从回调 body 里取用户可读正文；附件类型给一句诚实占位。 */
export function extractInboundText(body: Record<string, unknown>): string {
  const msgType = typeof body.msgtype === 'string' ? body.msgtype : '';
  if (msgType === 'text') return textOf(body.text);
  if (msgType === 'voice') return textOf(body.voice);
  if (msgType === 'mixed') {
    const items = (body.mixed as { msg_item?: unknown } | undefined)?.msg_item;
    if (Array.isArray(items)) {
      const joined = items
        .map((item) => {
          const record = item as { text?: { content?: unknown } };
          return typeof record.text?.content === 'string' ? record.text.content : '';
        })
        .filter(Boolean)
        .join('\n');
      if (joined) return joined;
    }
  }
  const label = MSG_LABEL[msgType] ?? msgType ?? '未知';
  return `[收到${label}消息]`;
}

/** 回调里的附件引用：URL + 每 URL 独立的 aeskey（图片/语音/视频/文件）。 */
function mediaOf(body: Record<string, unknown>): WeComMediaRef[] {
  const out: WeComMediaRef[] = [];
  const kinds: Array<[string, string]> = [
    ['image', 'image/jpeg'],
    ['voice', 'audio/amr'],
    ['video', 'video/mp4'],
    ['file', 'application/octet-stream'],
  ];
  for (const [field, mimeType] of kinds) {
    const item = body[field] as { url?: unknown; aeskey?: unknown; filename?: unknown } | undefined;
    if (typeof item?.url === 'string' && typeof item.aeskey === 'string') {
      out.push({
        url: item.url,
        aeskey: item.aeskey,
        mimeType,
        ...(typeof item.filename === 'string' && item.filename ? { name: item.filename } : {}),
      });
    }
  }
  return out;
}

function toRawMessage(frame: WeComFrame): WeComRawMessage | null {
  const body = frame.body;
  if (!body || typeof body.msgid !== 'string') return null;
  const chatType: WeComChatType = body.chattype === 'group' ? 'group' : 'single';
  const from = body.from as { userid?: unknown } | undefined;
  const event = body.msgtype === 'event' ? (body.event as Record<string, unknown> | undefined) : undefined;
  return {
    msgId: body.msgid,
    reqId: frame.headers?.req_id ?? '',
    userId: typeof from?.userid === 'string' ? from.userid : '',
    chatType,
    chatId: typeof body.chatid === 'string' ? body.chatid : undefined,
    msgType: typeof body.msgtype === 'string' ? body.msgtype : 'unknown',
    text: typeof body.msgtype === 'string' && body.msgtype !== 'event' ? extractInboundText(body) : '',
    eventType: typeof event?.eventtype === 'string' ? event.eventtype : undefined,
    eventKey: typeof event?.event_key === 'string'
      ? event.event_key
      : typeof event?.EventKey === 'string'
        ? event.EventKey
        : undefined,
    createTime: typeof body.create_time === 'number' ? body.create_time : undefined,
    ...(() => {
      const media = mediaOf(body);
      return media.length > 0 ? { media } : {};
    })(),
  };
}

function chatTypeCode(chatType: WeComChatType): 1 | 2 {
  return chatType === 'single' ? 1 : 2;
}

export function createWeComWsTransport(options: WeComTransportOptions): WeComTransport {
  const wsUrl = options.wsUrl ?? DEFAULT_WS_URL;
  const log = options.log ?? (() => {});
  const WebSocketImpl = options.webSocketImpl ?? WebSocket;
  const pingIntervalMs = options.pingIntervalMs ?? 30_000;
  const subscribeTimeoutMs = options.subscribeTimeoutMs ?? 10_000;

  let socket: WebSocket | null = null;
  let handlers: WeComTransportHandlers | undefined;
  let stopped = false;
  let ready = false;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let pingTimer: ReturnType<typeof setInterval> | undefined;
  let reconnectMs = 1_000;
  /** 凭据被平台拒绝：重连只会继续失败，停止尝试并让网关如实报错。 */
  let authFailed = false;
  let seq = 0;
  let streamSeq = 0;
  const pending = new Map<string, PendingRequest>();
  /** 最近一次入站回调的 req_id：流式回复必须挂在它上面（5 秒首响的落点）。 */
  const freshReqIds = new Map<string, { reqId: string; at: number }>();
  /** streamId → 所属回调，续帧要用同一个 req_id。 */
  const streams = new Map<string, { reqId: string; openedAt: number }>();

  function nextReqId(prefix: string): string {
    seq += 1;
    return `pure_${prefix}_${Date.now().toString(36)}_${seq}`;
  }

  function clearTimer(timer: ReturnType<typeof setTimeout> | ReturnType<typeof setInterval> | undefined): void {
    if (timer) clearTimeout(timer as ReturnType<typeof setTimeout>);
    if (timer) clearInterval(timer as ReturnType<typeof setInterval>);
  }

  function settle(reqId: string, frame: WeComFrame): boolean {
    const entry = pending.get(reqId);
    if (!entry) return false;
    pending.delete(reqId);
    clearTimeout(entry.timer);
    entry.resolve(frame);
    return true;
  }

  function failAll(error: Error): void {
    for (const [reqId, entry] of pending) {
      pending.delete(reqId);
      clearTimeout(entry.timer);
      entry.reject(error);
    }
  }

  function handleFrame(raw: unknown): void {
    let frame: WeComFrame;
    try {
      frame = JSON.parse(typeof raw === 'string' ? raw : String(raw)) as WeComFrame;
    } catch {
      log('wecom: dropped malformed frame');
      return;
    }

    // 回调帧没有 errcode，响应帧靠 headers.req_id 认领。
    if (frame.cmd === 'aibot_msg_callback') {
      const message = toRawMessage(frame);
      if (!message) return;
      // 记下这次回调的 req_id：同一轮的首个 progress 帧用它开流式气泡。
      if (message.reqId) freshReqIds.set(message.chatId ?? message.userId, { reqId: message.reqId, at: Date.now() });
      handlers?.onMessage(message);
      return;
    }
    if (frame.cmd === 'aibot_event_callback') {
      const message = toRawMessage(frame);
      if (!message) return;
      if (message.eventType === 'disconnected_event') {
        log('wecom: kicked by a newer connection — reconnecting as standby');
        scheduleReconnect(KICKED_RECONNECT_MS, true);
        return;
      }
      handlers?.onMessage(message);
      return;
    }

    const reqId = frame.headers?.req_id;
    if (reqId && settle(reqId, frame)) {
      if (typeof frame.errcode === 'number' && frame.errcode !== 0) log(`wecom ${reqId} errcode=${frame.errcode} ${frame.errmsg ?? ''}`);
    }
  }

  function startPing(): void {
    if (pingTimer) clearInterval(pingTimer);
    pingTimer = setInterval(() => {
      if (!socket || socket.readyState !== WebSocketImpl.OPEN || !ready) return;
      try {
        socket.send(JSON.stringify({ cmd: 'ping', headers: { req_id: nextReqId('ping') } }));
      } catch {
        // 写失败由 close 事件接手重连。
      }
    }, pingIntervalMs);
    if (typeof pingTimer.unref === 'function') pingTimer.unref();
  }

  function scheduleReconnect(delayMs = reconnectMs, kicked = false): void {
    if (stopped || reconnectTimer) return;
    ready = false;
    if (!kicked) reconnectMs = Math.min(reconnectMs * 2, RECONNECT_MAX_MS);
    const delay = delayMs;
    log(`wecom: reconnecting in ${Math.round(delay / 1000)}s`);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined;
      void connect(true);
    }, delay);
  }

  function connect(initial: boolean): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      if (stopped) return reject(new Error('wecom transport stopped'));
      let settled = false;
      let subscribeTimer: ReturnType<typeof setTimeout> | undefined;
      const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        if (subscribeTimer) clearTimeout(subscribeTimer);
        if (initial) reject(error);
        else log(`wecom reconnect failed: ${error.message}`);
      };

      let ws: WebSocket;
      try {
        ws = new WebSocketImpl(wsUrl);
      } catch (err) {
        fail(err instanceof Error ? err : new Error(String(err)));
        return;
      }
      socket = ws;

      ws.onopen = () => {
        const reqId = nextReqId('subscribe');
        subscribeTimer = setTimeout(() => {
          pending.delete(reqId);
          fail(new Error('wecom subscribe timed out'));
        }, subscribeTimeoutMs);
        pending.set(reqId, {
          resolve: (frame) => {
            if (settled) return;
            // 先判错误再置 settled：fail 自己也用 settled 做幂等，顺序反了
            // 会让拒绝信息被吃掉、start 永远悬着。
            if (typeof frame.errcode === 'number' && frame.errcode !== 0) {
              authFailed = true;
              fail(new Error(`wecom subscribe rejected: ${frame.errcode} ${frame.errmsg ?? ''}`));
              return;
            }
            settled = true;
            if (subscribeTimer) clearTimeout(subscribeTimer);
            ready = true;
            reconnectMs = 1_000;
            startPing();
            log('wecom: long connection subscribed');
            resolve();
          },
          reject: fail,
          timer: subscribeTimer,
        });
        try {
          ws.send(JSON.stringify({
            cmd: 'aibot_subscribe',
            headers: { req_id: reqId },
            body: { bot_id: options.botId, secret: options.secret },
          }));
        } catch (err) {
          fail(err instanceof Error ? err : new Error(String(err)));
        }
      };
      ws.onmessage = (event: MessageEvent) => handleFrame(event.data);
      ws.onerror = () => {
        // 浏览器/运行时随后会给 close；这里只保证首连不悬挂。
        fail(new Error('wecom websocket error'));
      };
      ws.onclose = () => {
        ready = false;
        if (socket === ws) socket = null;
        if (!settled) fail(new Error('wecom websocket closed before subscribe'));
        if (!stopped && !authFailed) scheduleReconnect(reconnectMs);
      };
    });
  }

  return {
    async start(nextHandlers) {
      stopped = false;
      handlers = nextHandlers;
      await connect(true);
    },

    async stop() {
      stopped = true;
      ready = false;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
      clearTimer(pingTimer);
      pingTimer = undefined;
      failAll(new Error('wecom transport stopped'));
      freshReqIds.clear();
      streams.clear();
      try {
        socket?.close();
      } catch {
        // 已断的连接 close 再抛也无事可做。
      }
      socket = null;
    },

    async sendMarkdown(target: WeComSendTarget, content: string) {
      const reqId = nextReqId('markdown');
      // request 内部生成 req_id；这里先占位拿不到同一个 id，故直接内联发送。
      const frame = await sendWithId('aibot_send_msg', reqId, {
        chatid: target.chatId,
        chat_type: chatTypeCode(target.chatType),
        msgtype: 'markdown',
        markdown: { content },
      });
      if (typeof frame.errcode === 'number' && frame.errcode !== 0) {
        throw new Error(`wecom send rejected: ${frame.errcode} ${frame.errmsg ?? ''}`);
      }
      return reqId;
    },

    async sendTemplateCard(target: WeComSendTarget, card: unknown) {
      const reqId = nextReqId('card');
      const frame = await sendWithId('aibot_send_msg', reqId, {
        chatid: target.chatId,
        chat_type: chatTypeCode(target.chatType),
        msgtype: 'template_card',
        template_card: card,
      });
      if (typeof frame.errcode === 'number' && frame.errcode !== 0) {
        throw new Error(`wecom card rejected: ${frame.errcode} ${frame.errmsg ?? ''}`);
      }
      return reqId;
    },

    async openStream(target: WeComSendTarget, content: string) {
      const fresh = freshReqIds.get(target.chatId);
      // 主动推送/隔了很久的「继续」没有可回复的回调：直接抛，让适配器回退 markdown。
      if (!fresh || Date.now() - fresh.at > 5 * 60_000) {
        throw new Error('wecom stream: no fresh inbound callback to reply to');
      }
      streamSeq += 1;
      const streamId = `wcs_${Date.now().toString(36)}_${streamSeq}`;
      const frame = await sendWithId('aibot_respond_msg', fresh.reqId, {
        msgtype: 'stream',
        stream: { id: streamId, finish: false, content },
      });
      if (typeof frame.errcode === 'number' && frame.errcode !== 0) {
        throw new Error(`wecom stream open rejected: ${frame.errcode} ${frame.errmsg ?? ''}`);
      }
      streams.set(streamId, { reqId: fresh.reqId, openedAt: Date.now() });
      return streamId;
    },

    async updateStream(streamId: string, content: string, finish: boolean) {
      const session = streams.get(streamId);
      if (!session) throw new Error('wecom stream: unknown bubble');
      // 平台硬限：建流后 10 分钟内必须 finish；超过就别再续，交给 markdown 兜底。
      if (Date.now() - session.openedAt > 10 * 60_000) {
        streams.delete(streamId);
        throw new Error('wecom stream: bubble expired');
      }
      const frame = await sendWithId('aibot_respond_msg', session.reqId, {
        msgtype: 'stream',
        stream: { id: streamId, finish, content },
      });
      if (typeof frame.errcode === 'number' && frame.errcode !== 0) {
        throw new Error(`wecom stream update rejected: ${frame.errcode} ${frame.errmsg ?? ''}`);
      }
      if (finish) streams.delete(streamId);
    },
  };

  /** 发送并复用同一个 req_id 当伪 messageId（平台回包不带消息 id）。 */
  function sendWithId(cmd: string, reqId: string, body: Record<string, unknown>): Promise<WeComFrame> {
    if (!socket || socket.readyState !== WebSocketImpl.OPEN || !ready) {
      return Promise.reject(new Error('wecom long connection not ready'));
    }
    return new Promise<WeComFrame>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(reqId);
        reject(new Error(`wecom ${cmd} timed out`));
      }, 15_000);
      pending.set(reqId, { resolve, reject, timer });
      try {
        socket!.send(JSON.stringify({ cmd, headers: { req_id: reqId }, body }));
      } catch (err) {
        pending.delete(reqId);
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }
}
