// src/tools/impl/__tests__/appProbe.test.ts
// 桌面应用探索 P0 契约：形态判断的证据/置信度、AppMap slug 稳定性、工具参数校验。
// 真机探测（plutil/codesign/otool 等）由宿主命令完成；这里锁纯逻辑与失败路径。

import { describe, expect, it } from 'bun:test';
import { appSlug, classifyAppForm, extensionSeamsFor, isSafeRizinSelector, runAppProbeTool, runBinaryQueryTool } from '../appProbe';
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
