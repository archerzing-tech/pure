// src/tools/impl/appExtend.ts
// 桌面应用智能 P2：安全扩展闭环（docs/desktop-app-extension-design-2026-12.md）。
// app_copy：只把应用复制到 ~/.pure/appmap/<slug>/work/，记录源哈希与回滚脚本；
// app_verify：在副本上跑原功能冒烟 + 新能力断言，原功能失败时自动回滚；
// app_rollback：从原应用重新复制恢复副本（或清理副本），绝不写回已安装应用。
// 与 appProbe/appRuntime 同源：只经 ToolRuntime 原语工作，不 import node:*。

import type { ToolRuntime } from '../runtime';
import {
  appRootFromPath,
  appSlug,
  detectHost,
  pathKind,
  readAppMapJson,
  resolveAppTarget,
  resolveTargetPath,
  runPowerShell,
  runSh,
  writeAppMapFile,
  type AppIntelOutcome,
  type Host,
} from './appProbe';

const INSTALLED_PATH_PREFIXES = ['/Applications/', '/System/Applications/', '/System/Library/', '/usr/', 'C:\\Program Files', 'C:\\Program Files (x86)', 'C:\\Windows'];

function toRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function psQuote(s: string): string {
  return `'${s.replace(/'/g, "''")}'`;
}

function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

function isInstalledPath(p: string): boolean {
  return INSTALLED_PATH_PREFIXES.some((prefix) => p.startsWith(prefix));
}

async function homeDir(runtime: ToolRuntime, host: Host, signal?: AbortSignal): Promise<string | null> {
  if (host.mode === 'windows' && host.powershell) {
    const r = await runPowerShell(runtime, host, `Write-Output $env:USERPROFILE`, [], 4000, signal);
    const v = r.stdout.trim();
    return v || null;
  }
  if (!host.sh) return null;
  const r = await runSh(runtime, host, `printf '%s' "$HOME"`, [], 4000, signal);
  const v = r.stdout.trim();
  return v || null;
}

async function hashFile(runtime: ToolRuntime, host: Host, path: string, signal?: AbortSignal): Promise<string | null> {
  if (host.mode === 'windows' && host.powershell) {
    const script = `$h=Get-FileHash -LiteralPath $args[0] -Algorithm SHA256 -ErrorAction SilentlyContinue; if($h){$h.Hash.ToLower()}`;
    const r = await runPowerShell(runtime, host, script, [path], 8000, signal);
    const v = r.stdout.trim().toLowerCase();
    return /^[0-9a-f]{64}$/.test(v) ? v : null;
  }
  if (!host.sh) return null;
  const script = `if [ -f "$1" ]; then (shasum -a 256 "$1" 2>/dev/null || sha256sum "$1" 2>/dev/null) | head -n 1 | cut -d' ' -f1; fi`;
  const r = await runSh(runtime, host, script, [path], 8000, signal);
  const v = r.stdout.trim().toLowerCase();
  return /^[0-9a-f]{64}$/.test(v) ? v : null;
}

interface SnapshotRecord {
  schema: number;
  id: string;
  createdAt: string;
  slug: string;
  source: string;
  sourceExecutable?: string;
  sourceHash?: string;
  copyPath: string;
}

function snapshotIdFor(slug: string): string {
  return `${slug}--${Date.now()}`;
}

function slugFromSnapshotId(id: string): string {
  const idx = id.indexOf('--');
  return idx > 0 ? id.slice(0, idx) : id;
}

function copyNameFor(appRoot: string): string {
  const last = appRoot.split(/[\\/]+/).filter(Boolean).pop() ?? 'app';
  return last.replace(/[^a-zA-Z0-9._-]+/g, '-') || 'app';
}

function workDirFor(home: string, slug: string): string {
  return `${home.replace(/[\\/]+$/, '')}/.pure/appmap/${slug}/work`;
}

function copyPathFor(home: string, slug: string, appRoot: string): string {
  return `${workDirFor(home, slug)}/${copyNameFor(appRoot)}`;
}

