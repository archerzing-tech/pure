// scripts/compare-harness-arms.ts
// P4-2：同模型同任务对照 readout。默认跑 pure 与裸 loop 两臂（机制可复现子集）：
// 同一 provider/model、同一 fixture、同一验收命令、同一工具适配器，唯一差异是
// 前者走完整 CodingAgent/Harness，后者只走最小 ReAct 循环。Claude Code / Codex
// 只有同模型同端点可复现时才可进表；本脚本没有把它们的独立凭证伪装成同模型读数。
//
// 用法：
//   bun run eval:harness -- --tasks fix-take-top-off-by-one,add-normalize-slug,refactor-parse-port --out evals/harness-comparison.json
//   bun run eval:harness -- --model deepseek-v4-flash --provider deepseek-openai --arms pure,bare-loop

import { execSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, resolveOverrideSecretKey } from '../src/cliConfig';
import { customProviderFor, defaultModelFor } from '../src/shared/providers';
import { CODING_TASK_FIXTURES, codingTaskFixtureHash, evaluateCodingTask, type CodingTaskFixture } from '../src/evaluation/codingTaskBaseline';
import { FRONTIER_TASK_FIXTURES } from '../src/evaluation/codingTaskFrontierFixtures';
import { createAdapter, runCodingAgentEvaluationTask } from '../src/evaluation/codingAgentExecutor';
import { runBareLoop } from '../src/evaluation/bareLoopAgent';
import {
  buildHarnessComparisonReport,
  formatHarnessComparisonReport,
  summarizeHarnessArm,
  HARNESS_ARMS,
  type HarnessArmId,
  type HarnessArmReport,
} from '../src/evaluation/harnessComparison';
import { NodeToolAdapter } from '../src/adapter/node/NodeToolAdapter';

const argv = process.argv.slice(2);
function flagValue(name: string): string | undefined {
  const index = argv.indexOf(`--${name}`);
  if (index < 0) return undefined;
  const value = argv[index + 1];
  return value && !value.startsWith('--') ? value : undefined;
}

const DEFAULT_TASK_IDS = ['fix-take-top-off-by-one', 'add-normalize-slug', 'refactor-parse-port'];
const outPath = flagValue('out');
const taskArg = flagValue('tasks');
const providerArg = flagValue('provider');
const modelArg = flagValue('model');
const baseUrlArg = flagValue('base-url');
const armsArg = flagValue('arms');

const taskIds = (taskArg ? taskArg.split(',') : DEFAULT_TASK_IDS).map((id) => id.trim()).filter(Boolean);
const allFixtures = new Map<string, CodingTaskFixture>(
  [...CODING_TASK_FIXTURES, ...FRONTIER_TASK_FIXTURES].map((fixture) => [fixture.id, fixture]),
);
const selectedTasks = taskIds.map((id) => {
  const fixture = allFixtures.get(id);
  if (!fixture) throw new Error(`unknown fixture id: ${id}`);
  return fixture;
});

const requestedArms = new Set(
  (armsArg ? armsArg.split(',') : ['pure', 'bare-loop']).map((arm) => arm.trim()).filter(Boolean),
);
for (const arm of requestedArms) {
  if (!(HARNESS_ARMS as readonly string[]).includes(arm)) throw new Error(`unknown arm: ${arm}`);
}

const baseConfig = loadConfig();
if (!baseConfig && !modelArg) throw new Error('no ~/.pure/config.json; pass --model/--provider/--base-url');
const provider = providerArg ?? baseConfig?.provider ?? 'custom001';
const custom = customProviderFor(baseConfig?.customProviders, provider);
const model = modelArg ?? baseConfig?.model ?? custom?.defaultModel ?? defaultModelFor(provider);
const baseURL = baseUrlArg ?? custom?.baseURL;
const apiKey = custom?.apiKey
  || resolveOverrideSecretKey(provider)
  || process.env.PURE_EVAL_API_KEY
  || process.env.DEEPSEEK_API_KEY
  || process.env.DASHSCOPE_API_KEY
  || process.env.ZHIPU_API_KEY;

if (!custom && !baseURL && !['deepseek-openai', 'deepseek-anthropic', 'qwen', 'glm'].includes(provider)) {
  throw new Error(`provider ${provider} has no baseURL; pass --base-url or configure it in ~/.pure/config.json`);
}

// 用 fileURLToPath 而不是 URL.pathname：Windows 上后者给 `/C:/...`，resolve 出来的
// cwd 拼错会让 git rev-parse 直接失败（sync-default-agents-md.ts 同款判例）。
const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const revision = execSync('git rev-parse --short HEAD', { cwd: ROOT, encoding: 'utf8' }).trim();
const executorOptions = { provider, model, apiKey, baseURL };

const EXTERNAL_UNAVAILABLE_REASON: Record<'claude-code' | 'codex', string> = {
  'claude-code': '外部 Claude Code CLI 无法保证与当前模型共用同一端点/凭证；本轮不把跨模型读数混入对照',
  codex: '本机未配置可与当前模型共用同一端点的 Codex CLI；本轮不把跨模型读数混入对照',
};

function isExternalArm(arm: HarnessArmId): arm is 'claude-code' | 'codex' {
  return arm === 'claude-code' || arm === 'codex';
}

async function runBareLoopTask(task: CodingTaskFixture, workspace: string) {
  const sessionId = `eval-bare-${task.id}-${Date.now().toString(36)}`;
  const tools = new NodeToolAdapter({ workspace, sessionId });
  const llm = createAdapter(executorOptions);
  const result = await runBareLoop(llm, tools, task.prompt);
  return { usage: result.usage, toolCalls: result.toolCalls, turns: result.turns };
}

const armReports: HarnessArmReport[] = [];
for (const arm of HARNESS_ARMS) {
  if (isExternalArm(arm)) {
    armReports.push({
      arm,
      summary: summarizeHarnessArm(arm, [], EXTERNAL_UNAVAILABLE_REASON[arm]),
      tasks: [],
    });
    continue;
  }
  if (!requestedArms.has(arm)) {
    armReports.push({
      arm,
      summary: summarizeHarnessArm(arm, [], '本次 --arms 未请求该臂'),
      tasks: [],
    });
    continue;
  }

  const results = [];
  for (const task of selectedTasks) {
    const result = await evaluateCodingTask(task, {
      agent: arm === 'pure'
        ? ({ task: selected, workspace }) => runCodingAgentEvaluationTask(selected, workspace, executorOptions)
        : ({ task: selected, workspace }) => runBareLoopTask(selected, workspace),
    });
    results.push(result);
    const turns = result.agent?.turns ?? '?';
    const tools = result.agent?.toolCalls ?? '?';
    console.log(`${arm.padEnd(9)} ${result.status.padEnd(11)} ${task.id} turns=${turns} tools=${tools} ${(result.durationMs / 1000).toFixed(1)}s`);
  }
  armReports.push({
    arm,
    summary: summarizeHarnessArm(arm, results),
    tasks: results,
  });
}

const report = buildHarnessComparisonReport({
  generatedAt: new Date().toISOString(),
  revision,
  provider,
  model,
  taskIds,
  fixtureHash: codingTaskFixtureHash(selectedTasks),
  arms: armReports,
});
const markdown = formatHarnessComparisonReport(report);
console.log('');
console.log(markdown);

if (outPath) {
  const target = resolve(outPath);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  console.log(`report: ${target}`);
}
