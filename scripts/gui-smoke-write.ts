#!/usr/bin/env bun
// scripts/gui-smoke-write.ts
// 可复跑的 GUI 冒烟：让真机纯跑一轮写文件任务，在关键卡面出现时截图，并核对
// 「界面只出人话、不出方言」与「文件真的落盘」。
//
// 为什么要有第二个脚本：gui-probe 是一次性探针（发一句、判一句、截一张），它的
// 结论靠人看。这块界面（工具卡摘要行、产物卡、通知译文）每次改动都要回归，得有一条
// 固定输入、固定断言、固定截图位置的命令，让「我看过了」变成「跑一下」。
//
// 前置：GUI 已在运行（`bun run gui`）。AX 与屏幕录制权限、真机判例见
// scripts/lib/guiDriver.ts。
//
// 用法：
//   bun run smoke:gui-write [--app pure] [--out-dir tmp/gui-smoke] [--timeout 300000]
//
// 产物：
//   <out-dir>/01-tool-card.png   写文件落盘那一刻的卡面
//   <out-dir>/02-final.png       收工（或等满 --settle-wait）时的终态
//
// 关于折叠态摘要行的像素：卡片默认展开时，几千字符的 INPUT 会把摘要行顶出
// 视口，截不到；能不能拍到取决于设置里是否关掉「工具卡片自动展开」。文字断言
// 不依赖像素：摘要行在 AXDisclosureTriangle 的标题里（noteLabelSeen）。
//   stdout 一行 JSON：checks 里每一项都是可直接引用的结论。
//
// 退出码：0 = 文件落盘 + 工具卡上屏 + 无方言泄漏 + 通知译文上屏；
//        1 = 任一硬断言失败或超时；2 = 参数错误。

import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { createGuiDriver, sleep } from './lib/guiDriver';

const argv = process.argv.slice(2);
const argValue = (name: string, fallback: string): string => {
  const eq = argv.find((a) => a.startsWith(`${name}=`));
  if (eq) return eq.slice(name.length + 1);
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : fallback;
};

const appName = argValue('--app', 'pure');
// 一次真机写文件（含模型自查/重写）实测会跑到 5–8 分钟，默认留足。
const timeoutMs = Number(argValue('--timeout', '600000'));
// 拿到写文件卡之后最多再等这么久：模型常在这之后反复整篇重写，而界面证据
// （卡面 + 会话正文）那时已经齐了。等不到就截当前帧，不拿模型习惯当失败。
const settleWaitMs = Number(argValue('--settle-wait', '120000'));
const root = resolve(import.meta.dir, '..');
const outDir = resolve(root, argValue('--out-dir', 'tmp/gui-smoke'));
const target = resolve(outDir, 'smoke-write.md');
const DONE = 'SMOKE-DONE';

// 为什么要求 240 行 / 一次写完：写文件通知的闸门是 6000 字符（writeFeedback.ts），
// 低一档的分段写不会产生通知，冒烟就会「通过」但根本没覆盖摘要行。
const prompt = [
  `用 write_file 一次写完 ${target}`,
  // 目标定得比闸门高一截：模型估字数普遍偏低（实测要 6600 时只写到 5596），
  // 写不到 6000 字符就不会产生通知，冒烟会“跑完了但什么都没覆盖”。
  '内容是一篇讲事件驱动的 Markdown 笔记：150 行，每行约 60 个汉字（共约 9000 字符）。',
  '只用 write_file：不要 append、不要 edit_file、不要跑任何自查命令。',
  '写完后立刻只回复一行：' + DONE,
].join('');

if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
  console.error('--timeout 必须是正数（毫秒）');
  process.exit(2);
}

const t0 = Date.now();
const driver = createGuiDriver(appName);
const occurrences = (hay: string, needle: string): number => (needle ? hay.split(needle).length - 1 : 0);

const fileChars = (): number => {
  try {
    return existsSync(target) ? readFileSync(target, 'utf8').length : 0;
  } catch {
    return 0;
  }
};

function shot(name: string): string | undefined {
  const win = driver.windowRect();
  const out = resolve(outDir, name);
  mkdirSync(outDir, { recursive: true });
  driver.ensureFront();
  // 只截应用窗口：整屏截图里 90% 是别人的东西，回归时看不出卡面变化。
  const args = win
    ? ['-x', '-o', '-R', `${Math.round(win.x)},${Math.round(win.y)},${Math.round(win.w)},${Math.round(win.h)}`, out]
    : ['-x', '-o', out];
  const r = Bun.spawnSync(['screencapture', ...args]);
  return r.exitCode === 0 ? out : undefined;
}

