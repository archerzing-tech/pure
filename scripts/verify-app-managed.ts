// scripts/verify-app-managed.ts
// 桌面应用智能 P3 扩展探针：.NET / Java 只读反编译适配（ilspycmd / jadx）。
// 用假 ilspycmd / jadx shim 验证 symbols/decompile 路由、selector 安全校验、
// 原始输出落 AppMap/probes/，以及工具缺席时的诚实降级。不安装外部工具、不写真实 HOME。
// 用法：bun run verify:app-managed
//
// 注意：Bun.which 会缓存 PATH 查询，所以各 PATH 场景必须在子进程里跑。

import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { NodeToolAdapter } from '../src/adapter/node/NodeToolAdapter';
import { runBinaryQueryTool } from '../src/tools/impl/appProbe';

function check(condition: boolean, message: string): void {
  if (!condition) throw new Error(`FAIL: ${message}`);
  console.log(`ok: ${message}`);
}

function run(cmd: string, args: string[]): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync(cmd, args, { encoding: 'utf8' });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

async function runAbsentPhase(root: string): Promise<void> {
  const dllPath = join(root, 'Demo.dll');
  const jarPath = join(root, 'App.jar');
  const adapter = new NodeToolAdapter({ workspace: process.cwd() });

  const types = await runBinaryQueryTool({ target: dllPath, query: 'symbols' }, adapter, undefined);
  const typesJson = JSON.parse(types.output) as { available?: boolean; reason?: string; hint?: string };
  check(types.ok && typesJson.available === false, 'symbols on .dll degrades honestly without ilspycmd');
  check(/ilspycmd/.test(typesJson.reason ?? '') && /ilspycmd/.test(typesJson.hint ?? ''), 'degraded .NET result names ilspycmd and install hint');

  const dotnet = await runBinaryQueryTool({ target: dllPath, query: 'decompile', filter: 'Demo.App.MainWindow' }, adapter, undefined);
  const dotnetJson = JSON.parse(dotnet.output) as { available?: boolean; reason?: string };
  check(dotnet.ok && dotnetJson.available === false && /ilspycmd/.test(dotnetJson.reason ?? ''), 'decompile on .dll degrades honestly without ilspycmd');

  const java = await runBinaryQueryTool({ target: jarPath, query: 'decompile', filter: 'com.example.MainActivity' }, adapter, undefined);
  const javaJson = JSON.parse(java.output) as { available?: boolean; reason?: string; hint?: string };
  check(java.ok && javaJson.available === false, 'decompile on .jar degrades honestly without jadx');
  check(/jadx/.test(javaJson.reason ?? '') && /jadx/.test(javaJson.hint ?? ''), 'degraded Java result names jadx and install hint');
}

async function runShimPhase(root: string): Promise<void> {
  const dllPath = join(root, 'Demo.dll');
  const jarPath = join(root, 'App.jar');
  const adapter = new NodeToolAdapter({ workspace: process.cwd() });

  const types = await runBinaryQueryTool({ target: dllPath, query: 'symbols', filter: 'MainWindow' }, adapter, undefined);
  const typesJson = JSON.parse(types.output) as { available?: boolean; engine?: string; tool?: string; matches?: string[]; summary?: string };
  check(types.ok && typesJson.available === true && typesJson.engine === 'ilspycmd-list-types', 'symbols on .dll lists managed types via ilspycmd');
  check((typesJson.matches ?? []).some((l) => l.includes('Demo.App.MainWindow')), 'managed type filter keeps the matching type');

  const dotnet = await runBinaryQueryTool({ target: dllPath, query: 'decompile', filter: 'Demo.App.MainWindow' }, adapter, undefined);
  const dotnetJson = JSON.parse(dotnet.output) as { available?: boolean; engine?: string; selector?: string; matches?: string[] };
  check(dotnet.ok && dotnetJson.available === true && dotnetJson.engine === 'ilspycmd' && dotnetJson.selector === 'Demo.App.MainWindow', 'decompile on .dll routes to ilspycmd for one type');
  check((dotnetJson.matches ?? []).some((l) => l.includes('class MainWindow')), 'ilspycmd decompile returns C# lines');

  const bad = await runBinaryQueryTool({ target: dllPath, query: 'decompile', filter: 'Demo.App.Main;!rm -rf /' }, adapter, undefined);
  const badJson = JSON.parse(bad.output) as { available?: boolean; reason?: string };
  check(bad.ok && badJson.available === false && /unsupported characters/.test(badJson.reason ?? ''), 'unsafe .NET selector is rejected before reaching ilspycmd');

  const missing = await runBinaryQueryTool({ target: dllPath, query: 'decompile' }, adapter, undefined);
  const missingJson = JSON.parse(missing.output) as { available?: boolean; reason?: string };
  check(missing.ok && missingJson.available === false && /requires filter/.test(missingJson.reason ?? ''), 'decompile on .dll without filter asks for a type name');

  const java = await runBinaryQueryTool({ target: jarPath, query: 'decompile', filter: 'com.example.MainActivity' }, adapter, undefined);
  const javaJson = JSON.parse(java.output) as { available?: boolean; engine?: string; selector?: string; matches?: string[]; rawPath?: string };
  check(java.ok && javaJson.available === true && javaJson.engine === 'jadx' && javaJson.selector === 'com.example.MainActivity', 'decompile on .jar routes to jadx for one class');
  check((javaJson.matches ?? []).some((l) => l.includes('public class MainActivity')), 'jadx decompile returns Java lines');
  check(Boolean(javaJson.rawPath) && javaJson.rawPath?.endsWith('.java') === true && existsSync(javaJson.rawPath), 'jadx source is saved under AppMap probes/');

  const javaBad = await runBinaryQueryTool({ target: jarPath, query: 'decompile', filter: 'com.example.Main; rm -rf /' }, adapter, undefined);
  const javaBadJson = JSON.parse(javaBad.output) as { available?: boolean; reason?: string };
  check(javaBad.ok && javaBadJson.available === false && /unsupported characters/.test(javaBadJson.reason ?? ''), 'unsafe Java selector is rejected before reaching jadx');

  const fileRuns = run('find', [join(root, 'home', '.pure', 'appmap'), '-path', '*/probes/*.txt']);
  check(fileRuns.stdout.split('\n').filter(Boolean).length >= 3, 'managed raw output is saved under AppMap probes/');
}

