// scripts/verify-channel-feishu.ts
// P1 飞书验收（cn-im-channels.md §2）：mock transport 上跑完整 gateway 链路 ——
// 未配对私信被挡在 agent 外并给出配对码 → 批准后 agent 在 workspace 造文件 →
// 群聊未 @ 不响应、@ 了才响应；通道档 LLM 复核也被断言跑过。
// 末尾的监督闭环（列表 → 按钮 attach → 暂停中 /status → 「继续」inject →
// 回合终点推送 → /stop）走真实 remoteControl + 真实 bridge WS，只把 GUI
// 换成脚本里的假客户端：手机侧链路不再只靠单测。
//
// mock transport 之外的部分全是生产代码：适配器、gateway、路由、harness、工具门控。
import { mkdtempSync, mkdirSync, existsSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Gateway } from '../src/channels/gateway';
import { ChannelRegistry } from '../src/channels/registry';
import { ChannelSessionIndex } from '../src/channels/sessionIndex';
import { PairingGate } from '../src/channels/pairing';
import { createFeishuAdapter } from '../src/adapter/channels/feishu';
import { bridgeDiscoverPath } from '../src/channels/remoteBridgeServer';
import type { BridgeFrame, BridgeGatewayMessage } from '../src/shared/remoteBridge';
import { defaultChannelsConfig } from '../src/channels/config';
import type { ChannelsConfig } from '../src/channels/config';
import type { FeishuCardAction, FeishuRawMessage, FeishuTransport, FeishuTransportHandlers } from '../src/adapter/channels/feishu/types';
import { createScriptedChannelFactory, scriptedStats } from './lib/scriptedChannelAgent';

const FILE_PROMPT = '请在工作区创建 hello.txt';

interface MockFeishu extends FeishuTransport {
  handlers?: FeishuTransportHandlers;
  texts: Array<{ chatId: string; text: string }>;
  cards: Array<{ messageId: string; chatId: string; card: unknown }>;
  patches: Array<{ messageId: string; card: unknown }>;
  images: Array<{ chatId: string; data: Uint8Array; name: string }>;
}

/** 卡片按钮回调（真实长连接不保证送达，这里单独驱动测试适配器的回调分支）。 */
function buttonReply(transport: MockFeishu, chatId: string, chatType: 'p2p' | 'group', decision: string): void {
  const action: FeishuCardAction = { openId: 'ou_verify', chatId, chatType, messageId: `om_clicked_${Date.now()}`, actionValue: { approvalId: 'ap', decision } };
  transport.handlers!.onCardAction(action);
}

/** 遥控列表上的命令按钮：value.cmd 是命令原文，点一下等于手打。 */
function clickCommand(transport: MockFeishu, chatId: string, chatType: 'p2p' | 'group', command: string): void {
  const action: FeishuCardAction = {
    openId: 'ou_verify',
    chatId,
    chatType,
    messageId: `om_click_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    actionValue: { cmd: command },
  };
  transport.handlers!.onCardAction(action);
}

interface MockGui {
  received: BridgeGatewayMessage[];
  send(message: unknown): void;
  close(): void;
}

/** 假 GUI：连真实 bridge 端口，收 inject/stop，推状态与投影帧。 */
async function connectGui(pureDir: string): Promise<MockGui> {
  const discover = JSON.parse(readFileSync(bridgeDiscoverPath(pureDir), 'utf8')) as { port: number };
  const socket = new WebSocket(`ws://127.0.0.1:${discover.port}/internal/bridge`);
  const received: BridgeGatewayMessage[] = [];
  socket.onmessage = (event) => {
    try {
      received.push(JSON.parse(String(event.data)) as BridgeGatewayMessage);
    } catch {
      // 非协议帧忽略。
    }
  };
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('bridge ws connect timeout')), 5000);
    socket.onopen = () => { clearTimeout(timer); resolve(); };
    socket.onerror = () => { clearTimeout(timer); reject(new Error('bridge ws connect failed')); };
  });
  return { received, send: (message) => socket.send(JSON.stringify(message)), close: () => socket.close() };
}

