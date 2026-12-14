// src/ui/evolutionDashboard.ts
// E4.2 —— 进化仪表盘的渲染层。全部是"输入数据、输出 HTML 字符串"的纯函数：
// 没有 DOM 访问、没有存储读取、没有时钟（now 由调用方传入），所以设置页只
// 负责把数据喂进来 + 挂事件委托，图表口径可以在 bun 里直接断言。
// 为什么自己画 SVG 而不是用 echarts（src/ui/echartsChart.ts）：设置页是懒加载
// 的轻量 chunk，为三张小趋势图把 ~400KB 的 echarts 拖进来不划算；这里的图形
// 只有折线/柱状 + 两条坐标轴，60 行纯函数就够了，而且能逐坐标断言。
// 铁律：所有进入 innerHTML 的字符串（记忆内容、工具名、错误类）都过
// escapeHtml —— 记忆库是用户可编辑的本地数据，工具名来自第三方 MCP 服务器。

import { escapeHtml } from '../shared/html';
import { t } from '../shared/i18n';
import { TRIAL_MIN_DELEGATIONS, TRIAL_PROMOTE_LABEL as PROMOTE_LABEL } from '../shared/roleTrial';
import { formatBytes, relativeTime } from '../shared/format';
import { healthScore, lifecycleOf, type EvolutionConfig, type MemoryLifecycle } from '../adapter/memory/evolution';
import type { DriftAlert } from '../adapter/memory/ratchet';
import { SKILL_CONTRIBUTION_PREFIX, type EntryContributionSlice } from '../shared/contributionStats';
import type { ShapeEffect } from '../shared/runShape';
import type { BaselineTrend, BaselineTrendPoint } from '../shared/baselineHistory';
import { REGRESSION_ALERT_COVERAGE, type CapabilityRegression } from '../shared/capabilityRegression';
import { isDraftEntry } from '../adapter/memory/correctionDrafts';
import type { MemoryEntry } from '../adapter/memory/IMemoryStore';
import type { DashboardTotals, ErrorCluster, EvolutionDashboard, TrendBucket } from '../shared/evolutionDashboard';
import { MIN_RUNS_FOR_VERDICT, type EvolutionNarrative } from '../shared/evolutionNarrative';
import { SUBAGENT_ADVICE_WINDOW_DAYS, type SubagentAdvice } from '../shared/subagentAdvisory';
import { postApplyStats } from '../shared/adviceApplication';
import type { AdviceAppliedObservation, PromptObservation } from '../shared/promptObservability';
import type { RoleEffectSlice, RunEffectSlice, StrategyDimension, StrategyEffectSummary } from '../shared/strategyEffect';
import { MIRRORED_READ_CONCURRENCY, summarizeParallelism } from '../shared/parallelismSummary';
import { toolDisplayName } from './toolRow';
import type { RevertedOverlayEntry } from './overlayRevertHost';
import { formatCostUsd } from '../shared/usage';
import { BASELINE_SUITE_VERSION, isBaselineCostPriced, orderBaselineRows, type BaselineSnapshot } from '../shared/baseline';
import { baselineCacheHitRate, isBaselineStale } from '../shared/baselineSnapshot';
import { summarizeTeamCosts, summarizeTeamRoster, type TeamRosterOptions } from '../shared/teamObservability';
import { type RoleTrialBadge } from '../shared/roleTrial';

/** Kept in sync with `roleTrial.trialBadge`'s `promote` branch. The renderer
 *  compares labels rather than re-deriving the verdict, because the verdict is
 *  computed once upstream and re-deciding it here would let the badge and the
 *  verdict drift. */
const TRIAL_PROMOTE_LABEL = PROMOTE_LABEL;
import { QUARANTINE_CONSECUTIVE_FAILURES, type ToolQuarantineState } from '../harness/toolQuarantine';

// ── 数字格式化 ──

/** 百分比（一位小数；整数不带小数点）；null = 没有样本，显示破折号。 */
export function formatPercent(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return `${Number.isInteger(value) ? value : value.toFixed(1)}%`;
}

export function formatCount(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return String(value);
}

export function formatSteps(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return '—';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const minutes = Math.floor(ms / 60_000);
  return `${minutes}m ${Math.round((ms - minutes * 60_000) / 1000)}s`;
}

// 相对时间已收拢到 shared/format.ts（原先三处各抄一份）——这里保持原导出面，
// 既有引用与测试不用动。
export { relativeTime };

// ── 趋势图（纯 SVG）──

export type TrendMetric = 'completionRate' | 'avgSteps' | 'interventions' | 'toolFailures';

/** 图表纵轴上限：完成率固定 100%，其余按窗口内最大值取整（空窗口用 1 兜底）。 */
function axisMax(metric: TrendMetric, values: readonly number[]): number {
  if (metric === 'completionRate') return 100;
  const max = values.reduce((acc, v) => (v > acc ? v : acc), 0);
  if (max <= 0) return 1;
  if (max <= 5) return 5;
  if (max <= 10) return 10;
  return Math.ceil(max / 10) * 10;
}

/** 取某个桶的指标值。计数类指标在"那天根本没跑过"时按缺样本处理（null）而不是 0
 *  —— 聚合器里计数是真 0（确实没发生），但图上给没跑过的日子画一排零高柱子
 *  读起来像"跑了但一次都没干预"，是两回事。 */
function metricValue(bucket: TrendBucket, metric: TrendMetric): number | null {
  if (metric !== 'completionRate' && bucket.runs === 0) return null;
  return bucket[metric] as number | null;
}

function formatMetric(value: number, metric: TrendMetric): string {
  return metric === 'completionRate' ? formatPercent(value) : formatSteps(value);
}

export interface TrendChartOptions {
  metric: TrendMetric;
  kind?: 'line' | 'bar';
  /** viewBox 高度（宽度固定 360，交给 CSS 拉伸）。 */
  height?: number;
}

/**
 * 一张趋势图的 SVG。没有可画的数据时返回空字符串（调用方显示"暂无数据"），
 * 缺样本的桶（null）在折线里是断点、在柱状图里是空位 —— 不假装成 0。
 */
export function buildTrendSvg(buckets: readonly TrendBucket[], options: TrendChartOptions): string {
  const values = buckets.map((bucket) => metricValue(bucket, options.metric));
  const defined = values.filter((value): value is number => value !== null);
  if (defined.length === 0) return '';

  const width = 360;
  const height = options.height ?? 120;
  const padLeft = 40;
  const padRight = 12;
  const padTop = 12;
  const padBottom = 22;
  const plotWidth = width - padLeft - padRight;
  const plotHeight = height - padTop - padBottom;
  const max = axisMax(options.metric, defined);
  const count = values.length;
  const slot = plotWidth / Math.max(1, count);
  const xAt = (index: number): number => (count <= 1
    ? padLeft + plotWidth / 2
    : padLeft + (index * plotWidth) / (count - 1));
  const yAt = (value: number): number => padTop + plotHeight - (Math.max(0, Math.min(max, value)) / max) * plotHeight;

  const parts: string[] = [];
  // 基线 + 顶线 + 纵轴刻度
  parts.push(`<line x1="${padLeft}" y1="${padTop + plotHeight}" x2="${width - padRight}" y2="${padTop + plotHeight}" class="evo-chart-axis"/>`);
  parts.push(`<line x1="${padLeft}" y1="${padTop}" x2="${width - padRight}" y2="${padTop}" class="evo-chart-grid"/>`);
  parts.push(`<text x="${padLeft - 6}" y="${padTop + 4}" class="evo-chart-label evo-chart-label-y" text-anchor="end">${escapeHtml(String(max))}</text>`);
  parts.push(`<text x="${padLeft - 6}" y="${padTop + plotHeight}" class="evo-chart-label evo-chart-label-y" text-anchor="end">0</text>`);

  if (options.kind === 'bar') {
    const barWidth = Math.max(2, slot * 0.5);
    values.forEach((value, index) => {
      if (value === null) return;
      const top = yAt(value);
      const barHeight = padTop + plotHeight - top;
      const x = padLeft + slot * index + (slot - barWidth) / 2;
      parts.push(
        `<rect x="${x.toFixed(1)}" y="${top.toFixed(1)}" width="${barWidth.toFixed(1)}" height="${Math.max(0.6, barHeight).toFixed(1)}" rx="2" class="evo-chart-bar"><title>${escapeHtml(`${buckets[index].date} · ${formatMetric(value, options.metric)}`)}</title></rect>`,
      );
    });
  } else {
    // 折线按连续段画：null 断开的点不连线，避免把"没跑过"连成一条假趋势。
    let segment: string[] = [];
    const flush = () => {
      if (segment.length > 1) parts.push(`<polyline class="evo-chart-line" points="${segment.join(' ')}"/>`);
      segment = [];
    };
    values.forEach((value, index) => {
      if (value === null) {
        flush();
        return;
      }
      const x = xAt(index);
      const y = yAt(value);
      segment.push(`${x.toFixed(1)},${y.toFixed(1)}`);
      parts.push(`<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="2.5" class="evo-chart-dot"><title>${escapeHtml(`${buckets[index].date} · ${formatMetric(value, options.metric)}`)}</title></circle>`);
    });
    flush();
  }

  // x 轴只标首尾两天 —— 7/30 个日期标签挤在一起反而读不出来。
  const first = buckets[0];
  const last = buckets[count - 1];
  if (first) {
    parts.push(`<text x="${padLeft}" y="${height - 6}" class="evo-chart-label" text-anchor="start">${escapeHtml(first.date.slice(5))}</text>`);
  }
  if (last && count > 1) {
    parts.push(`<text x="${width - padRight}" y="${height - 6}" class="evo-chart-label" text-anchor="end">${escapeHtml(last.date.slice(5))}</text>`);
  }

  return `<svg class="evo-chart-svg" viewBox="0 0 ${width} ${height}" preserveAspectRatio="none" role="img" aria-label="${escapeHtml(t('evolution.chart.aria', '趋势图'))}">${parts.join('')}</svg>`;
}