async function copyTree(runtime: ToolRuntime, host: Host, source: string, dest: string, signal?: AbortSignal): Promise<{ ok: boolean; error?: string }> {
  if (host.mode === 'windows' && host.powershell) {
    const script = `$src=$args[0]; $dst=$args[1]; $parent=Split-Path -Parent $dst; if($parent){New-Item -ItemType Directory -Force -Path $parent | Out-Null}; if(Test-Path -LiteralPath $dst){Remove-Item -LiteralPath $dst -Recurse -Force -ErrorAction SilentlyContinue}; Copy-Item -LiteralPath $src -Destination $dst -Recurse -Force -ErrorAction Stop`;
    const r = await runPowerShell(runtime, host, script, [source, dest], 60000, signal);
    return r.exitCode === 0 ? { ok: true } : { ok: false, error: (r.stderr || `copy failed (exit ${r.exitCode})`).trim().slice(0, 240) };
  }
  if (!host.sh) return { ok: false, error: 'no POSIX shell available for copy' };
  const script = `src="$1"; dst="$2"; parent="$(dirname "$dst")"; mkdir -p "$parent" || exit 3; if [ -e "$dst" ]; then rm -rf "$dst" || exit 4; fi; cp -Rp "$src" "$dst" || exit 5`;
  const r = await runSh(runtime, host, script, [source, dest], 60000, signal);
  return r.exitCode === 0 ? { ok: true } : { ok: false, error: (r.stderr || `copy failed (exit ${r.exitCode})`).trim().slice(0, 240) };
}

async function removeTree(runtime: ToolRuntime, host: Host, dest: string, signal?: AbortSignal): Promise<{ ok: boolean; error?: string }> {
  if (host.mode === 'windows' && host.powershell) {
    const script = `if(Test-Path -LiteralPath $args[0]){Remove-Item -LiteralPath $args[0] -Recurse -Force -ErrorAction Stop}`;
    const r = await runPowerShell(runtime, host, script, [dest], 30000, signal);
    return r.exitCode === 0 ? { ok: true } : { ok: false, error: (r.stderr || 'remove failed').trim().slice(0, 200) };
  }
  if (!host.sh) return { ok: false, error: 'no POSIX shell available' };
  const r = await runSh(runtime, host, `rm -rf "$1"`, [dest], 30000, signal);
  return r.exitCode === 0 ? { ok: true } : { ok: false, error: (r.stderr || 'remove failed').trim().slice(0, 200) };
}

async function loadSnapshot(runtime: ToolRuntime, host: Host, args: Record<string, unknown>, signal?: AbortSignal): Promise<SnapshotRecord | null> {
  const snapshotArg = typeof args.snapshot === 'string' ? args.snapshot.trim() : '';
  const slugArg = typeof args.slug === 'string' ? args.slug.trim() : typeof args.appmap === 'string' ? args.appmap.trim() : '';
  let raw: Record<string, unknown> | null = null;
  if (snapshotArg) {
    const slug = slugFromSnapshotId(snapshotArg);
    raw = await readAppMapJson(runtime, host, slug, `snapshots/${snapshotArg}.json`, signal);
  } else if (slugArg) {
    raw = await readAppMapJson(runtime, host, slugArg, 'snapshots/latest.json', signal);
  }
  if (!raw) return null;
  const rec = toRecord(raw);
  if (!rec || typeof rec.copyPath !== 'string' || typeof rec.source !== 'string' || typeof rec.slug !== 'string' || typeof rec.id !== 'string') return null;
  return {
    schema: 1,
    id: rec.id,
    createdAt: typeof rec.createdAt === 'string' ? rec.createdAt : '',
    slug: rec.slug,
    source: rec.source,
    sourceExecutable: typeof rec.sourceExecutable === 'string' ? rec.sourceExecutable : undefined,
    sourceHash: typeof rec.sourceHash === 'string' ? rec.sourceHash : undefined,
    copyPath: rec.copyPath,
  };
}

