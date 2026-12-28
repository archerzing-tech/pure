// src/tools/impl/__tests__/appProbe.test.ts
// 桌面应用探索 P0 契约：形态判断的证据/置信度、AppMap slug 稳定性、工具参数校验。
// 真机探测（plutil/codesign/otool 等）由宿主命令完成；这里锁纯逻辑与失败路径。

import { describe, expect, it } from 'bun:test';
import { appSlug, classifyAppForm, extensionSeamsFor, isJavaArchivePath, isManagedAssemblyPath, isSafeManagedSelector, isSafeRizinSelector, parseGhidraMarkedOutput, runAppProbeTool, runBinaryQueryTool, runPowerShell } from '../appProbe';
import type { ToolRuntime } from '../../runtime';

function fakeRuntime(): ToolRuntime {
  return {
    runArgv: async () => ({ exitCode: -1, stdout: '', stderr: 'not used' }),
    resolveExecutable: async () => null,
    launchHeadlessChrome: async () => null,
    writeArtifact: async () => '/tmp/artifact',
  };
}

describe('classifyAppForm', () => {
  it('Electron is identified from app.asar with high confidence', () => {
    const v = classifyAppForm({ resources: ['Contents/Resources/app.asar'], fileKind: 'Mach-O 64-bit executable arm64' });
    expect(v[0]?.form).toBe('electron');
    expect(v[0]?.confidence).toBeGreaterThanOrEqual(0.9);
    expect(v[0]?.evidence.join(' ')).toContain('app.asar');
    expect(v.some((x) => x.form === 'native-macos')).toBe(true);
  });

  it('Tauri marker beats plain WebView2 evidence', () => {
    const v = classifyAppForm({
      topLevel: ['WebView2Loader.dll'],
      markerHits: ['tauri://localhost'],
      fileKind: 'Mach-O 64-bit executable x86_64',
    });
    expect(v[0]?.form).toBe('tauri');
    expect(v.some((x) => x.form === 'webview2')).toBe(false);
  });

  it('WebView2 without Tauri marker is reported as webview2', () => {
    const v = classifyAppForm({ topLevel: ['WebView2Loader.dll'], fileKind: 'PE32+ executable (GUI) x86-64' });
    expect(v[0]?.form).toBe('webview2');
  });

  it('.NET / Java / Unity / Flutter / Qt evidence each route to their form', () => {
    expect(classifyAppForm({ fileKind: 'PE32 executable (GUI) Intel 80386, Mono/.Net assembly' })[0]?.form).toBe('dotnet');
    expect(classifyAppForm({ topLevel: ['app.jar', 'libjvm.so'] })[0]?.form).toBe('java');
    expect(classifyAppForm({ markerHits: ['UnityPlayer.dll'] })[0]?.form).toBe('unity');
    expect(classifyAppForm({ resources: ['libflutter.so', 'flutter_assets'] })[0]?.form).toBe('flutter');
    expect(classifyAppForm({ topLevel: ['Qt5Core.dll', 'libQt6Widgets.so'] })[0]?.form).toBe('qt');
  });

  it('returns honest unknown when evidence is absent', () => {
    const v = classifyAppForm({});
    expect(v).toHaveLength(1);
    expect(v[0]?.form).toBe('unknown');
    expect(v[0]?.confidence).toBeLessThanOrEqual(0.3);
    expect(v[0]?.evidence[0]).toContain('no framework');
  });
});

describe('AppMap slug', () => {
  it('is stable for the same app root and differs across paths', () => {
    const a = appSlug('/Applications/Foo.app');
    expect(appSlug('/Applications/Foo.app')).toBe(a);
    expect(a.startsWith('foo-')).toBe(true);
    expect(appSlug('/Users/me/Applications/Foo.app')).not.toBe(a);
    expect(appSlug('/tmp/Sample.exe').startsWith('sample-')).toBe(true);
  });
});

describe('extension seams', () => {
  it('prefers T0 external seams first for known forms', () => {
    expect(extensionSeamsFor('electron')[0]?.tier).toBe('T0');
    expect(extensionSeamsFor('native-macos').some((s) => s.tier === 'T2')).toBe(true);
    expect(extensionSeamsFor('unknown').some((s) => s.tier === 'T4')).toBe(true);
  });
});

describe('tool argument validation (no host side effects)', () => {
  it('app_probe requires path or process', async () => {
    const r = await runAppProbeTool({}, fakeRuntime());
    expect(r.ok).toBe(false);
    expect(r.output).toContain('requires `path`');
  });

  it('binary_query rejects unsupported query types without probing', async () => {
    const r = await runBinaryQueryTool({ target: '/Applications/Foo.app', query: 'hexdump' }, fakeRuntime());
    expect(r.ok).toBe(false);
    expect(r.output).toContain('unsupported query');
  });

  it('binary_query requires a target', async () => {
    const r = await runBinaryQueryTool({ query: 'plist' }, fakeRuntime());
    expect(r.ok).toBe(false);
    expect(r.output).toContain('requires `target`');
  });
});

