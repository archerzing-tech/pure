#!/usr/bin/env bun
// scripts/build-baseline-snapshot.ts
// 把 evals/ 下的真实 provider 报告折成仪表盘用的快照模块：
//
//   1. 只收**当前套件**的报告（suiteVersion 与 fixtureHash 都对得上）——旧套件的
//      数字与新套件不可比，混在一起会给出错误结论；被排除的报告如实列在
//      excluded 里，页面会说明为什么；
//   2. 产出 src/shared/baselineSnapshotData.ts（提交进仓库），所以设置页在浏览器
//      模式下也能显示发布口径的成绩——不需要读文件系统、不依赖 Tauri。
//
// 用法：bun run eval:snapshot

import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BASELINE_SUITE_VERSION, isBaselineCostPriced, orderBaselineRows, type BaselineProviderRow, type BaselineSnapshot } from '../src/shared/baseline';
import type { BaselineHistoryPoint } from '../src/shared/baselineHistory';
import { codingTaskFixtureHash } from '../src/evaluation/codingTaskBaseline';

const EVALS_DIR = 'evals';
const OUT_PATH = 'src/shared/baselineSnapshotData.ts';
// 逐版成绩的落点：JSON 是源（人可读、可 diff），TS 模块由它生成（页面要能静态进口）。
const HISTORY_PATH = 'evals/baseline-history.json';
const HISTORY_OUT_PATH = 'src/shared/baselineHistoryData.ts';
/** 历史点的总上限：每次评测追加一条，太老的点按时间淘汰。 */
const HISTORY_MAX_ENTRIES = 200;

interface RawReport {
  suiteVersion?: unknown;
  fixtureHash?: unknown;
  metadata?: { provider?: unknown; model?: unknown; gitRevision?: unknown; heldOut?: unknown };
  taskCount?: unknown;
  passAt1?: unknown;
  meanDurationMs?: unknown;
  estimatedCostUsd?: unknown;
  totalUsage?: { promptTokens?: unknown; cacheHitTokens?: unknown };
  tasks?: Array<{ taskId?: unknown; passAt1?: unknown; success?: unknown }>;
}

const num = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0);
const str = (value: unknown): string => (typeof value === 'string' ? value : '');

const rows: BaselineProviderRow[] = [];
const excluded: BaselineSnapshot['excluded'] = [];
/** 每行「哪些题过了」：回归检测只需题 id 集合，不带正文/输出。 */
const passedByRow = new Map<string, string[]>();

for (const name of readdirSync(EVALS_DIR).filter((entry) => entry.endsWith('.json')).sort()) {
  const reportPath = `evals/${name}`;
  let report: RawReport;
  try {
    report = JSON.parse(readFileSync(reportPath, 'utf8')) as RawReport;
  } catch {
    excluded.push({ report: reportPath, suiteVersion: 'unreadable' });
    continue;
  }
  // 只认套件报告：其它 JSON（记忆对照、临时产物）没有 suiteVersion + tasks。
  if (typeof report.suiteVersion !== 'string' || !Array.isArray(report.tasks)) continue;
  // P1-3 held-out 报告带着与 v5 相同的 suiteVersion（它复用同一套报告结构），
  // 只靠版本号认不出来。放行会让一份 3 题的留出报告作为 v5 真实基线行进表，
  // 而它测的是从未参与调优的题目——两行不可比。metadata.heldOut 是唯一的区分。
  if (report.metadata?.heldOut === true) {
    excluded.push({ report: reportPath, suiteVersion: `${report.suiteVersion} (held-out)` });
    continue;
  }
  if (report.suiteVersion !== BASELINE_SUITE_VERSION) {
    excluded.push({ report: reportPath, suiteVersion: report.suiteVersion });
    continue;
  }
  const provider = str(report.metadata?.provider) || 'unknown';
  const model = str(report.metadata?.model);
  passedByRow.set(
    `${provider}\u0000${model}`,
    (Array.isArray(report.tasks) ? report.tasks : [])
      .filter((task) => task && task.passAt1 === true && typeof task.taskId === 'string')
      .map((task) => task.taskId as string),
  );
  rows.push({
    provider,
    model,
    gitRevision: str(report.metadata?.gitRevision) || '(uncommitted)',
    passAt1: num(report.passAt1),
    taskCount: num(report.taskCount),
    meanDurationMs: num(report.meanDurationMs),
    estimatedCostUsd: num(report.estimatedCostUsd),
    promptTokens: num(report.totalUsage?.promptTokens),
    cacheHitTokens: num(report.totalUsage?.cacheHitTokens),
    report: reportPath,
  });
}