interface TrendCardSpec {
  metric: TrendMetric;
  kind: 'line' | 'bar';
  titleKey: string;
  titleDefault: string;
}

const TREND_CARDS: readonly TrendCardSpec[] = [
  { metric: 'completionRate', kind: 'line', titleKey: 'evolution.chart.completion', titleDefault: '完成率' },
  { metric: 'avgSteps', kind: 'line', titleKey: 'evolution.chart.steps', titleDefault: '平均步数' },
  { metric: 'interventions', kind: 'bar', titleKey: 'evolution.chart.interventions', titleDefault: '干预次数' },
];

/** 三张趋势卡片（完成率 / 步数 / 干预）。 */
export function renderTrendCards(dashboard: EvolutionDashboard): string {
  return TREND_CARDS.map((spec) => {
    const latest = [...dashboard.buckets].reverse().find((bucket) => metricValue(bucket, spec.metric) !== null);
    const latestValue = latest ? metricValue(latest, spec.metric) : null;
    const svg = buildTrendSvg(dashboard.buckets, { metric: spec.metric, kind: spec.kind });
    const body = svg || `<div class="evo-chart-empty">${escapeHtml(t('evolution.chart.empty', '这段时间还没有记录'))}</div>`;
    return `<div class="evo-chart-card">
      <div class="evo-chart-head">
        <span class="evo-chart-title">${escapeHtml(t(spec.titleKey, spec.titleDefault))}</span>
        <b class="evo-chart-latest">${escapeHtml(latestValue === null ? '—' : formatMetric(latestValue, spec.metric))}</b>
      </div>
      ${body}
    </div>`;
  }).join('');
}

// ── 汇总数字 ──

interface TileSpec {
  labelKey: string;
  labelDefault: string;
  value: string;
  hintKey?: string;
  hintDefault?: string;
}

const TILE = (spec: TileSpec): string => `<div class="evo-tile"${spec.hintKey ? ` title="${escapeHtml(t(spec.hintKey, spec.hintDefault ?? ''))}"` : ''}>
  <span class="evo-tile-value">${escapeHtml(spec.value)}</span>
  <span class="evo-tile-label">${escapeHtml(t(spec.labelKey, spec.labelDefault))}</span>
</div>`;

/** 顶部数字块：窗口内的总量口径。 */
export function renderTotals(dashboard: EvolutionDashboard): string {
  const totals: DashboardTotals = dashboard.totals;
  return [
    TILE({ labelKey: 'evolution.tile.runs', labelDefault: '运行次数', value: formatCount(totals.runs), hintKey: 'evolution.tile.runs.hint', hintDefault: '窗口内完成的 agent run 数' }),
    TILE({ labelKey: 'evolution.tile.completion', labelDefault: '完成率', value: formatPercent(totals.completionRate), hintKey: 'evolution.tile.completion.hint', hintDefault: '跑完并给出结果的 run 占比' }),
    TILE({ labelKey: 'evolution.tile.steps', labelDefault: '平均步数', value: formatSteps(totals.avgSteps), hintKey: 'evolution.tile.steps.hint', hintDefault: '每个 run 的工具调用数' }),
    TILE({ labelKey: 'evolution.tile.interventions', labelDefault: '干预', value: formatCount(totals.interventions), hintKey: 'evolution.tile.interventions.hint', hintDefault: '被中断或验证未通过的 run 数' }),
    TILE({ labelKey: 'evolution.tile.toolFailures', labelDefault: '工具失败', value: formatCount(totals.toolFailures), hintKey: 'evolution.tile.toolFailures.hint', hintDefault: '失败的工具调用次数（去重前）' }),
    TILE({ labelKey: 'evolution.tile.duration', labelDefault: '平均耗时', value: formatDuration(totals.avgDurationMs), hintKey: 'evolution.tile.duration.hint', hintDefault: '只统计记了时长的 run' }),
    TILE({ labelKey: 'evolution.tile.cache', labelDefault: '缓存命中', value: formatPercent(totals.cacheHitRate), hintKey: 'evolution.tile.cache.hint', hintDefault: 'provider 上下文缓存命中率；没报的 provider 显示 —' }),
  ].join('');
}

// ── 人话摘要（顶部）──

/**
 * 仪表盘最上面那张「变了什么」卡。放在数字块**之前**且不折叠：用户反馈的正是
 * 「一堆数值、人类看不懂」，把结论收进折叠区等于没做。句子由
 * shared/evolutionNarrative 生成（纯函数，可断言），这里只负责套壳与转义。
 */
export function renderNarrative(narrative: EvolutionNarrative): string {
  const bullets = narrative.bullets.map((line) => `<li>${escapeHtml(line)}</li>`).join('');
  // data-tone 只决定徽标颜色（好/坏/持平/样本不足）；判断在 shared 层已经定死，
  // 这里不重新解释数字。
  return `<section class="evo-narrative" data-tone="${narrative.tone}">
    <div class="evo-narrative-head">
      <span class="evo-narrative-headline">${escapeHtml(narrative.headline)}</span>
      <span class="evo-narrative-verdict">${escapeHtml(narrative.verdict)}</span>
    </div>
    <ul class="evo-narrative-list">${bullets}</ul>
  </section>`;
}

// ── 错误簇 ──

/** 错误类的中文标签（promptObservability.errorKind 的六个取值）。 */
export function errorKindLabel(kind: string): string {
  return t(`evolution.kind.${kind}`, kind);
}

/** 工具 × 错误类 聚簇列表（窗口内，按次数降序）。 */
export function renderErrorClusters(clusters: readonly ErrorCluster[], now: number): string {
  if (clusters.length === 0) {
    return `<div class="evo-empty">${escapeHtml(t('evolution.errors.empty', '这段时间没有失败的工具调用'))}</div>`;
  }
  const rows = clusters.map((cluster) => `<div class="evo-cluster-row">
    <span class="evo-cluster-tool">${escapeHtml(cluster.tool)}</span>
    <span class="memory-badge memory-type-error_pattern">${escapeHtml(errorKindLabel(cluster.kind))}</span>
    <span class="evo-cluster-count">${escapeHtml(t('evolution.errors.count', '{n} 次').replace('{n}', String(cluster.count)))}</span>
    <span class="evo-cluster-meta">${escapeHtml(t('evolution.errors.sessions', '{n} 个会话').replace('{n}', String(cluster.sessions)))}</span>
    <span class="evo-cluster-meta">${escapeHtml(relativeTime(cluster.lastSeen, now))}</span>
  </div>`).join('');
  return `<div class="evo-cluster-list">${rows}</div>`;
}

// ── 策略 / 角色切片（E4.1）──

function sliceCompletion(slice: RunEffectSlice): number | null {
  return slice.runs > 0 ? Math.round((slice.completed / slice.runs) * 1000) / 10 : null;
}

function sliceAvgSteps(slice: RunEffectSlice): number | null {
  return slice.runs > 0 ? Math.round((slice.toolCalls / slice.runs) * 10) / 10 : null;
}

function renderSliceTable(rows: Array<[string, RunEffectSlice]>): string {
  if (rows.length === 0) return '';
  const body = rows.map(([level, slice]) => `<tr>
    <td class="evo-table-key">${escapeHtml(t(`evolution.level.${level}`, level))}</td>
    <td>${escapeHtml(formatCount(slice.runs))}</td>
    <td>${escapeHtml(formatPercent(sliceCompletion(slice)))}</td>
    <td>${escapeHtml(formatSteps(sliceAvgSteps(slice)))}</td>
    <td>${escapeHtml(formatCount(slice.toolFailures))}</td>
  </tr>`).join('');
  return `<div class="evo-table-wrap">
    <table class="evo-table">
      <thead><tr>
        <th>${escapeHtml(t('evolution.table.level', '档位'))}</th>
        <th>${escapeHtml(t('evolution.table.runs', 'run'))}</th>
        <th>${escapeHtml(t('evolution.table.completion', '完成率'))}</th>
        <th>${escapeHtml(t('evolution.table.steps', '步数'))}</th>
        <th>${escapeHtml(t('evolution.table.failures', '失败'))}</th>
      </tr></thead>
      <tbody>${body}</tbody>
    </table>
  </div>`;
}

function renderRoleTable(byRole: Record<string, RoleEffectSlice>, overlays?: ReadonlySet<string>): string {
  const rows = Object.entries(byRole).sort((a, b) => b[1].delegations - a[1].delegations);
  if (rows.length === 0) return '';
  const body = rows.map(([role, slice]) => `<tr>
    <td class="evo-table-key">${escapeHtml(toolDisplayName(role))}</td>
    <td>${escapeHtml(formatCount(slice.delegations))}</td>
    <td>${escapeHtml(formatPercent(slice.delegations > 0 ? Math.round((slice.successes / slice.delegations) * 1000) / 10 : null))}</td>
    <td>${escapeHtml(formatDuration(slice.avgDurationMs ?? null))}</td>
    <td>${overlays?.has(role) ? `<span class="evo-badge-overlay">${escapeHtml(t('evolution.overlay.badge', 'overlay'))}</span>` : ''}</td>
  </tr>`).join('');
  return `<div class="evo-table-wrap">
    <div class="evo-table-title">${escapeHtml(t('evolution.roles.title', '子 Agent 角色'))}</div>
    <table class="evo-table">
      <thead><tr>
        <th>${escapeHtml(t('evolution.table.role', '角色'))}</th>
        <th>${escapeHtml(t('evolution.table.delegations', '派发'))}</th>
        <th>${escapeHtml(t('evolution.table.success', '成功率'))}</th>
        <th>${escapeHtml(t('evolution.table.avgDuration', '平均耗时'))}</th>
        <th>${escapeHtml(t('evolution.table.overlay', 'prompt overlay'))}</th>
      </tr></thead>
      <tbody>${body}</tbody>
    </table>
  </div>`;
}

