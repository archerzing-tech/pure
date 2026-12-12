// src/cliChannels.ts
// `pure gateway`（常驻守护进程）与 `pure channels <list|...>` 的实现。
// 与 cli.ts 分开，避免入口文件继续膨胀；依赖 cliHarness / channels 层。
import { bold, cyan, dim, green, red, yellow } from './termcolors';
import { PURE_DIR } from './cliConfig';
import type { CliArgs } from './cliConfig';
import { loadChannelsConfig, resolveBinding, validateChannelsConfig } from './channels/config';
import { ChannelRegistry } from './channels/registry';
import { ChannelSessionIndex } from './channels/sessionIndex';
import { Gateway } from './channels/gateway';
import { createCliChannelHarnessFactory } from './channels/harnessFactory';
import { createWebChatAdapter } from './adapter/channels/webchat';
import { createFeishuAdapter } from './adapter/channels/feishu';
import { createDingTalkAdapter } from './adapter/channels/dingtalk';
import { PairingGate } from './channels/pairing';
import { ChannelAuditLog } from './channels/audit';
import { DailyTokenBudget, PeerRateLimiter } from './channels/limits';
import { isCustomProviderId } from './shared/providers';
import { verifyChannelCredentials } from './shared/channelCredentials';
import { createFileSessionEventSink } from './shared/node/sessionEventFile';
import { listSessionViews, readSessionTimeline } from './shared/node/sessionViews';
import { createSignalShutdown } from './shared/signalShutdown';
import { existsSync, readFileSync, watch } from 'node:fs';

const CHANNELS_CONFIG_PATH = `${PURE_DIR}/channels.json`;
const CHANNELS_LOCK_PATH = `${PURE_DIR}/channels/gateway.lock`;
const SESSIONS_INDEX_PATH = `${PURE_DIR}/channels/sessions.json`;
const PENDING_PAIRINGS_PATH = `${PURE_DIR}/channels/pending-pairings.json`;
const PEERS_PATH = `${PURE_DIR}/channels/peers.json`;

/** 密钥解析：*Ref 指向 ~/.pure/secrets.json 的同名槽位，不把 token 明文写进 channels.json。 */
function resolveChannelSecret(ref: unknown): string {
  if (typeof ref !== 'string' || !ref) return '';
  try {
    const path = `${PURE_DIR}/secrets.json`;
    if (!existsSync(path)) return '';
    const raw = JSON.parse(readFileSync(path, 'utf-8')) as Record<string, unknown>;
    return typeof raw[ref] === 'string' ? (raw[ref] as string) : '';
  } catch {
    return '';
  }
}

function makePairingGate(): PairingGate {
  return new PairingGate({ pendingPath: PENDING_PAIRINGS_PATH, peersPath: PEERS_PATH, log: channelsLog });
}

function channelsLog(message: string): void {
  process.stdout.write(`${dim('[channels]')} ${message}\n`);
}

function ensureProviderConfigured(args: CliArgs): boolean {
  if (args.provider === 'mock') return true;
  if (isCustomProviderId(args.customProviders, args.provider)) return true;
  if (args.apiKey) return true;
  process.stderr.write(`  ${red('❌')} 没有可用的 API key（provider ${cyan(args.provider)}）。\n`);
  process.stderr.write(`  ${dim('先跑')} ${bold('pure config')} ${dim('配置 provider 与 key，再启动 gateway。')}\n`);
  return false;
}

