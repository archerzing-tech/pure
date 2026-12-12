// src/shared/channelCredentials.ts
// 通道凭据的两件共享地基：粘贴解析 + 平台探活。
// 「一键开通」的用户形态是从 QQ/飞书/钉钉开放平台页面上**整段复制**凭据文本
// 粘进一个框——平台的展示形态不统一（两行 key:value、JSON 片段、裸两个值都
// 出现过），让用户认哪个值填哪个框就是配置负担本身。解析是纯函数，GUI /
// configure_channel 工具（Bun）/ 测试三面同源。
// 探活 = 调各平台自己的 access_token 端点（与正式适配器同一端点：QQ 与
// wsTransport 的 QQTokenKeeper 逐字对齐）。凭据被拒与网络不通必须分开报——
// 前者该回平台核对，后者是本机网络问题，文案与动作完全不同。

export type OnboardChannelId = 'feishu' | 'dingtalk' | 'qq' | 'telegram' | 'wecom';

/** 各通道的凭据对：primary = 明文标识（appId / clientId / telegram 全量 token），secondary = 密钥。
 *  telegram 例外：BotFather 只发一个 token（本身就是密钥），secondary 恒缺。 */
export interface ParsedCredentials {
  primary?: string;
  secondary?: string;
}

const FIELD_ALIASES: Record<OnboardChannelId, { primary: string[]; secondary: string[] }> = {
  feishu: { primary: ['appid', 'app_id', 'app id', '应用id', '应用 id', '应用ID'], secondary: ['appsecret', 'app_secret', 'app secret', 'secret', '应用密钥', 'app密钥'] },
  dingtalk: { primary: ['clientid', 'client_id', 'client id', 'appkey', 'app_key', 'app key', '应用id', '应用key'], secondary: ['clientsecret', 'client_secret', 'client secret', 'appsecret', '应用密钥', 'client密钥'] },
  qq: { primary: ['appid', 'app_id', 'app id', '应用id'], secondary: ['appsecret', 'app_secret', 'app secret', 'clientsecret', 'secret', '应用密钥'] },
  telegram: { primary: ['token', 'bot token', 'bottoken', '机器人token', 'bot-token'], secondary: [] },
  // 企微智能机器人：BotID + 长连接 Secret。控制台常把两者分开两页展示，
  // 所以别名要宽：botid / bot id / 机器人ID 都认。
  wecom: { primary: ['botid', 'bot id', 'bot_id', '机器人id', '机器人 id', '机器人ID', '智能机器人id', 'bot'], secondary: ['secret', '长连接secret', '长连接 secret', '长连接密钥', '机器人secret', '机器人密钥'] },
};

/** 粘贴预处理：全半角、智引号、不可见字符都是「复制粘贴」的高频事故源，
 *  在解析前一次性归一：全角字母数字/标点 → 半角（Nfkc），弯引号 → 直引号，
 *  零宽字符/BOM 剔除。值本身只含 ASCII 凭据字符，归一不伤内容。 */
function normalizePaste(text: string): string {
  return text
    .normalize('NFKC')
    .replace(/[\u2018\u2019\u201C\u201D]/g, (c) => (c === '\u2018' || c === '\u2019' ? "'" : '"'))
    .replace(/[\u200B-\u200D\uFEFF]/g, '');
}

/** 剥值两端装饰：引号、尾随逗号/分号（JSON 片段粘贴常带）。值内部不动——
 *  secret 可能含这些字符的概率远低于「粘贴带尾巴」的概率，探活兜底见调用方。 */