/** E4.1 记了五个策略维度 —— 五个都上表会堆成一面墙，所以一次只展示一个，
 *  维度由 tab 切换（与周/月同一套胶囊视觉）。顺序：验证 / 委派最可操作在前，
 *  探索 / 恢复 / 复杂度在后。tab 用短维度名（不是"XX 档位"长标题），才排得下。 */
export const STRATEGY_SLICE_TABS: ReadonlyArray<{ dimension: StrategyDimension; labelKey: string; labelDefault: string }> = [
  { dimension: 'verification', labelKey: 'evolution.dimension.verification', labelDefault: '验证' },
  { dimension: 'delegation', labelKey: 'evolution.dimension.delegation', labelDefault: '委派' },
  { dimension: 'exploration', labelKey: 'evolution.dimension.exploration', labelDefault: '探索' },
  { dimension: 'recovery', labelKey: 'evolution.dimension.recovery', labelDefault: '恢复' },
  { dimension: 'complexity', labelKey: 'evolution.dimension.complexity', labelDefault: '复杂度' },
];

/** 打开面板时先看的维度 —— 验证档位是最能直接指导调参的那个。 */
export const DEFAULT_STRATEGY_DIMENSION: StrategyDimension = 'verification';

function dimensionHasRuns(strategy: StrategyEffectSummary, dimension: StrategyDimension): boolean {
  return Object.keys(strategy.byDimension[dimension]).length > 0;
}

/**
 * 策略维度的切换器。窗口里没有任何带策略的记录时不渲染控件 —— 空窗口下一排
 * 点不出东西的胶囊只是噪音，让 renderStrategySection 的空态去解释。
 */
export function renderStrategyTabs(strategy: StrategyEffectSummary, active: StrategyDimension): string {
  if (!STRATEGY_SLICE_TABS.some((spec) => dimensionHasRuns(strategy, spec.dimension))) return '';
  const buttons = STRATEGY_SLICE_TABS.map((spec) => {
    const on = spec.dimension === active;
    return `<button type="button" class="evo-range-btn${on ? ' active' : ''}" data-strategy-dim="${spec.dimension}" aria-pressed="${on}">${escapeHtml(t(spec.labelKey, spec.labelDefault))}</button>`;
  }).join('');
  return `<div class="evo-range evo-dim-tabs" role="group" aria-label="${escapeHtml(t('evolution.strategy.title', '策略效果'))}">${buttons}</div>`;
}

/** 当前选中的维度表 + 角色表（角色是另一个视角，不参与维度切换）。表本身不带
 *  标题 —— 紧贴上方的 tab 就是它的标题。所选维度没记录时给一句该维度的空态，
 *  而不是一个空表格；连角色都没有（完全没跑过）时才是"还在攒"。 */
export function renderStrategySection(
  strategy: StrategyEffectSummary,
  dimension: StrategyDimension = DEFAULT_STRATEGY_DIMENSION,
  overlays?: ReadonlySet<string>,
): string {
  const hasStrategyRuns = STRATEGY_SLICE_TABS.some((spec) => dimensionHasRuns(strategy, spec.dimension));
  let table: string;
  if (!hasStrategyRuns) {
    table = `<div class="evo-empty">${escapeHtml(t('evolution.strategy.empty', '还没有带策略标记的运行记录 —— 攒够几次再看结论'))}</div>`;
  } else {
    const spec = STRATEGY_SLICE_TABS.find((item) => item.dimension === dimension) ?? STRATEGY_SLICE_TABS[0];
    const rows = Object.entries(strategy.byDimension[spec.dimension]).sort((a, b) => b[1].runs - a[1].runs);
    table = rows.length > 0
      ? renderSliceTable(rows)
      : `<div class="evo-empty">${escapeHtml(t('evolution.dimension.empty', '这个维度还没有带策略标记的记录'))}</div>`;
  }
  return `<div class="evo-tables">${[table, renderRoleTable(strategy.byRole, overlays)].filter(Boolean).join('')}</div>`;
}

// ── 并行机会（B5）──

/**
 * B5 ——「派了几支、实际同时跑了几支」。
 *
 * 只读同一份观测切片（T1 的 delegations），不改任何行为：判据硬化与并发上限都要等
 * 这里先出数。空态刻意分两种——「窗口内还没跑过带委派的运行」与「跑过、但每轮都只有
 * 一支」，因为后者才是「还没出现并行机会」，前者只是没数据。
 */
export function renderParallelismSection(
  records: readonly PromptObservation[],
  options: { now: number; cap?: number },
): string {
  const cap = options.cap ?? MIRRORED_READ_CONCURRENCY;
  const summary = summarizeParallelism(records, { now: options.now, cap });
  const title = escapeHtml(t('evolution.parallelism.title', '并行机会'));
  if (summary.runs === 0) {
    return `<div class="evo-table-wrap"><div class="evo-table-title">${title}</div>
      <div class="evo-stat-note">${escapeHtml(t('evolution.parallelism.empty', '窗口内还没有带委派记录的运行——跑一次会扇出的任务后，这里会显示「派了几支、实际同时跑了几支」。'))}</div></div>`;
  }
  if (summary.multiDelegationRuns === 0) {
    return `<div class="evo-table-wrap"><div class="evo-table-title">${title}</div>
      <div class="evo-stat-note">${escapeHtml(
        t('evolution.parallelism.singleOnly', '窗口内 {n} 轮带委派，但每轮都只有一支——还没有出现并行机会。').replace('{n}', formatCount(summary.runs)),
      )}</div></div>`;
  }
  const head = `<div class="evo-stat-note">${escapeHtml(
    t('evolution.parallelism.head', '扇出 ≥2 支的运行 {multi} 轮：其中 {seq} 轮全程串行（本可并行却没并行），{ex} 轮扇出超过并发上限 {cap}（多出来的只能排队）；窗口内观察到最大同时委派 {max} 支。')
      .replace('{multi}', formatCount(summary.multiDelegationRuns))
      .replace('{seq}', formatCount(summary.sequentialRuns))
      .replace('{ex}', formatCount(summary.exceedingRuns))
      .replace('{cap}', String(cap))
      .replace('{max}', String(summary.maxConcurrencySeen)),
  )}</div>`;
  const body = summary.rows.slice(0, 20).map((row) => {
    const shape = row.sequential
      ? t('evolution.parallelism.shape.sequential', '串行扇出')
      : row.exceedsCap
        ? t('evolution.parallelism.shape.exceeds', '扇出超限')
        : t('evolution.parallelism.shape.parallel', '并行');
    return `<tr>
    <td class="evo-table-key">${escapeHtml(relativeTime(row.startedAt, options.now))}</td>
    <td>${escapeHtml(formatCount(row.delegations))}</td>
    <td>${escapeHtml(formatCount(row.maxConcurrency))}</td>
    <td>${escapeHtml(shape)}</td>
  </tr>`;
  }).join('');
  return `<div class="evo-table-wrap">
    <div class="evo-table-title">${title}</div>
    ${head}
    <table class="evo-table">
      <thead><tr>
        <th>${escapeHtml(t('evolution.parallelism.col.time', '时间'))}</th>
        <th>${escapeHtml(t('evolution.parallelism.col.delegations', '委派支数'))}</th>
        <th>${escapeHtml(t('evolution.parallelism.col.concurrent', '同时最大'))}</th>
        <th>${escapeHtml(t('evolution.parallelism.col.shape', '形状'))}</th>
      </tr></thead>
      <tbody>${body}</tbody>
    </table>
  </div>`;
}

// ── 子代理角色建议（E1.4）──

/**
 * 角色建议卡：哪个角色在反复掉链子 + 证据 + **用户能拉的那个闸**。
 * 有技能开关 → 指路设置页（E1.4 原样），13.1 起另有「一键应用」直接把闸拉上
 * （写技能开关 + 记观测，可回看）；没有开关的角色 → 追加一个"生成收窄
 * 草稿"按钮（13.2 生成半边 MVP）：按下才落盘一个可编辑的 manifest 草稿，
 * pure 依然不静默改配置。
 *
 * `appliedSkills`：本窗口内已一键应用过闸的角色集——行内按钮换成"已应用"
 * 说明，防止重复点击重复写观测。
 */