describe('runPowerShell argument transport', () => {
  it('encodes script and binds args as quoted block arguments instead of appending raw argv', async () => {
    let sent: string[] = [];
    const runtime: ToolRuntime = {
      ...fakeRuntime(),
      runArgv: async (argv) => {
        sent = argv;
        return { exitCode: 0, stdout: 'ok', stderr: '' };
      },
    };
    const host = { powershell: 'powershell.exe', mode: 'windows', sh: null } as unknown as Parameters<typeof runPowerShell>[1];
    const script = '$p=$args[0]; Write-Output $p';
    const arg = "C:\\Program Files\\O'Brien\\app.exe";
    const r = await runPowerShell(runtime, host, script, [arg], 4000);
    expect(r.exitCode).toBe(0);
    expect(sent.slice(0, 4)).toEqual(['powershell.exe', '-NoProfile', '-NonInteractive', '-EncodedCommand']);
    expect(sent).toHaveLength(5);
    const decoded = Buffer.from(sent[4] ?? '', 'base64').toString('utf16le');
    expect(decoded).toContain(script);
    expect(decoded).toContain("'C:\\Program Files\\O''Brien\\app.exe'");
    // 共享编码前导：zh-CN Windows 下 PowerShell 输出中文路径/报错不按 GBK 乱码。
    expect(decoded).toContain('[Console]::OutputEncoding');
    expect(decoded).toContain("$PSDefaultParameterValues['Get-Content:Encoding']");
    expect(decoded).toContain("$ProgressPreference='SilentlyContinue'");
  });

  it('returns a clear error instead of spawning an overlong -EncodedCommand', async () => {
    let called = false;
    const runtime: ToolRuntime = {
      ...fakeRuntime(),
      runArgv: async () => {
        called = true;
        return { exitCode: 0, stdout: 'ok', stderr: '' };
      },
    };
    const host = { powershell: 'powershell.exe', mode: 'windows', sh: null } as unknown as Parameters<typeof runPowerShell>[1];
    const r = await runPowerShell(runtime, host, 'Write-Output $args[0]', ['x'.repeat(13_000)], 4000);
    expect(r.exitCode).toBe(-1);
    expect(r.stderr).toContain('too long');
    expect(called).toBe(false);
  });
});

describe('deep-query selector safety (P3)', () => {
  it('allows symbol names and addresses', () => {
    expect(isSafeRizinSelector('sym.imp.objc_msgSend')).toBe(true);
    expect(isSafeRizinSelector('0x100003f20')).toBe(true);
    expect(isSafeRizinSelector('-[NSString length]')).toBe(false); // 空白/括号不在白名单内
  });

  it('rejects command separators and empty selectors', () => {
    expect(isSafeRizinSelector('')).toBe(false);
    expect(isSafeRizinSelector('main; !rm -rf /')).toBe(false);
    expect(isSafeRizinSelector('main;q')).toBe(false);
    expect(isSafeRizinSelector('a'.repeat(129))).toBe(false);
  });
});

describe('managed decompile target routing (P3 extension)', () => {
  it('classifies .NET assemblies and Java archives by extension', () => {
    expect(isManagedAssemblyPath('/tmp/App.dll')).toBe(true);
    expect(isManagedAssemblyPath('/tmp/App.exe')).toBe(true);
    expect(isManagedAssemblyPath('/tmp/App.dylib')).toBe(false);
    expect(isJavaArchivePath('/tmp/app.jar')).toBe(true);
    expect(isJavaArchivePath('/tmp/app.apk')).toBe(true);
    expect(isJavaArchivePath('/tmp/libfoo.dylib')).toBe(false);
  });

  it('accepts namespace/nested/generic type selectors and rejects shell metacharacters', () => {
    expect(isSafeManagedSelector('MyApp.MainWindow')).toBe(true);
    expect(isSafeManagedSelector('MyApp.Outer+Inner')).toBe(true);
    expect(isSafeManagedSelector('MyApp.Box`1')).toBe(true);
    expect(isSafeManagedSelector('com.example.MainActivity$Inner')).toBe(true);
    expect(isSafeManagedSelector('')).toBe(false);
    expect(isSafeManagedSelector('MyApp.Main; rm -rf /')).toBe(false);
    expect(isSafeManagedSelector("MyApp.'Main'")).toBe(false);
    expect(isSafeManagedSelector('a'.repeat(201))).toBe(false);
  });
});

describe('Ghidra headless fallback parsing (P3)', () => {
  it('extracts lines between markers and strips Ghidra log prefixes', () => {
    const raw = [
      'INFO  Using log config file',
      'INFO  PureBinaryQuery.java> PURE_GHIDRA_BEGIN',
      'INFO  PureBinaryQuery.java> 0x100000f50 sym.helper',
      '0x100000f80 sym.main',
      'INFO  PureBinaryQuery.java> PURE_GHIDRA_END',
      'INFO  cleanup complete',
    ].join('\n');
    const parsed = parseGhidraMarkedOutput(raw);
    expect(parsed.error).toBeUndefined();
    expect(parsed.lines).toEqual(['0x100000f50 sym.helper', '0x100000f80 sym.main']);
  });

  it('reports script errors and missing end marker honestly', () => {
    const scriptErr = parseGhidraMarkedOutput([
      'PURE_GHIDRA_BEGIN',
      'PURE_GHIDRA_ERROR: function not found: sym.missing',
      'PURE_GHIDRA_END',
    ].join('\n'));
    expect(scriptErr.error).toContain('function not found');

    const truncated = parseGhidraMarkedOutput('INFO  analysis started\nPURE_GHIDRA_BEGIN\n0x1 sym.a');
    expect(truncated.lines).toEqual(['0x1 sym.a']);
    expect(truncated.error).toContain('PURE_GHIDRA_END');

    const noMarkers = parseGhidraMarkedOutput('INFO  failed to analyze');
    expect(noMarkers.lines).toEqual([]);
    expect(noMarkers.error).toContain('no script markers');
  });
});
