// 分支事实账本（2026-12 B3.1）：把编排器 branchView() 的在飞支摆到模型眼前。
//
// 为什么需要它：stop_branch 的 call_id 此前只出现在「插话裁决器」的上下文里——
// 模型自己派出去的支，它却看不到 call_id，想停支只能靠用户插话转述。这里把
// 宿主本来就有的地面真相（callId/角色/状态/原因/任务片段）作为事实注入 user
// turn 的 envFacts 区：措辞是 roster 不是 order（沿用 adaptiveControl 判例），
// 只说「现在有什么」，不回答「该不该停/该不该派」——那是模型的决定。
//
// 不常驻：无在飞支时返回空串，调用方零注入。callId 必须原样在册，模型要能
// 照抄进 stop_branch，宿主才能精确点名（不做任何文本匹配）。

export interface BranchLedgerEntry {
  callId: string;
  agentName: string;
  state: string;
  /** 角色描述（与 agentName 一并构成点名线索）。 */
  role?: string;
  /** 状态原因（暂停/中止时由分支状态机给出）。 */
  cause?: string;
  /** 任务书片段——名字是代号，主题才是模型/用户真正记得住的东西。 */
  inputSnippet?: string;
  /** 已运行时长（毫秒）。宿主取快照时算好——纯函数不读时钟。 */
  elapsedMs?: number;
  /** 这支累计消耗的 token（TokenDelta 计数，与活动卡同源）。 */
  tokensUsed?: number;
}

/** 时长的人读形态：2m14s / 45s / 1h03m。账本只给量级，不给毫秒噪音。 */
function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  if (total < 60) return `${total}s`;
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  if (minutes < 60) return seconds ? `${minutes}m${seconds}s` : `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours}h${String(rest).padStart(2, '0')}m` : `${hours}h`;
}

/** token 的人读形态：18k / 9.4k / 1.2M。 */
function formatTokens(tokens: number): string {
  const n = Math.max(0, Math.floor(tokens));
  if (n < 1_000) return String(n);
  if (n < 10_000) return `${(n / 1_000).toFixed(1)}k`;
  if (n < 1_000_000) return `${Math.round(n / 1_000)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

/** 行数上限：账本是现状快照，不是审计流水；并发上限 6，留一倍余量。 */
const MAX_ENTRIES = 12;
/** 任务片段按字符截断：片段是点名线索，不是任务书全文。 */
const SNIPPET_MAX = 60;

function oneLine(value: string, max: number): string {
  return value.replace(/\s+/g, ' ').trim().slice(0, max);
}

/**
 * 把在飞支渲染成一段事实块；无支时返回空串（调用方据此零注入）。
 * 纯函数：不读时钟、不排序、不改入参——账本顺序就是编排器的在飞顺序。
 */
export function renderBranchLedger(entries: readonly BranchLedgerEntry[]): string {
  const live = entries.filter((entry) => entry.callId.trim() && entry.state.trim());
  if (live.length === 0) return '';
  const lines: string[] = [];
  for (const entry of live.slice(0, MAX_ENTRIES)) {
    const fields = [
      `call_id=${entry.callId}`,
      `role=${entry.role?.trim() || entry.agentName}`,
      `state=${entry.state}`,
    ];
    if (typeof entry.elapsedMs === 'number' && Number.isFinite(entry.elapsedMs)) fields.push(`elapsed=${formatElapsed(entry.elapsedMs)}`);
    if (typeof entry.tokensUsed === 'number' && Number.isFinite(entry.tokensUsed)) fields.push(`tokens=${formatTokens(entry.tokensUsed)}`);
    if (entry.cause?.trim()) fields.push(`cause=${oneLine(entry.cause, 40)}`);
    if (entry.inputSnippet?.trim()) fields.push(`task=${oneLine(entry.inputSnippet, SNIPPET_MAX)}`);
    lines.push(`- ${fields.join(' ')}`);
  }
  if (live.length > MAX_ENTRIES) lines.push(`- (${live.length - MAX_ENTRIES} more not listed)`);
  return [
    '<live_branches>',
    'Delegated branches in flight right now (a roster, not an order):',
    ...lines,
    'Use a call_id exactly as written when a branch is the subject of a tool call; this list says what exists, not what to do with it.',
    '</live_branches>',
  ].join('\n');
}