function cleanValue(raw: string): string {
  return raw.trim().replace(/^["'“”‘’`]+/, '').replace(/["'“”‘’`,;]+$/, '').trim();
}

function normalizeKey(key: string): string {
  return key.trim().toLowerCase().replace(/[\s_\-]+/g, ' ').replace(/^(?:the\s+)?(app|client|bot|机器人)/, '$1');
}

function isAlias(key: string, aliases: string[]): boolean {
  const norm = normalizeKey(key);
  return aliases.includes(norm) || aliases.includes(norm.replace(/\s+/g, ''));
}

/** JSON 形态：平台开发者页常给一段 {"appId": "...", "appSecret": "..."}。 */
function fromJsonObject(obj: Record<string, unknown>, channel: OnboardChannelId): ParsedCredentials | null {
  const aliases = FIELD_ALIASES[channel];
  const out: ParsedCredentials = {};
  for (const [key, value] of Object.entries(obj)) {
    if (typeof value !== 'string' || !value.trim()) continue;
    if (out.primary === undefined && isAlias(key, aliases.primary)) out.primary = cleanValue(value);
    else if (out.secondary === undefined && isAlias(key, aliases.secondary)) out.secondary = cleanValue(value);
  }
  return out.primary || out.secondary ? out : null;
}

/** 沿 JSON 的嵌套对象/数组下探找凭据对：平台「复制配置」常吐嵌套结构，
 *  只看顶层会漏。找到第一对原样返回；只找到一半时与外层裸值兜底互补的
 *  场景由 parseCredentialPaste 合并处理。 */
function collectFromJson(node: unknown, channel: OnboardChannelId, depth = 0): ParsedCredentials | null {
  if (!node || typeof node !== 'object' || depth > 4) return null;
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = collectFromJson(item, channel, depth + 1);
      if (found) return found;
    }
    return null;
  }
  const here = fromJsonObject(node as Record<string, unknown>, channel);
  if (here?.primary && here?.secondary) return here;
  for (const value of Object.values(node as Record<string, unknown>)) {
    if (value && typeof value === 'object') {
      const found = collectFromJson(value, channel, depth + 1);
      if (found?.primary && found?.secondary) return found;
      if (found && !here) return found;
    }
  }
  return here;
}

/** key:value 标签扫描：不用「整行」锚定——用户粘贴的常常是整段说明文里夹
 *  两行带标签的值，同一行并排两个标签（AppID: x AppSecret: y）也常见。
 *  策略：逐行找「已知标签 + 分隔符」，值取到行尾或下一个已知标签前。
 *  值含空格的标签行（如说明文「App ID 是 xxx，请妥善保管」）只认真凭据形态片段——
 *  走 toCredentialToken 过滤非 token 字符后剩余 ≥6 字符才认。 */