function mockTransport(): MockFeishu {
  const transport: MockFeishu = {
    texts: [], cards: [], patches: [], images: [], handlers: undefined,
    async start(handlers) { transport.handlers = handlers; },
    async stop() {},
    async sendText(chatId, text) { transport.texts.push({ chatId, text }); return `om_t${transport.texts.length}`; },
    async sendCard(chatId, card) {
      transport.cards.push({ messageId: `om_c${transport.cards.length + 1}`, chatId, card });
      // 审批卡片：脚本模拟「人按了批准按钮」——走按钮回调路径（非文字）。
      if (JSON.stringify(card).includes('需要批准')) {
        setTimeout(() => buttonReply(transport, chatId, 'p2p', 'allow'), 10);
      }
      return transport.cards[transport.cards.length - 1].messageId;
    },
    // 流式续帧是「全量快照替换」：更新同一条卡片，不新发。
    async patchCard(messageId, card) {
      transport.patches.push({ messageId, card });
      const entry = transport.cards.find((c) => c.messageId === messageId);
      if (entry) entry.card = card;
    },
    async sendImage(chatId, image, name) {
      transport.images.push({ chatId, data: image, name });
      return `om_i${transport.images.length}`;
    },
  };
  return transport;
}

function emit(transport: MockFeishu, text: string, opts: { chatId: string; chatType: 'p2p' | 'group'; mentionsBot: boolean; id: string }): void {
  const raw: FeishuRawMessage = {
    messageId: opts.id,
    chatId: opts.chatId,
    chatType: opts.chatType,
    messageType: 'text',
    text: opts.mentionsBot ? `@_user_1 ${text}` : text,
    mentionsBot: opts.mentionsBot,
    senderId: 'ou_verify',
  };
  transport.handlers!.onMessage(raw);
}

function configFor(workspace: string, bridgePort: number): ChannelsConfig {
  const config = defaultChannelsConfig();
  config.enabled = true;
  config.gateway.port = bridgePort;
  config.channels = { feishu: { enabled: true, dmPolicy: 'pairing', accounts: { main: {} } } };
  config.default = { workspace: null, permissionMode: 'PLAN', toolProfile: 'readonly', evolutionEnabled: false };
  config.bindings = [{ match: { channel: 'feishu' }, workspace, permissionMode: 'NORMAL', toolProfile: 'coding' }];
  config.streaming.throttleMs = 0;
  return config;
}

async function waitFor(predicate: () => boolean, timeoutMs = 15_000, what = 'condition'): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 40));
  }
}

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(`断言失败：${message}`);
}

