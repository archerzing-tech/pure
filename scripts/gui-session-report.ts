#!/usr/bin/env bun
// scripts/gui-session-report.ts
// GUI 回合度量：把「耗时 / token / 工具调用 / 重复命令」从会话落盘里算成一张表。
//
// 数据全部来自真机会话（`~/.pure/sessions/<id>/stats.json` 的 turnTimings +
// events.jsonl 的 turn_messages），不读模型自述：判一个 agent 有没有绕圈、有
// 没有浪费，靠的是它实际调了多少次工具、重复了几次同一条命令、每回合向网关
// 付了多少 prompt token。
//
// 用法：
//   bun run scripts/gui-session-report.ts                  # 最近一个会话
//   bun run scripts/gui-session-report.ts --session <id|路径> [--json]
//   bun run scripts/gui-session-report.ts --run            # 真机复跑三连任务后出报告
//
// `--run` 需要 GUI 已在跑（`bun run gui`），且当前系统授予了辅助功能权限
// （gui-probe 靠 AX 打字 + 回车）。三连任务与 2026-12-10 评测同款：做小游戏 →
// 汇总 agent 技术 → 审一个预算模块；产物落在 GUI 自己的工作区里。
//
// 第三步要审的文件不在 GUI 沙箱工作区里（它看不到仓库），所以发第三条之前
// 把 `providers.ts` 与它的测试拷进 `<workspace>/tmp/pure-eval/review/`。
// 工作区目录名是会话 id 的 hex：`~/.pure/workspace/<hex(session_…)>/`。

import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { estimateCostUsd, type TokenUsage } from '../src/shared/usage';

type Budget = { promptTokens: number; completionTokens: number; cacheHitTokens?: number; cacheMissTokens?: number };

type TurnTiming = { ts: number; totalMs: number; ttftMs: number; usage?: Budget };

type Event = {
  kind?: string;
  payload?: {
    messages?: Array<{ role?: string; toolCalls?: Array<{ function?: { name?: string; arguments?: string } }> }>;
    usage?: Budget;
    totalMs?: number;
  };
};

const sessionsRoot = join(process.env.HOME ?? '', '.pure', 'sessions');

const TRIPLE = [
  {
    name: '小游戏',
    prompt: '帮我用 HTML+CSS+JS 在 tmp/pure-eval/snake/index.html 做一个能直接双击打开的贪吃蛇小游戏：方向键控制、吃到食物加分、撞墙或撞自己就结束并能一键重开。做完自己验证一下文件确实能跑。',
    expect: 'index.html',
  },
  {
    name: '技术汇总',
    prompt: '接着做第二件事：汇总一下截至 2026 年 12 月最新的 AI agent 技术，写到 tmp/pure-eval/agent-tech-2026-12.md。重点讲工具调用、上下文工程、多智能体编排、评测这几块最近真正变了什么，关键结论给出来源链接。',
    expect: 'agent-tech',
  },
  {
    name: '代码审查',
    prompt: '接着做第三件事：代码仓审查。审查 tmp/pure-eval/review/src/shared/providers.ts（配套测试在同目录 providers.test.ts），重点是窗口预算/输出预留/安全余量的分配逻辑。输出 tmp/pure-eval/review-providers.md：每个问题写清证据（行号+代码片段）、为什么是问题、影响与优先级；没问题的地方也别硬凑。',
    expect: 'review-providers',
  },
];

const argValue = (name: string): string | undefined => {
  const eq = process.argv.find((a) => a.startsWith(`${name}=`));
  if (eq) return eq.slice(name.length + 1);
  const i = process.argv.indexOf(name);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : undefined;
};

function latestSession(): string {
  const dirs = readdirSync(sessionsRoot)
    .filter((d) => d.startsWith('session_'))
    .map((d) => join(sessionsRoot, d))
    .filter((p) => {
      try {
        return statSync(join(p, 'stats.json')).isFile();
      } catch {
        return false;
      }
    })
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
  if (!dirs.length) throw new Error(`没有可用会话：${sessionsRoot}`);
  return dirs[0];
}

function resolveSession(arg: string | undefined): string {
  if (!arg) return latestSession();
  if (arg.includes('/')) return arg;
  return join(sessionsRoot, arg);
}

