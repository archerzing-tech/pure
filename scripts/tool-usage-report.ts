// scripts/tool-usage-report.ts
// P0-3：对标准观测文件（~/.pure/observations/app.jsonl）输出工具使用面统计。
//
// 用法：
//   bun run scripts/tool-usage-report.ts                      # 默认读本机 app.jsonl
//   bun run scripts/tool-usage-report.ts path/to/app.jsonl
//   bun run scripts/tool-usage-report.ts --json               # 机器可读
//   bun run scripts/tool-usage-report.ts --since 7            # 最近 7 天

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parsePromptObservations } from '../src/shared/promptObservability';
import { formatToolUsageJson, formatToolUsageReport, summarizeToolUsage } from '../src/shared/toolUsage';

function usage(): string {
  return [
    '用法: bun run scripts/tool-usage-report.ts [app.jsonl 路径] [--json] [--since <天>]',
    '默认读取 ~/.pure/observations/app.jsonl，输出 Markdown 表格（--json 输出 JSON）。',
  ].join('\n');
}

function main(): void {
  const args = process.argv.slice(2);
  let filePath = join(homedir(), '.pure', 'observations', 'app.jsonl');
  let json = false;
  let sinceDays: number | undefined;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--json') {
      json = true;
    } else if (arg === '--since') {
      const raw = args[++i];
      const days = Number(raw);
      if (!raw || !Number.isFinite(days) || days < 0) {
        console.error(`--since 需要非负天数，收到: ${raw ?? '(空)'}`);
        process.exitCode = 1;
        return;
      }
      sinceDays = days;
    } else if (arg === '--help' || arg === '-h') {
      console.log(usage());
      return;
    } else if (arg.startsWith('--')) {
      console.error(`未知参数: ${arg}\n${usage()}`);
      process.exitCode = 1;
      return;
    } else {
      filePath = arg;
    }
  }

  let raw: string;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch (error) {
    console.error(`读不到观测文件 ${filePath}: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
    return;
  }

  const records = parsePromptObservations(raw);
  const summary = summarizeToolUsage(
    records,
    sinceDays !== undefined ? { since: Date.now() - sinceDays * 24 * 60 * 60 * 1000 } : {},
  );
  console.log(json ? formatToolUsageJson(summary) : formatToolUsageReport(summary));
}

main();