async function main(): Promise<void> {
  const base = mkdtempSync(join(tmpdir(), 'pure-feishu-verify-'));
  const workspace = join(base, 'workspace');
  const sessionsDir = join(base, 'sessions');
  const channelsDir = join(base, 'channels');
  // 遥控面读的是 ~/.pure：单独一个根，桌面会话与通道会话不混在一起。
  const pureDir = join(base, 'pure');
  const desktopSession = 'session_desk1';
  const deskDir = join(pureDir, 'sessions', desktopSession);
  mkdirSync(workspace, { recursive: true });
  mkdirSync(sessionsDir, { recursive: true });
  mkdirSync(channelsDir, { recursive: true });
  mkdirSync(deskDir, { recursive: true });
  const deskStartedAt = Date.now() - 120_000;
  writeFileSync(
    join(deskDir, 'events.jsonl'),
    [
      { ts: deskStartedAt, kind: 'user_input', actor: 'gui', origin: { surface: 'gui' }, payload: { text: '重构错误台账' } },
      { ts: deskStartedAt + 8_000, kind: 'turn_settled', actor: 'gui', payload: { totalMs: 8_000 } },
    ].map((event) => JSON.stringify(event)).join('\n') + '\n',
    'utf8',
  );
  writeFileSync(join(pureDir, 'sessions', 'index.json'), JSON.stringify([{ id: desktopSession, title: '重构错误台账' }]), 'utf8');

  const transport = mockTransport();
  const registry = new ChannelRegistry({ log: () => {} });
  registry.register(createFeishuAdapter({ accountId: 'main', transport }));
  const gate = new PairingGate({ pendingPath: join(channelsDir, 'pending.json'), peersPath: join(channelsDir, 'peers.json'), log: () => {} });
  const gateway = new Gateway({
    config: configFor(workspace, 18_990),
    pureDir,
    registry,
    factory: createScriptedChannelFactory({ sessionsDir }),
    lockPath: join(channelsDir, 'gateway.lock'),
    index: new ChannelSessionIndex(join(channelsDir, 'sessions.json')),
    pairing: gate,
    evictionIntervalMs: 0,
    log: (m) => process.stdout.write(`  ${m}\n`),
  });

  const dm = { chatId: 'oc_dm', chatType: 'p2p' as const };
  const group = { chatId: 'oc_group', chatType: 'group' as const };
  const helloPath = join(workspace, 'hello.txt');

  let gui: MockGui | undefined;

  try {
    process.stdout.write('▶ P1 飞书通道验收（mock transport）\n');
    await gateway.start();

    // 1) 未配对私信：不进 agent，只回配对码。
    emit(transport, FILE_PROMPT, { ...dm, mentionsBot: false, id: 'om_dm_1' });
    await waitFor(() => transport.texts.some((t) => t.text.includes('pure channels approve')), 5000, 'pairing notice');
    assert(!existsSync(helloPath), '未配对私信不得触发 agent（不该有文件）');
    assert(gateway.sessionCount === 0, '未配对私信不得创建会话');
    const pending = gate.listPending();
    assert(pending.length === 1, '应产生一条待配对请求');
    process.stdout.write(`  ✓ 未配对私信被挡下，配对码 ${pending[0].code}\n`);

    // 2) 批准后再来：agent 造文件，出站走卡片，审批走按钮回调。
    const peer = gate.approve(pending[0].code);
    assert(!!peer, '配对码应可批准');
    emit(transport, FILE_PROMPT, { ...dm, mentionsBot: false, id: 'om_dm_2' });
    await waitFor(() => existsSync(helloPath), 15_000, 'hello.txt');
    assert(readFileSync(helloPath, 'utf8').includes('hello from channel gateway'), 'hello.txt 内容应来自脚本化工具调用');
    assert(transport.cards.length >= 1, 'agent 的回答应以卡片下发');
    // 流式回答只该占一张卡片（不断原地更新 + 收尾写回），不能每个快照都新发一条重复消息。
    const streamCards = transport.cards.filter((c) => !JSON.stringify(c.card).includes('需要批准'));
    assert(streamCards.length === 1, `流式回答应只占一张卡片，实际 ${streamCards.length} 张`);
    assert(transport.patches.length >= 1, '流式续帧应更新已发卡片，而不是新发');
    assert(scriptedStats.verifierCalls >= 1, '通道会话应跑过 LLM 复核验证');
    process.stdout.write(`  ✓ 配对后：agent 在 ${helloPath} 造出文件；卡片 ${transport.cards.length} 张；LLM 复核 ${scriptedStats.verifierCalls} 次\n`);

    // 3) 群聊未 @：不响应。
    const sessionsBefore = gateway.sessionCount;
    const cardsBefore = transport.cards.length;
    emit(transport, FILE_PROMPT, { ...group, mentionsBot: false, id: 'om_group_1' });
    await new Promise((r) => setTimeout(r, 200));
    assert(gateway.sessionCount === sessionsBefore, '群聊未 @ 不得创建会话');
    assert(transport.cards.length === cardsBefore, '群聊未 @ 不得下发消息');
    process.stdout.write('  ✓ 群聊未 @ 不响应\n');

    // 4) 群聊 @ 了：正常响应。
    emit(transport, '你好', { ...group, mentionsBot: true, id: 'om_group_2' });
    await waitFor(() => transport.cards.length > cardsBefore, 10_000, 'group reply card');
    assert(gateway.sessionCount === sessionsBefore + 1, '群聊 @ 后应创建会话');
    process.stdout.write('  ✓ 群聊 @ 后正常响应\n');

    // 5) 富输出：回答里的 ```svg 光栅化成 PNG，经适配器真投递图片消息。
    emit(transport, '画一张图', { ...group, mentionsBot: true, id: 'om_group_3' });
    await waitFor(() => transport.images.length >= 1, 20_000, 'outbound image message');
    const png = transport.images[0].data;
    assert(png.length > 100, `PNG 附件应有实际内容（${png.length} 字节）`);
    assert(png[0] === 0x89 && png[1] === 0x50 && png[2] === 0x4e && png[3] === 0x47, '附件应是 PNG（magic bytes 不符）');
    assert(transport.images[0].chatId === group.chatId, '图片应发到该群会话');
    process.stdout.write(`  ✓ 富输出：\`\`\`svg 光栅化为 ${png.length} 字节 PNG 并投递（${transport.images[0].name}）\n`);

    // 6) 手机监督闭环：列表（带按钮）→ 点按钮 attach → 暂停中 /status →
    //    「继续」inject 到桌面 → 回合终点推送 → /stop。
    const desktop = await connectGui(pureDir);
    gui = desktop;
    const pausedState = { sessionId: desktopSession, running: false, paused: true, step: 3 };
    desktop.send({ type: 'hello', sessions: [pausedState] });
    await new Promise((r) => setTimeout(r, 100));

    const listBefore = transport.cards.length;
    emit(transport, '有哪些会话在跑', { ...dm, mentionsBot: false, id: 'om_sup_1' });
    await waitFor(() => transport.cards.length > listBefore, 8000, 'session list card');
    const listCard = JSON.stringify(transport.cards[transport.cards.length - 1].card);
    assert(listCard.includes('重构错误台账'), '列表应包含桌面会话标题');
    assert(listCard.includes('⏸ 已暂停'), '列表应显示 GUI 上报的暂停态');
    assert(listCard.includes(`/attach ${desktopSession}`), '列表按钮的 cmd 应指向该会话');
    process.stdout.write('  ✓ 监督列表：暂停态 + 可点 attach 按钮\n');

    clickCommand(transport, dm.chatId, 'p2p', `/attach ${desktopSession}`);
    // 无按钮的 notice 走纯文本（卡片只承载可点列表），回执在 texts 里。
    await waitFor(() => transport.texts.some((t) => t.text.includes('已附着')), 8000, 'attach receipt');
    const attachText = transport.texts.find((t) => t.text.includes('已附着'))!.text;
    assert(attachText.includes('重构错误台账'), '附着回执应带会话标题');
    assert(attachText.includes('⏸ 已暂停'), '附着回执应带暂停态与「继续」指引');
    process.stdout.write('  ✓ 按钮 attach：回执带暂停态\n');

    emit(transport, '/status', { ...dm, mentionsBot: false, id: 'om_sup_2' });
    await waitFor(() => transport.texts.some((t) => t.text.includes('发「继续」或「继续改 X」接着跑')), 8000, 'status text');

    emit(transport, '继续', { ...dm, mentionsBot: false, id: 'om_sup_3' });
    await waitFor(
      () => desktop.received.some((m) => m.type === 'inject' && m.sessionId === desktopSession && m.text === '继续'),
      8000,
      'inject 继续 to gui',
    );
    await waitFor(() => transport.texts.some((t) => t.text.includes('已送达桌面')), 5000, 'inject ack');
    process.stdout.write('  ✓ 暂停 → 继续：inject 送达假 GUI（续跑指令真落点）\n');

    const turnFrame: BridgeFrame = { kind: 'turn', text: '✓ 回合完成 · 重构错误台账 · 42 个测试通过' };
    desktop.send({ type: 'projection', sessionId: desktopSession, frame: turnFrame });
    await waitFor(() => transport.texts.some((t) => t.text.includes('42 个测试通过')), 8000, 'turn projection');
    process.stdout.write('  ✓ 终点：回合完成帧推送到监督中的私信\n');

    emit(transport, '/stop', { ...dm, mentionsBot: false, id: 'om_sup_4' });
    await waitFor(
      () => desktop.received.some((m) => m.type === 'stop' && m.sessionId === desktopSession),
      8000,
      'stop to gui',
    );
    process.stdout.write('  ✓ /stop：停止指令送达假 GUI\n');

    process.stdout.write('✅ verify:channel-feishu PASS\n');
  } finally {
    gui?.close();
    await gateway.stop();
    rmSync(base, { recursive: true, force: true });
  }
}

main().catch((err) => {
  process.stderr.write(`❌ verify:channel-feishu FAIL: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