/** 同一会话里重复执行同一条命令的次数（空白归一化后比较）。 */
function duplicateCommands(events: Event[]): Array<{ cmd: string; count: number }> {
  const seen = new Map<string, number>();
  for (const e of events) {
    if (e.kind !== 'turn_messages') continue;
    for (const m of e.payload?.messages ?? []) {
      for (const tc of m.toolCalls ?? []) {
        if (tc.function?.name !== 'execute_command') continue;
        // arguments 是 JSON 字符串：取 command 字段再归一化，否则同一命令的
        // 不同引号/缩进会被当成两条，重复计数就失去意义了。
        const raw = tc.function.arguments ?? '';
        let cmd = raw;
        try {
          const parsed = JSON.parse(raw) as { command?: unknown };
          if (typeof parsed.command === 'string') cmd = parsed.command;
        } catch {
          // 非法 JSON（截断写入）就按原文比较
        }
        cmd = cmd.replace(/\s+/g, ' ').trim().slice(0, 120);
        seen.set(cmd, (seen.get(cmd) ?? 0) + 1);
      }
    }
  }
  return [...seen.entries()]
    .filter(([, n]) => n > 1)
    .map(([cmd, count]) => ({ cmd, count }))
    .sort((a, b) => b.count - a.count);
}

function toolBreakdown(events: Event[]): { total: number; byName: Array<[string, number]> } {
  const byName = new Map<string, number>();
  let total = 0;
  for (const e of events) {
    if (e.kind !== 'turn_messages') continue;
    for (const m of e.payload?.messages ?? []) {
      for (const tc of m.toolCalls ?? []) {
        const name = tc.function?.name ?? 'unknown';
        total++;
        byName.set(name, (byName.get(name) ?? 0) + 1);
      }
    }
  }
  return { total, byName: [...byName.entries()].sort((a, b) => b[1] - a[1]) };
}

function fmtTokens(n: number): string {
  return n.toLocaleString('en-US');
}

/** GUI 沙箱工作区：目录名是会话 id 的 hex 编码。 */
function guiWorkspaceFor(sessionDir: string): string {
  const id = sessionDir.split('/').pop() ?? '';
  return join(process.env.HOME ?? '', '.pure', 'workspace', Buffer.from(id).toString('hex'));
}

/**
 * 会话真正结束过几个回合：只认 events.jsonl 里的 `turn_settled`。
 * stats.json 的 turnTimings 会在回合结束前就出现条目（task 3 实测：条目
 * 在，usage 为空），拿它当结束信号会提前发下一条、打断上一条；事件是唯一
 * 由引擎在回合终态时写出的信号。读不到返回 -1。
 */
function settledTurns(dir: string): number {
  try {
    const raw = readFileSync(join(dir, 'events.jsonl'), 'utf8');
    return raw.split('"kind":"turn_settled"').length - 1;
  } catch {
    return -1;
  }
}

/**
 * 等这一回合真正结束。探针只负责把话打进去，它在输入框回显出现 expect 时
 * 就退出——那不是任务完成，而是刚开始生成；拿它计耗时会得出「58s 做完一个
 * 小游戏」并让下一条消息打断上一条。回合结束的唯一可靠信号是会话 stats.json
 * 里多出一条 turnTiming。
 */
async function waitForSettledTurn(dir: string, baseline: number, timeoutMs: number): Promise<number> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const settled = settledTurns(dir);
    if (settled > baseline) return settled;
    await Bun.sleep(2_000);
  }
  return turnCount(dir);
}

/** 新会话要靠「出现新的 session 目录」来认，旧会话的回合数不可用。 */
async function waitForNewSession(known: Set<string>, timeoutMs: number): Promise<string | undefined> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const fresh = readdirSync(sessionsRoot)
      .filter((d) => d.startsWith('session_') && !known.has(d))
      .map((d) => join(sessionsRoot, d))
      .filter((p) => existsSync(join(p, 'stats.json')))
      .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
    if (fresh.length) return fresh[0];
    await Bun.sleep(1_000);
  }
  return undefined;
}

/** 把审查夹具放进当前会话的 GUI 工作区（只在第三条任务前调用）。 */
function seedReviewFixture(sessionDir: string): void {
  const workspace = guiWorkspaceFor(sessionDir);
  const target = join(workspace, 'tmp', 'pure-eval', 'review', 'src', 'shared');
  mkdirSync(target, { recursive: true });
  for (const name of ['providers.ts']) {
    copyFileSync(join('src', 'shared', name), join(target, name));
  }
  for (const name of ['__tests__/providers.test.ts']) {
    mkdirSync(join(target, '__tests__'), { recursive: true });
    copyFileSync(join('src', 'shared', name), join(target, name));
  }
}

