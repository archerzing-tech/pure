// src/shared/engineEventAudience.ts
// 引擎事件的「读者」契约（2026-12-08 P2）。
//
// 此前可见性只靠事件类型名 + 注释语义 + 每个消费端自己的 switch 维持：新增
// 一个事件时，GUI / CLI / IM 可能各自漏接，行为随实现漂移。这里用一张
// `Record<EngineEvent['type'], …>` 把它收成单一事实——联合类型新增成员时，
// TypeScript 会因为缺键直接报错，逼作者表态「这是给人看的还是内部观测」。
//
// 注意：这是**事件级**可见性。一条事件里还可以带逐条通知（ModelNote 的
// audience 字段）做更细的裁决：事件可以面向用户，而其中某条通知只给模型看。

import type { EngineEvent } from './types';

/** user = 人类界面（GUI/CLI/IM 按各自能力渲染）；internal = 不是给人读的内容事件（仍可驱动状态 UI 或遥测）。 */
export type EventAudience = 'user' | 'internal';

const EVENT_AUDIENCE: Record<EngineEvent['type'], EventAudience> = {
  TokenDelta: 'user',
  ToolStarted: 'user',
  ReasoningDelta: 'user',
  // 状态机内部迁移：GUI 用来分阶段，但不是一条「给人读的内容」。
  StateChange: 'internal',
  ToolResult: 'user',
  ModelNote: 'user',
  TurnCheckpoint: 'internal',
  YieldControl: 'internal',
  FailurePolicyDecision: 'internal',
  // 预算告警是产品上该让人知道的事，即使某些 surface 暂时没接。
  BudgetWarning: 'user',
  SteerInjected: 'internal',
  ContextCompactRetry: 'internal',
  TransportStatus: 'user',
  StreamResuming: 'user',
  // 每发请求的 token 构成：只进遥测/观测，不给用户界面添内容事件。
  RequestComposition: 'internal',
  SubagentActivity: 'user',
  Error: 'user',
  Completed: 'user',
  Interrupted: 'user',
};

/** 事件级可见性。传 type 或整个事件均可。 */
export function engineEventAudience(event: Pick<EngineEvent, 'type'> | EngineEvent['type']): EventAudience {
  const type = typeof event === 'string' ? event : event.type;
  return EVENT_AUDIENCE[type] ?? 'internal';
}

/** 该事件是否可能进入人类界面（不代表每个 surface 都必须渲染）。 */
export function isUserFacingEvent(event: Pick<EngineEvent, 'type'> | EngineEvent['type']): boolean {
  return engineEventAudience(event) === 'user';
}