export function renderSubagentAdvice(advice: readonly SubagentAdvice[], now: number, appliedSkills?: ReadonlySet<string>): string {
  if (advice.length === 0) {
    return `<div class="evo-empty">${escapeHtml(t('evolution.advice.empty', '窗口内没有需要调整的角色 —— 要么派发次数还太少，要么各角色都稳。'))}</div>`;
  }
  const rows = advice.map((item) => {
    const reason = item.reason === 'timeout'
      ? t('evolution.advice.reason.timeout', '超时为主')
      : t('evolution.advice.reason.failure', '失败率偏高');
    const severity = t(`evolution.advice.severity.${item.severity}`, item.severity);
    const evidence = [
      t('evolution.advice.evidence', '近 {days} 天 {n} 次派发，{m} 次失败（{rate}%）')
        .replace('{days}', String(SUBAGENT_ADVICE_WINDOW_DAYS))
        .replace('{n}', String(item.delegations))
        .replace('{m}', String(item.failures))
        .replace('{rate}', formatPercent(item.failureRate)),
      item.timeoutCount > 0
        ? t('evolution.advice.evidence.timeouts', '超时 {n} 次').replace('{n}', String(item.timeoutCount))
        : '',
      item.avgDurationMs !== null
        ? t('evolution.advice.evidence.avg', '平均 {t}').replace('{t}', formatDuration(item.avgDurationMs))
        : '',
    ].filter(Boolean).join(' · ');
    const action = item.action === 'skill-gate'
      ? t('evolution.advice.action.skillGate', '想停就关掉「设置 → 技能 → {skill}」；想留就把任务范围写小一点。')
        .replace('{skill}', t(`skills.${item.skillId}`, item.skillId ?? ''))
      : t('evolution.advice.action.prompt', '这个角色没有开关：建议把任务描述写小、把这一步拆窄，或改用别的角色。');
    // 13.2 生成半边 MVP：没有开关的角色给一条"生成收窄草稿"的出路。草稿写进
    // ~/.pure/subagents/，用户改完重启生效；处理器端按角色名重新扫描拿到完整
    // 画像（所以按钮只带角色名），落盘前有确认弹窗且不覆盖已有文件。
    const draftButton = item.action === 'prompt'
      ? `<button class="evo-advice-draft-btn" data-evo-draft="${escapeHtml(item.role)}">${escapeHtml(t('evolution.advice.draft', '生成收窄版角色草稿'))}</button>`
      : '';
    // 13.2 完整版：同一张卡上的第二个入口——让模型按失败画像起草一个**新**角色。
    // 与确定性草稿并存而不是取代：后者零 provider 依赖，是前者不可用时的退路。
    const modelDraftButton = item.action === 'prompt'
      ? `<button class="evo-advice-draft-btn" data-evo-model-draft="${escapeHtml(item.role)}">${escapeHtml(t('evolution.advice.modelDraft', '让模型起草新角色'))}</button>`
      : '';
    // 13.3 part 3：给任何有持续短板的角色一条"起草 prompt overlay"的出路。
    // 起草走便宜模型，落盘前必过该角色的回归 A/B 门槛（写盘前强跑）。
    const overlayButton = `<button class="evo-advice-overlay-btn" data-evo-overlay="${escapeHtml(item.role)}">${escapeHtml(t('evolution.advice.overlay', '起草 prompt overlay（过 A/B 后落盘）'))}</button>`;
    // 13.1：skill-gate 类给一键应用——按下 = 写技能开关 + 记一条观测，不再只是指路。
    const applyButton = item.action === 'skill-gate'
      ? appliedSkills?.has(item.role)
        ? `<span class="evo-advice-applied-note">${escapeHtml(t('evolution.advice.appliedNote', '已应用：技能已关（新会话生效），见下方「已应用的建议」'))}</span>`
        : `<button class="evo-advice-apply-btn" data-evo-apply="${escapeHtml(item.role)}">${escapeHtml(t('evolution.advice.apply', '一键应用：关闭「{skill}」技能').replace('{skill}', t(`skills.${item.skillId}`, item.skillId ?? '')))}</button>`
      : '';
    return `<div class="evo-advice-row evo-advice-${item.severity}">
      <div class="evo-advice-head">
        <span class="evo-advice-role">${escapeHtml(toolDisplayName(item.role))}</span>
        <span class="memory-badge memory-type-error_pattern">${escapeHtml(reason)}</span>
        <span class="memory-badge evo-badge-${item.severity}">${escapeHtml(severity)}</span>
        <span class="evo-advice-time">${escapeHtml(relativeTime(item.lastFailureAt, now))}</span>
      </div>
      <div class="evo-advice-evidence">${escapeHtml(evidence)}</div>
      <div class="evo-advice-action">${escapeHtml(action)}</div>
      ${draftButton}${modelDraftButton}${overlayButton}${applyButton}
    </div>`;
  }).join('');
  return `<div class="evo-advice-list">${rows}</div>`;
}

// ── 已应用的建议（13.1 回看）──

/**
 * 已应用建议列表：每条 = 应用时刻的快照（写入半边记的 evidence）+ 其后到现在
 * 的后继行为（postApplyStats 现算）。skill-gate 看"应用后该角色还派不派、
 * 还败不败"；tool-note 的后继行为只能按工具计失败（观测里没有错误原文，分
 * 不了错误类），UI 如实标注，不冒充精确归因。
 */
export function renderAppliedAdviceSection(
  applied: readonly AdviceAppliedObservation[],
  records: readonly PromptObservation[],
  now: number,
): string {
  if (applied.length === 0) {
    return `<div class="evo-empty">${escapeHtml(t('evolution.applied.empty', '还没有应用过建议 —— 建议卡上的「一键应用」会落在这里。'))}</div>`;
  }
  const rows = applied.map((item) => {
    const badge = item.kind === 'skill-gate'
      ? t('evolution.applied.kind.skillGate', '已关技能')
      : t('evolution.applied.kind.toolNote', '已采纳工具注意');
    const evidence = item.kind === 'skill-gate'
      ? t('evolution.applied.evidence.role', '应用时：{n} 次派发、{m} 次失败（{rate}）')
        .replace('{n}', String(item.evidence?.delegations ?? 0))
        .replace('{m}', String(item.evidence?.failures ?? 0))
        .replace('{rate}', formatPercent(item.evidence?.failureRate ?? 0))
      : t('evolution.applied.evidence.tool', '应用时：{d} 天内 {n} 次同类失败')
        .replace('{d}', String(item.evidence?.windowDays ?? 0))
        .replace('{n}', String(item.evidence?.count ?? 0));
    const after = postApplyStats(records, item, now);
    const afterLine = item.kind === 'skill-gate'
      ? after.delegations === 0
        ? t('evolution.applied.after.idle', '应用后：还没有再派发过')
        : t('evolution.applied.after.role', '应用后：{n} 次派发、{m} 次失败')
          .replace('{n}', String(after.delegations))
          .replace('{m}', String(after.failures))
      : after.failures === 0
        ? t('evolution.applied.after.clean', '应用后：该工具没有再失败')
        : t('evolution.applied.after.tool', '应用后：该工具失败 {n} 次（不分错误类）')
          .replace('{n}', String(after.failures));
    return `<div class="evo-applied-row">
      <div class="evo-advice-head">
        <span class="evo-advice-role">${escapeHtml(toolDisplayName(item.target))}</span>
        <span class="memory-badge evo-badge-applied">${escapeHtml(badge)}</span>
        <span class="evo-advice-time">${escapeHtml(relativeTime(item.appliedAt, now))}</span>
      </div>
      <div class="evo-advice-evidence">${escapeHtml(evidence)} · ${escapeHtml(afterLine)}</div>
    </div>`;
  }).join('');
  return `<div class="evo-applied-list">${rows}</div>`;
}

// ── 经验条目（直达清理）──

export interface ExperienceItem {
  entry: MemoryEntry;
  score: number;
  lifecycle: MemoryLifecycle;
}

/** 演示/展示上限：仪表盘是"扫一眼 + 顺手清"，不是完整记忆库（那在记忆页）。 */
export const MAX_EXPERIENCE_ROWS = 50;

/** 进化产物：反思器/失败学到的经验，以及待确认的草稿。 */
function isExperienceEntry(entry: MemoryEntry): boolean {
  if (entry.type === 'error_pattern' || entry.type === 'procedure' || entry.type === 'successful_pattern') return true;
  if (entry.lesson) return true;
  return isDraftEntry(entry);
}

/** 挑出进化产出的经验条目，按时间倒序取前 N 条，附带实时健康分/生命周期。 */
export function buildExperienceItems(
  entries: readonly MemoryEntry[],
  now: number,
  cfg?: Partial<EvolutionConfig>,
  limit = MAX_EXPERIENCE_ROWS,
): ExperienceItem[] {
  return entries
    .filter(isExperienceEntry)
    .map((entry) => ({ entry, score: healthScore(entry, now, cfg), lifecycle: lifecycleOf(healthScore(entry, now, cfg), cfg) }))
    .sort((a, b) => b.entry.timestamp - a.entry.timestamp)
    .slice(0, limit);
}

/** 经验条目列表：每条一个删除按钮（✕），确认后从记忆库移除。 */
export function renderExperienceList(items: readonly ExperienceItem[], now: number): string {
  if (items.length === 0) {
    return `<div class="evo-empty">${escapeHtml(t('evolution.experience.empty', '还没有沉淀下来的经验 —— 跑几个多步任务就有了'))}</div>`;
  }
  const rows = items.map(({ entry, score, lifecycle }) => {
    const pct = Math.min(100, Math.max(0, Math.round(score * 100)));
    // 徽章视觉复用记忆页的那套 class（同一种记忆在两张页面上应该长得一样）。
    const draft = isDraftEntry(entry)
      ? `<span class="memory-badge memory-badge-draft">${escapeHtml(t('memory.draft', '草稿'))}</span>`
      : '';
    const confidence = entry.confidence === 'low' && !draft
      ? `<span class="memory-badge evo-badge-low">${escapeHtml(t('evolution.experience.lowConfidence', '低可信度'))}</span>`
      : '';
    const content = entry.content.length > 140 ? `${entry.content.slice(0, 140)}…` : entry.content;
    // P2-2：procedure 复用够多 → 固化成工具按钮（13.4 生成半边的入口）。
    const solidify = entry.type === 'procedure' && (entry.hitCount ?? 0) >= 2
      ? `<button type="button" class="evo-solidify-btn" data-evo-solidify="${escapeHtml(entry.id)}" title="${escapeHtml(t('evolution.experience.solidifyTitle', '把这个做法固化成可复用的命令工具'))}">🔧 ${escapeHtml(t('evolution.experience.solidify', '固化成工具'))}</button>`
      : '';
    return `<div class="evo-experience-row">
      <div class="evo-experience-head">
        <span class="memory-badge memory-badge-type memory-type-${escapeHtml(entry.type)}">${escapeHtml(t(`memory.type.${entry.type}`, entry.type))}</span>
        <span class="memory-badge memory-life-${lifecycle}">${escapeHtml(t(`memory.lifecycle.${lifecycle}`, lifecycle))}</span>
        ${draft}${confidence}
        <span class="evo-experience-score" title="${escapeHtml(t('memory.health', '健康分'))}">${pct}%</span>
        ${solidify}
        <button type="button" class="memory-delete-btn" data-evo-del="${escapeHtml(entry.id)}" title="${escapeHtml(t('evolution.experience.deleteTitle', '从记忆库删除这条经验'))}" aria-label="${escapeHtml(t('evolution.experience.deleteTitle', '从记忆库删除这条经验'))}">✕</button>
      </div>
      <div class="evo-experience-content" title="${escapeHtml(entry.content)}">${escapeHtml(content)}</div>
      <div class="evo-experience-meta">${escapeHtml(relativeTime(entry.timestamp, now))}</div>
    </div>`;
  }).join('');
  return `<div class="evo-experience-list">${rows}</div>`;
}

