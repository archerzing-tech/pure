// src/shared/reuseNotes.ts
// 同参复用的四条模型侧通知（reuse 域）。
//
// 为什么从引擎搬到 shared：它们是纯数据，且界面按字段 key 取文案参数。字段名
// 一旦只在引擎里写死，改名就能悄悄把界面参数变成空串——词表测试需要能直接
// 构造这四个状态，而不是去启动一次引擎跑复用路径。
//
// 四条只在 reason / scope / next 上有差别；形状与字段顺序完全一致（见
// modelVoice.ts 词表），这样模型读到一个域时只需要认一次字段。

import { buildModelNote } from './modelVoice';

/** 同参重复命令：与上一条调用完全相同，没有真执行。 */
export const DEDUPE_NOTE = buildModelNote('reuse', [
  ['executed', 'false'],
  ['reason', 'identical-call'],
  ['scope', 'turn'],
  ['workspace_changed', 'false'],
  ['next', 'change-args-or-state-why'],
]);

// 同回合重复命令短路（2026-12-06 用户判例：同一回合重复全量测试/重复跑同一条
// 命令，只靠提示词纪律治不住）：成功跑过、且之后没有任何成功写入的同一条
// 命令，再发一次就是重复校验——直接复用上次真实输出。
export const REPEAT_COMMAND_NOTE = buildModelNote('reuse', [
  ['executed', 'false'],
  ['reason', 'ran-this-turn'],
  ['scope', 'turn'],
  ['workspace_changed', 'false'],
  ['next', 'change-args-or-state-why'],
]);

// 跨回合重复命令（2026-12-06 第 3 步，灰度）：同一会话里上一回合真跑过、且
// 之后没有任何改世界的动作，这条命令的输出仍代表当前工作区——复用旧输出，
// 不再烧一遍 wall time。措辞与同回合同源，只把时间范围讲清楚。
export const SESSION_REPEAT_COMMAND_NOTE = buildModelNote('reuse', [
  ['executed', 'false'],
  ['reason', 'ran-earlier-turn'],
  ['scope', 'session'],
  ['workspace_changed', 'false'],
  ['next', 'change-args-or-state-why'],
]);

/** 跨回合重复读（2026-12-13）：上一回合读过、之后本会话没有任何成功写入，
 *  同一路径再读一遍只是多付一份上下文。真要新内容就先动一下文件（写入换代）
 *  或换 offset/limit——后者不会命中，等价于明说「我要重新看」。 */
export const SESSION_REPEAT_READ_NOTE = buildModelNote('reuse', [
  ['executed', 'false'],
  ['reason', 'read-earlier-turn'],
  ['scope', 'session'],
  ['workspace_changed', 'false'],
  ['next', 'different-offset-or-state-why'],
]);

/** 同回合重复读的说明：内容已经在上一跳的工具结果里，重读一遍只是多付一次 I/O
 *  与一份上下文；要另一段就换 offset/limit，要新内容就先说清为什么要重读。 */
export const REPEAT_READ_NOTE = buildModelNote('reuse', [
  ['executed', 'false'],
  ['reason', 'read-this-turn'],
  ['scope', 'turn'],
  ['workspace_changed', 'false'],
  ['next', 'different-offset-or-state-why'],
]);

/** 同回合整文件读变体去重（2026-12-13 hy4 判例）：模型用 Get-Content -Raw
 *  后接不同处理脚本反复整读同一文件，每次参数都变、同参复用全部绕过。同一
 *  回合、同一文件、同一世界代内再整读 = 拿同一份正文重算，第一份正文已在
 *  上下文里，直接复用。分段读（-TotalCount/-Tail/Select-Object 分片）不进
 *  这条——那是模型明说只要一段。 */
export const WHOLE_FILE_READ_NOTE = buildModelNote('reuse', [
  ['executed', 'false'],
  ['reason', 'whole-file-read-this-turn'],
  ['scope', 'turn'],
  ['workspace_changed', 'false'],
  ['next', 'read_file-offset-or-code_searcher'],
]);