async function main(): Promise<void> {
  // 复跑不留上一次的证据：旧文件会让「文件存在」这条断言假绿。
  rmSync(target, { force: true });

  driver.ensureFront();
  await driver.waitForWindow();
  await sleep(300);
  driver.pressButton('新对话');
  await sleep(800);

  const before = driver.dumpAx().texts.join('\n');
  const chatOpen = /(^|\n)YOU(\n|$)/.test(before) || before.includes('PURE\n');
  const landedVia = await driver.placePrompt(prompt, chatOpen);
  driver.ensureFront();
  Bun.spawnSync(['osascript', '-e', 'tell application "System Events" to key code 36']);

  const expectedDone = occurrences(prompt, DONE) + 1;
  const deadline = Date.now() + timeoutMs;
  // 回显的 prompt 里也有终句，所以要求出现次数比 prompt 本身多一次；再要求两次
  // 采样一致（流式停了），否则半句就过。
  let text = '';
  // 方言泄漏的判据要同时覆盖 texts 与 controls：工具卡的摘要行就在 controls
  // （AXDisclosureTriangle 标题），只扫 texts 会让「无泄漏」假绿。
  let visibleText = '';
  let prev = '';
  let turnSettled = false;
  let toolCardShot: string | undefined;
  let artifactSeen = false;
  let noteSeen = false;
  let cardAt = 0;
  while (Date.now() < deadline) {
    await sleep(1_000);
    const ax = driver.dumpAx();
    text = ax.texts.join('\n');
    visibleText = [...ax.texts, ...ax.controls].join('\n');
    // 工具卡的文字在 controls（AXDisclosureTriangle 标题）里，不在 texts 里；
    // 也不能拿路径当判据——它在用户回显里就有，首版冒烟就这么假绿过一次。
    const cardLine = ax.controls.find((c) => /Write path=/.test(c));
    if (cardLine && /✎/.test(cardLine)) noteSeen = true;
    if (!artifactSeen && ax.controls.some((c) => c.includes('/smoke-write.md') && c.includes('打开'))) artifactSeen = true;
    // 等卡片结算再截：结算后的摘要行才带状态与通知译文，待跑态截出来只有一个转圈。
    if (!toolCardShot && cardLine && /✓|✗/.test(cardLine)) {
      toolCardShot = shot('01-tool-card.png');
      cardAt = Date.now();
    }
    if (cardAt && Date.now() - cardAt > settleWaitMs) break;
    // 卡片判据不能只靠 AX：写卡的摘要行在长 INPUT 上方，滚到底时它可能在
    // 窗口外，AX 就不报它（isOnScreen）。文件落盘到闸门才是确定信号。
    if (!toolCardShot && fileChars() >= 6_000) {
      toolCardShot = shot('01-tool-card.png');
      cardAt = Date.now();
    }
    const replied = occurrences(text, DONE) >= expectedDone;
    // 模型可能不守「只回一行」的约定：输入框回到「就绪」且画面不再变，也算收工。
    const idle = text.includes('就绪');
    if ((replied || idle) && text === prev) {
      turnSettled = true;
      break;
    }
    prev = text;
  }

  await sleep(1_200);
  const finalAx = driver.dumpAx();
  text = finalAx.texts.join('\n');
  visibleText = [...finalAx.texts, ...finalAx.controls].join('\n');
  const finalCard = finalAx.controls.find((c) => /Write path=/.test(c));
  if (finalCard && /✎/.test(finalCard)) noteSeen = true;
  const finalShot = shot('02-final.png');

  const fileExists = existsSync(target);
  // 字符数，不是字节数：写文件通知的闸门量的是 content.length，中文一个汉字
  // 占 3 字节，拿字节判会把 2000 字当成 6000 字。
  const chars = fileChars();
  const checks = {
    /** 回合收工（终句落屏或界面回「就绪」）。 */
    reply: turnSettled,
    /** 模型按约定只回了终句；false 不算失败——模型不守约定是常态。 */
    replyMarker: occurrences(text, DONE) >= expectedDone,
    /** 写文件真的发生了，且达到了通知闸门（6000 字符），而不是只在会话里说了一句。 */
    fileWritten: fileExists && chars >= 6_000,
    /** 工具卡与产物卡都上过屏。 */
    toolCard: !!toolCardShot,
    artifact: artifactSeen,
    /** 方言原文不得漏到界面：texts + controls 都扫，这是双通道改造的底线。 */
    noDialectLeak: !/(^|\n)\s*\[(write|reuse|parallel)\]/.test(visibleText),
    /** 通知的人话译文进过摘要行（工具卡标题里能看到 ✎）。
     *  硬断言：AX 对 <summary> 后置 span 不保证上报，漏读时按失败排查截图。 */
    noteLabelSeen: noteSeen,
  };
  // 硬断言只看界面与本轮产出；reply / artifact 反映模型行为，不拿来判界面冒烟。
  const ok = checks.fileWritten && checks.toolCard && checks.noDialectLeak && checks.noteLabelSeen;

  console.log(JSON.stringify({
    ok,
    app: appName,
    landedVia,
    elapsedMs: Date.now() - t0,
    target,
    fileChars: chars,
    checks,
    screenshots: { toolCard: toolCardShot ?? null, final: finalShot ?? null },
  }, null, 2));
  process.exit(ok ? 0 : 1);
}

main().catch((err) => {
  console.error(JSON.stringify({ ok: false, error: String(err instanceof Error ? err.message : err) }));
  process.exit(1);
});
