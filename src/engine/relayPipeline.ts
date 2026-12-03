// src/engine/relayPipeline.ts
// 北极星第 5 步 · 接力流水线（relay pipeline）。
// 「接力流水线是委派参数的声明式扩展，不是 agent 间私开 socket」
// （docs/multi-agent-self-evolving-architecture.md 原则三 · 事件即接口）。
// 模型在同一条消息的批量工具调用里用保留参数 relay 声明接力关系：
//   relay.as   — 本调用的产出登记为一个阶段名，供同批下游调用引用；
//   relay.from — { 阶段名: 参数名 }，执行前把该阶段的产出直接灌进本调用的
//                对应参数。上游产出不再绕经父级上下文中转（父会话不被刷屏），
//                交接由 ToolExecutionCoordinator 按拓扑序执行。
// 本模块只做纯计算：声明解析 / 校验 / 拓扑分层 / 参数替换 / 收据文本。
// 执行编排与「观察消隐」的时机在 ToolExecutionCoordinator（上游产出被下游
// 成功消费后，父级观察替换为一行收据；下游失败则回灌完整产出供重规划）。

import { parseToolArguments } from '../shared/parseRepair';
import type { ToolCall } from '../shared/types';
import type { ExecutedToolResult } from './ToolExecutionCoordinator';

/** One call's parsed relay declaration (absent → undefined). */
export interface RelayDecl {
  /** Register this call's output under a stage name for same-batch consumers. */
  as?: string;
  /** stage name → local argument name: that stage's output becomes args[argName]. */
  from?: Record<string, string>;
  /** 依赖声明（B3.3 第一步）：本批的阶段名或调用 id。只加起飞顺序边，
   *  不替换参数（数据用 `from` 传）。跨批依赖不在这里排队——见 planRelayLevels。 */
  dependsOn?: string[];
}

/** A batched call together with its relay view. */
export interface RelayNode {
  call: ToolCall;
  decl: RelayDecl | undefined;
  /** Upstream stage names this call consumes (keys of decl.from). */
  deps: string[];
  /** 起飞顺序依赖（`depends_on`）：本批阶段名或本批调用 id，不换参数。 */
  depsOn: string[];
}

export interface RelayPlan {
  /** Topological levels: nodes in levels[i] only consume outputs produced by
   * levels[<i]. Within a level the coordinator keeps its existing concurrency
   * policy (reads overlap, writes serialize). */
  levels: RelayNode[][];
  /** Calls that must NOT run, with a model-facing reason (invalid declaration,
   * duplicate stage name, unknown upstream, upstream skipped, dependency
   * cycle). Every one of them still gets a pairing result so the transcript
   * never hangs a toolCall without an observation. */
  errors: Array<{ callId: string; toolName: string; message: string }>;
}

/** Parse the reserved `relay` argument out of a call's JSON arguments. Uses
 * the same repair pass as execution, so a slightly-broken LLM JSON still
 * yields its declaration. Unparseable arguments → undefined (execution will
 * report the parse error through the normal path). */
export function parseRelayDecl(argsText: string): RelayDecl | undefined {
  let args: unknown;
  try {
    args = parseToolArguments(argsText);
  } catch {
    return undefined;
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) return undefined;
  const relay = (args as Record<string, unknown>).relay;
  if (!relay || typeof relay !== 'object' || Array.isArray(relay)) return undefined;
  const decl: RelayDecl = {};
  const as = (relay as Record<string, unknown>).as;
  if (typeof as === 'string' && as.trim()) decl.as = as.trim();
  const from = (relay as Record<string, unknown>).from;
  if (from && typeof from === 'object' && !Array.isArray(from)) {
    const map: Record<string, string> = {};
    for (const [stage, argName] of Object.entries(from as Record<string, unknown>)) {
      if (typeof argName === 'string' && argName.trim()) map[stage] = argName.trim();
    }
    if (Object.keys(map).length > 0) decl.from = map;
  }
  // depends_on 容错：字符串或字符串数组都收（模型两种写法都见过），空白与
  // 重复值剔掉——重复会让拓扑计数多减一次，成环判定就假了。
  const rawDeps = (relay as Record<string, unknown>).depends_on;
  const dependsOn: string[] = [];
  const pushDep = (value: unknown): void => {
    if (typeof value === 'string' && value.trim()) dependsOn.push(value.trim());
  };
  if (Array.isArray(rawDeps)) rawDeps.forEach(pushDep);
  else pushDep(rawDeps);
  if (dependsOn.length > 0) decl.dependsOn = [...new Set(dependsOn)];
  return decl.as || decl.from || decl.dependsOn ? decl : undefined;
}