function fromLabelScan(text: string, channel: OnboardChannelId): ParsedCredentials | null {
  const aliases = FIELD_ALIASES[channel];
  const out: ParsedCredentials = {};
  const allLabels = [...aliases.primary, ...aliases.secondary];
  // 按长度降序拼 alternation：长标签优先匹配（长连接secret 先于 secret）。
  const labelPattern = [...allLabels]
    .sort((a, b) => b.length - a.length)
    .map((l) => l.split(/[\s_-]+/).map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[\\s_-]*'))
    .join('|');
  const labelRe = new RegExp(`(${labelPattern})\\s*[:：=]\\s*`, 'gi');
  for (const line of text.split(/\r?\n/)) {
    const matches = [...line.matchAll(labelRe)];
    for (let i = 0; i < matches.length; i++) {
      const m = matches[i]!;
      const rawValue = line.slice(m.index + m[0].length, matches[i + 1]?.index ?? line.length);
      const value = firstToken(rawValue);
      if (!value) continue;
      if (out.primary === undefined && isAlias(m[1]!, aliases.primary)) out.primary = value;
      else if (out.secondary === undefined && isAlias(m[1]!, aliases.secondary)) out.secondary = value;
    }
  }
  return out.primary || out.secondary ? out : null;
}

/** 说明文里高频出现的「假值」词：标签后跟这类词是句子不是凭据。 */
const PROSE_WORDS = new Set(['is', 'the', 'a', 'an', 'shown', 'below', 'above', 'unknown', 'none', 'null', 'undefined', 'see', 'note', 'your', 'yours']);

function firstToken(raw: string): string | undefined {
  const head = cleanValue(raw.trim().split(/\s+/)[0] ?? '');
  // 「xxx，请妥善保管」式粘贴：中文标点只可能是句子边界，尾巴剥掉再认。
  const token = head.replace(/[，。；：！？、（）【】《》]+$/, '').replace(/^[（【《]+/, '');
  // 标签 + 分隔符已是强信号，短值也认（旧整行解析同语义）；只挡中文词与说明词——
  // 如「AppID: 是 xxx」的「是」是 CJK 直接拒，英文说明词走停用表。真凭据几乎不会是这些词。
  if (!token) return undefined;
  if (/[\u4e00-\u9fff]/.test(token)) return undefined;
  if (PROSE_WORDS.has(token.toLowerCase())) return undefined;
  return token;
}

/** 裸值形态：用户只把两个值本身粘进来（各占一行，或一段里两个 token）。
 *  启发式：identifier 通常纯数字（QQ）或带品牌前缀（cli_xxx / ding_xxx）；
 *  secret 是随机串。两行时短/带前缀的当 identifier。
 *  容错升级：粘贴常混说明词（「AppID 是 xxx」）或第三串噪音，旧实现「恰好
 *  两个 token 才认」会整段拒签；改为先洗掉中文说明，再在候选里挑
 *  id 形状者 + 最长者（secret 通常最长）。形状都看不出时按粘贴顺序。 */
function fromBareValues(text: string, channel: OnboardChannelId): ParsedCredentials | null {
  void channel;
  const proseStripped = text
    .replace(/[\u4e00-\u9fff]+/g, ' ')
    .replace(/[^A-Za-z0-9_\-./:@+=]/g, ' ');
  const tokens = proseStripped
    .split(/\s+/)
    .map((t) => cleanValue(t).replace(/[.,;]+$/, ''))
    .filter((t) => t.length >= 6 && !t.includes(':') && !t.includes('='));
  if (tokens.length < 2) return null;
  const looksLikeId = (t: string): boolean => /^\d{6,}$/.test(t) || /^[a-z]+_[\w-]+$/i.test(t);
  if (tokens.length > 2) {
    const idLike = tokens.find((t) => looksLikeId(t));
    const longest = [...tokens].sort((a, b) => b.length - a.length)[0]!;
    if (idLike && idLike !== longest) return { primary: idLike, secondary: longest };
    const [a, b] = tokens as [string, string];
    return looksLikeId(a) && !looksLikeId(b) ? { primary: a, secondary: b } : { primary: a, secondary: b };
  }
  const [first, second] = tokens as [string, string];
  if (looksLikeId(first) && !looksLikeId(second)) return { primary: first, secondary: second };
  if (looksLikeId(second) && !looksLikeId(first)) return { primary: second, secondary: first };
  // 两行都看不出形状时按粘贴顺序（平台页面 identifier 恒在 secret 之前）。
  return { primary: first, secondary: second };
}

/** Telegram bot token 的形状：<bot_id>:<35 位随机串>。裸 token 里的冒号会让
 *  通用 key:value 行解析把它劈成两半，所以 telegram 走专用形状扫描。 */
const TELEGRAM_TOKEN_RE = /\b(\d{5,}:[A-Za-z0-9_-]{30,})\b/;

/** 从整段粘贴文本解析凭据。返回的字段可以只有一半（另一半缺失时调用方
 *  单独提示，不用整体失败）。完全无法识别返回 null。
 *  管线：预处理归一 → Telegram 形状 → JSON（含围栏、嵌套、对 JSON 里混说明
 *  的宽松抽取）→ 标签扫描 → 裸值兜底。前两步只命中一半时与后续步骤互补，
 *  不因「只认出一半」提前返回丢另一半。 */
export function parseCredentialPaste(text: string, channel: OnboardChannelId): ParsedCredentials | null {
  const normalized = normalizePaste(text);
  const trimmed = normalized.trim();
  if (!trimmed) return null;
  // Telegram：token 形状扫描优先——整段 BotFather 说明文、JSON、key:value、
  // 裸 token 四种形态一枚正则全覆盖，且不会被行解析把冒号劈开。
  if (channel === 'telegram') {
    const m = trimmed.match(TELEGRAM_TOKEN_RE);
    if (m) return { primary: m[1] };
  }
  const merged: ParsedCredentials = {};
  const merge = (part: ParsedCredentials | null): void => {
    if (!part) return;
    if (merged.primary === undefined && part.primary) merged.primary = part.primary;
    if (merged.secondary === undefined && part.secondary) merged.secondary = part.secondary;
  };
  // JSON 形态（含 ```json 围栏内的）：先剥围栏再试解析；失败时对围栏内文本
  // 做宽松 key 抽取（单引号 JSON / 尾随逗号粘贴坏 JSON 时走标签扫描也能认）。
  const fence = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/);
  const jsonCandidate = fence?.[1]?.trim() ?? trimmed;
  try {
    const obj = JSON.parse(jsonCandidate) as unknown;
    merge(collectFromJson(obj, channel));
  } catch { /* 非标准 JSON，继续标签扫描 */ }
  if (merged.primary && merged.secondary) return merged;
  merge(fromLabelScan(trimmed, channel));
  if (merged.primary && merged.secondary) return merged;
  // 只认出一半时用裸值兜底另一半：但不要让裸值的「顺序猜测」覆盖已认出的标签值。
  const bare = fromBareValues(trimmed, channel);
  if (bare) {
    if (merged.primary === undefined && bare.primary) merged.primary = bare.primary;
    if (merged.secondary === undefined && bare.secondary) merged.secondary = bare.secondary;
  }
  return merged.primary || merged.secondary ? merged : null;
}

// ── 平台探活 ─────────────────────────────────────────────────────────────

export type VerifyOutcome =
  | { ok: true }
  | { ok: false; kind: 'rejected'; detail: string }
  | { ok: false; kind: 'network'; detail: string };