// ── 观测存储统计（E0.1 的统计 UI，并入本页）──

/** 观测日志概览：记录构成 + 存储占用 + 截断提示。 */
export function renderObservationStats(
  stats: EvolutionDashboard['observations'],
  file: { available: boolean; totalBytes: number; readBytes: number; truncated: boolean; path: string },
  now: number,
): string {
  if (!file.available) {
    return `<div class="evo-empty">${escapeHtml(t('evolution.stats.browser', '浏览器模式下没有本地观测数据；桌面版会把每次运行记到 ~/.pure/observations/'))}</div>`;
  }
  const span = stats.oldestAt !== undefined && stats.newestAt !== undefined
    ? `${new Date(stats.oldestAt).toLocaleDateString()} – ${new Date(stats.newestAt).toLocaleDateString()} (${relativeTime(stats.newestAt, now)})`
    : '—';
  const rows = [
    [t('evolution.stats.total', '记录总数'), formatCount(stats.total)],
    [t('evolution.stats.runs', '运行记录'), formatCount(stats.runs)],
    [t('evolution.stats.assemblies', '提示词组装'), formatCount(stats.assemblies)],
    [t('evolution.stats.span', '时间跨度'), span],
    [t('evolution.stats.size', '日志大小'), formatBytes(file.totalBytes)],
  ].map(([label, value]) => `<div class="evo-stat-row"><span>${escapeHtml(label)}</span><b>${escapeHtml(value)}</b></div>`).join('');
  const truncated = file.truncated
    ? `<div class="evo-stat-note">${escapeHtml(t('evolution.stats.truncated', '日志较大，本次只统计了最近 {n} —— 更早的数据仍是完整的，只是没进这张图。').replace('{n}', formatBytes(file.readBytes)))}</div>`
    : '';
  return `${rows}${truncated}<div class="evo-stat-path" title="${escapeHtml(file.path)}">${escapeHtml(t('evolution.stats.path', '存储位置'))}: ${escapeHtml(file.path)}</div>`;
}

// ── 团队阵容表（T3）──

/**
 * 团队卡：这支多 agent 团队都有谁、最近被用得怎样、A/B 样本存量离门槛多远。
 * 数据全部来自观测记录（T1 起带 delegations）+ 宿主传进的每角色 case 计数；
 * 本函数纯渲染。旧记录无 delegations 时该列显示「无数据」而不是 0。
 */
export function renderTeamRosterSection(
  records: readonly import('../shared/promptObservability').PromptObservation[],
  options: TeamRosterOptions & {
    caseCounts?: Record<string, number>;
    /** 13.2 试用态：role → 角标。生成角色在阵容表里带「试用中 / 已转正」角标，
     *  并在够格转正时给出动作——裁决由 roleTrial 算，这里只渲染。 */
    trialBadges?: Readonly<Record<string, RoleTrialBadge>>;
  } = {},
): string {
  const roster = summarizeTeamRoster(records, options);
  // A generated role with zero delegations has no delegations and no cases, so
  // the old filter dropped its row entirely — hiding 「试用中 · 0/5 次」 in exactly
  // the window where the badge matters most (right after generation, before
  // anyone delegated to it). A trial badge is itself a reason to show the row.
  const rows = roster.rows.filter((row) => row.delegations !== null || row.caseCount > 0 || options.trialBadges?.[row.role]);
  if (rows.length === 0) {
    return `<div class="evo-table-wrap"><div class="evo-table-title">${escapeHtml(t('evolution.team.title', '团队阵容'))}</div>
      <div class="evo-stat-note">${escapeHtml(t('evolution.team.empty', '还没有角色委派记录——跑一个多 agent 任务后这里会显示团队的派发与样本存量。'))}</div></div>`;
  }
  const body = rows.map((row) => {
    const gate = row.caseCount >= (options.minCases ?? 5)
      ? `<span class="evo-badge-overlay">${escapeHtml(t('evolution.team.gateOk', '门槛已过'))}</span>`
      : escapeHtml(t('evolution.team.gateShort', '还差 {n} 条').replace('{n}', String((options.minCases ?? 5) - row.caseCount)));
    // 试用角标（13.2）。够格转正时给一个动作按钮：不达标时**不给**——留在试用里继续
    // 看样本，或者由用户自己归档，系统不代替用户下删除结论。
    const badge = options.trialBadges?.[row.role];
    const trial = badge
      ? `<span class="${badge.status === 'promoted' ? 'evo-badge-overlay' : 'memory-badge memory-badge-draft'}"${badge.evidence ? ` title="${escapeHtml(badge.evidence)}"` : ''}>${escapeHtml(badge.label)}</span>`
        + (badge.label === TRIAL_PROMOTE_LABEL
          // evidence goes on the button: whatever numbers the user is looking at
          // when they click are the numbers that get recorded as the reason.
          ? ` <button type="button" class="evo-advice-apply-btn" data-evo-promote-role="${escapeHtml(row.role)}" data-evo-promote-evidence="${escapeHtml(badge.evidence ?? '')}">${escapeHtml(t('evolution.team.promoteRole', '转正'))}</button>`
          : '')
      : '';
    return `<tr>
    <td class="evo-table-key">${escapeHtml(toolDisplayName(row.role))}${trial ? ` ${trial}` : ''}</td>
    <td>${escapeHtml(row.delegations === null ? t('evolution.team.noData', '无数据') : formatCount(row.delegations))}</td>
    <td>${escapeHtml(formatPercent(row.successRate))}</td>
    <td>${escapeHtml(formatDuration(row.avgDurationMs))}</td>
    <td>${row.totalTokens ? escapeHtml(formatCount(row.totalTokens)) : t('evolution.team.noData', '无数据')}</td>
    <td>${escapeHtml(formatCount(row.caseCount))} · ${gate}</td>
  </tr>`;
  }).join('');
  const short = roster.rolesShortOfGate.length > 0
    ? `<div class="evo-stat-note">${escapeHtml(
        t('evolution.team.gateNote', 'A/B 门槛 {min} 条：{roles} 还差样本——补样本的方式是多跑覆盖这些角色的多 agent 任务，然后收割。')
          .replace('{min}', String(options.minCases ?? 5))
          .replace('{roles}', roster.rolesShortOfGate.map((entry) => toolDisplayName(entry.role)).join('、')),
      )}</div>`
    : '';
  return `<div class="evo-table-wrap">
    <div class="evo-table-title">${escapeHtml(t('evolution.team.title', '团队阵容'))}</div>
    <table class="evo-table">
      <thead><tr>
        <th>${escapeHtml(t('evolution.table.role', '角色'))}</th>
        <th>${escapeHtml(t('evolution.table.delegations', '派发'))}</th>
        <th>${escapeHtml(t('evolution.table.success', '成功率'))}</th>
        <th>${escapeHtml(t('evolution.table.avgDuration', '平均耗时'))}</th>
        <th>${escapeHtml(t('evolution.team.tokens', 'token（含拆分）'))}</th>
        <th>${escapeHtml(t('evolution.team.samples', '样本存量'))}</th>
      </tr></thead>
      <tbody>${body}</tbody>
    </table>
    ${short}
  </div>`;
}

// ── 13.2 归档：被系统停用的生成角色 ──

/** 已归档角色的一行（理由取自旁挂账，写的是归档当时那组两侧数字）。 */
export interface ArchivedRoleView {
  role: string;
  reason?: string;
  archivedAt?: number;
}

/**
 * 已归档的生成角色。归档是**可逆**的动作，所以这一节必须同时给出三件事：为什么
 * 归档（当时那组数字）、怎么回来（重新启用）、不想留怎么办（删文件）。只写「已归档」
 * 而不给恢复路径，等于把用户逼回手工翻 `~/.pure/subagents/`。
 *
 * 空列表说的是「没有角色被归档过」，不是「所有角色都够格」——两者的差别正是这道门
 * 存在的意义，调用方不再另加一句安慰话。
 */
export function renderArchivedRolesSection(items: readonly ArchivedRoleView[], now: number): string {
  if (items.length === 0) {
    const empty = t('evolution.archivedRoles.empty', '没有被自动归档的角色——生成角色攒够 {n} 次委派仍低于父角色才会归档。')
      .replace('{n}', String(TRIAL_MIN_DELEGATIONS));
    return `<div class="evo-empty">${escapeHtml(empty)}</div>`;
  }
  const rows = items.map(({ role, reason, archivedAt }) => {
    const since = archivedAt ? relativeTime(archivedAt, now) : '—';
    // 恢复与删除的分工写进行内：重新启用给一段新试用期，彻底删掉走
    // `deleteGeneratedRole`（manifest + 旁挂账）。此前这里只有恢复一颗按钮，
    // 「不想留」只出现在这行文案里——等于把删除做成一个需要用户自己去翻
    // `~/.pure/subagents/` 的口头承诺，而这一节本来就是为「不用手工翻目录」而存在。
    const howto = t('evolution.archivedRoles.howto', '重新启用会从头开始一段新的试用期；彻底删除只删 manifest 与旁挂账，已收割的样本留在 ~/.pure/roles/ 不动。');
    return `<div class="evo-experience-row">
      <div class="evo-experience-head">
        <span class="memory-badge memory-badge-type memory-type-error_pattern">${escapeHtml(toolDisplayName(role))}</span>
        <span class="memory-badge evo-badge-low">${escapeHtml(t('evolution.archivedRoles.badge', '已归档'))}</span>
        <button type="button" class="evo-advice-apply-btn" data-evo-restore-role="${escapeHtml(role)}" title="${escapeHtml(t('evolution.archivedRoles.restoreTitle', '让它重新进入试用期，从头攒样本'))}">${escapeHtml(t('evolution.archivedRoles.restore', '重新启用'))}</button>
        <button type="button" class="evo-advice-apply-btn evo-role-delete-btn" data-evo-delete-role="${escapeHtml(role)}" title="${escapeHtml(t('evolution.archivedRoles.deleteTitle', '删掉 manifest 与旁挂账，它不会再出现在可委派面里'))}">${escapeHtml(t('evolution.archivedRoles.delete', '彻底删除'))}</button>
      </div>
      <div class="evo-experience-content">${escapeHtml(reason ?? t('evolution.archivedRoles.noReason', '（没有留下归档理由）'))}</div>
      <div class="evo-experience-meta">${escapeHtml(howto)} · ${escapeHtml(since)}</div>
    </div>`;
  }).join('');
  return `<div class="evo-experience-list">${rows}</div>`;
}

