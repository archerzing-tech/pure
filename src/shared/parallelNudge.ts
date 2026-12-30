// src/shared/parallelNudge.ts
// 生产侧并行提醒（2026-11-18 大屏复测判例）：fan-out 教学（2767157）让模型
// 「知情」，但 flash 档模型的 solo 决策依旧保守——run3 主线直写 114.9KB 仍
// 零委派，78 分钟到全绿（run1 到绿只要 24 分钟）。这一层做感知手脚：主线
// 整体写入越过阈值且本回合零委派时，记一条一次性处方（读即清）注入
// user-turn——把「你已经直写了多少、剩余工作值不值得批量委派」摆到模型眼前。
// 裁决权仍在模型：紧耦合就继续 solo，处方不构成指令（决策边界：机制只做
// 感知，何时拆归模型）。阈值 24KB≈两三个中等模块（2026-11-20 用户判例：
// 「多 agent 激发不够果断」——60KB 时往往已经连写四五个模块，拆分窗口过去
// 了；提前到第二三个模块，让模型在还有活可拆时抬头看一眼）。单回合至多一条
// （sticky，读过即清）。验收脚本/测试脚手架的写入不计入体量：它们不是可委派
// 的产品模块（判例 session_1798629717766_1：20KB 游戏 + 5KB verify.mjs 凑出
// 25KB 误触发零委派提醒）。
// shared 层不碰存储，也不读 i18n（providerSelfHeal 同构）。

import { buildModelNote, type ModelNote } from './modelVoice';
import { isVerificationScriptPath } from './verificationHygiene';

const THRESHOLD_BYTES = 24_000;

let pending: string | null = null;
// 与 pending 同生共死的结构版本：宿主拉走字符串后，引擎仍可取结构化通知发
// ModelNote 事件（界面渲染人话用）。两者由同一处生产，读即一起清。
let pendingNote: ModelNote | null = null;
// 2026-12-06 真机判例（appwall 构建，同一 user 回合 3 次注入）：引擎在每个
// 工具配平点都会 pull 一次，"读过即清"只保证 pending 不覆盖，不保证同一回合
// 不再记——10→12→14 个文件的累计体量让每次重记都带着新数字，于是三条近似
// 重复的处方整段进入后续每一轮上下文。处方是回合级的感知，不是每轮播报。
let deliveredThisTurn = false;

/** 回合边界清场：引擎每次 run 建 tracker 时调用。 */
export function beginParallelNudgeTurn(): void {
  pending = null;
  pendingNote = null;
  deliveredThisTurn = false;
}

/** 回合中途记账：主线 write_file 每次成功后调用。累计越过阈值且本回合尚未
 *  送达过提醒时落一条处方（之后同回合的写入不再触发）。返回刚产出的结构化
 *  通知（没有则 null），供引擎发 ModelNote 事件。 */
export function recordMainThreadWriteBytes(bytes: number, files: number): ModelNote | null {
  if (deliveredThisTurn) return null;
  if (pending !== null) return null;
  if (!(bytes >= THRESHOLD_BYTES)) return null;
  const kb = Math.round(bytes / 1024);
  // 模型侧方言（见 shared/modelVoice）：只报数字与可执行分支，不劝说。
  // 「每轮都要重读」是这条通知唯一需要模型知道代价的理由，放在 cost 里。
  pendingNote = buildModelNote('parallel', [
    ['main_writes', String(files)],
    ['main_bytes', `${kb}KB`],
    ['delegations', '0'],
    ['cost', 'every-future-round-rereads-own-transcript'],
    ['action', 'decide-split-before-next-module'],
    ['if_split', 'pin-contract-then-batch-code_editor'],
    ['if_coupled', 'continue-solo'],
  ]);
  pending = pendingNote.raw;
  return pendingNote;
}

/**
 * 回合写入账（2026-11-23 收口）：引擎是唯一的记账人，宿主只回答「这次调用
 * 是不是委派」。此前 GUI 在事件流里按 args 记、CLI 在 execute 层包一层记，
 * 同一个事实两套实现，各自的阈值口径还容易漂。现在两边都删掉，引擎按 run
 * 建一个 tracker，工具结果配平时 observe 一次。
 */
export interface TurnWriteTracker {
  /** 每个真实执行的工具结果调一次。委派现身即封口（模型已经自己拆过路）。 */
  observe(toolName: string, args: string | undefined, success: boolean, delegated: boolean): void;
}

export function createTurnWriteTracker(): TurnWriteTracker {
  beginParallelNudgeTurn();
  let bytes = 0;
  let files = 0;
  let delegationSeen = false;
  return {
    observe(toolName: string, args: string | undefined, success: boolean, delegated: boolean): void {
      if (delegated) {
        delegationSeen = true;
        return;
      }
      if (!success || delegationSeen) return;
      const base = toolName.includes('__') ? toolName.slice(toolName.lastIndexOf('__') + 2) : toolName;
      if (base !== 'write_file' || !args) return;
      let chars = 0;
      try {
        const parsed: unknown = JSON.parse(args);
        if (parsed && typeof parsed === 'object') {
          const obj = parsed as { path?: unknown; content?: unknown };
          // 验收脚本/测试脚手架不是可委派的产品模块：把它们算进「主线直写
          // 多少」会让小单文件任务误触发并行处方（判例 session_1798629717766_1：
          // 20KB 游戏 + 5KB verify.mjs 凑出 25KB 触发零委派提醒）。
          if (typeof obj.path === 'string' && isVerificationScriptPath(obj.path)) return;
          if (typeof obj.content === 'string') chars = obj.content.length;
        }
      } catch {
        // 参数残缺不记账：那条走失败/截断救援路径，自有对应文案。
        return;
      }
      bytes += chars;
      files += 1;
      recordMainThreadWriteBytes(bytes, files);
    },
  };
}

/** 读走处方（读即清）。无处方返回空串——envFacts 装配零开销。 */
export function takeBuildParallelNudge(): string {
  const p = pending;
  pending = null;
  if (p) deliveredThisTurn = true;
  return p ?? '';
}

/**
 * 取走与 `takeBuildParallelNudge` 同一处方的结构化通知（读即清）。宿主已把
 * 字符串读走时，引擎仍能发一条 ModelNote 事件给人类界面。
 */
export function takeBuildParallelNudgeNote(): ModelNote | null {
  const n = pendingNote;
  pendingNote = null;
  return n;
}

/** 测试与跨回合清场用（进程级状态，flaky-quartet 判例）。 */
export function resetParallelNudgeForTests(): void {
  pending = null;
  pendingNote = null;
  deliveredThisTurn = false;
}