const VERIFY_TIMEOUT_MS = 15_000;

interface VerifySpec {
  url: (primary: string, secondary: string) => string;
  method: 'GET' | 'POST';
  /** POST 请求体；GET 端点（telegram）缺省。 */
  body?: (primary: string, secondary: string) => unknown;
  /** 200 响应里判断「凭据有效」；返回 false 时给 detailExtractor 出平台原话。 */
  okCheck: (data: Record<string, unknown>) => boolean;
  detail: (data: Record<string, unknown>) => string;
}

/** 端点与请求体与正式适配器同源：QQ 逐字对齐 wsTransport 的 QQTokenKeeper
 *  （QQ 惯用 HTTP 200 包错误，真实原因只在 body 的 code/message 里）；飞书
 *  internal token 端点 code=0 即有效；钉钉 oauth2 端点给 accessToken 即有效；
 *  telegram getMe 端点 ok=true 即有效（token 即鉴权，无第二段凭据）。 */
const VERIFY_SPECS: Partial<Record<OnboardChannelId, VerifySpec>> = {
  feishu: {
    url: () => 'https://open.feishu.cn/open-apis/auth/v3/app_access_token/internal',
    method: 'POST',
    body: (primary, secondary) => ({ app_id: primary, app_secret: secondary }),
    okCheck: (d) => d.code === 0 && typeof d.app_access_token === 'string' && d.app_access_token !== '',
    detail: (d) => `code=${String(d.code)} ${String(d.msg ?? '')}`.trim(),
  },
  dingtalk: {
    url: () => 'https://api.dingtalk.com/v1.0/oauth2/accessToken',
    method: 'POST',
    body: (primary, secondary) => ({ appKey: primary, appSecret: secondary }),
    okCheck: (d) => typeof d.accessToken === 'string' && d.accessToken !== '',
    detail: (d) => String(d.message ?? JSON.stringify(d).slice(0, 200)),
  },
  qq: {
    url: () => 'https://bots.qq.com/app/getAppAccessToken',
    method: 'POST',
    body: (primary, secondary) => ({ appId: primary, clientSecret: secondary }),
    okCheck: (d) => typeof d.access_token === 'string' && d.access_token !== '',
    detail: (d) => String(d.message ?? JSON.stringify(d).slice(0, 200)),
  },
  telegram: {
    url: (primary) => `https://api.telegram.org/bot${primary}/getMe`,
    method: 'GET',
    okCheck: (d) => d.ok === true,
    detail: (d) => String(d.description ?? JSON.stringify(d).slice(0, 200)),
  },
};

/** 是否有 HTTP 探活端点可验。企微长连接订阅本身即验证、没有 token 端点，
 *  开通时只能直写盘、靠网关连接结果反馈——调用方先问这个，再决定要不要探活。 */
export function channelHasHttpVerify(channel: OnboardChannelId): boolean {
  return channel !== 'wecom';
}

/** 平台凭据探活。网络失败与凭据被拒分两族——「被拒」是用户的凭据问题
 *  （回平台核对），「不通」是本机网络问题（检查代理/网络），文案据此分流。 */
export async function verifyChannelCredentials(
  channel: OnboardChannelId,
  primary: string,
  secondary: string,
  fetchImpl: typeof fetch = fetch,
): Promise<VerifyOutcome> {
  const spec = VERIFY_SPECS[channel];
  // 无 HTTP 探活端点的通道（企微）调用方应先用 channelHasHttpVerify 跳过；
  // 真被调到也别炸——按被拒报空详情，文案由调用方接管。
  if (!spec) return { ok: false, kind: 'rejected', detail: '' };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), VERIFY_TIMEOUT_MS);
  try {
    const res = await fetchImpl(spec.url(primary, secondary), {
      method: spec.method,
      ...(spec.body
        ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(spec.body(primary, secondary)) }
        : {}),
      signal: controller.signal,
    });
    const text = await res.text();
    let data: Record<string, unknown> = {};
    try {
      data = JSON.parse(text) as Record<string, unknown>;
    } catch { /* 非 JSON 响应走下面的判负并带片段 */ }
    if (spec.okCheck(data)) return { ok: true };
    // HTTP 都没给 2xx 的（罕见，平台通常 200 包错误）也按被拒算，带状态码。
    const head = text.slice(0, 200);
    return { ok: false, kind: 'rejected', detail: res.status >= 300 ? `HTTP ${res.status} ${head}` : spec.detail(data) || head };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return { ok: false, kind: 'network', detail };
  } finally {
    clearTimeout(timer);
  }
}
