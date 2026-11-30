#!/usr/bin/env bun
// scripts/symbolize-gui-stacks.ts
// 把 Windows 主线程栈台账里的 `pure.exe+0x偏移` 还原成函数名。
//
// 为什么需要独立一步：Rust 侧只保证「模块名+偏移」（见
// src-tauri/src/main_thread_sampler.rs），符号在发布流水线的 `gui-windows-pdb`
// workflow artifact 里，和日志不在同一台机器上。手工做这件事要记得三件事——
// artifact 只有 PDB（没有 exe 就喂不动 symbolizer）、地址是模块内 RVA（必须
// `--relative-address`）、下载的 PDB 要与故障构建同一次——脚本把它们固定下来。
//
// 产物：`<log>.symbolized.log`（原日志的副本，pure.exe 帧补上 `(函数名)`，其余行原样），
// 以及 stdout 上的偏移→符号表（带文件:行与出现次数）。system DLL 帧不在这里解析：
// 那要用微软符号服务器 + 对应系统的 DLL，脚本不猜。
//
// 用法：
//   bun run symbols:gui -- --exe <pure.exe> [--pdb <pure.pdb>] [--log <gui_errors.log>]
//                       [--out <out.log>] [--module pure.exe] [--symbolizer llvm-symbolizer]
//   bun run symbols:gui -- --run <gh-run-id> --exe <pure.exe> [...]   # 取该次构建的 PDB
//   bun run symbols:gui -- --latest --exe <pure.exe> [...]            # 取最近一次成功的 release
//
// 前置：
//   - `llvm-symbolizer`（LLVM ≥ 14，需要 `--output-style=JSON`）。macOS：`brew install llvm`；
//     Windows：`winget install LLVM.LLVM`；也可用 `--symbolizer` 指绝对路径。
//   - `--run` / `--latest` 需要已登录的 `gh`（`gh auth status`）。
//   - exe 取自出故障机器上的安装目录（NSIS 默认 `%LOCALAPPDATA%\pure\pure.exe`），
//     必须与 PDB 同一次构建；把 PDB 放到 exe 同目录最省事。
//
// 退出码：0 = 已产出标注文件（含部分偏移未解析）；2 = 用法 / 工具 / 下载 / 读文件错误。

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import {
  annotateStackLog,
  collectModuleOffsets,
  formatSymbolTable,
  parseStackLogLine,
  parseSymbolizerJson,
} from '../src/shared/guiStackSymbols';

const argv = process.argv.slice(2);
const argValue = (name: string): string | undefined => {
  const eq = argv.find((a) => a.startsWith(`${name}=`));
  if (eq) return eq.slice(name.length + 1);
  const index = argv.indexOf(name);
  return index >= 0 && index + 1 < argv.length ? argv[index + 1] : undefined;
};
const hasFlag = (name: string): boolean => argv.includes(name);

function fail(message: string): never {
  console.error(message);
  process.exit(2);
}

const expandHome = (path: string): string =>
  path === '~' || path.startsWith('~/') ? join(homedir(), path.slice(1)) : path;

const logPath = resolve(expandHome(argValue('--log') ?? '~/.pure/gui_errors.log'));
const exePath = argValue('--exe') ? resolve(expandHome(argValue('--exe') as string)) : undefined;
const moduleName = argValue('--module') ?? 'pure.exe';
const runId = argValue('--run');
const latest = hasFlag('--latest');

if (!existsSync(logPath)) {
  fail(`读不到台账：${logPath}\n先在有故障的 Windows 机器上取 ~/.pure/gui_errors.log。`);
}
if (!exePath) {
  fail(
    '缺少 --exe。llvm-symbolizer 需要 COFF 映像（不能只喂 PDB）：\n' +
      '  从故障机器安装目录取 pure.exe（NSIS 默认 %LOCALAPPDATA%\\pure\\pure.exe），\n' +
      '  与 --pdb / --run 下载的 pure.pdb 同目录放一起即可。',
  );
}
if (!existsSync(exePath)) fail(`找不到 exe：${exePath}`);
if (runId && latest) fail('--run 与 --latest 只能二选一。');

// ── 取 PDB（可选）──────────────────────────────────────────────────────────
const repoRoot = join(import.meta.dirname, '..');

function findPdbs(dir: string, found: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      findPdbs(full, found);
    } else if (entry.name.toLowerCase().endsWith('.pdb')) {
      found.push(full);
    }
  }
  return found;
}

/** artifact 里可能有多个 PDB（GUI 与 CLI 各一份），优先取与 exe 同名的。 */
function findPdbForExe(dir: string, exe: string): string | undefined {
  const wanted = basename(exe).replace(/\.exe$/i, '.pdb').toLowerCase();
  const pdbs = findPdbs(dir);
  return pdbs.find((pdb) => basename(pdb).toLowerCase() === wanted) ?? pdbs[0];
}

function latestReleaseRunId(): string {
  let raw: string;
  try {
    raw =    execFileSync(
      'gh',
      ['run', 'list', '--workflow=release.yml', '--status', 'success', '--limit', '1', '--json', 'databaseId'],
      { encoding: 'utf8', cwd: repoRoot },
    );
  } catch (error) {
    fail(`取最近一次 release run 失败（gh 未安装或未登录？）：${error instanceof Error ? error.message : String(error)}`);
  }
  const parsed = JSON.parse(raw) as Array<{ databaseId?: number }>;
  const id = parsed[0]?.databaseId;
  if (!id) fail('没有成功的 release run。用 --run <id> 指定一次构建。');
  return String(id);
}