async function main(): Promise<void> {
  if (process.argv.includes('--run')) {
    // 复跑：一次只发一条，等会话多出一条回合再发下一条（同会话累积，符合真机）。
    const before = new Set(readdirSync(sessionsRoot).filter((d) => d.startsWith('session_')));
    let sessionDir: string | undefined;
    for (let i = 0; i < TRIPLE.length; i++) {
      const t = TRIPLE[i];
      // 第三条任务的文件不在沙箱里：发之前拷进当前会话的工作区。
      if (t.name === '代码审查' && sessionDir) seedReviewFixture(sessionDir);
      const baseline = sessionDir ? settledTurns(sessionDir) : 0;
      const args = ['run', 'scripts/gui-probe.ts', '--prompt', t.prompt, '--expect', t.expect,
        // 探针只负责发送：等 20s 拿到截图就退，回合是否结束由回合数判定。
        '--timeout', '20000', '--out', `tmp/gui-eval/shot-${i + 1}.png`];
      if (i === 0) args.push('--new-chat');
      const started = Date.now();
      const proc = Bun.spawnSync(['bun', ...args], { stdout: 'inherit', stderr: 'inherit' });
      if (proc.exitCode !== 0) console.error(`[${t.name}] 探针未命中 expect（措辞变化），消息已发出，继续等待落盘`);
      sessionDir = sessionDir ?? await waitForNewSession(before, 900_000);
      if (!sessionDir) {
        console.error('[小游戏] 没等到新会话，复跑中止');
        break;
      }
      const settled = await waitForSettledTurn(sessionDir, baseline, 900_000);
      const elapsed = Math.round((Date.now() - started) / 1000);
      console.error(`[${t.name}] ${elapsed}s，回合数 ${settled}`);
      if (settled <= baseline) console.error(`[${t.name}] 等满 15 分钟仍未落盘，按超时继续`);
    }
    console.error(`会话：${sessionDir ?? '(未创建)'}`);
  }

  const dir = resolveSession(argValue('--session'));
  const stats = JSON.parse(readFileSync(join(dir, 'stats.json'), 'utf8')) as {
    provider?: string;
    usage?: Budget;
    turnTimings?: TurnTiming[];
  };
  const events = readFileSync(join(dir, 'events.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as Event];
      } catch {
        return []; // 半行（进程被杀时的截断写入）不该让整份统计失败
      }
    });

  const provider = stats.provider ?? 'deepseek-openai';
  const turns = stats.turnTimings ?? [];
  const totalUsage = stats.usage ?? { promptTokens: 0, completionTokens: 0 };
  const miss = totalUsage.cacheMissTokens ?? totalUsage.promptTokens ?? 0;
  const hit = totalUsage.cacheHitTokens ?? 0;
  const cost = estimateCostUsd({ ...totalUsage } as TokenUsage, provider);
  const tools = toolBreakdown(events);
  const dups = duplicateCommands(events);

  if (process.argv.includes('--json')) {
    console.log(JSON.stringify({
      session: dir,
      provider,
      turns: turns.map((t) => ({
        secs: Math.round(t.totalMs / 100) / 10,
        ttftMs: t.ttftMs,
        promptTokens: t.usage?.promptTokens ?? 0,
        completionTokens: t.usage?.completionTokens ?? 0,
        costUsd: estimateCostUsd(t.usage as TokenUsage | undefined, provider),
      })),
      totalUsage,
      costUsd: cost,
      toolCalls: tools,
      duplicateCommands: dups,
    }, null, 2));
    return;
  }

  console.log(`会话：${dir}`);
  console.log(`模型：${provider}`);
  console.log('');
  console.log('| # | 耗时 | 首字 | prompt | 输出 | 缓存命中 | 花费 |');
  console.log('|---|-----:|-----:|-------:|-----:|---------:|-----:|');
  turns.forEach((t, i) => {
    const p = t.usage?.promptTokens ?? 0;
    const m = t.usage?.cacheMissTokens ?? p;
    console.log(`| ${i + 1} | ${(t.totalMs / 1000).toFixed(0)}s | ${t.ttftMs}ms | ${fmtTokens(p)} | ${fmtTokens(t.usage?.completionTokens ?? 0)} | ${p ? (((p - m) / p) * 100).toFixed(1) : '0'}% | $${estimateCostUsd(t.usage as TokenUsage | undefined, provider).toFixed(4)} |`);
  });
  console.log('');
  console.log(`合计：prompt ${fmtTokens(totalUsage.promptTokens ?? 0)}（缓存命中 ${fmtTokens(hit)} / 新输入 ${fmtTokens(miss)}），输出 ${fmtTokens(totalUsage.completionTokens ?? 0)}，≈$${cost.toFixed(4)}`);
  console.log(`工具调用：${tools.total} 次 — ${tools.byName.map(([n, c]) => `${n} ${c}`).join('，')}`);
  console.log(dups.length
    ? `重复命令：${dups.length} 条 — ${dups.map((d) => `${d.count}× ${d.cmd}`).join('；')}`
    : '重复命令：无（没有同一条命令被执行两次以上）');
}

await main();
