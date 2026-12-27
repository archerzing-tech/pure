// scripts/verify-app-deep.ts
// 桌面应用智能 P3 端到端探针：用真实 stripped Mach-O 夹具 + 假 rizin shim，
// 验证深层查询接线（functions / xrefs / decompile 回退 pdf）、selector 注入拒绝、
// 以及 rizin 缺席时的诚实降级与 strings 兜底。不安装外部工具、不写真实 HOME。
// 用法：bun run verify:app-deep
//
// 注意：Bun.which 会缓存 PATH 查询，所以 rizin shim 阶段必须在子进程里跑，
// 让子进程从一开始就带着含 shim 的 PATH 启动。

import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { NodeToolAdapter } from '../src/adapter/node/NodeToolAdapter';
import { runAppProbeTool, runBinaryQueryTool } from '../src/tools/impl/appProbe';

function check(condition: boolean, message: string): void {
  if (!condition) throw new Error(`FAIL: ${message}`);
  console.log(`ok: ${message}`);
}

function run(cmd: string, args: string[]): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync(cmd, args, { encoding: 'utf8' });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

async function runShimPhase(root: string): Promise<void> {
  const exePath = join(root, 'fixture-bin');
  const home = join(root, 'home');
  const binDir = join(root, 'bin');
  const fakeRizin = join(binDir, 'rizin');
  const adapter = new NodeToolAdapter({ workspace: process.cwd() });

  const fn = await runBinaryQueryTool({ target: exePath, query: 'functions', filter: 'helper' }, adapter, undefined);
  const fnJson = JSON.parse(fn.output) as { available?: boolean; tool?: string; matches?: string[]; summary?: string };
  check(fn.ok && fnJson.available === true && fnJson.tool === fakeRizin, 'functions dispatches to detected rizin path');
  check((fnJson.matches ?? []).some((l) => l.includes('sym.helper')), 'functions filter keeps matching symbol');

  const xr = await runBinaryQueryTool({ target: exePath, query: 'xrefs', filter: 'sym.helper' }, adapter, undefined);
  const xrJson = JSON.parse(xr.output) as { available?: boolean; matches?: string[] };
  check(xr.ok && xrJson.available === true && (xrJson.matches ?? []).some((l) => l.includes('sym.main')), 'xrefs returns call site from rizin axt');

  const dc = await runBinaryQueryTool({ target: exePath, query: 'decompile', filter: 'sym.helper' }, adapter, undefined);
  const dcJson = JSON.parse(dc.output) as { available?: boolean; engine?: string; matches?: string[] };
  check(dc.ok && dcJson.available === true && dcJson.engine === 'pdf', 'decompile falls back to pdf when pdc is unavailable');
  check((dcJson.matches ?? []).some((l) => l.includes('push rbp')), 'pdf fallback returns disassembly lines');

  const bad = await runBinaryQueryTool({ target: exePath, query: 'xrefs', filter: 'sym.helper;!rm -rf /' }, adapter, undefined);
  const badJson = JSON.parse(bad.output) as { available?: boolean; reason?: string };
  check(bad.ok && badJson.available === false && /requires filter/.test(badJson.reason ?? ''), 'unsafe selector is rejected before reaching rizin');

  const fileRuns = run('find', [join(home, '.pure', 'appmap'), '-path', '*/probes/*.txt']);
  check(fileRuns.stdout.split('\n').filter(Boolean).length >= 3, 'raw deep-query output is saved under AppMap probes/');
}