function downloadPdb(id: string, exe: string): string {
  const dest = join(repoRoot, 'src-tauri', 'target', 'symbols', `gui-windows-pdb-${id}`);
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(dest, { recursive: true });
  try {
    execFileSync('gh', ['run', 'download', id, '-n', 'gui-windows-pdb', '-D', dest], {
      stdio: 'inherit',
      cwd: repoRoot,
    });
  } catch {
    fail(
      `下载 gui-windows-pdb（run ${id}）失败。\n` +
        '  - artifact 默认只留 90 天；过期就只能用该次构建自己归档的 PDB。\n' +
        '  - 确认登录：gh auth status；看可用 run：gh run list --workflow=release.yml --limit 5',
    );
  }
  const pdb = findPdbForExe(dest, exe);
  if (!pdb) fail(`artifact 里没有 .pdb：${dest}`);
  return pdb;
}

let pdbPath = argValue('--pdb') ? resolve(expandHome(argValue('--pdb') as string)) : undefined;
if (runId) pdbPath = downloadPdb(runId, exePath);
if (latest) pdbPath = downloadPdb(latestReleaseRunId(), exePath);
if (pdbPath && !existsSync(pdbPath)) fail(`找不到 pdb：${pdbPath}`);
if (!pdbPath) {
  const sibling = exePath.replace(/\.exe$/i, '.pdb');
  if (existsSync(sibling)) {
    pdbPath = sibling;
  } else {
    fail(
      `exe 旁边没有同名 PDB（需要 ${sibling}）。\n` +
        '  用 --pdb 指定，或 --run <id> / --latest 从流水线取 gui-windows-pdb；\n' +
        '  PDB 必须与这个 exe 是同一次构建，否则符号全会解析失败。',
    );
  }
}

// ── 符号化 ────────────────────────────────────────────────────────────────
const symbolizer = argValue('--symbolizer') ?? process.env.LLVM_SYMBOLIZER ?? 'llvm-symbolizer';
try {
  execFileSync(symbolizer, ['--version'], { stdio: 'ignore' });
} catch {
  fail(
    `跑不动 ${symbolizer}。装一个 LLVM（macOS: brew install llvm；Windows: winget install LLVM.LLVM），\n` +
      '或用 --symbolizer 指向已有的 llvm-symbolizer。',
  );
}

const logText = readFileSync(logPath, 'utf8');
const entries = logText
  .split('\n')
  .map(parseStackLogLine)
  .filter((entry): entry is NonNullable<typeof entry> => entry !== null);
const counts = collectModuleOffsets(entries, moduleName);
if (counts.size === 0) {
  console.log(`${logPath} 里没有需要符号化的 ${moduleName} 帧。`);
  process.exit(0);
}

const symbolizerArgs = [
  `--obj=${exePath}`,
  `--pdb=${pdbPath}`,
  '--relative-address',
  '--demangle',
  '--output-style=JSON',
];
const addresses = [...counts.keys()].map((offset) => `0x${offset.toString(16)}`).join('\n') + '\n';
let rawSymbols: string;
try {
  rawSymbols = execFileSync(symbolizer, symbolizerArgs, {
    input: addresses,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
  });
} catch (error) {
  // execFileSync 的 stderr 里才是 llvm-symbolizer 说的人话（未知选项、版本过旧等）。
  const stderr =
    error && typeof error === 'object' && 'stderr' in error
      ? String((error as { stderr?: unknown }).stderr ?? '').trim()
      : '';
  // Bun 的 error.message 已经把 stderr 拼进去了，这里只取首行（命令行）再用 stderr 补正文。
  const head = error instanceof Error ? error.message.split('\n')[0] : String(error);
  fail(
    `llvm-symbolizer 失败：${head}` +
      (stderr ? `\n${stderr}` : '') +
      '\n需要 LLVM ≥ 14（--output-style=JSON）；用 --symbolizer 指向另一个版本试试。',
  );
}
const resolved = parseSymbolizerJson(rawSymbols);

const defaultOut = logPath.endsWith('.log')
  ? `${logPath.slice(0, -'.log'.length)}.symbolized.log`
  : `${logPath}.symbolized.log`;
const outPath = resolve(expandHome(argValue('--out') ?? defaultOut));
const annotated = annotateStackLog(logText, moduleName, resolved);
writeFileSync(outPath, annotated.text);

const unresolvedOffsets = [...counts.keys()].filter((offset) => !resolved.has(offset));
console.log(`台账：${logPath}（${entries.length} 条栈行，${counts.size} 个唯一偏移）`);
console.log(`符号：${exePath} + ${pdbPath}`);
console.log(`输出：${outPath}`);
console.log(
  `标注：新补 ${annotated.annotated} 帧 / 已有符号 ${annotated.alreadyNamed} 帧 / 未解析 ${annotated.unresolved} 帧`,
);
const table = formatSymbolTable(moduleName, resolved, counts);
if (table) {
  console.log('');
  console.log(table);
}
if (unresolvedOffsets.length > 0) {
  console.log('');
  console.log(
    `未解析偏移：${unresolvedOffsets.map((offset) => `${moduleName}+0x${offset.toString(16)}`).join(', ')}`,
  );
  console.log('  exe/pdb 不是同一次构建时会出现这种结果；先核对构建号，再怀疑偏移。');
}