// 便宜的在最前：一眼看出哪个模型/网关更省。**未定价的排最后**——成本 0 是
// 「没测到」（provider 不回 usage / 没有价目表），不是免费的证明。
const ordered = orderBaselineRows(rows);

const snapshot: BaselineSnapshot = {
  suiteVersion: BASELINE_SUITE_VERSION,
  fixtureHash: codingTaskFixtureHash(),
  generatedAt: new Date().toISOString(),
  rows: ordered,
  excluded,
};

const header = `// src/shared/baselineSnapshotData.ts
// 由 \`bun run eval:snapshot\` 生成，不要手改。
// 数据源：evals/ 下与套件 ${BASELINE_SUITE_VERSION} 匹配的真实 provider 报告。
// 重新生成：跑完 \`bun run eval:baseline -- --agent <provider> --report evals/<name>.json\`
// 之后执行 \`bun run eval:snapshot\`（发布流程的一部分，见 evals/BASELINE.md）。

import type { BaselineSnapshot } from './baseline';

`;

writeFileSync(OUT_PATH, `${header}export const BASELINE_SNAPSHOT: BaselineSnapshot = ${JSON.stringify(snapshot, null, 2)};\n`, 'utf8');

// 逐版记录：把这次快照的（provider, model, pass@1, 题数）追加成一条历史点。
// 套件版本与 fixture 指纹一起存，读数侧据此把不可比的两段断开（见
// src/shared/baselineHistory.ts）。已有的点原样保留——历史是累积的，不是覆盖。
const point: BaselineHistoryPoint = {
  generatedAt: snapshot.generatedAt,
  suiteVersion: snapshot.suiteVersion,
  fixtureHash: snapshot.fixtureHash,
  rows: ordered.map((row) => ({
    provider: row.provider,
    model: row.model,
    passAt1: row.passAt1,
    taskCount: row.taskCount,
    passed: passedByRow.get(`${row.provider}\u0000${row.model}`) ?? [],
  })),
};
let history: BaselineHistoryPoint[] = [];
if (existsSync(HISTORY_PATH)) {
  try {
    const parsed: unknown = JSON.parse(readFileSync(HISTORY_PATH, 'utf8'));
    if (Array.isArray(parsed)) history = parsed as BaselineHistoryPoint[];
  } catch {
    // 文件坏了不阻塞发布：从这一条重新开始，旧点已在 git 历史里。
  }
}
const appended = [...history, point].slice(-HISTORY_MAX_ENTRIES);
writeFileSync(HISTORY_PATH, `${JSON.stringify(appended, null, 2)}\n`, 'utf8');
writeFileSync(
  HISTORY_OUT_PATH,
  `// src/shared/baselineHistoryData.ts\n// 由 \`bun run eval:snapshot\` 从 evals/baseline-history.json 生成，不要手改。\n// 每次生成追加一条「这一版考了多少分」的历史点，供仪表盘画逐版趋势。\n\nimport type { BaselineHistoryPoint } from './baselineHistory';\n\nexport const BASELINE_HISTORY: BaselineHistoryPoint[] = ${JSON.stringify(appended, null, 2)};\n`,
  'utf8',
);

console.log(`Wrote ${OUT_PATH}`);
console.log(`Wrote ${HISTORY_PATH} (${appended.length} point(s))`);
console.log(`Wrote ${HISTORY_OUT_PATH}`);
console.log(`  ${rows.length} row(s) for ${BASELINE_SUITE_VERSION} (fixtureHash ${snapshot.fixtureHash})`);
for (const row of ordered) {
  const cost = isBaselineCostPriced(row) ? `$${row.estimatedCostUsd.toFixed(4)}` : 'unpriced';
  console.log(`  - ${row.provider}/${row.model} ${row.passAt1}/${row.taskCount} @ ${row.gitRevision} (${cost})`);
}
if (excluded.length > 0) {
  console.log(`  excluded ${excluded.length} report(s) from other suites:`);
  for (const entry of excluded) console.log(`  - ${entry.report} (${entry.suiteVersion})`);
}