// ── 成本视图（T4）──

/**
 * 已停用的生成工具（13.4 停用门）。停用是**可逆且带证据**的动作，所以这一节
 * 必须同时给出三件事：为什么停（证据行）、怎么恢复（重新启用）、不想留怎么办
 * （删除）。只写「已停用」而不给恢复路径，等于把用户逼回手工删目录。
 *
 * 空列表说的是「没有工具被停用过」，不是「所有工具都健康」——两者的差别正是
 * 这道门存在的意义，调用方（设置页）不再另加一句安慰话。
 */
export function renderQuarantineSection(
  items: readonly { name: string; state: ToolQuarantineState }[],
  now: number,
): string {
  if (items.length === 0) {
    const empty = t('evolution.quarantine.empty', '没有被自动停用的工具——生成工具连续失败到 {n} 次才会停用。')
      .replace('{n}', String(QUARANTINE_CONSECUTIVE_FAILURES));
    return `<div class="evo-empty">${escapeHtml(empty)}</div>`;
  }
  const rows = items.map(({ name, state }) => {
    const evidence = t('evolution.quarantine.evidence', '连续 {n} 次失败 · 共调用 {total} 次')
      .replace('{n}', String(state.consecutiveFailures))
      .replace('{total}', String(state.totalCalls));
    const since = state.quarantinedAt ? relativeTime(state.quarantinedAt, now) : '—';
    const reason = state.reason ?? t('evolution.quarantine.noReason', '（没有留下停用理由）');
    // 恢复指引写进行内：重新启用是本门提供的动作，删除不是——删目录要走
    // 「删文件即消失」的设计口径（手删），不新增一条递归删除的宿主命令。
    const howto = t('evolution.quarantine.howto', '修好 {dir} 下的脚本后点「重新启用」即可恢复；不想留就删掉这个目录。')
      .replace('{dir}', `~/.pure/tools/${name}/`);
    return `<div class="evo-experience-row">
      <div class="evo-experience-head">
        <span class="memory-badge memory-badge-type memory-type-error_pattern">${escapeHtml(toolDisplayName(name))}</span>
        <span class="memory-badge evo-badge-low">${escapeHtml(t('evolution.quarantine.badge', '已停用'))}</span>
        <span class="evo-experience-score" title="${escapeHtml(evidence)}">${escapeHtml(evidence)}</span>
        <button type="button" class="evo-advice-apply-btn" data-evo-reinstate="${escapeHtml(name)}" title="${escapeHtml(t('evolution.quarantine.reinstateTitle', '修好脚本后重新启用这个工具'))}">${escapeHtml(t('evolution.quarantine.reinstate', '重新启用'))}</button>
      </div>
      <div class="evo-experience-content">${escapeHtml(reason)}</div>
      <div class="evo-experience-meta">${escapeHtml(howto)} · ${escapeHtml(since)}</div>
    </div>`;
  }).join('');
  return `<div class="evo-experience-list">${rows}</div>`;
}

/**
 * 已回退的角色 overlay（P1-2 回退护栏）。回退是**可逆且带证据**的动作，与
 * 停用门同一立场：为什么回退（证据行）、装载现在去了哪（前版/基础人格）、
 * 怎么恢复（一键）。只写「已回退」不给恢复路径，等于把用户逼回手工改 meta。
 */
export function renderRevertedOverlaysSection(
  items: readonly RevertedOverlayEntry[],
  now: number,
): string {
  if (items.length === 0) {
    return `<div class="evo-empty">${escapeHtml(t('evolution.overlayReverted.empty', '没有被回退的 overlay——落盘后派发满 8 次且失败率较基线恶化 20 个点才会回退。'))}</div>`;
  }
  const rows = items.map(({ role, meta }) => {
    const reason = meta.revertedReason ?? t('evolution.overlayReverted.noReason', '（没有留下回退理由）');
    const since = meta.revertedAt ? relativeTime(meta.revertedAt, now) : '—';
    const where = meta.prevExisted
      ? t('evolution.overlayReverted.toPrev', '装载已回到回退前的前版 overlay')
      : t('evolution.overlayReverted.toBase', '装载已回到基础人格（这份 overlay 落盘时没有前版）');
    const howto = t('evolution.overlayReverted.howto', '点「恢复」即删掉回退标记，装载回到这份 overlay 正文（归档原文见 ~/.pure/personas/）；它若继续恶化会被再次回退。');
    return `<div class="evo-experience-row">
      <div class="evo-experience-head">
        <span class="memory-badge memory-badge-type memory-type-error_pattern">${escapeHtml(role)}</span>
        <span class="memory-badge evo-badge-low">${escapeHtml(t('evolution.overlayReverted.badge', '已回退'))}</span>
        <span class="evo-experience-score" title="${escapeHtml(reason)}">${escapeHtml(reason)}</span>
        <button type="button" class="evo-advice-apply-btn" data-evo-reinstate-overlay="${escapeHtml(role)}" title="${escapeHtml(t('evolution.overlayReverted.reinstateTitle', '删掉回退标记，重新装载这份 overlay'))}">${escapeHtml(t('evolution.overlayReverted.reinstate', '恢复'))}</button>
      </div>
      <div class="evo-experience-content">${escapeHtml(where)}</div>
      <div class="evo-experience-meta">${escapeHtml(howto)} · ${escapeHtml(since)}</div>
    </div>`;
  }).join('');
  return `<div class="evo-experience-list">${rows}</div>`;
}

/**
 * 成本卡：这支团队的钱花在哪些 角色 × provider 组合上。数据来自 T1 的委派
 * usage（provider/model 取自委派所属的 run 记录）；口径与评测基线卡同一把
 * 尺子——没有 usage 的派发显示「无数据」、provider 没有价目表的显示「未定价」，
 * 两者都不冒充 0，也不进占比的分母（否则真实成本会被虚低的百分比稀释）。
 */
export function renderTeamCostSection(records: readonly PromptObservation[], options: TeamRosterOptions = {}): string {
  const view = summarizeTeamCosts(records, options);
  const noData = t('evolution.team.noData', '无数据');
  const title = `<div class="evo-table-title">${escapeHtml(t('evolution.cost.title', '成本视图'))}</div>`;
  if (!view.hasMetered) {
    return `<div class="evo-table-wrap">${title}
      <div class="evo-stat-note">${escapeHtml(t('evolution.cost.empty', '还没有带 token 拆分的委派记录——委派跑过之后，这里按角色 × provider 显示成本占比。'))}</div></div>`;
  }
  const body = view.rows.map((row) => {
    const cost = row.metered === 0
      ? noData
      : row.priced
        ? formatCostUsd(row.costUsd ?? 0)
        : t('evolution.cost.unpriced', '未定价');
    return `<tr>
    <td class="evo-table-key">${escapeHtml(toolDisplayName(row.role))}</td>
    <td>${escapeHtml(row.provider || noData)}</td>
    <td>${escapeHtml(row.model || noData)}</td>
    <td>${escapeHtml(formatCount(row.delegations))}</td>
    <td>${row.totalTokens ? escapeHtml(formatCount(row.totalTokens)) : escapeHtml(noData)}</td>
    <td>${escapeHtml(cost)}</td>
    <td>${escapeHtml(formatPercent(row.sharePercent))}</td>
  </tr>`;
  }).join('');
  const totalNote = view.totalUsd > 0
    ? `<div class="evo-stat-note">${escapeHtml(
        t('evolution.cost.total', '窗口内已定价成本合计 {total}——占比以此为分母。').replace('{total}', formatCostUsd(view.totalUsd)),
      )}</div>`
    : '';
  const unpricedNote = view.unpricedDelegations > 0
    ? `<div class="evo-stat-note">${escapeHtml(
        t('evolution.cost.unpricedNote', '有 {n} 条派发的 provider 不在价目表里：它们的成本记为未定价，不参与占比。')
          .replace('{n}', String(view.unpricedDelegations)),
      )}</div>`
    : '';
  const unmeteredNote = view.unmeteredDelegations > 0
    ? `<div class="evo-stat-note">${escapeHtml(
        t('evolution.cost.unmeteredNote', '有 {n} 条派发没有 token 拆分（旧记录或子代理未回用量）：它们无法计价，也不冒充 0。')
          .replace('{n}', String(view.unmeteredDelegations)),
      )}</div>`
    : '';
  return `<div class="evo-table-wrap">
    ${title}
    <table class="evo-table">
      <thead><tr>
        <th>${escapeHtml(t('evolution.table.role', '角色'))}</th>
        <th>${escapeHtml(t('evolution.cost.table.provider', 'provider'))}</th>
        <th>${escapeHtml(t('evolution.cost.table.model', '模型'))}</th>
        <th>${escapeHtml(t('evolution.table.delegations', '派发'))}</th>
        <th>${escapeHtml(t('evolution.team.tokens', 'token（含拆分）'))}</th>
        <th>${escapeHtml(t('evolution.cost.table.cost', '估算成本'))}</th>
        <th>${escapeHtml(t('evolution.cost.table.share', '占比'))}</th>
      </tr></thead>
      <tbody>${body}</tbody>
    </table>
    ${totalNote}${unpricedNote}${unmeteredNote}
  </div>`;
}