async function runGhidraPhase(root: string): Promise<void> {
  const exePath = join(root, 'fixture-bin');
  const fakeGhidra = join(root, 'ghidra-bin', 'analyzeHeadless');
  const adapter = new NodeToolAdapter({ workspace: process.cwd() });

  const fn = await runBinaryQueryTool({ target: exePath, query: 'functions', filter: 'helper' }, adapter, undefined);
  const fnJson = JSON.parse(fn.output) as { available?: boolean; tool?: string; engine?: string; matches?: string[] };
  check(fn.ok && fnJson.available === true && fnJson.tool === fakeGhidra && fnJson.engine === 'ghidra-functions', 'functions falls back to Ghidra headless when rizin is absent');
  check((fnJson.matches ?? []).some((l) => l === '0x100000f50 sym.helper'), 'Ghidra functions strips log prefixes and keeps matching symbol');

  const xr = await runBinaryQueryTool({ target: exePath, query: 'xrefs', filter: 'sym.helper' }, adapter, undefined);
  const xrJson = JSON.parse(xr.output) as { available?: boolean; engine?: string; matches?: string[] };
  check(xr.ok && xrJson.available === true && xrJson.engine === 'ghidra-xrefs', 'xrefs runs through Ghidra headless');
  check((xrJson.matches ?? []).some((l) => l.includes('UNCONDITIONAL_CALL') && l.includes('sym.main')), 'Ghidra xrefs returns call site');

  const dc = await runBinaryQueryTool({ target: exePath, query: 'decompile', filter: 'sym.helper' }, adapter, undefined);
  const dcJson = JSON.parse(dc.output) as { available?: boolean; engine?: string; matches?: string[] };
  check(dc.ok && dcJson.available === true && dcJson.engine === 'ghidra-decompile', 'decompile runs through Ghidra headless');
  check((dcJson.matches ?? []).some((l) => l.includes('return x + 1;')), 'Ghidra decompile returns C-like lines');

  const bad = await runBinaryQueryTool({ target: exePath, query: 'decompile', filter: 'sym.helper;!rm -rf /' }, adapter, undefined);
  const badJson = JSON.parse(bad.output) as { available?: boolean; reason?: string };
  check(bad.ok && badJson.available === false && /requires filter/.test(badJson.reason ?? ''), 'unsafe selector is rejected before reaching Ghidra');

  const fileRuns = run('find', [join(root, 'home', '.pure', 'appmap'), '-path', '*/probes/*.txt']);
  check(fileRuns.stdout.split('\n').filter(Boolean).length >= 3, 'Ghidra raw output is saved under AppMap probes/');
}

const mode = process.argv[2];
const isShim = mode === '--shim';
const isGhidra = mode === '--ghidra';
const root = isShim || isGhidra ? process.argv[3] ?? '' : join(tmpdir(), `pure-app-deep-fixture-${process.pid}`);

