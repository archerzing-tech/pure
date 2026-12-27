// scripts/verify-app-extension.ts
// 桌面应用智能 P2 端到端夹具探针（docs/desktop-app-extension-design-2026-12.md §六 P2 验收）。
// 在临时目录造两个最小 .app 夹具（原生脚本形态 + Electron 形态），走完
// app_probe → app_copy → 副本改动 → app_verify（通过 / 冒烟失败自动回滚）→ app_rollback，
// 确认原安装从未被修改，并覆盖 macOS 原生与 Electron 两种形态判断。
// 用法：bun run verify:app-extension

import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { NodeToolAdapter } from '../src/adapter/node/NodeToolAdapter';
import { runAppCopyTool, runAppRollbackTool, runAppVerifyTool } from '../src/tools/impl/appExtend';
import { runAppProbeTool } from '../src/tools/impl/appProbe';

function readFileSyncSafe(path: string): string {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return '';
  }
}

function check(condition: boolean, message: string): void {
  if (!condition) throw new Error(`FAIL: ${message}`);
  console.log(`ok: ${message}`);
}

const fixtureRoot = join(tmpdir(), `pure-app-extension-fixture-${process.pid}`);
const appPath = join(fixtureRoot, 'Demo.app');
const executablePath = join(appPath, 'Contents', 'MacOS', 'Demo');
const resourcePath = join(appPath, 'Contents', 'Resources', 'base.txt');
const slugDirs: string[] = [];
function rememberSlug(slug: string | undefined): void {
  if (slug) slugDirs.push(join(homedir(), '.pure', 'appmap', slug));
}