export async function runGateway(args: CliArgs): Promise<void> {
  const loaded = loadChannelsConfig(CHANNELS_CONFIG_PATH);
  if (loaded.errors.length > 0) {
    process.stderr.write(`  ${red('❌')} ${CHANNELS_CONFIG_PATH} 校验失败，已拒绝加载（不做部分生效）：\n`);
    for (const line of loaded.errors) process.stderr.write(`    ${dim('·')} ${line}\n`);
    process.exit(1);
  }
  if (loaded.missing) {
    process.stderr.write(`  ${yellow('⚠')} 未找到 ${CHANNELS_CONFIG_PATH}。\n`);
    process.stderr.write(`  ${dim('打开 gateway 需要在配置里显式启用通道（enabled: true）。')}\n`);
    process.exit(1);
  }
  const config = loaded.config;
  // 顶层 enabled 是总开关，但历史配置（GUI 早期版本只写通道级开关）里它可能
  // 缺失而通道已经逐个启用——这种配置意图很清楚，不该当成「没启用任何通道」
  // 直接退出：进程起来即退出，UI 只看到「已启动 + 连通性失败」（2026-10-07 真机）。
  const anyChannelEnabled = Object.values(config.channels).some((entry) => entry?.enabled === true);
  if (!config.enabled && !anyChannelEnabled) {
    process.stderr.write(`  ${yellow('⚠')} channels.enabled 为 false —— 未启动任何通道。\n`);
    return;
  }
  if (!config.enabled) {
    channelsLog('channels.enabled 未显式开启：按通道级 enabled 启动（在设置页重新保存一次通道配置可消除本行）。');
  }
  if (!ensureProviderConfigured(args)) process.exit(1);

  const registry = new ChannelRegistry({ log: channelsLog });
  registry.register(createWebChatAdapter({
    host: config.gateway.host,
    port: config.gateway.port,
    // 手机端「会话」栏：总览/时间线直接读 ~/.pure 的索引与事件日志（只读）。
    sessions: {
      list: () => listSessionViews(PURE_DIR),
      timeline: (id) => readSessionTimeline(PURE_DIR, id),
    },
  }));
  await registerConfiguredFeishu(registry, config);
  await registerConfiguredDingTalk(registry, config);
  await registerConfiguredQQ(registry, config);
  await registerConfiguredTelegram(registry, config);
  await registerConfiguredWeCom(registry, config);

  // 2026-10-01 真机：探活打 gateway.host:port，而端口唯一的绑定者是 webchat
  // 适配器——webchat 禁用时网关本身健康（飞书长连接已建立）但探针无门可敲，
  // 设置页报「端口未就绪/连通性失败」。端口契约改为「网关在跑就必答
  // /healthz」：webchat 启用时由它的服务器答（adapter 内同款路由）；显式
  // 禁用时由这里的极简应答器答。这也是将来 daemon 控制面的第一粒种子。
  // 端口契约：网关在跑就必答 host:port 的根路径（Rust 探针打的就是根路径）。
  // 判据必须与 Gateway 的适配器过滤（gateway.ts：`cfg.enabled !== false`，
  // 且只看得见**配置里存在**的通道）严格对齐：
  //   · 未配置 webchat → webchat 不会监听 → 由这里答；
  //   · 显式 enabled:false → 同上；
  //   · 已配置且未禁用 → webchat 自己答（再起一个会撞端口）。
  // 旧的判据只看 `=== false`，于是「未配置」这个最常见的形态两头都不管：网关
  // 健康地跑着、一个端口都没监听，设置页永远报「连通性失败 (port 18790)」
  // （2026-10-07 用户真机。改 gateway.ts 的过滤逻辑时请同步这里）。
  const webchatEntry = config.channels.webchat;
  const webchatWillServePort = webchatEntry !== undefined && webchatEntry.enabled !== false;
  let healthServer: ReturnType<typeof Bun.serve> | undefined;
  if (!webchatWillServePort) {
    try {
      healthServer = Bun.serve({
        hostname: config.gateway.host,
        port: config.gateway.port,
        // 对所有路径答 200：Rust 探针打的是根路径 `/` 且要求 2xx（初版只答
        // /healthz、根路径 404——「我验证了自己的契约，没验证消费者的请求」，
        // 2026-10-01 二次真机撞出来的）。这个应答器没有别的页面要服务。
        fetch() {
          return new Response('ok', { headers: { 'content-type': 'text/plain' } });
        },
      });
      channelsLog(`health endpoint on http://${config.gateway.host}:${config.gateway.port}/（webchat 未启用，端口由网关应答）`);
    } catch (err) {
      // 端口被占（残留实例等）不是致命伤：网关主职能（通道长连接）不受影响，
      // 探活退化为锁文件 + pid 判定。如实记录。
      channelsLog(`health endpoint 绑定失败（${err instanceof Error ? err.message : String(err)}）——探活退化为进程判定`);
    }
  }
  const plugins = await registry.loadPlugins(`${PURE_DIR}/channels`);
  if (plugins.length > 0) channelsLog(`loaded plugins: ${plugins.join(', ')}`);

  const index = new ChannelSessionIndex(SESSIONS_INDEX_PATH);
  const factory = createCliChannelHarnessFactory({ baseArgs: args, log: channelsLog });
  const gateway = new Gateway({
    config,
    registry,
    factory,
    lockPath: CHANNELS_LOCK_PATH,
    index,
    outboxPath: `${PURE_DIR}/channels/outbox.jsonl`,
    pairing: makePairingGate(),
    audit: new ChannelAuditLog({ path: `${PURE_DIR}/channels/audit.jsonl`, log: channelsLog }),
    limiter: new PeerRateLimiter({ perMinute: config.limits.perPeerPerMinute }),
    budget: new DailyTokenBudget({ dailyTokens: config.limits.dailyTokens }),
    // A1 事件账本落盘（手机端总览/时间线的事实源；写失败由 sink 内部降级）。
    eventSinkFor: (_sessionKey, sessionId) => createFileSessionEventSink(PURE_DIR, sessionId),
    // 手机遥控控制词（/sessions /attach /detach /status /stop）。
    pureDir: PURE_DIR,
    log: channelsLog,
  });

  try {
    await gateway.start();
  } catch (err) {
    process.stderr.write(`  ${red('❌')} ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }

  process.stdout.write(`  ${green('✅')} gateway running — ${dim('Ctrl+C 停止')}\n`);
  for (const adapter of registry.list()) {
    const entry = config.channels[adapter.id];
    const state = entry?.enabled === false ? dim('disabled') : cyan('enabled');
    process.stdout.write(`    ${dim('·')} ${adapter.id} ${state}${adapter.id === 'webchat' ? dim(` http://${config.gateway.host}:${config.gateway.port}`) : ''}\n`);
  }

  // 审计批 6④：旧写法 `if (stopping) return` 把第二个 Ctrl-C 整个吞掉，
  // gateway.stop() 挂死时进程只能被外部 kill。双信号状态机给了逃生门。
  const shutdown = createSignalShutdown(
    async () => {
      try { healthServer?.stop(true); } catch { /* already down */ }
      await gateway.stop();
      process.exit(0);
    },
    (code) => process.exit(code),
    channelsLog,
  );
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  // ── 一键开通的热载链 ──
  // GUI「一键开通」与 configure_channel 工具写完 channels.json 后不再要求
  // 「手动重启网关」：这里 watch 配置文件，debounce 后重读——校验过了才
  // reload（不通过则沿用当前配置继续跑，与启动时同一份「不做部分生效」
  // 纪律）；内容比较挡掉「写回同内容」的自触发。watch 本身不可用（平台
  // 限制/文件被删）只降级为「需重启生效」，不影响主职能。
  let watchTimer: ReturnType<typeof setTimeout> | undefined;
  let lastConfigRaw = existsSync(CHANNELS_CONFIG_PATH) ? readFileSync(CHANNELS_CONFIG_PATH, 'utf8') : '';
  try {
    watch(CHANNELS_CONFIG_PATH, { persistent: false }, () => {
      if (watchTimer !== undefined) clearTimeout(watchTimer);
      watchTimer = setTimeout(() => {
        watchTimer = undefined;
        let raw: string;
        try {
          raw = readFileSync(CHANNELS_CONFIG_PATH, 'utf8');
        } catch {
          return; // 原子替换间隙里读不到，等下一次事件
        }
        if (raw === lastConfigRaw) return;
        lastConfigRaw = raw;
        const reloaded = loadChannelsConfig(CHANNELS_CONFIG_PATH);
        if (reloaded.errors.length > 0) {
          channelsLog('channels.json 变更校验失败，沿用当前配置（不做部分生效）：');
          for (const line of reloaded.errors) channelsLog(`  · ${line}`);
          return;
        }
        void gateway.reload(reloaded.config).catch((err) => {
          channelsLog(`热载失败（当前通道继续跑）：${err instanceof Error ? err.message : String(err)}`);
        });
      }, 800);
      if (typeof watchTimer.unref === 'function') watchTimer.unref();
    });
    channelsLog('watching channels.json — 配置变更自动热载（无需重启）');
  } catch (err) {
    channelsLog(`watch 不可用（${err instanceof Error ? err.message : String(err)}）——配置变更需重启网关生效`);
  }
  await new Promise<void>(() => { /* keep the process alive until a signal */ });
}

/** 按配置注册飞书：缺 SDK / 缺凭据只 warn 跳过，不影响其它通道。 */
async function registerConfiguredFeishu(registry: ChannelRegistry, config: ReturnType<typeof loadChannelsConfig>['config']): Promise<void> {
  const entry = config.channels.feishu;
  if (!entry || entry.enabled === false) return;
  const first = Object.entries(entry.accounts ?? {})[0];
  const accountId = first?.[0] ?? 'main';
  const account = (first?.[1] ?? {}) as Record<string, unknown>;
  const appId = typeof account.appId === 'string' ? account.appId : '';
  const appSecret = typeof account.appSecret === 'string' ? account.appSecret : resolveChannelSecret(account.appSecretRef);
  if (!appId || !appSecret) {
    channelsLog('feishu 已启用但缺少 appId / appSecret（或 appSecretRef），已跳过该通道');
    return;
  }
  try {
    const { createFeishuSdkTransport } = await import('./adapter/channels/feishu/sdkTransport');
    const transport = await createFeishuSdkTransport({
      appId,
      appSecret,
      botOpenId: typeof account.botOpenId === 'string' ? account.botOpenId : undefined,
      log: channelsLog,
    });
    registry.register(createFeishuAdapter({ accountId, transport }));
  } catch (err) {
    channelsLog(`feishu 通道不可用：${err instanceof Error ? err.message : String(err)}`);
  }
}

/** 按配置注册 QQ：原生 WS transport（无 SDK 依赖），缺凭据只 warn 跳过。 */
async function registerConfiguredQQ(registry: ChannelRegistry, config: ReturnType<typeof loadChannelsConfig>['config']): Promise<void> {
  const entry = config.channels.qq;
  if (!entry || entry.enabled === false) return;
  const first = Object.entries(entry.accounts ?? {})[0];
  const accountId = first?.[0] ?? 'main';
  const account = (first?.[1] ?? {}) as Record<string, unknown>;
  const appId = typeof account.appId === 'string' ? account.appId : '';
  const appSecret = typeof account.appSecret === 'string' ? account.appSecret : resolveChannelSecret(account.appSecretRef);
  if (!appId || !appSecret) {
    channelsLog('qq 已启用但缺少 appId / appSecret（或 appSecretRef），已跳过该通道');
    return;
  }
  try {
    const { createQQWsTransport } = await import('./adapter/channels/qq/wsTransport');
    const transport = await createQQWsTransport({ appId, appSecret, log: channelsLog });
    const { createQQAdapter } = await import('./adapter/channels/qq');
    registry.register(createQQAdapter({ accountId, transport }));
  } catch (err) {
    channelsLog(`qq 通道不可用：${err instanceof Error ? err.message : String(err)}`);
  }
}

/** 按配置注册钉钉：缺 SDK / 缺凭据只 warn 跳过。 */
async function registerConfiguredDingTalk(registry: ChannelRegistry, config: ReturnType<typeof loadChannelsConfig>['config']): Promise<void> {
  const entry = config.channels.dingtalk;
  if (!entry || entry.enabled === false) return;
  const first = Object.entries(entry.accounts ?? {})[0];
  const accountId = first?.[0] ?? 'main';
  const account = (first?.[1] ?? {}) as Record<string, unknown>;
  const clientId = typeof account.clientId === 'string' ? account.clientId : '';
  const clientSecret = typeof account.clientSecret === 'string' ? account.clientSecret : resolveChannelSecret(account.clientSecretRef);
  if (!clientId || !clientSecret) {
    channelsLog('dingtalk 已启用但缺少 clientId / clientSecret（或 clientSecretRef），已跳过该通道');
    return;
  }
  try {
    const { createDingTalkSdkTransport } = await import('./adapter/channels/dingtalk/sdkTransport');
    const transport = await createDingTalkSdkTransport({
      clientId,
      clientSecret,
      cardTemplateId: typeof account.cardTemplateId === 'string' ? account.cardTemplateId : undefined,
      robotCode: typeof account.robotCode === 'string' ? account.robotCode : undefined,
      log: channelsLog,
    });
    registry.register(createDingTalkAdapter({ accountId, transport }));
  } catch (err) {
    channelsLog(`dingtalk 通道不可用：${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * 按配置注册企业微信智能机器人：长连接（BotID + Secret，无需公网回调）。
 * Secret 只认 secretRef（不把长连接密钥明文写进 channels.json）。
 */
async function registerConfiguredWeCom(registry: ChannelRegistry, config: ReturnType<typeof loadChannelsConfig>['config']): Promise<void> {
  const entry = config.channels.wecom;
  if (!entry || entry.enabled === false) return;
  const first = Object.entries(entry.accounts ?? {})[0];
  const accountId = first?.[0] ?? 'main';
  const account = (first?.[1] ?? {}) as Record<string, unknown>;
  const botId = typeof account.botId === 'string' ? account.botId : '';
  const secret = typeof account.secret === 'string' ? account.secret : resolveChannelSecret(account.secretRef);
  if (!botId || !secret) {
    channelsLog('wecom 已启用但缺少 botId / secret（或 secretRef），已跳过该通道');
    return;
  }
  try {
    const { createWeComWsTransport } = await import('./adapter/channels/wecom/wsTransport');
    const { createWeComAdapter } = await import('./adapter/channels/wecom');
    const transport = createWeComWsTransport({ botId, secret, log: channelsLog });
    registry.register(createWeComAdapter({ accountId, transport }));
  } catch (err) {
    channelsLog(`wecom 通道不可用：${err instanceof Error ? err.message : String(err)}`);
  }
}

/** 按配置注册 Telegram：纯 REST 长轮询 transport（无 SDK 依赖），缺 token 只 warn 跳过。
 *  telegram 的 token 本身就是密钥，明文不进 channels.json——只认 account.tokenRef。 */
async function registerConfiguredTelegram(registry: ChannelRegistry, config: ReturnType<typeof loadChannelsConfig>['config']): Promise<void> {
  const entry = config.channels.telegram;
  if (!entry || entry.enabled === false) return;
  const first = Object.entries(entry.accounts ?? {})[0];
  const accountId = first?.[0] ?? 'main';
  const account = (first?.[1] ?? {}) as Record<string, unknown>;
  const token = typeof account.token === 'string' ? account.token : resolveChannelSecret(account.tokenRef);
  if (!token) {
    channelsLog('telegram 已启用但缺少 token（或 tokenRef），已跳过该通道');
    return;
  }
  try {
    const { createTelegramHttpTransport } = await import('./adapter/channels/telegram/httpTransport');
    const { createTelegramAdapter } = await import('./adapter/channels/telegram');
    const transport = createTelegramHttpTransport({ botToken: token });
    registry.register(createTelegramAdapter({ accountId, transport, log: channelsLog }));
  } catch (err) {
    channelsLog(`telegram 通道不可用：${err instanceof Error ? err.message : String(err)}`);
  }
}

function printChannels(args: CliArgs): void {
  const loaded = loadChannelsConfig(CHANNELS_CONFIG_PATH);
  if (loaded.errors.length > 0) {
    process.stderr.write(`  ${red('❌')} ${CHANNELS_CONFIG_PATH} 校验失败：\n`);
    for (const line of loaded.errors) process.stderr.write(`    ${dim('·')} ${line}\n`);
    return;
  }
  const config = loaded.config;
  process.stdout.write(`  ${bold('channels')} ${dim(CHANNELS_CONFIG_PATH)}${loaded.missing ? dim('（不存在，回落到默认）') : ''}\n`);
  process.stdout.write(`    ${dim('enabled:')} ${config.enabled ? green('true') : dim('false')}\n`);
  const entries = Object.entries(config.channels);
  if (entries.length === 0) {
    process.stdout.write(`    ${dim('（未配置任何通道）')}\n`);
  } else {
    for (const [id, entry] of entries) {
      const accounts = entry.accounts ? Object.keys(entry.accounts).join(', ') : 'default';
      process.stdout.write(`    ${cyan(id)} ${entry.enabled === false ? dim('disabled') : green('enabled')} ${dim(`dm=${entry.dmPolicy ?? 'pairing'} group=${entry.groupPolicy ?? 'mention'} accounts=${accounts}`)}\n`);
    }
  }
  process.stdout.write(`    ${dim('default:')} workspace=${config.default.workspace ?? '(none)'} mode=${config.default.permissionMode} profile=${config.default.toolProfile}\n`);
  process.stdout.write(`    ${dim('limits:')} ${config.limits.perPeerPerMinute}/分钟/peer，每日 ${config.limits.dailyTokens} tokens\n`);
  for (const binding of config.bindings) {
    const m = binding.match ?? {};
    const scope = [m.channel, m.peer, m.threadId].filter(Boolean).join('/') || '*';
    const target = resolveBinding(config, { channelId: m.channel ?? 'any', peerId: m.peer ?? 'any', peerKind: 'dm', threadId: m.threadId });
    process.stdout.write(`    ${dim('binding')} ${scope} → workspace=${binding.workspace ?? target.workspace ?? '(none)'} mode=${binding.permissionMode ?? target.permissionMode}\n`);
  }
  const pendingPath = `${PURE_DIR}/channels/pending-pairings.json`;
  if (existsSync(pendingPath)) {
    try {
      const pending = JSON.parse(readFileSync(pendingPath, 'utf8')) as unknown[];
      if (Array.isArray(pending) && pending.length > 0) {
        process.stdout.write(`    ${yellow(`待配对 ${pending.length} 条`)} ${dim(pendingPath)}\n`);
      }
    } catch {
      // ignore malformed pending file in a listing command
    }
  }
}

export async function runChannelsCommand(args: CliArgs): Promise<void> {
  const sub = (args.prompt || 'list').trim();
  if (sub === 'list' || sub === '') {
    printChannels(args);
    return;
  }
  if (sub === 'test') {
    const loaded = loadChannelsConfig(CHANNELS_CONFIG_PATH);
    const errors = validateChannelsConfig(loaded.config);
    process.stdout.write(errors.length === 0
      ? `  ${green('✅')} channels.json 通过校验\n`
      : `  ${red('❌')} ${errors.join('; ')}\n`);
    return;
  }
  if (sub.startsWith('verify')) {
    // 诊断命令：向平台 token 端点发真实请求验凭据（与一键开通/configure_channel
    // 同一探活函数）。凭据被拒与网络不通分开报——前者回平台核对，后者查本机网络。
    const target = sub.split(/\s+/)[1]?.trim() ?? '';
    if (!['feishu', 'dingtalk', 'qq', 'telegram'].includes(target)) {
      process.stdout.write(`  ${dim('用法:')} pure channels verify <feishu|dingtalk|qq|telegram>\n`);
      return;
    }
    const loaded = loadChannelsConfig(CHANNELS_CONFIG_PATH);
    const entry = loaded.config.channels[target as 'feishu' | 'dingtalk' | 'qq' | 'telegram'];
    const account = Object.values(entry?.accounts ?? {})[0] ?? {} as Record<string, unknown>;
    let primary: string;
    let secret: string;
    if (target === 'telegram') {
      // telegram 单 token：token 即全部凭据，只认 tokenRef 槽位（不落明文）。
      primary = typeof account.token === 'string' ? (account.token as string) : resolveChannelSecret(account.tokenRef);
      secret = primary;
    } else {
      const primaryField = target === 'dingtalk' ? 'clientId' : 'appId';
      const refField = target === 'dingtalk' ? 'clientSecretRef' : 'appSecretRef';
      primary = typeof account[primaryField] === 'string' ? (account[primaryField] as string) : '';
      secret = typeof account[target === 'dingtalk' ? 'clientSecret' : 'appSecret'] === 'string'
        ? (account[target === 'dingtalk' ? 'clientSecret' : 'appSecret'] as string)
        : resolveChannelSecret(account[refField]);
    }
    if (!primary || !secret) {
      process.stdout.write(`  ${red('❌')} ${target} 未配置完整凭据（缺 ${!primary ? primaryFieldLabel(target) : ''}${!primary && !secret ? '、' : ''}${!secret ? '密钥' : ''}）。\n`);
      return;
    }
    process.stdout.write(`  ${dim(`正在向平台验证 ${target} 凭据…`)}\n`);
    const verdict = await verifyChannelCredentials(target as 'feishu' | 'dingtalk' | 'qq' | 'telegram', primary, secret);
    if (verdict.ok) {
      process.stdout.write(`  ${green('✅')} 凭据有效（平台验证通过）\n`);
    } else if (verdict.kind === 'rejected') {
      process.stdout.write(`  ${red('❌')} 凭据被平台拒绝：${verdict.detail}\n`);
      process.stdout.write(target === 'telegram'
        ? `  ${dim('回 @BotFather /mybots 核对 token（在 BotFather 里 revoke 过旧 token 即失效）。')}\n`
        : `  ${dim('回平台控制台核对两段值是否配对（secret 重置过旧值即失效）。')}\n`);
    } else {
      process.stdout.write(`  ${yellow('⚠')} 平台不可达（网络问题，非凭据问题）：${verdict.detail}\n`);
      process.stdout.write(`  ${dim('检查本机网络/代理后重试。')}\n`);
    }
    return;
  }
  if (sub === 'pending') {
    const gate = makePairingGate();
    const pending = gate.listPending();
    if (pending.length === 0) {
      process.stdout.write(`  ${dim('没有待批准的配对请求。')}\n`);
      return;
    }
    for (const entry of pending) {
      process.stdout.write(`    ${cyan(entry.code)} ${entry.channelId}:${entry.peerId}${entry.name ? dim(`（${entry.name}）`) : ''}\n`);
    }
    return;
  }
  if (sub.startsWith('approve')) {
    const code = sub.split(/\s+/)[1] ?? '';
    if (!code) {
      process.stdout.write(`  ${dim('用法:')} pure channels approve <code>\n`);
      return;
    }
    const peer = makePairingGate().approve(code);
    if (!peer) {
      process.stdout.write(`  ${red('❌')} 找不到配对码 ${cyan(code)}（可能已批准或已过期）。\n`);
      return;
    }
    process.stdout.write(`  ${green('✅')} 已批准 ${peer.channelId}:${peer.peerId}${peer.name ? dim(`（${peer.name}）`) : ''}\n`);
    return;
  }
  process.stdout.write(`  ${dim('用法:')} pure channels [list|test|verify <feishu|dingtalk|qq|telegram>|pending|approve <code>]\n`);
}

/** verify 报错里「缺什么」的字段名：telegram 单 token 报 token，其余报各自 primary 字段。 */
function primaryFieldLabel(target: string): string {
  return target === 'telegram' ? 'token' : target === 'dingtalk' ? 'clientId' : 'appId';
}
