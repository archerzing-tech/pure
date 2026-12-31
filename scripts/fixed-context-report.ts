// scripts/fixed-context-report.ts
// 阶段 0：对标准观测文件（~/.pure/observations/app.jsonl）输出固定上下文基线。
//
// 用法：
//   bun run scripts/fixed-context-report.ts
//   bun run scripts/fixed-context-report.ts path/to/app.jsonl
//   bun run scripts/fixed-context-report.ts --json
//   bun run scripts/fixed-context-report.ts --since 7 --ttl-seconds 300

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parsePromptObservations } from '../src/shared/promptObservability';
import {
  formatFixedContextJson,
  formatFixedContextReport,
  summarizeFixedContext,
} from '../src/shared/fixedContextReport';

function usage(): string {
  return [
    '用法: bun run scripts/fixed-context-report.ts [app.jsonl 路径] [--json] [--since <天>] [--ttl-seconds <秒>]',
    '默认读取 ~/.pure/observations/app.jsonl，--ttl-seconds 默认 300（Anthropic ephemeral）；0 表示只输出间隔分布。',
  ].join('\n');
}

function main(): void {
  const args = process.argv.slice(2);
  let filePath = join(homedir(), '.pure', 'observations', 'app.jsonl');
  let json = false;
  let sinceDays: number | undefined;
  let ttlSeconds = 300;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--help' || arg === '-h') {
      console.log(usage());
      return;
    }
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg === '--since' || arg.startsWith('--since=')) {
      const value = arg === '--since' ? args[++i] : arg.slice('--since='.length);
      const parsed = Number(value);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        console.error(`Invalid --since value: ${value ?? '(missing)'}`);
        process.exitCode = 1;
        return;
      }
      sinceDays = parsed;
      continue;
    }
    if (arg === '--ttl-seconds' || arg.startsWith('--ttl-seconds=')) {
      const value = arg === '--ttl-seconds' ? args[++i] : arg.slice('--ttl-seconds='.length);
      const parsed = Number(value);
      if (!Number.isFinite(parsed) || parsed < 0) {
        console.error(`Invalid --ttl-seconds value: ${value ?? '(missing)'}`);
        process.exitCode = 1;
        return;
      }
      ttlSeconds = parsed;
      continue;
    }
    if (arg.startsWith('-')) {
      console.error(`Unknown option: ${arg}`);
      process.exitCode = 1;
      return;
    }
    filePath = arg;
  }

  let raw: string;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch (err) {
    console.error(`Cannot read observations file: ${filePath}`);
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
    return;
  }

  const records = parsePromptObservations(raw);
  const summary = summarizeFixedContext(records, { ttlSeconds, sinceDays });
  console.log(json ? formatFixedContextJson(summary) : formatFixedContextReport(summary));
}

main();