try {
  rmSync(fixtureRoot, { recursive: true, force: true });
  mkdirSync(join(appPath, 'Contents', 'MacOS'), { recursive: true });
  mkdirSync(join(appPath, 'Contents', 'Resources'), { recursive: true });
  writeFileSync(executablePath, '#!/bin/sh\necho "demo original ok"\n', 'utf8');
  chmodSync(executablePath, 0o755);
  writeFileSync(resourcePath, 'base-resource\n', 'utf8');

  const adapter = new NodeToolAdapter({ workspace: process.cwd() });

  const probe = await runAppProbeTool({ path: appPath, refresh: true }, adapter, undefined);
  const probeJson = JSON.parse(probe.output) as { slug?: string; form?: { primary?: string } };
  check(probe.ok, 'app_probe succeeds on fixture');
  // 夹具可执行文件是 shell 脚本（不是 Mach-O）：诚实返回 unknown 而不是乱猜。
  check(probeJson.form?.primary === 'unknown', `app_probe honestly reports unknown for a script fixture (got ${probeJson.form?.primary})`);
  rememberSlug(probeJson.slug);

  const copy = await runAppCopyTool({ source: appPath }, adapter, undefined);
  const copyJson = JSON.parse(copy.output) as { snapshotId?: string; copyPath?: string; hashMatches?: boolean; slug?: string };
  rememberSlug(copyJson.slug);
  check(copy.ok && Boolean(copyJson.snapshotId) && Boolean(copyJson.copyPath), 'app_copy creates a working copy and snapshot');
  check(copyJson.hashMatches === true, 'app_copy source/copy hashes match');
  const copyPath = copyJson.copyPath ?? '';
  const snapshotId = copyJson.snapshotId ?? '';
  check(existsSync(copyPath) && copyPath !== appPath, 'working copy exists separately from the installed app');

  // T1 模拟：只在副本上增加一个能力文件。
  const featurePath = join(copyPath, 'Contents', 'Resources', 'feature.txt');
  writeFileSync(featurePath, 'new-capability-enabled\n', 'utf8');

  const verifyPass = await runAppVerifyTool({
    snapshot: snapshotId,
    smoke: [{ type: 'command', command: './Contents/MacOS/Demo', expectContains: 'demo original ok' }],
    capabilities: [{ type: 'fileContains', path: 'Contents/Resources/feature.txt', text: 'new-capability-enabled' }],
    recordExperience: false,
  }, adapter, undefined);
  const verifyPassJson = JSON.parse(verifyPass.output) as { passed?: boolean; smokePassed?: boolean; capabilitiesPassed?: boolean; rolledBack?: boolean };
  check(verifyPass.ok && verifyPassJson.passed === true, 'app_verify passes smoke + capability checks on the copy');
  check(verifyPassJson.smokePassed === true && verifyPassJson.capabilitiesPassed === true, 'both smoke and capabilities passed');
  check(verifyPassJson.rolledBack === false, 'no rollback on a passing run');
  check(!existsSync(join(appPath, 'Contents', 'Resources', 'feature.txt')), 'installed app was not modified by the change');

  // 冒烟失败：应自动恢复副本（feature.txt 被还原掉）。
  const verifyFail = await runAppVerifyTool({
    snapshot: snapshotId,
    smoke: [{ type: 'command', command: 'exit 3', expectExit: 0 }],
    capabilities: [{ type: 'fileExists', path: 'Contents/Resources/feature.txt' }],
  }, adapter, undefined);
  const verifyFailJson = JSON.parse(verifyFail.output) as { passed?: boolean; smokePassed?: boolean; rolledBack?: boolean };
  check(verifyFail.ok && verifyFailJson.passed === false && verifyFailJson.smokePassed === false, 'app_verify reports smoke failure');
  check(verifyFailJson.rolledBack === true, 'smoke failure triggers automatic rollback');
  check(!existsSync(featurePath), 'rollback restored the clean copy (feature file removed)');

  const rollback = await runAppRollbackTool({ snapshot: snapshotId, mode: 'remove' }, adapter, undefined);
  const rollbackJson = JSON.parse(rollback.output) as { ok?: boolean; removed?: boolean };
  check(rollback.ok && rollbackJson.ok === true && rollbackJson.removed === true, 'app_rollback removes the working copy');
  check(!existsSync(copyPath), 'working copy is gone after remove');
  check(existsSync(executablePath), 'installed fixture app still exists untouched');

  // ── Electron 形态夹具：确认 app_probe 识别 app.asar / Electron Framework，且 T1 副本改动可验证 ──
  const electronRoot = join(fixtureRoot, 'ElectronDemo.app');
  const electronExe = join(electronRoot, 'Contents', 'MacOS', 'ElectronDemo');
  const electronAsar = join(electronRoot, 'Contents', 'Resources', 'app.asar');
  const electronFramework = join(electronRoot, 'Contents', 'Frameworks', 'Electron Framework.framework', 'Versions', 'A', 'Electron Framework');
  mkdirSync(join(electronRoot, 'Contents', 'MacOS'), { recursive: true });
  mkdirSync(join(electronRoot, 'Contents', 'Resources'), { recursive: true });
  mkdirSync(join(electronRoot, 'Contents', 'Frameworks', 'Electron Framework.framework', 'Versions', 'A'), { recursive: true });
  writeFileSync(join(electronRoot, 'Contents', 'Info.plist'), [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0"><dict>',
    '  <key>CFBundleIdentifier</key><string>com.example.electrondemo</string>',
    '  <key>CFBundleName</key><string>ElectronDemo</string>',
    '  <key>CFBundleExecutable</key><string>ElectronDemo</string>',
    '  <key>CFBundleShortVersionString</key><string>1.0.0</string>',
    '</dict></plist>',
  ].join('\n'), 'utf8');
  writeFileSync(electronExe, '#!/bin/sh\necho "electron demo ok"\n', 'utf8');
  chmodSync(electronExe, 0o755);
  writeFileSync(electronAsar, '{"main":"main.js","feature":"original"}', 'utf8');
  writeFileSync(electronFramework, 'fake framework binary', 'utf8');

  const eProbe = await runAppProbeTool({ path: electronRoot, refresh: true }, adapter, undefined);
  const eProbeJson = JSON.parse(eProbe.output) as { slug?: string; form?: { primary?: string } };
  check(eProbe.ok && eProbeJson.form?.primary === 'electron', `app_probe classifies Electron fixture as electron (got ${eProbeJson.form?.primary})`);
  rememberSlug(eProbeJson.slug);

  const eCopy = await runAppCopyTool({ source: electronRoot }, adapter, undefined);
  const eCopyJson = JSON.parse(eCopy.output) as { snapshotId?: string; copyPath?: string; slug?: string };
  rememberSlug(eCopyJson.slug);
  check(eCopy.ok && Boolean(eCopyJson.copyPath) && Boolean(eCopyJson.snapshotId), 'app_copy creates an Electron working copy');
  const eCopyPath = eCopyJson.copyPath ?? '';
  const eSnapshot = eCopyJson.snapshotId ?? '';
  const eAsarCopy = join(eCopyPath, 'Contents', 'Resources', 'app.asar');
  writeFileSync(eAsarCopy, '{"main":"main.js","feature":"new-capability-enabled"}', 'utf8');

  const eVerify = await runAppVerifyTool({
    snapshot: eSnapshot,
    smoke: [{ type: 'command', command: './Contents/MacOS/ElectronDemo', expectContains: 'electron demo ok' }],
    capabilities: [{ type: 'fileContains', path: 'Contents/Resources/app.asar', text: 'new-capability-enabled' }],
    recordExperience: false,
  }, adapter, undefined);
  const eVerifyJson = JSON.parse(eVerify.output) as { passed?: boolean; smokePassed?: boolean; capabilitiesPassed?: boolean };
  check(eVerify.ok && eVerifyJson.passed === true && eVerifyJson.smokePassed === true && eVerifyJson.capabilitiesPassed === true, 'Electron T1 copy change passes smoke + capability checks');
  check(!readFileSyncSafe(electronAsar).includes('new-capability-enabled'), 'installed Electron fixture app.asar was not modified');

  const eRollback = await runAppRollbackTool({ snapshot: eSnapshot, mode: 'remove' }, adapter, undefined);
  const eRollbackJson = JSON.parse(eRollback.output) as { ok?: boolean; removed?: boolean };
  check(eRollback.ok && eRollbackJson.ok === true && eRollbackJson.removed === true && !existsSync(eCopyPath), 'Electron working copy removed by app_rollback');

  console.log('\nPASS: desktop-app-extension P2 fixture flow (native + Electron)');
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
} finally {
  rmSync(fixtureRoot, { recursive: true, force: true });
  for (const dir of slugDirs) rmSync(dir, { recursive: true, force: true });
}