/** Wrap a call into a RelayNode (parse + collect its dependency stage names). */
export function relayNode(call: ToolCall): RelayNode {
  const decl = parseRelayDecl(call.function.arguments);
  return {
    call,
    decl,
    deps: decl?.from ? Object.keys(decl.from) : [],
    depsOn: decl?.dependsOn ?? [],
  };
}

/** Validate the batch's relay graph and cut it into topological levels.
 * Fail-fast: a call whose declaration cannot be honored never runs; its
 * consumers are skipped transitively with a reason naming the upstream.
 *
 * `isExternalDep`（2026-12-03）：`depends_on` 指向另一批里**还在飞**的支时，
 * 本批不归它排序——那一跳由编排器排队、支结算后起飞。这里既不报错也不加
 * 边，否则上一批的 callId 永远算「未知名字」，跨批排队在本批就被拦死。 */
export function planRelayLevels(
  nodes: RelayNode[],
  opts: { isExternalDep?: (value: string) => boolean } = {},
): RelayPlan {
  const errors: RelayPlan['errors'] = [];
  const invalid = new Set<RelayNode>();
  const stageOwner = new Map<string, RelayNode>();

  // Pass 1 — register stage names; a duplicate name errors the LATER call
  // (the earlier registration keeps the name: deterministic, order-stable).
  for (const node of nodes) {
    const as = node.decl?.as;
    if (!as) continue;
    if (stageOwner.has(as)) {
      invalid.add(node);
      errors.push({
        callId: node.call.id,
        toolName: node.call.function.name,
        message: `relay 阶段名 "${as}" 已被同批另一个调用占用，本调用不执行——换一个阶段名，或去掉 relay.as。`,
      });
    } else {
      stageOwner.set(as, node);
    }
  }

  // Pass 2 — every referenced stage must exist in this batch.
  for (const node of nodes) {
    if (invalid.has(node)) continue;
    const missing = node.deps.find((stage) => !stageOwner.has(stage));
    if (missing !== undefined) {
      invalid.add(node);
      errors.push({
        callId: node.call.id,
        toolName: node.call.function.name,
        message: `relay.from 引用的阶段 "${missing}" 在同一批调用里不存在（没有调用声明 relay.as: "${missing}"），本调用不执行。`,
      });
    }
  }

  // Pass 2b — depends_on（B3.3 第一步）：值可以是本批阶段名或本批调用 id，
  // 两种都只加起飞顺序边。跨批依赖不在这里排队：宿主没有一句话能让这一批
  // 等另一批结算，静默排队等于丢活——直接报错，由模型等结算后重发这一跳。
  const byCallId = new Map<string, RelayNode>(nodes.map((node) => [node.call.id, node]));
  for (const node of nodes) {
    if (invalid.has(node)) continue;
    for (const value of node.depsOn) {
      if (stageOwner.has(value) || byCallId.has(value)) continue;
      if (opts.isExternalDep?.(value) === true) continue;
      invalid.add(node);
      errors.push({
        callId: node.call.id,
        toolName: node.call.function.name,
        message: `depends_on 引用的 "${value}" 既不是本批的阶段名，也不是本批的调用 id——本批不会为一个未结算的支排队（宿主无法让一批等另一批），等它结算后再发这一跳。`,
      });
      break;
    }
  }

  // Pass 3 — transitive skip: an upstream that will not run takes its
  // consumers with it (fixpoint loop, because invalidation cascades forward).
  let changed = true;
  while (changed) {
    changed = false;
    for (const node of nodes) {
      if (invalid.has(node)) continue;
      const dead = node.deps.find((stage) => {
        const owner = stageOwner.get(stage);
        return owner !== undefined && invalid.has(owner);
      });
      if (dead !== undefined) {
        invalid.add(node);
        changed = true;
        errors.push({
          callId: node.call.id,
          toolName: node.call.function.name,
          message: `relay 上游阶段 "${dead}" 因声明问题不执行，本调用随之跳过。`,
        });
        continue;
      }
      // depends_on 指向一个不会执行的同批调用：它等不到那个起飞信号，
      // 跟着一起跳过（不自动重派，把事实交给模型）。
      const deadDep = node.depsOn.find((value) => {
        const owner = stageOwner.get(value) ?? byCallId.get(value);
        return owner !== undefined && invalid.has(owner);
      });
      if (deadDep !== undefined) {
        invalid.add(node);
        changed = true;
        errors.push({
          callId: node.call.id,
          toolName: node.call.function.name,
          message: `depends_on 上游 "${deadDep}" 因声明问题不执行，本调用随之跳过。`,
        });
      }
    }
  }

  // Pass 4 — Kahn peel over what is left; anything that never peels is a
  // dependency cycle. A self-reference (relay.from naming its own relay.as)
  // keeps its self-edge forever (a node's own peel never decrements it), so
  // it lands here too instead of silently running without its input.
  const alive = nodes.filter((node) => !invalid.has(node));
  const indegree = new Map<RelayNode, number>();
  // 外部依赖（另一批还在飞的支）不参与本批拓扑：它没有本批的边可排，算进
  // 入度就永远剥不掉，会误报成环（真机 2026-12-03：跨批排队在本批被判成 cycle）。
  const localDeps = (node: RelayNode): number =>
    node.deps.length + node.depsOn.filter((value) => opts.isExternalDep?.(value) !== true).length;
  for (const node of alive) indegree.set(node, localDeps(node));
  const levels: RelayNode[][] = [];
  let frontier = alive.filter((node) => (indegree.get(node) ?? 0) === 0);
  let peeled = frontier.length;
  while (frontier.length > 0) {
    levels.push(frontier);
    const next: RelayNode[] = [];
    for (const node of frontier) {
      const as = node.decl?.as;
      const id = node.call.id;
      for (const other of alive) {
        if (other === node) continue;
        // from 的边按阶段名解，depends_on 的边两种名字都认——同一上游被两
        // 处点名时两处各减一次，与 indegree 的计数一致。自依赖两处都不解，
        // 于是永远留一条自边，落进成环分支。
        let hits = 0;
        if (as) {
          hits += other.deps.filter((stage) => stage === as).length;
          hits += other.depsOn.filter((value) => value === as).length;
        }
        hits += other.depsOn.filter((value) => value === id).length;
        if (hits === 0) continue;
        const d = (indegree.get(other) ?? hits) - hits;
        indegree.set(other, d);
        if (d === 0) next.push(other);
      }
    }
    frontier = next;
    peeled += next.length;
  }
  if (peeled < alive.length) {
    const cyclic = alive.filter((node) => !levels.some((level) => level.includes(node)));
    const names = cyclic.map((node) => node.decl?.as ?? node.call.function.name).join('", "');
    for (const node of cyclic) {
      invalid.add(node);
      errors.push({
        callId: node.call.id,
        toolName: node.call.function.name,
        message: `relay 依赖成环（涉及 "${names}"）——本调用不执行，请把链路改成单向的。`,
      });
    }
  }

  return { levels, errors };
}

