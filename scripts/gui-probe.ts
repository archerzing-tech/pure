#!/usr/bin/env bun
// scripts/gui-probe.ts
// 桌面 GUI 真机探针：往运行中的 pure.app 里发一句话，等回复落屏，断言并截图回读。
//
// AX/输入通道与真机判例见 scripts/lib/guiDriver.ts（本脚本与冒烟脚本共用）。
//
// 用法：
//   bun run scripts/gui-probe.ts --prompt "只回复四个字：桌面成功" --expect 桌面成功
//     [--out tmp/gui.png] [--timeout 240000] [--app pure] [--new-chat] [--no-shot]
//
// 退出码：0 = expect 命中；1 = 超时/未命中；2 = 参数错误。stdout 是一行 JSON。

import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createGuiDriver, sleep } from './lib/guiDriver';

const argv = process.argv.slice(2);
const argValue = (name: string): string | undefined => {
  // 两种写法都认：`--out=x.png` 和 `--out x.png`（手敲时后者更自然）。
  const eq = argv.find((a) => a.startsWith(`${name}=`));
  if (eq) return eq.slice(name.length + 1);
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : undefined;
};
const hasFlag = (name: string): boolean => argv.includes(name);

const prompt = argValue('--prompt');
const expect = argValue('--expect');
const appName = argValue('--app') ?? 'pure';
const outPath = resolve(argValue('--out') ?? 'tmp/gui-probe.png');
const timeoutMs = Number(argValue('--timeout') ?? 240_000);
const settleMs = Number(argValue('--settle') ?? 1_500);
const wantShot = !hasFlag('--no-shot');

if (!prompt) {
  console.error('用法：bun run scripts/gui-probe.ts --prompt "..." [--expect 子串] [--out 截图路径] [--timeout ms] [--app pure] [--new-chat] [--no-shot]');
  process.exit(2);
}

const t0 = Date.now();
const occurrences = (hay: string, needle: string): number => (needle ? hay.split(needle).length - 1 : 0);
const driver = createGuiDriver(appName);

async function main(): Promise<void> {
  driver.ensureFront();
  await driver.waitForWindow();
  await sleep(300);

  if (hasFlag('--new-chat')) {
    driver.pressButton('新对话');
    await sleep(800);
  }

  const before = driver.dumpAx().texts.join('\n');
  const chatOpen = /(^|\n)YOU(\n|$)/.test(before) || before.includes('PURE\n');
  const landedVia = await driver.placePrompt(prompt!, chatOpen);

  driver.ensureFront();
  Bun.spawnSync(['osascript', '-e', 'tell application "System Events" to key code 36']);

  // 回显的 prompt 与思考块都会重复 prompt 里的词，所以两重判据：
  //   a) expect 出现次数比 prompt 本身多（消息确实落屏了，而不是只看到回显）；
  //   b) 两次采样的 AX 文本完全一致（流式输出停了，而不是半句话就通过）。
  const expectedCount = occurrences(prompt!, expect ?? '') + 1;
  const deadline = Date.now() + timeoutMs;
  let snap = '';
  let prev = '';
  let ok = false;
  while (Date.now() < deadline) {
    await sleep(1_000);
    const texts: string[] = driver.dumpAx().texts;
    snap = texts.join('\n');
    const hit = expect
      ? occurrences(snap, expect) >= expectedCount
      : snap.includes(prompt!.slice(0, Math.min(6, prompt!.length))) && snap.includes('就绪') && Date.now() - t0 > 6_000;
    if (hit && snap === prev) {
      ok = true;
      break;
    }
    prev = snap;
  }

  if (ok) await sleep(settleMs);
  snap = driver.dumpAx().texts.join('\n');
  if (expect) ok = occurrences(snap, expect) >= expectedCount;

  const lines = snap.split('\n').map((s) => s.trim()).filter(Boolean);
  const replyTail = lines.slice(-12).join('\n');
  // 设置面板里「直连失败会自动改走加速节点」这类说明也含「失败」，它不是本次运行的报错。
  const errorHits = lines
    .filter((l) => /错误|失败|Error|error:/.test(l) && !/路由|加速节点|镜像|SLA/.test(l))
    .slice(0, 5);

  let screenshot: string | undefined;
  let screenshotSmall: string | undefined;
  if (wantShot) {
    mkdirSync(dirname(outPath), { recursive: true });
    driver.ensureFront();
    const shot = Bun.spawnSync(['screencapture', '-x', '-o', outPath]);
    if (shot.exitCode !== 0) throw new Error(`screencapture 失败：${shot.stderr.toString().trim()}`);
    screenshot = outPath;
    const small = outPath.replace(/\.png$/, '') + '-small.png';
    Bun.spawnSync(['sips', '-Z', '1200', outPath, '--out', small]);
    screenshotSmall = small;
  }

  console.log(JSON.stringify({
    ok,
    prompt,
    expect: expect ?? null,
    landedVia,
    elapsedMs: Date.now() - t0,
    screenshot: screenshot ?? null,
    screenshotSmall: screenshotSmall ?? null,
    errorHits,
    replyTail,
  }, null, 2));
  process.exit(ok ? 0 : 1);
}

main().catch((err) => {
  console.error(JSON.stringify({ ok: false, error: String(err instanceof Error ? err.message : err) }));
  process.exit(1);
});