const mode = process.argv[2];
const isAbsent = mode === '--absent';
const isShim = mode === '--shim';
const root = isAbsent || isShim ? process.argv[3] ?? '' : join(tmpdir(), `pure-app-managed-fixture-${process.pid}`);

if (isAbsent) {
  try {
    await runAbsentPhase(root);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
} else if (isShim) {
  try {
    await runShimPhase(root);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
} else {
  const home = join(root, 'home');
  const binDir = join(root, 'bin');
  const originalPath = process.env.PATH ?? '';

  try {
    rmSync(root, { recursive: true, force: true });
    mkdirSync(home, { recursive: true });
    mkdirSync(binDir, { recursive: true });
    process.env.HOME = home;
    writeFileSync(join(root, 'Demo.dll'), 'MZ fake managed assembly fixture\n', 'utf8');
    writeFileSync(join(root, 'App.jar'), 'PK fake java archive fixture\n', 'utf8');

    const systemTools = [Bun.which('ilspycmd'), Bun.which('jadx')].filter(Boolean);
    if (systemTools.length === 0) {
      const absentRun = spawnSync(process.execPath, [process.argv[1] ?? 'scripts/verify-app-managed.ts', '--absent', root], {
        encoding: 'utf8',
        env: { ...process.env, HOME: home, PATH: originalPath },
      });
      const output = `${absentRun.stdout ?? ''}${absentRun.stderr ?? ''}`;
      for (const line of output.trim().split('\n').filter(Boolean)) console.log(line);
      check(absentRun.status === 0, 'absent-tool degradation phase passes');
    } else {
      console.log('skip: system ilspycmd/jadx present; absent-tool assertions skipped');
    }

    const fakeIlspy = join(binDir, 'ilspycmd');
    writeFileSync(fakeIlspy, [
      '#!/bin/sh',
      'if [ "$1" = "-l" ]; then echo "Demo.App.MainWindow"; echo "Demo.App.Helper"; exit 0; fi',
      'if [ "$1" = "-t" ]; then echo "namespace Demo.App"; echo "public class ${2##*.}"; echo "}"; exit 0; fi',
      'echo "unexpected ilspycmd args: $*" >&2; exit 2',
    ].join('\n'), 'utf8');
    chmodSync(fakeIlspy, 0o755);

    const fakeJadx = join(binDir, 'jadx');
    writeFileSync(fakeJadx, [
      '#!/bin/sh',
      'sel=""; out=""',
      'while [ $# -gt 0 ]; do',
      '  case "$1" in',
      '    --single-class) sel="$2"; shift 2 ;;',
      '    --single-class-output) out="$2"; shift 2 ;;',
      '    *) shift ;;',
      '  esac',
      'done',
      'if [ -n "$out" ]; then printf "package com.example;\\npublic class %s {\\n  public void run() {}\\n}\\n" "${sel##*.}" > "$out"; fi',
      'echo "INFO - jadx done"',
    ].join('\n'), 'utf8');
    chmodSync(fakeJadx, 0o755);

    const shimRun = spawnSync(process.execPath, [process.argv[1] ?? 'scripts/verify-app-managed.ts', '--shim', root], {
      encoding: 'utf8',
      env: { ...process.env, HOME: home, PATH: `${binDir}:${originalPath}` },
    });
    const output = `${shimRun.stdout ?? ''}${shimRun.stderr ?? ''}`;
    for (const line of output.trim().split('\n').filter(Boolean)) console.log(line);
    check(shimRun.status === 0, 'ilspycmd/jadx shim phase passes');

    console.log('\nPASS: desktop-app-extension managed decompile fixture flow');
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