/** Extract the text an upstream stage hands to its consumers: a string result
 * is itself; a SubagentResult-shaped object contributes its `output`; any
 * other object value is serialized. */
export function relayOutputText(tr: ExecutedToolResult): string {
  const value = tr.result.result;
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object' && typeof (value as { output?: unknown }).output === 'string') {
    return (value as { output: string }).output;
  }
  if (value !== undefined && value !== null) {
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  return '';
}

/** Rewrite a consumer's arguments before execution: each declared upstream
 * stage's output is injected verbatim into the named argument slot. Other
 * arguments (including the relay declaration itself) are preserved. */
export function applyRelaySubstitution(
  call: ToolCall,
  from: Record<string, string>,
  stageOutputs: Map<string, ExecutedToolResult>,
): ToolCall {
  let args: Record<string, unknown>;
  try {
    args = parseToolArguments(call.function.arguments) as Record<string, unknown>;
    if (!args || typeof args !== 'object' || Array.isArray(args)) args = {};
  } catch {
    args = {};
  }
  for (const [stage, argName] of Object.entries(from)) {
    const upstream = stageOutputs.get(stage);
    if (upstream) args[argName] = relayOutputText(upstream);
  }
  return { ...call, function: { ...call.function, arguments: JSON.stringify(args) } };
}