// ── 发布口径的评测基线（evals/ → eval:snapshot 生成的快照）──

/**
 * 基线成绩：真实 provider 在同一套 fixture 上的 pass@1 / 耗时 / 成本。数据来自
 * 提交进仓库的快照模块（`bun run eval:snapshot` 生成），所以浏览器模式下也看得到
 * ——它不是运行时读盘，而是发布时钉下来的一份记录；git revision 就是那次发布的
 * commit。快照落后于当前套件时**必须**说出来：旧套件的数字与新套件不可比，
 * 静默展示会让人误以为这是当前成绩。
 */
export function renderBaselineSection(snapshot: BaselineSnapshot): string {
  const meta = [
    [t('evolution.baseline.suite', '套件'), snapshot.suiteVersion],
    [t('evolution.baseline.fixtureHash', 'fixture 指纹'), snapshot.fixtureHash],
    [t('evolution.baseline.generatedAt', '快照时间'), new Date(snapshot.generatedAt).toLocaleString()],
  ].map(([label, value]) => `<div class="evo-stat-row"><span>${escapeHtml(label)}</span><b>${escapeHtml(value)}</b></div>`).join('');

  const stale = isBaselineStale(snapshot)
    ? `<div class="evo-stat-note">${escapeHtml(
        t('evolution.baseline.stale', '这份快照取自套件 {old}，当前套件是 {current} —— 数字不可比，请跑 bun run eval:snapshot 重新生成。')
          .replace('{old}', snapshot.suiteVersion)
          .replace('{current}', BASELINE_SUITE_VERSION),
      )}</div>`
    : '';

  const excluded = snapshot.excluded.length > 0
    ? `<div class="evo-stat-note">${escapeHtml(
        t('evolution.baseline.excluded', '已排除 {n} 份旧套件的报告（套件不同，数字不可比）').replace('{n}', String(snapshot.excluded.length)),
      )}</div>`
    : '';

  if (snapshot.rows.length === 0) {
    return `${meta}${stale}${excluded}<div class="evo-empty">${escapeHtml(
      t('evolution.baseline.empty', '还没有当前套件的真实 provider 报告 —— 跑一轮 eval:baseline 后用 eval:snapshot 生成快照'),
    )}</div>`;
  }

  // 与 eval:snapshot 共用同一份排序：未定价的行排在最后，不占「谁更省」的头名。
  const rows = orderBaselineRows(snapshot.rows);
  const unpriced = rows.filter((row) => !isBaselineCostPriced(row)).length;
  const unpricedNote = unpriced > 0
    ? `<div class="evo-stat-note">${escapeHtml(
        t('evolution.baseline.unpricedNote', '有 {n} 行 provider 不回用量或没有价目表：它们的成本记为未定价，排在末尾、不参与「谁成本更低」的排序。')
          .replace('{n}', String(unpriced)),
      )}</div>`
    : '';

  const body = rows.map((row) => `<tr>
    <td class="evo-table-key">${escapeHtml(row.provider)}</td>
    <td>${escapeHtml(row.model)}</td>
    <td>${escapeHtml(`${row.passAt1}/${row.taskCount}`)}</td>
    <td>${escapeHtml(formatDuration(row.meanDurationMs))}</td>
    <td>${escapeHtml(isBaselineCostPriced(row) ? formatCostUsd(row.estimatedCostUsd) : t('evolution.baseline.costUnpriced', '未定价'))}</td>
    <td>${escapeHtml(formatPercent(baselineCacheHitRate(row)))}</td>
    <td>${escapeHtml(row.gitRevision)}</td>
  </tr>`).join('');

  return `${meta}${stale}${excluded}${unpricedNote}<div class="evo-table-wrap">
    <table class="evo-table">
      <thead><tr>
        <th>${escapeHtml(t('evolution.baseline.table.provider', 'provider'))}</th>
        <th>${escapeHtml(t('evolution.baseline.table.model', '模型'))}</th>
        <th>${escapeHtml(t('evolution.baseline.table.pass', 'pass@1'))}</th>
        <th>${escapeHtml(t('evolution.baseline.table.duration', '平均耗时'))}</th>
        <th>${escapeHtml(t('evolution.baseline.table.cost', '估算成本'))}</th>
        <th>${escapeHtml(t('evolution.baseline.table.cache', '缓存命中'))}</th>
        <th>${escapeHtml(t('evolution.baseline.table.revision', 'revision'))}</th>
      </tr></thead>
      <tbody>${body}</tbody>
    </table>
  </div>`;
}

// ── P0 棘轮 — 贡献漂移报警 ──

/**
 * 漂移报警卡："在场即翻车"的记忆条目/技能（失败率显著高于同窗口基线）。
 * 只报警不删 —— 自动淘汰交给棘轮的 retention 公式，人看完卡再决定。
 */
export function renderDriftAlerts(alerts: readonly DriftAlert[]): string {
  if (alerts.length === 0) {
    return `<div class="evo-empty">${escapeHtml(t('evolution.drift.empty', '窗口内没有贡献漂移——记忆与技能在场的失败率都在基线附近。'))}</div>`;
  }
  const rows = alerts.map((a) => {
    const label = a.kind === 'skill'
      ? t('evolution.drift.skill', '技能 {name}').replace('{name}', a.key.slice(SKILL_CONTRIBUTION_PREFIX.length))
      : t('evolution.drift.memory', '记忆条目 {id}').replace('{id}', a.key);
    const evidence = t('evolution.drift.evidence', '近 {days} 天 {n} 次在场，失败率 {rate}%（基线 {base}%）')
      .replace('{days}', String(a.windowDays))
      .replace('{n}', String(a.runs))
      .replace('{rate}', formatPercent(a.failureRate * 100))
      .replace('{base}', formatPercent(a.baselineRate * 100));
    const action = t('evolution.drift.action', '建议在设置 → 记忆里核对这条内容是否过时；低贡献条目会由棘轮按保留分自动淘汰。');
    return `<div class="evo-advice-row evo-advice-high">
      <div class="evo-advice-head">
        <span class="evo-advice-role">${escapeHtml(label)}</span>
        <span class="memory-badge memory-type-error_pattern">${escapeHtml(t('evolution.drift.badge', '贡献漂移'))}</span>
      </div>
      <div class="evo-advice-evidence">${escapeHtml(evidence)}</div>
      <div class="evo-advice-action">${escapeHtml(action)}</div>
    </div>`;
  }).join('');
  return `<div class="evo-advice-list">${rows}</div>`;
}

// ── 记忆/技能贡献表 ──

/**
 * 「这条经验在场时跑得怎么样」。数据来自 agent_run 的 memoryInjection 归因，
 * 聚合口径与棘轮淘汰、漂移报警同源（summarizeInjectionContributions），页面
 * 只消费不重算——重算一份就会和淘汰公式漂。未注入的运行不进表：没到场不该
 * 被记功也不该被记过。
 */
export function renderContributionSection(contributions: readonly EntryContributionSlice[], now: number): string {
  if (contributions.length === 0) {
    return `<div class="evo-empty">${escapeHtml(t(
      'evolution.contrib.empty',
      '窗口内还没有带归因的运行——进化开关关着，或者还没跑过带记忆注入的任务。',
    ))}</div>`;
  }
  const label = (entryId: string): string => (entryId.startsWith(SKILL_CONTRIBUTION_PREFIX)
    ? t('evolution.contrib.skill', '技能 {name}').replace('{name}', entryId.slice(SKILL_CONTRIBUTION_PREFIX.length))
    : t('evolution.contrib.memory', '记忆条目 {id}').replace('{id}', entryId));
  const rows = contributions.map((item) => `<tr>
    <td class="evo-table-key">${escapeHtml(label(item.entryId))}</td>
    <td>${escapeHtml(formatCount(item.runs))}</td>
    <td>${escapeHtml(formatCount(item.completions))}</td>
    <td>${escapeHtml(formatPercent(item.failureRate * 100))}</td>
    <td>${escapeHtml(item.lastRunAt === undefined ? '—' : relativeTime(item.lastRunAt, now))}</td>
  </tr>`).join('');
  return `<div class="evo-table-wrap">
    <table class="evo-table">
      <thead><tr>
        <th>${escapeHtml(t('evolution.contrib.table.entry', '条目'))}</th>
        <th>${escapeHtml(t('evolution.contrib.table.runs', '在场 run'))}</th>
        <th>${escapeHtml(t('evolution.contrib.table.completed', '完成'))}</th>
        <th>${escapeHtml(t('evolution.contrib.table.failureRate', '失败率'))}</th>
        <th>${escapeHtml(t('evolution.contrib.table.lastRun', '最近在场'))}</th>
      </tr></thead>
      <tbody>${rows}</tbody>
    </table>
    <div class="evo-stat-note">${escapeHtml(t(
      'evolution.contrib.note',
      '失败率只统计「在场过」的运行：完成且未被中断算成功，其余（含中断）都算失败——与仪表盘其他处的干预口径一致。',
    ))}</div>
  </div>`;
}

// ── 形态 × 前后半段 ──

const SHAPE_LABELS: Record<string, [string, string]> = {
  edit: ['evolution.shape.edit', '改文件'],
  shell: ['evolution.shape.shell', '跑命令'],
  research: ['evolution.shape.research', '读与查'],
  delegate: ['evolution.shape.delegate', '派子代理'],
  mixed: ['evolution.shape.mixed', '混合'],
  other: ['evolution.shape.other', '未分类'],
};

/**
 * 前后半段对比的任务结构对照。存在的理由：仪表盘其余部分拿前后半段比完成率，
 * 但样本自选——如果后半段的任务明显换成了更轻的形态，完成率上升不代表能力
 * 上升。这里把同一窗口按「本轮工具画像」分层，读者能看出两半段的结构是否可比。
 * 两段任一侧样本不足 MIN_RUNS_FOR_VERDICT 时不给出差值：1 次 run 的 100% 不是结论。
 */
