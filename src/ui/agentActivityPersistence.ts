// src/ui/agentActivityPersistence.ts
// 子 agent 活动落盘的节流器（P0-1 收口，2026-11-30 实测修正）。
//
// 为什么不是 debounce：活动事件是 5–20Hz 的连续流，纯尾沿 debounce 会被每个
// 事件重置，1s 定时器在整段生成里永远轮不到——只在流停后才写一次，崩溃恢复
// 窗口等于「整回合」。这里用 throttle：第一次 touch 就排一拍，窗口内的后续
// 事件只合并、不推迟；写完若又脏，再排下一拍。
//
// 写失败保留 dirty，下一次 touch 或 flush 重试；串行化在内部完成，调用方只
// 关心 touch / flush / reset。值在 flush 入口同步快照，因此「切换会话前先
// flush」拿到的一定是旧会话的数据。

export interface AgentActivityPersisterOptions<T> {
  /** 最长多久落一拍；默认 1000ms（崩溃恢复粒度，见 P0-1 审计）。 */
  intervalMs?: number;
  getValue: () => T;
  write: (value: T) => Promise<void>;
  /** 脏检查的序列化口径，默认 JSON.stringify。 */
  serialize?: (value: T) => string;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

export interface AgentActivityPersister {
  /** 有新状态：窗口内合并，最多 intervalMs 后落一拍。 */
  touch(): void;
  /** 立即落当前值（切换会话/新对话/关窗前调用）。 */
  flush(): Promise<void>;
  /** 丢弃待写状态与脏基线（新会话开始）。 */
  reset(): void;
}

export function createAgentActivityPersister<T>(options: AgentActivityPersisterOptions<T>): AgentActivityPersister {
  const intervalMs = Math.max(1, Math.floor(options.intervalMs ?? 1000));
  const serialize = options.serialize ?? ((value: T) => JSON.stringify(value));
  const setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));

  let timer: unknown = null;
  let dirty = false;
  let lastWritten = '';
  let inflight: Promise<void> | null = null;

  const schedule = (): void => {
    if (timer !== null || inflight) return;
    timer = setTimer(() => {
      timer = null;
      void run();
    }, intervalMs);
  };

  const run = async (): Promise<void> => {
    if (inflight) return inflight.then(run);
    if (!dirty) return;
    const value = options.getValue();
    const json = serialize(value);
    dirty = false;
    if (json === lastWritten) return;
    inflight = options.write(value)
      .then(() => {
        lastWritten = json;
      })
      .catch(() => {
        // 失败的拍不能记账：下一次 touch / flush 要重试同一份状态。
        dirty = true;
      })
      .finally(() => {
        inflight = null;
        if (dirty) schedule();
      });
    await inflight;
  };

  return {
    touch(): void {
      dirty = true;
      schedule();
    },
    async flush(): Promise<void> {
      if (timer !== null) {
        clearTimer(timer);
        timer = null;
      }
      await run();
    },
    reset(): void {
      if (timer !== null) {
        clearTimer(timer);
        timer = null;
      }
      dirty = false;
      lastWritten = '';
    },
  };
}
