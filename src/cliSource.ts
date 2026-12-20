// src/cliSource.ts
// `pure source <ecosystem> [--source <url>] [--scope session|file] [--confirm]`
// CLI 入口：让 GUI 的 file 级换源降级提示能给出真正可执行的命令，而不是一句
// 不存在的 `pure --print 换源 ...`。会话档只打印将注入的环境变量；file 档必须
// 显式 --confirm 才会落盘，并走 sourceSwitcher 的 journal + 删键回滚契约。

import { MIRROR_SOURCES, type Ecosystem, type TrustTier } from './shared/mirrorSources';
import { switchPackageSource, type SwitchDeps } from './shared/node/sourceSwitcher';

interface ParsedSourceArgs {
  positional: string[];
  flags: Map<string, string[]>;
  bools: Set<string>;
}

const BOOLEAN_SOURCE_FLAGS = new Set(['confirm', 'dry-run', 'json', 'help']);

function parseSourceArgs(argv: string[]): ParsedSourceArgs {
  const positional: string[] = [];
  const flags = new Map<string, string[]>();
  const bools = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (!token.startsWith('--')) {
      positional.push(token);
      continue;
    }
    const eq = token.indexOf('=');
    const key = (eq >= 0 ? token.slice(2, eq) : token.slice(2)).trim();
    if (!key) continue;
    if (BOOLEAN_SOURCE_FLAGS.has(key)) {
      if (eq >= 0) {
        if (token.slice(eq + 1) !== 'false') bools.add(key);
      } else {
        bools.add(key);
      }
      continue;
    }
    let value = eq >= 0 ? token.slice(eq + 1) : '';
    if (eq < 0) {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        value = next;
        i += 1;
      }
    }
    const list = flags.get(key) ?? [];
    list.push(value);
    flags.set(key, list);
  }
  return { positional, flags, bools };
}

function usage(): string {
  return [
    '用法：pure source <生态> [--source <url|auto|default>] [--scope session|file] [--confirm]',
    '                     [--enabled-tier t0|t1|t2|t3]... [--dry-run] [--json]',
    '',
    '生态：' + Object.keys(MIRROR_SOURCES).join(', '),
    '',
    '示例：',
    '  pure source npm                                  # 会话档预览（只打印环境变量）',
    '  pure source npm --source https://registry.npmmirror.com',
    '  pure source npm --source https://registry.npmmirror.com --scope file --confirm',
    '',
    '说明：file 档会先写 ~/.pure/source-switch-journal.jsonl 再落盘；回滚是删键，不写回上游 URL。',
    '      不加 --confirm 只做计划，不写文件。--enabled-tier 用于显式解锁 T2/T3 源。',
  ].join('\n');
}

const VALID_TIERS: readonly TrustTier[] = ['t0', 't1', 't2', 't3'];

export async function runSourceCommand(argv: string[], deps: SwitchDeps = {}): Promise<number> {
  const parsed = parseSourceArgs(argv);
  if (parsed.bools.has('help') || parsed.positional.length === 0) {
    console.log(usage());
    return parsed.bools.has('help') ? 0 : 2;
  }
  const ecosystem = (parsed.flags.get('ecosystem')?.[0] ?? parsed.positional[0] ?? '').trim();
  if (!(ecosystem in MIRROR_SOURCES)) {
    console.error(`未知生态：${ecosystem || '（空）'}。可用：${Object.keys(MIRROR_SOURCES).join(', ')}`);
    return 1;
  }
  const scopeRaw = (parsed.flags.get('scope')?.[0] ?? 'session').trim();
  const scope = scopeRaw === 'file' ? 'file' : 'session';
  const source = (parsed.flags.get('source')?.[0] ?? parsed.positional[1] ?? 'auto').trim() || 'auto';
  const confirm = parsed.bools.has('confirm');
  const dryRun = parsed.bools.has('dry-run') || !confirm;
  const tiersRaw = [
    ...(parsed.flags.get('enabled-tier') ?? []),
    ...(parsed.flags.get('enabled-trust-tier') ?? []),
  ];
  const invalidTier = tiersRaw.find((t) => !VALID_TIERS.includes(t as TrustTier));
  if (invalidTier) {
    console.error(`未知信任分层：${invalidTier}。可用：${VALID_TIERS.join(', ')}`);
    return 1;
  }
  const enabledTiers = tiersRaw.length > 0 ? tiersRaw as TrustTier[] : undefined;

  const result = await switchPackageSource({
    ecosystem: ecosystem as Ecosystem,
    source,
    scope,
    dryRun,
    confirm,
    ...(enabledTiers ? { enabledTiers } : {}),
  }, deps);

  if (parsed.bools.has('json')) {
    console.log(JSON.stringify(result, null, 2));
    return result.ok ? 0 : 1;
  }
  if (result.summary) console.log(result.summary);
  if (result.error) console.error(`失败：${result.error}`);
  if (result.warnings.length > 0) {
    console.error('注意：');
    for (const w of result.warnings) console.error(`- ${w}`);
  }
  if (result.files && result.files.length > 0) {
    console.log('涉及文件：');
    for (const f of result.files) {
      console.log(`  ${f.path}（${f.fileExisted ? '已存在' : '将新建'}，旧值 ${f.previousValue ?? '（未配置）'} → 新值 ${f.newValue}）`);
    }
  }
  if (result.undoCommand) console.log(`回滚命令：${result.undoCommand}`);
  if (result.benchmark && result.benchmark.length > 0) {
    console.log('测速明细：');
    for (const b of result.benchmark) {
      console.log(`  ${b.ok ? 'OK  ' : b.skipped ? 'SKIP' : 'FAIL'} ${String(b.status ?? '-').padEnd(4)} ${String(b.ms).padStart(5)}ms  ${b.url}${b.skipped ? `（${b.skipped}）` : ''}`);
    }
  }
  return result.ok ? 0 : 1;
}