if (isShim) {
  try {
    await runShimPhase(root);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
} else if (isGhidra) {
  try {
    await runGhidraPhase(root);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
} else {
  const home = join(root, 'home');
  const binDir = join(root, 'bin');
  const srcPath = join(root, 'fixture.c');
  const exePath = join(root, 'fixture-bin');
  const originalPath = process.env.PATH ?? '';

  try {
    rmSync(root, { recursive: true, force: true });
    mkdirSync(home, { recursive: true });
    mkdirSync(binDir, { recursive: true });
    process.env.HOME = home;

    writeFileSync(srcPath, [
      '#include <stdio.h>',
      'int helper(int x) { return x + 1; }',
      'int main(void) {',
      '  puts("DEEP_TRACE_MARKER_123");',
      '  return helper(41) - 42;',
      '}',
    ].join('\n'), 'utf8');
    const cc = run('cc', ['-O0', '-o', exePath, srcPath]);
    check(cc.status === 0, `native fixture compiled with cc${cc.status === 0 ? '' : ` (${cc.stderr.slice(0, 200)})`}`);
    const strip = run('strip', ['-x', exePath]);
    check(strip.status === 0, 'strip -x succeeds (local symbols removed)');

    // 先在没有 rizin/radare2 的 PATH 下验证降级路径。
    const realRizin = Bun.which('rizin');
    const realR2 = Bun.which('radare2');
    if (!realRizin && !realR2) {
      const adapter = new NodeToolAdapter({ workspace: process.cwd() });
      const probe = await runAppProbeTool({ path: exePath, refresh: true }, adapter, undefined);
      const probeJson = JSON.parse(probe.output) as { form?: { primary?: string }; availableTools?: string[] };
      check(probe.ok && probeJson.form?.primary === 'native-macos', `app_probe classifies stripped Mach-O as native-macos (got ${probeJson.form?.primary})`);
      check(!(probeJson.availableTools ?? []).includes('rizin'), 'probe reports rizin absent');

      const fn = await runBinaryQueryTool({ target: exePath, query: 'functions' }, adapter, undefined);
      const fnJson = JSON.parse(fn.output) as { available?: boolean; reason?: string; hint?: string };
      check(fn.ok && fnJson.available === false, 'functions degrades honestly without rizin/radare2');
      check(/rizin or radare2/.test(fnJson.reason ?? ''), 'degraded result explains the missing tool');

      const str = await runBinaryQueryTool({ target: exePath, query: 'strings', filter: 'DEEP_TRACE_MARKER_123' }, adapter, undefined);
      const strJson = JSON.parse(str.output) as { available?: boolean; matches?: string[] };
      check(str.ok && strJson.available === true && (strJson.matches ?? []).length > 0, 'strings fallback still finds fixture marker without deep tools');
    } else {
      console.log('skip: system rizin/radare2 present; degraded-path assertions skipped');
    }

    // 假 rizin shim（子进程内验证，见文件头说明）。
    const fakeRizin = join(binDir, 'rizin');
    writeFileSync(fakeRizin, [
      '#!/bin/sh',
      'cmd=""',
      'while [ $# -gt 0 ]; do',
      '  if [ "$1" = "-c" ]; then cmd="$2"; shift 2; continue; fi',
      '  shift',
      'done',
      'case "$cmd" in',
      '  *"afl"*) printf "0x100000f50 1 20 sym.helper\\n0x100000f80 1 30 sym.main\\n" ;;',
      '  *"axt"*) printf "sym.main 0x100000f80 [CALL] call sym.helper\\n" ;;',
      '  *"pdc"*) echo "Unknown command \'pdc\'"; exit 1 ;;',
      '  *"pdf"*) printf "0x100000f50  push rbp\\n0x100000f51  mov rax, rdi\\n" ;;',
      '  *) echo "unexpected cmd: $cmd" >&2; exit 2 ;;',
      'esac',
    ].join('\n'), 'utf8');
    chmodSync(fakeRizin, 0o755);

    const shimRun = spawnSync(process.execPath, [process.argv[1] ?? 'scripts/verify-app-deep.ts', '--shim', root], {
      encoding: 'utf8',
      env: { ...process.env, HOME: home, PATH: `${binDir}:${originalPath}` },
    });
    const output = `${shimRun.stdout ?? ''}${shimRun.stderr ?? ''}`;
    for (const line of output.trim().split('\n').filter(Boolean)) console.log(line);
    check(shimRun.status === 0, 'rizin shim phase passes');

    // 假 analyzeHeadless shim（子进程内验证，PATH 不带 rizin，走 Ghidra 回退）。
    if (!realRizin && !realR2) {
      const ghidraBin = join(root, 'ghidra-bin');
      mkdirSync(ghidraBin, { recursive: true });
      const fakeGhidra = join(ghidraBin, 'analyzeHeadless');
      writeFileSync(fakeGhidra, [
        '#!/bin/sh',
        'proj="$1"; name="$2"; shift 2',
        'exe=""; spath=""; mode=""; selector=""',
        'while [ $# -gt 0 ]; do',
        '  case "$1" in',
        '    -import) exe="$2"; shift 2 ;;',
        '    -scriptPath) spath="$2"; shift 2 ;;',
        '    -postScript) shift 2; mode="$1"; selector="$2"; shift 2 ;;',
        '    -deleteProject) shift ;;',
        '    *) shift ;;',
        '  esac',
        'done',
        'if [ ! -f "$spath/PureBinaryQuery.java" ]; then echo "missing Ghidra helper script in $spath" >&2; exit 2; fi',
        'if [ ! -f "$exe" ]; then echo "missing import $exe" >&2; exit 2; fi',
        'echo "INFO  Using log config file"',
        'echo "INFO  PureBinaryQuery.java> PURE_GHIDRA_BEGIN"',
        'case "$mode" in',
        '  functions) echo "INFO  PureBinaryQuery.java> 0x100000f50 sym.helper"; echo "INFO  PureBinaryQuery.java> 0x100000f80 sym.main" ;;',
        '  xrefs) if [ "$selector" = "sym.helper" ]; then echo "0x100000f80 -> 0x100000f50 [UNCONDITIONAL_CALL] sym.main"; else echo "INFO  PureBinaryQuery.java> PURE_GHIDRA_ERROR: selector not found: $selector"; fi ;;',
        '  decompile) echo "int helper(int x) {"; echo "  return x + 1;"; echo "}" ;;',
        '  *) echo "INFO  PureBinaryQuery.java> PURE_GHIDRA_ERROR: unknown mode $mode" ;;',
        'esac',
        'echo "INFO  PureBinaryQuery.java> PURE_GHIDRA_END"',
      ].join('\n'), 'utf8');
      chmodSync(fakeGhidra, 0o755);

      const ghidraRun = spawnSync(process.execPath, [process.argv[1] ?? 'scripts/verify-app-deep.ts', '--ghidra', root], {
        encoding: 'utf8',
        env: { ...process.env, HOME: home, PATH: `${ghidraBin}:${originalPath}` },
      });
      const gOutput = `${ghidraRun.stdout ?? ''}${ghidraRun.stderr ?? ''}`;
      for (const line of gOutput.trim().split('\n').filter(Boolean)) console.log(line);
      check(ghidraRun.status === 0, 'Ghidra headless shim phase passes');
    } else {
      console.log('skip: system rizin/radare2 present; Ghidra fallback phase skipped');
    }

    console.log('\nPASS: desktop-app-extension P3 deep-query fixture flow');
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
