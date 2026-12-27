// scripts/verify-app-extension.ts
// 桌面应用智能 P2 端到端夹具探针（docs/desktop-app-extension-design-2026-12.md §六 P2 验收）。
// 在临时目录造一个最小 .app 夹具，走完 app_probe → app_copy → 副本改动 →
// app_verify（通过 / 冒烟失败自动回滚）→ app_rollback 清理，确认原安装从未被修改。
// 用法：bun run verify:app-extension

import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { NodeToolAdapter } from '../src/adapter/node/NodeToolAdapter';
import { runAppCopyTool, runAppRollbackTool, runAppVerifyTool } from '../src/tools/impl/appExtend';
import { runAppProbeTool } from '../src/tools/impl/appProbe';

function check(condition: boolean, message: string): void {
  if (!condition) throw new Error(`FAIL: ${message}`);
  console.log(`ok: ${message}`);
}

const fixtureRoot = join(tmpdir(), `pure-app-extension-fixture-${process.pid}`);
const appPath = join(fixtureRoot, 'Demo.app');
const executablePath = join(appPath, 'Contents', 'MacOS', 'Demo');
const resourcePath = join(appPath, 'Contents', 'Resources', 'base.txt');
let slugDir: string | undefined;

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
  if (probeJson.slug) slugDir = join(homedir(), '.pure', 'appmap', probeJson.slug);

  const copy = await runAppCopyTool({ source: appPath }, adapter, undefined);
  const copyJson = JSON.parse(copy.output) as { snapshotId?: string; copyPath?: string; hashMatches?: boolean };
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

  console.log('\nPASS: desktop-app-extension P2 fixture flow');
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
} finally {
  rmSync(fixtureRoot, { recursive: true, force: true });
  if (slugDir) rmSync(slugDir, { recursive: true, force: true });
}