export function buildRollbackScript(mode: Host['mode'], source: string, copyPath: string): string {
  if (mode === 'windows') {
    // PowerShell 双引号字符串里 \\ 不转义且会展开 $，Windows 路径必须用单引号字面量。
    return `# Restore the working copy from the original app. Never modifies the original.
$src = ${psQuote(source)}
$dst = ${psQuote(copyPath)}
if (-not (Test-Path -LiteralPath $src)) { Write-Error "source missing: $src"; exit 2 }
if (Test-Path -LiteralPath $dst) { Remove-Item -LiteralPath $dst -Recurse -Force }
New-Item -ItemType Directory -Force -Path (Split-Path -Parent $dst) | Out-Null
Copy-Item -LiteralPath $src -Destination $dst -Recurse -Force
Write-Output "restored: $dst"
`;
  }
  return `#!/bin/sh
# Restore the working copy from the original app. Never modifies the original.
set -e
SRC=${shellQuote(source)}
DST=${shellQuote(copyPath)}
if [ ! -e "$SRC" ]; then echo "source missing: $SRC" >&2; exit 2; fi
rm -rf "$DST"
mkdir -p "$(dirname "$DST")"
cp -Rp "$SRC" "$DST"
echo "restored: $DST"
`;
}

async function writeRollbackScript(runtime: ToolRuntime, host: Host, record: SnapshotRecord, signal?: AbortSignal): Promise<string | null> {
  const fileName = host.mode === 'windows' ? `verify/rollback-${record.id}.ps1` : `verify/rollback-${record.id}.sh`;
  const content = buildRollbackScript(host.mode, record.source, record.copyPath);
  const path = await writeAppMapFile(runtime, record.slug, fileName, content);
  void signal;
  return path;
}

// ── app_copy ────────────────────────────────────────────────────────────────