/** The reserved relay argument as exposed on every delegation tool's schema,
 * so the model declares pipelines with documented parameters instead of
 * out-of-band conventions. Description is model-facing. */
export const RELAY_INPUT_SCHEMA: Record<string, unknown> = {
  type: 'object',
  description: '接力声明（仅同批调用间生效）：as 把本调用的产出登记为一个阶段名；from 把上游阶段的产出直接灌进本调用的参数（阶段名→参数名）。串行依赖链用它一次性声明整条链，运行时按序执行并直传产出，不要逐跳经过主会话中转。',
  properties: {
    as: { type: 'string', description: '本调用产出的阶段名，供同批下游调用的 relay.from 引用' },
    from: {
      type: 'object',
      additionalProperties: { type: 'string' },
      description: '上游阶段名 → 本调用的参数名：该阶段的完整产出会直接写入该参数',
    },
    depends_on: {
      type: 'array',
      items: { type: 'string' },
      description: '只排起飞顺序、不传数据：写同批的阶段名（relay.as）或同批调用 id。本批按拓扑序执行，成环 / 自依赖 / 名字不存在都会返回诚实错误。跨批依赖（等一个还在跑的后台支）不排队——会直接报错，等它结算后再发这一跳。',
    },
  },
};

/** Clone a tool's input schema with the relay argument added. Definitions are
 * shared singletons — never mutate them; and a definition that already
 * documents its own relay argument keeps its version. */
export function withRelaySchema(inputSchema: Record<string, unknown>): Record<string, unknown> {
  const props = inputSchema.properties;
  const existing = props && typeof props === 'object' && !Array.isArray(props) ? props : {};
  if ('relay' in existing) return inputSchema;
  return { ...inputSchema, properties: { ...existing, relay: RELAY_INPUT_SCHEMA } };
}

/** The parent-visible receipt that replaces a consumed upstream's raw output:
 * the pipeline was the transport, so the main session gets one line instead
 * of the full text (which stays on the run's activity card and archives). */
export function relayReceipt(tr: ExecutedToolResult, consumerStages: string[]): ExecutedToolResult {
  const chars = relayOutputText(tr).length;
  const who = consumerStages.map((stage) => `"${stage}"`).join('、');
  const note = `[relay] 该阶段产出（约 ${chars} 字符）已直接交给下游阶段 ${who}，不再重复进主会话；完整内容见该子任务的活动卡与存档。`;
  const value = tr.result.result;
  if (typeof value === 'string') {
    return { ...tr, result: { ...tr.result, result: note } };
  }
  if (value && typeof value === 'object' && typeof (value as { output?: unknown }).output === 'string') {
    return { ...tr, result: { ...tr.result, result: { ...(value as Record<string, unknown>), output: note } } };
  }
  return { ...tr, result: { ...tr.result, result: note } };
}