export function renderShapeTrendSection(effects: readonly ShapeEffect[]): string {
  if (effects.length === 0) {
    return `<div class="evo-empty">${escapeHtml(t('evolution.shape.empty', '窗口内还没有运行记录。'))}</div>`;
  }
  const rows = effects.map((effect) => {
    const [key, fallback] = SHAPE_LABELS[effect.shape] ?? SHAPE_LABELS.other;
    const enough = effect.earlier.runs >= MIN_RUNS_FOR_VERDICT && effect.later.runs >= MIN_RUNS_FOR_VERDICT;
    const earlierRate = effect.earlier.completionRate;
    const laterRate = effect.later.completionRate;
    const delta = !enough || earlierRate === null || laterRate === null
      ? '—'
      : formatPercent(Math.round((laterRate - earlierRate) * 10) / 10);
    const half = (side: { runs: number; completionRate: number | null }): string =>
      `${escapeHtml(formatCount(side.runs))} / ${escapeHtml(formatPercent(side.completionRate))}`;
    return `<tr>
      <td class="evo-table-key">${escapeHtml(t(key, fallback))}</td>
      <td>${half(effect.earlier)}</td>
      <td>${half(effect.later)}</td>
      <td>${escapeHtml(delta)}</td>
    </tr>`;
  }).join('');
  return `<div class="evo-table-wrap">
    <table class="evo-table">
      <thead><tr>
        <th>${escapeHtml(t('evolution.shape.table.shape', '形态'))}</th>
        <th>${escapeHtml(t('evolution.shape.table.earlier', '前半段（run / 完成率）'))}</th>
        <th>${escapeHtml(t('evolution.shape.table.later', '后半段（run / 完成率）'))}</th>
        <th>${escapeHtml(t('evolution.shape.table.delta', '变化'))}</th>
      </tr></thead>
      <tbody>${rows}</tbody>
    </table>
    <div class="evo-stat-note">${escapeHtml(t(
      'evolution.shape.note',
      '形态由每轮的工具调用推断（主导工具族占一半以上），不是任务标签。前后半段任一侧少于 {n} 次运行时不给出变化值。',
    ).replace('{n}', String(MIN_RUNS_FOR_VERDICT)))}</div>
  </div>`;
}

// ── 评测基线的逐版趋势 ──

/**
 * 同题对照的能力趋势：同一个（套件, fixture 指纹, provider, 模型）在不同时间
 * 考出的 pass@1。这是目前唯一能回答「能力有没有真的往上走」的数据——观测面板
 * 里的完成率来自自选任务，换一批题就会动。只有一个点时直说「还看不出趋势」，
 * 不把单点画成一条水平线冒充稳定。
 */
export function renderBaselineTrendSection(trends: readonly BaselineTrend[]): string {
  if (trends.length === 0) {
    return `<div class="evo-empty">${escapeHtml(t(
      'evolution.baselineTrend.empty',
      '还没有历史记录 —— 每跑一次 eval:snapshot 就追加一条，版本攒起来后这里出趋势。',
    ))}</div>`;
  }
  const totalPoints = trends.reduce((acc, trend) => acc + trend.points.length, 0);
  const multiPoint = trends.some((trend) => trend.points.length > 1);
  const rows = trends.map((trend) => {
    const first = trend.points[0];
    const last = trend.points[trend.points.length - 1];
    const score = (point: BaselineTrendPoint): string => `${point.passAt1}/${point.taskCount}`;
    // 题数不同的两点不可比（套件对得上但 fixture 变了会另起一条线，这里只防同线内漂移）。
    const comparable = first.taskCount === last.taskCount;
    const delta = trend.points.length < 2 || !comparable
      ? '—'
      : `${last.passAt1 - first.passAt1 > 0 ? '+' : ''}${last.passAt1 - first.passAt1}`;
    return `<tr>
      <td class="evo-table-key">${escapeHtml(trend.provider)}</td>
      <td>${escapeHtml(trend.model)}</td>
      <td>${escapeHtml(formatCount(trend.points.length))}</td>
      <td>${escapeHtml(score(first))}</td>
      <td>${escapeHtml(score(last))}</td>
      <td>${escapeHtml(delta)}</td>
      <td>${escapeHtml(new Date(last.generatedAt).toLocaleDateString())}</td>
    </tr>`;
  }).join('');
  const note = multiPoint
    ? t('evolution.baselineTrend.note', '同一行是同一套题的成绩：套件或 fixture 指纹变了会另起一行，不与旧行相连。')
    : t('evolution.baselineTrend.single', '目前每个模型只有 {n} 次记录，还看不出趋势 —— 下一次生成快照后会多一个点。')
      .replace('{n}', String(totalPoints === 0 ? 0 : 1));
  return `<div class="evo-table-wrap">
    <table class="evo-table">
      <thead><tr>
        <th>${escapeHtml(t('evolution.baseline.table.provider', 'provider'))}</th>
        <th>${escapeHtml(t('evolution.baseline.table.model', '模型'))}</th>
        <th>${escapeHtml(t('evolution.baselineTrend.table.points', '记录点'))}</th>
        <th>${escapeHtml(t('evolution.baselineTrend.table.first', '最早'))}</th>
        <th>${escapeHtml(t('evolution.baselineTrend.table.last', '最新'))}</th>
        <th>${escapeHtml(t('evolution.baselineTrend.table.delta', '变化'))}</th>
        <th>${escapeHtml(t('evolution.baselineTrend.table.when', '最近一次'))}</th>
      </tr></thead>
      <tbody>${rows}</tbody>
    </table>
    <div class="evo-stat-note">${escapeHtml(note)}</div>
  </div>`;
}

// ── 能力回归检测 ──

/** 退化题名在卡片里最多列几条：满屏题名反而看不到结论。 */
const REGRESSED_LIST_LIMIT = 5;

/**
 * 旧能力覆盖率：上一版通过、这一版仍通过的题占上一版通过题的多少。它回答的
 * 是「有没有旧能力悄悄坏掉」——整窗完成率看不到这件事，因为题换了或被日常
 * 任务挡在外面。覆盖率低于阈值的那一档在这里报警（红卡），仅有个别题的记
 * watch；两档都列出退化的具体题名，读者能直接去跑那条题。
 */
export function renderCapabilityRegressionSection(items: readonly CapabilityRegression[]): string {
  if (items.length === 0) {
    return `<div class="evo-empty">${escapeHtml(t(
      'evolution.regression.empty',
      '还没有两个带逐题结果的评测点 —— 再跑一次 eval:snapshot 后这里开始对照旧能力。',
    ))}</div>`;
  }
  const alerts = items.filter((item) => item.verdict === 'regressed');
  const alertCard = alerts.length > 0
    ? `<div class="evo-advice-row evo-advice-high">
        <div class="evo-advice-head">
          <span class="evo-advice-role">${escapeHtml(t('evolution.regression.alert.title', '能力退化报警'))}</span>
          <span class="memory-badge memory-type-error_pattern">${escapeHtml(t('evolution.regression.alert.badge', '退化'))}</span>
        </div>
        <div class="evo-advice-evidence">${escapeHtml(t(
          'evolution.regression.alert.evidence',
          '{n} 个模型的旧能力覆盖率低于 {threshold}%：上一版通过的题在这一版失败。',
        ).replace('{n}', String(alerts.length)).replace('{threshold}', String(REGRESSION_ALERT_COVERAGE)))}</div>
        <div class="evo-advice-action">${escapeHtml(t(
          'evolution.regression.alert.action',
          '先跑下面列出的题确认是否稳定复现；能复现就是真退化，修完再发版。',
        ))}</div>
      </div>`
    : '';

  const rows = items.map((item) => {
    const escaped = item.regressed.length === 0
      ? t('evolution.regression.none', '无')
      : item.regressed.slice(0, REGRESSED_LIST_LIMIT).join('、')
        + (item.regressed.length > REGRESSED_LIST_LIMIT
          ? t('evolution.regression.more', ' 等 {n} 题').replace('{n}', String(item.regressed.length))
          : '');
    const fixed = item.fixed.length > 0
      ? t('evolution.regression.fixed', '新修好 {n} 题').replace('{n}', String(item.fixed.length))
      : '';
    return `<tr>
      <td class="evo-table-key">${escapeHtml(item.provider)}</td>
      <td>${escapeHtml(item.model)}</td>
      <td>${escapeHtml(`${item.previousPassed} → ${item.retained}`)}</td>
      <td>${escapeHtml(formatPercent(item.coverage))}</td>
      <td>${escapeHtml(escaped)}</td>
      <td>${escapeHtml(fixed || '—')}</td>
      <td>${escapeHtml(new Date(item.toAt).toLocaleDateString())}</td>
    </tr>`;
  }).join('');

  return `<div class="evo-advice-list">${alertCard}</div>
    <div class="evo-table-wrap">
      <table class="evo-table">
        <thead><tr>
          <th>${escapeHtml(t('evolution.baseline.table.provider', 'provider'))}</th>
          <th>${escapeHtml(t('evolution.baseline.table.model', '模型'))}</th>
          <th>${escapeHtml(t('evolution.regression.table.retained', '仍通过 / 上一版通过'))}</th>
          <th>${escapeHtml(t('evolution.regression.table.coverage', '覆盖率'))}</th>
          <th>${escapeHtml(t('evolution.regression.table.regressed', '退化的题'))}</th>
          <th>${escapeHtml(t('evolution.regression.table.fixed', '新修好'))}</th>
          <th>${escapeHtml(t('evolution.baselineTrend.table.when', '最近一次'))}</th>
        </tr></thead>
        <tbody>${rows}</tbody>
      </table>
      <div class="evo-stat-note">${escapeHtml(t(
        'evolution.regression.note',
        '只对照同一个（套件, fixture 指纹, provider, 模型）相邻两次带逐题结果的评测：换了题不接旧数字。覆盖率低于 {threshold}% 报警，以上只记 watch。',
      ).replace('{threshold}', String(REGRESSION_ALERT_COVERAGE)))}</div>
    </div>`;
}