export async function runAppCopyTool(
  args: Record<string, unknown>,
  runtime: ToolRuntime,
  signal?: AbortSignal,
): Promise<AppIntelOutcome> {
  try {
    const sourceArg = typeof args.source === 'string' ? args.source.trim() : typeof args.path === 'string' ? args.path.trim() : '';
    if (!sourceArg) return { ok: false, output: 'app_copy requires `source` (app bundle / install dir / executable). Nothing was copied.' };
    const host = await detectHost(runtime);
    if (host.mode === 'unknown') return { ok: false, output: 'app_copy: no usable shell or probe environment was found.' };
    const sourcePath = await resolveTargetPath(runtime, host, sourceArg, signal);
    if (!sourcePath) return { ok: false, output: `app_copy: source not found: ${sourceArg}` };
    const resolved = await resolveAppTarget(runtime, host, sourcePath, signal);
    if (resolved.kind === 'missing') return { ok: false, output: `app_copy: source not found: ${sourcePath}` };
    const slug = resolved.slug;
    const home = await homeDir(runtime, host, signal);
    if (!home) return { ok: false, output: 'app_copy: could not resolve home directory for AppMap.' };
    const copyPath = copyPathFor(home, slug, resolved.appRoot);
    if (sourcePath === copyPath || sourcePath.startsWith(`${copyPath}/`) || sourcePath.startsWith(`${copyPath}\\`)) {
      return { ok: false, output: 'app_copy: source is inside the working copy itself; refusing to copy a copy.' };
    }
    const overwrite = args.overwrite === true;
    if (!overwrite && (await pathKind(runtime, host, copyPath, signal)) !== 'missing') {
      return { ok: false, output: `app_copy: working copy already exists at ${copyPath}. Pass overwrite:true to replace it (original app is never touched).` };
    }
    const copied = await copyTree(runtime, host, resolved.appRoot, copyPath, signal);
    if (!copied.ok) return { ok: false, output: `app_copy: copy failed: ${copied.error}. Original app was not modified.` };
    const sourceHashTarget = resolved.executable ?? resolved.appRoot;
    const sourceHash = await hashFile(runtime, host, sourceHashTarget, signal);
    const copyExe = resolved.executable ? `${copyPath}${resolved.executable.slice(resolved.appRoot.length)}` : copyPath;
    const copyHash = await hashFile(runtime, host, copyExe, signal);
    const record: SnapshotRecord = {
      schema: 1,
      id: snapshotIdFor(slug),
      createdAt: new Date().toISOString(),
      slug,
      source: resolved.appRoot,
      sourceExecutable: resolved.executable,
      sourceHash: sourceHash ?? undefined,
      copyPath,
    };
    const snapPath = await writeAppMapFile(runtime, slug, `snapshots/${record.id}.json`, JSON.stringify(record, null, 2));
    const latestPath = await writeAppMapFile(runtime, slug, 'snapshots/latest.json', JSON.stringify(record, null, 2));
    const rollbackPath = await writeRollbackScript(runtime, host, record, signal);
    const artifactPaths = [snapPath, latestPath, rollbackPath].filter((p): p is string => Boolean(p));
    const summary = {
      tool: 'app_copy',
      snapshotId: record.id,
      slug,
      source: resolved.appRoot,
      copyPath,
      sourceHash,
      copyHash,
      hashMatches: Boolean(sourceHash && copyHash && sourceHash === copyHash),
      originalUntouched: true,
      artifactPaths,
      rollbackCommand: host.mode === 'windows' ? `powershell -ExecutionPolicy Bypass -File "${rollbackPath ?? ''}"` : `sh "${rollbackPath ?? ''}"`,
      next: 'Modify only the copy under copyPath (T1 resource/script changes), then call app_verify with this snapshotId.',
      note: 'The installed app at source was read only. All changes stay under ~/.pure/appmap/<slug>/work/.',
    };
    return { ok: true, output: JSON.stringify(summary, null, 2) };
  } catch (err) {
    return { ok: false, output: `app_copy failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}

// ── app_rollback ────────────────────────────────────────────────────────────

async function performRollback(
  runtime: ToolRuntime,
  host: Host,
  record: SnapshotRecord,
  mode: 'restore' | 'remove',
  signal?: AbortSignal,
): Promise<{ ok: boolean; mode: string; restored?: boolean; removed?: boolean; sourceHashMatches?: boolean | null; copyHash?: string | null; error?: string }> {
  // 安全护栏：只允许操作 ~/.pure/appmap/ 下的工作副本路径，绝不触碰原安装目录。
  if (!/[\\/]\.pure[\\/]appmap[\\/]/.test(record.copyPath)) {
    return { ok: false, mode, error: `refusing to touch path outside ~/.pure/appmap/: ${record.copyPath}` };
  }
  if (record.copyPath === record.source) {
    return { ok: false, mode, error: 'copyPath equals source; refusing to modify the installed app' };
  }
  if (mode === 'remove') {
    const removed = await removeTree(runtime, host, record.copyPath, signal);
    return removed.ok ? { ok: true, mode, removed: true, restored: false } : { ok: false, mode, error: removed.error };
  }
  const srcKind = await pathKind(runtime, host, record.source, signal);
  if (srcKind === 'missing') return { ok: false, mode, error: `original source is missing: ${record.source}` };
  if (record.sourceHash && record.sourceExecutable) {
    const currentSourceHash = await hashFile(runtime, host, record.sourceExecutable, signal);
    if (currentSourceHash !== record.sourceHash) {
      return { ok: false, mode, error: 'original app changed since snapshot (source hash mismatch); refusing to restore from a different version' };
    }
  }
  const copied = await copyTree(runtime, host, record.source, record.copyPath, signal);
  if (!copied.ok) return { ok: false, mode, error: copied.error };
  const copyExe = record.sourceExecutable ? `${record.copyPath}${record.sourceExecutable.slice(record.source.length)}` : record.copyPath;
  const copyHash = await hashFile(runtime, host, copyExe, signal);
  return {
    ok: true,
    mode,
    restored: true,
    removed: false,
    sourceHashMatches: record.sourceHash ? copyHash === record.sourceHash : null,
    copyHash,
  };
}

export async function runAppRollbackTool(
  args: Record<string, unknown>,
  runtime: ToolRuntime,
  signal?: AbortSignal,
): Promise<AppIntelOutcome> {
  try {
    const host = await detectHost(runtime);
    if (host.mode === 'unknown') return { ok: false, output: 'app_rollback: no usable shell or probe environment was found.' };
    const record = await loadSnapshot(runtime, host, args, signal);
    if (!record) {
      return { ok: false, output: 'app_rollback: no snapshot found. Pass snapshot (from app_copy), or slug for the latest snapshot.' };
    }
    const modeRaw = typeof args.mode === 'string' ? args.mode.trim().toLowerCase() : 'restore';
    const mode = modeRaw === 'remove' ? 'remove' : 'restore';
    const outcome = await performRollback(runtime, host, record, mode, signal);
    if (!outcome.ok) {
      return { ok: true, output: JSON.stringify({ tool: 'app_rollback', snapshotId: record.id, slug: record.slug, ok: false, mode, error: outcome.error, source: record.source, copyPath: record.copyPath, note: 'Nothing was modified.' }, null, 2) };
    }
    const summary = {
      tool: 'app_rollback',
      snapshotId: record.id,
      slug: record.slug,
      ok: true,
      mode,
      source: record.source,
      copyPath: record.copyPath,
      restored: outcome.restored === true,
      removed: outcome.removed === true,
      sourceHashMatches: outcome.sourceHashMatches ?? null,
      copyHash: outcome.copyHash ?? null,
      originalUntouched: true,
      evidence: [mode === 'restore' ? `re-copied ${record.source} -> ${record.copyPath}` : `removed ${record.copyPath}`],
    };
    return { ok: true, output: JSON.stringify(summary, null, 2) };
  } catch (err) {
    return { ok: false, output: `app_rollback failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}

// ── app_verify ──────────────────────────────────────────────────────────────

interface CheckSpec {
  name: string;
  type: 'command' | 'fileExists' | 'fileMissing' | 'fileContains';
  command?: string;
  path?: string;
  text?: string;
  expectExit?: number;
  expectContains?: string;
  timeoutMs?: number;
}

interface CheckResult {
  name: string;
  type: string;
  passed: boolean;
  detail: string;
  durationMs: number;
  exitCode?: number;
  outputPreview?: string;
}

function normalizeChecks(raw: unknown, prefix: string): CheckSpec[] {
  if (!Array.isArray(raw)) return [];
  const out: CheckSpec[] = [];
  raw.forEach((item, index) => {
    if (typeof item === 'string' && item.trim()) {
      out.push({ name: `${prefix}-${index + 1}`, type: 'command', command: item.trim() });
      return;
    }
    const rec = toRecord(item);
    if (!rec) return;
    const command = typeof rec.command === 'string' ? rec.command.trim() : '';
    const path = typeof rec.path === 'string' ? rec.path.trim() : '';
    const text = typeof rec.text === 'string' ? rec.text : typeof rec.contains === 'string' ? rec.contains : undefined;
    const rawType = typeof rec.type === 'string' ? rec.type.trim() : typeof rec.kind === 'string' ? rec.kind.trim() : '';
    let type: CheckSpec['type'];
    if (rawType === 'fileExists' || rawType === 'fileMissing' || rawType === 'fileContains') type = rawType;
    else if (command) type = 'command';
    else if (path && text !== undefined) type = 'fileContains';
    else if (path) type = rec.exists === false ? 'fileMissing' : 'fileExists';
    else return;
    const name = typeof rec.name === 'string' && rec.name.trim() ? rec.name.trim() : `${prefix}-${index + 1}`;
    const expectExit = Number.isFinite(Number(rec.expectExit)) ? Math.trunc(Number(rec.expectExit)) : 0;
    const timeoutRaw = Number(rec.timeoutMs);
    const timeoutMs = Number.isFinite(timeoutRaw) ? Math.min(120_000, Math.max(1_000, Math.trunc(timeoutRaw))) : 15_000;
    out.push({ name, type, command: command || undefined, path: path || undefined, text, expectExit, expectContains: typeof rec.expectContains === 'string' ? rec.expectContains : undefined, timeoutMs });
  });
  return out;
}

async function runCheck(
  runtime: ToolRuntime,
  host: Host,
  check: CheckSpec,
  copyPath: string,
  defaultTimeoutMs: number,
  signal?: AbortSignal,
): Promise<CheckResult> {
  const start = Date.now();
  const timeoutMs = check.timeoutMs ?? defaultTimeoutMs;
  const resolvePath = (p: string): string => (/^([A-Za-z]:[\\/]|\/|~)/.test(p) ? p : `${copyPath.replace(/[\\/]+$/, '')}/${p}`);

  if (check.type === 'command') {
    if (!check.command) return { name: check.name, type: check.type, passed: false, detail: 'missing command', durationMs: Date.now() - start };
    let r: { exitCode: number; stdout: string; stderr: string };
    if (host.mode === 'windows' && host.powershell) {
      const script = `Set-Location -LiteralPath $args[0] -ErrorAction SilentlyContinue; & $env:ComSpec /d /s /c $args[1]`;
      const res = await runPowerShell(runtime, host, script, [copyPath, check.command], timeoutMs, signal);
      r = { exitCode: res.exitCode, stdout: res.stdout, stderr: res.stderr };
    } else if (host.sh) {
      const res = await runSh(runtime, host, `cd "$1" 2>/dev/null || true; sh -c "$2"`, [copyPath, check.command], timeoutMs, signal);
      r = { exitCode: res.exitCode, stdout: res.stdout, stderr: res.stderr };
    } else {
      return { name: check.name, type: check.type, passed: false, detail: 'no shell available', durationMs: Date.now() - start };
    }
    const combined = `${r.stdout}\n${r.stderr}`.trim();
    const exitOk = r.exitCode === (check.expectExit ?? 0);
    const containsOk = check.expectContains === undefined || combined.includes(check.expectContains);
    const passed = exitOk && containsOk;
    const detail = passed
      ? `exit ${r.exitCode}`
      : !exitOk
        ? `exit ${r.exitCode} (expected ${check.expectExit ?? 0})`
        : `output missing expected text "${check.expectContains}"`;
    return {
      name: check.name,
      type: check.type,
      passed,
      detail,
      durationMs: Date.now() - start,
      exitCode: r.exitCode,
      outputPreview: combined.replace(/\s+/g, ' ').slice(0, 240),
    };
  }

  if (!check.path) return { name: check.name, type: check.type, passed: false, detail: 'missing path', durationMs: Date.now() - start };
  const target = resolvePath(check.path);
  if (host.mode === 'windows' && host.powershell) {
    const exists = (await pathKind(runtime, host, target, signal)) !== 'missing';
    if (check.type === 'fileExists') return { name: check.name, type: check.type, passed: exists, detail: exists ? `exists: ${target}` : `missing: ${target}`, durationMs: Date.now() - start };
    if (check.type === 'fileMissing') return { name: check.name, type: check.type, passed: !exists, detail: exists ? `still exists: ${target}` : `absent: ${target}`, durationMs: Date.now() - start };
    if (!exists) return { name: check.name, type: check.type, passed: false, detail: `missing: ${target}`, durationMs: Date.now() - start };
    const script = `if([string]::IsNullOrEmpty($args[1])){ Select-String -LiteralPath $args[0] -Pattern $args[2] -SimpleMatch -Quiet } else { (Get-Content -Raw -LiteralPath $args[0]) -like "*$($args[2])*" }`;
    const r = await runPowerShell(runtime, host, script, [target, check.text ?? '', check.text ?? ''], timeoutMs, signal);
    const found = r.exitCode === 0 && r.stdout.trim().toLowerCase() === 'true';
    return { name: check.name, type: check.type, passed: found, detail: found ? `found text in ${target}` : `text not found in ${target}`, durationMs: Date.now() - start };
  }
  if (!host.sh) return { name: check.name, type: check.type, passed: false, detail: 'no shell available', durationMs: Date.now() - start };
  if (check.type === 'fileExists') {
    const r = await runSh(runtime, host, `[ -e "$1" ]`, [target], timeoutMs, signal);
    return { name: check.name, type: check.type, passed: r.exitCode === 0, detail: r.exitCode === 0 ? `exists: ${target}` : `missing: ${target}`, durationMs: Date.now() - start };
  }
  if (check.type === 'fileMissing') {
    const r = await runSh(runtime, host, `[ ! -e "$1" ]`, [target], timeoutMs, signal);
    return { name: check.name, type: check.type, passed: r.exitCode === 0, detail: r.exitCode === 0 ? `absent: ${target}` : `still exists: ${target}`, durationMs: Date.now() - start };
  }
  const r = await runSh(runtime, host, `[ -f "$1" ] && LC_ALL=C grep -aqF -e "$2" -- "$1"`, [target, check.text ?? ''], timeoutMs, signal);
  const passed = r.exitCode === 0;
  return { name: check.name, type: check.type, passed, detail: passed ? `found text in ${target}` : `text not found (or file missing): ${target}`, durationMs: Date.now() - start };
}

function slugForVerify(path: string): string {
  const m = path.match(/\.pure[\\/]appmap[\\/]([^\\/]+)[\\/]/);
  if (m && m[1]) return m[1];
  return appSlug(appRootFromPath(path));
}

// P3 经验沉淀：验证通过后把策略摘要追加到 ~/.pure/appmap/_experience/index.json，
// 下次 app_probe 对同一应用/路径会直接带出 priorExperience。按 snapshotId 去重，
// 最多留 50 条，避免无限膨胀；写入失败不阻断验证结果。
async function recordExperience(
  runtime: ToolRuntime,
  host: Host,
  slug: string,
  appRoot: string | undefined,
  entry: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<string | null> {
  try {
    const existing = await readAppMapJson(runtime, host, '_experience', 'index.json', signal);
    const current = Array.isArray(existing?.entries)
      ? existing.entries.filter((e): e is Record<string, unknown> => Boolean(e) && typeof e === 'object' && !Array.isArray(e))
      : [];
    const entries = [
      ...current.filter((e) => !(e.slug === slug && e.snapshotId === entry.snapshotId)),
      { at: new Date().toISOString(), slug, appRoot: appRoot ?? null, ...entry },
    ].slice(0, 50);
    return await writeAppMapFile(runtime, '_experience', 'index.json', JSON.stringify({ schema: 1, entries }, null, 2));
  } catch {
    return null;
  }
}

export async function runAppVerifyTool(
  args: Record<string, unknown>,
  runtime: ToolRuntime,
  signal?: AbortSignal,
): Promise<AppIntelOutcome> {
  try {
    const host = await detectHost(runtime);
    if (host.mode === 'unknown') return { ok: false, output: 'app_verify: no usable shell or probe environment was found.' };
    const snapshotArg = typeof args.snapshot === 'string' ? args.snapshot.trim() : '';
    const slugArg = typeof args.slug === 'string' ? args.slug.trim() : typeof args.appmap === 'string' ? args.appmap.trim() : '';
    const pathArg = typeof args.path === 'string' ? args.path.trim() : '';
    let record: SnapshotRecord | null = null;
    if (snapshotArg || (!pathArg && slugArg)) {
      record = await loadSnapshot(runtime, host, { snapshot: snapshotArg || undefined, slug: slugArg || undefined }, signal);
      if (!record) return { ok: false, output: 'app_verify: snapshot not found (pass snapshot, slug, or path to a working copy).' };
    }
    let copyPath: string;
    if (record) copyPath = record.copyPath;
    else if (pathArg) {
      const resolved = await resolveTargetPath(runtime, host, pathArg, signal);
      if (!resolved) return { ok: false, output: `app_verify: target not found: ${pathArg}` };
      copyPath = appRootFromPath(resolved);
    } else {
      return { ok: false, output: 'app_verify requires `snapshot` (from app_copy), `slug`, or `path` to a working copy.' };
    }
    if (record && (copyPath === record.source || copyPath.startsWith(`${record.source}/`))) {
      return { ok: false, output: 'app_verify: target is the installed app, not the working copy. Verify on the copy from app_copy. Nothing was run.' };
    }
    if (!record && isInstalledPath(copyPath) && args.allowInstalled !== true) {
      return { ok: false, output: `app_verify: refusing to run verification inside an installed app path (${copyPath}). Copy it first with app_copy; pass allowInstalled:true only for a read-only T0 check you explicitly accepted.` };
    }
    const slug = record?.slug ?? slugArg ?? slugForVerify(copyPath);
    const smoke = [
      ...normalizeChecks(args.smoke, 'smoke'),
      ...normalizeChecks(args.baseline, 'smoke'),
    ];
    const capabilities = [
      ...normalizeChecks(args.capabilities, 'capability'),
      ...normalizeChecks(args.assertions, 'capability'),
    ];
    if (smoke.length === 0 && capabilities.length === 0) {
      return { ok: false, output: 'app_verify: needs at least one check. Pass smoke (original-behavior checks) and/or capabilities (new-behavior assertions), e.g. {type:"fileContains",path:"Contents/Resources/app.asar",text:"myFeature"} or {type:"command",command:"...",expectExit:0}.' };
    }
    const defaultTimeoutMs = Number.isFinite(Number(args.timeoutMs)) ? Math.min(120_000, Math.max(1_000, Math.trunc(Number(args.timeoutMs)))) : 15_000;
    const runGroup = async (checks: CheckSpec[]): Promise<CheckResult[]> => {
      const results: CheckResult[] = [];
      for (const c of checks) {
        if (signal?.aborted) {
          results.push({ name: c.name, type: c.type, passed: false, detail: 'aborted by user before running', durationMs: 0 });
          break;
        }
        results.push(await runCheck(runtime, host, c, copyPath, defaultTimeoutMs, signal));
      }
      return results;
    };
    const smokeResults = await runGroup(smoke);
    const smokePassed = smokeResults.every((r) => r.passed);
    const capabilityResults = smokePassed ? await runGroup(capabilities) : [];
    const capabilitiesPassed = smokePassed && capabilityResults.every((r) => r.passed);
    const failedChecks = [...smokeResults, ...capabilityResults].filter((r) => !r.passed);
    let rolledBack = false;
    let rollbackError: string | undefined;
    let rollbackResult: Awaited<ReturnType<typeof performRollback>> | undefined;
    const autoRollback = args.autoRollback !== false;
    if (!smokePassed && autoRollback && record) {
      rollbackResult = await performRollback(runtime, host, record, 'restore', signal);
      rolledBack = rollbackResult.ok;
      if (!rollbackResult.ok) rollbackError = rollbackResult.error;
    }
    const report = {
      tool: 'app_verify',
      slug,
      snapshotId: record?.id ?? null,
      target: copyPath,
      generatedAt: new Date().toISOString(),
      smoke: { total: smokeResults.length, passed: smokeResults.filter((r) => r.passed).length, results: smokeResults },
      capabilities: { total: capabilityResults.length, passed: capabilityResults.filter((r) => r.passed).length, skipped: !smokePassed, results: capabilityResults },
      passed: smokePassed && capabilitiesPassed,
      smokePassed,
      capabilitiesPassed,
      rolledBack,
      rollbackError,
      rollback: rollbackResult,
    };
    const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
    const md = [
      `# Verify report — ${slug} (snapshot ${record?.id ?? 'none'})`,
      '',
      `- target: ${copyPath}`,
      `- smoke: ${report.smoke.passed}/${report.smoke.total}${smokePassed ? ' PASS' : ' FAIL'}`,
      `- capabilities: ${capabilityResults.length > 0 ? `${report.capabilities.passed}/${report.capabilities.total}${capabilitiesPassed ? ' PASS' : ' FAIL'}` : smokePassed ? '(none)' : '(skipped)'}`,
      `- autoRollback: ${rolledBack ? 'executed' : 'not needed / unavailable'}${rollbackError ? ` (${rollbackError})` : ''}`,
      '',
      '## Smoke checks',
      ...smokeResults.map((r) => `- [${r.passed ? 'PASS' : 'FAIL'}] ${r.name} (${r.type}): ${r.detail}`),
      '',
      '## Capability checks',
      ...(capabilityResults.length > 0 ? capabilityResults.map((r) => `- [${r.passed ? 'PASS' : 'FAIL'}] ${r.name} (${r.type}): ${r.detail}`) : ['- (none run)']),
    ].join('\n');
    const jsonPath = await writeAppMapFile(runtime, slug, `verify/report-${stamp}.json`, JSON.stringify(report, null, 2));
    const mdPath = await writeAppMapFile(runtime, slug, `verify/report-${stamp}.md`, md);
    const artifactPaths = [jsonPath, mdPath].filter((p): p is string => Boolean(p));
    let experiencePath: string | null = null;
    if (report.passed && record && args.recordExperience !== false) {
      experiencePath = await recordExperience(runtime, host, slug, record.source, {
        snapshotId: record.id,
        smokePassed: true,
        capabilitiesPassed,
        smokeCount: smokeResults.length,
        capabilityCount: capabilityResults.length,
        changedDir: copyPath,
        note: `Verified on working copy. Reuse app_copy + app_verify with this snapshot pattern; rollback via app_rollback snapshot=${record.id}.`,
      }, signal);
    }
    const summary = {
      ...report,
      failedChecks: failedChecks.length,
      artifactPaths,
      experiencePath,
      note: !smokePassed && !record
        ? 'Smoke failed and no snapshot was linked, so automatic rollback could not run. Restore the copy manually.'
        : 'Verification ran only against the working copy; the installed app was never touched.',
    };
    return { ok: true, output: JSON.stringify(summary, null, 2) };
  } catch (err) {
    return { ok: false, output: `app_verify failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}
