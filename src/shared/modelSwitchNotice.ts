// src/shared/modelSwitchNotice.ts
// 会话内模型/供应商切换的显式披露判据（2026-12-24 审计 backlog）。
//
// 判例：上游 502 之后模型选择被落到别处，界面只在配置/模型行可见——用户不
// 知道这个会话已经换了模型，也没有一键回去的路。这里只做确定性判定：相邻两次
// 真正发出的 (provider, model) 不同就是一次切换；首回合（无前值）与同模型不算。
// 展示文案与「恢复」动作由宿主（chat.ts / main.ts）接，判据不猜意图。

export interface ModelIdentity {
  provider: string;
  model: string;
}

export interface ModelSwitch {
  from: ModelIdentity;
  to: ModelIdentity;
}

export function modelIdentityKey(id: ModelIdentity | null | undefined): string {
  if (!id) return '';
  const provider = (id.provider ?? '').trim();
  const model = (id.model ?? '').trim();
  if (!provider || !model) return '';
  return `${provider}::${model}`;
}

/** 相邻两次实际发出的模型不同 → 返回切换的前后值；首回合/相同/残缺 → null。 */
export function detectModelSwitch(
  prev: ModelIdentity | null | undefined,
  next: ModelIdentity | null | undefined,
): ModelSwitch | null {
  const fromKey = modelIdentityKey(prev);
  const toKey = modelIdentityKey(next);
  if (!fromKey || !toKey || fromKey === toKey) return null;
  return {
    from: { provider: prev!.provider.trim(), model: prev!.model.trim() },
    to: { provider: next!.provider.trim(), model: next!.model.trim() },
  };
}
