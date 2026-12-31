// scripts/prefix-stability-report.ts
// P1-2：对标准观测文件（~/.pure/observations/app.jsonl）输出前缀稳定性统计。
//
// 用法：
//   bun run scripts/prefix-stability-report.ts                 # 默认读本机 app.jsonl
//   bun run scripts/prefix-stability-report.ts path/to/app.jsonl
//   bun run scripts/prefix-stability-report.ts --json          # 机器可读
//   bun run scripts/prefix-stability-report.ts --since 7       # 最近 7 天

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parsePromptObservations } from '../src/shared/promptObservability';
import {
  formatPrefixStabilityJson,
  formatPrefixStabilityReport,
  summarizePrefixStability,
} from '../src/shared/prefixStability';

function usage(): string {
  return [
    '用法: bun run scripts/prefix-stability-report.ts [app.jsonl 路径] [--json] [--since <天>] [--ttl-seconds <秒>]',
    '默认读取 ~/.pure/observations/app.jsonl，输出 Markdown 报告（--json 输出 JSON）；--ttl-seconds 默认 300（Anthropic ephemeral）。',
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
    if (arg === '--since') {
      const next = args[++i];
      const parsed = Number(next);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        console.error(`Invalid --since value: ${next ?? '(missing)'}`);
        process.exitCode = 1;
        return;
      }
      sinceDays = parsed;
      continue;
    }
    if (arg.startsWith('--since=')) {
      const parsed = Number(arg.slice('--since='.length));
      if (!Number.isFinite(parsed) || parsed <= 0) {
        console.error(`Invalid --since value: ${arg.slice('--since='.length)}`);
        process.exitCode = 1;
        return;
      }
      sinceDays = parsed;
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

  const cutoff = sinceDays === undefined ? undefined : Date.now() - sinceDays * 24 * 60 * 60 * 1000;
  const records = parsePromptObservations(raw).filter((record) => {
    if (cutoff === undefined) return true;
    const timestamp = record.type === 'agent_run'
      ? record.startedAt
      : record.type === 'prompt_assembly'
        ? record.timestamp
        : record.type === 'advice_applied'
          ? record.appliedAt
          : record.at;
    return typeof timestamp === 'number' && timestamp >= cutoff;
  });
  const summary = summarizePrefixStability(records, { ttlSeconds });
  console.log(json ? formatPrefixStabilityJson(summary) : formatPrefixStabilityReport(summary));
}

main();
