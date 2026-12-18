// src/ui/instanceControl.ts
// 多实例（2026-12-17 用户场景）：每扇 pure 窗口是一台独立实例，主窗 #1，新窗
// #2/#3…。Rust 注册表分配编号并把窗口标题改成 pure #N，自绘标题栏同步显示
// 同名徽标。别的窗口可以通过 `pure-instance-request` 事件操作本窗口：
// send_message（往当前会话发一句话并让它自己跑）、open_session（切会话）、
// get_state（读当前会话与忙闲）。所有请求必须应答，否则对端工具会等到超时。
import { isTauriRuntime } from '../shared/tauri';

export interface PureInstanceState {
  sessionId: string;
  streaming: boolean;
  workspace: string;
  /** 当前会话最近一条非空助手回复全文，供跨窗调用方读回结果。 */
  lastAssistantMessage?: string;
}

export interface PureInstanceInfo {
  instance: number;
  label: string;
  title: string;
  sessionId?: string | null;
  x: number;
  y: number;
  width: number;
  height: number;
  visible: boolean;
  minimized: boolean;
}

export interface InstanceControlDeps {
  /** 把一句用户消息交给本窗口的发送主链，返回 Promise 时在整轮结束后 resolve。 */
  sendMessage(text: string): Promise<void> | void;
  /** 切到指定会话（同侧栏点击语义）。 */
  openSession(sessionId: string): void;
  /** 只把文本放进输入框，不发送。 */
  putDraft(text: string): void;
  getState(): PureInstanceState;
}

export interface InstanceRequestEvent {
  requestId: string;
  fromLabel?: string;
  fromInstance?: number | null;
  toInstance?: number | null;
  toLabel?: string;
  action?: string;
  payload?: unknown;
}

/** 纯函数：解析请求动作，返回给前端的执行结果。测试可用。 */
export async function describeInstanceRequest(
  req: InstanceRequestEvent,
  deps: Pick<InstanceControlDeps, 'sendMessage' | 'openSession' | 'putDraft' | 'getState'>,
  self: { instance: number; label: string } | null,
): Promise<{ ok: boolean; result: unknown }> {
  const payload = (req.payload && typeof req.payload === 'object' ? req.payload : {}) as Record<string, unknown>;
  try {
    switch (req.action) {
      case 'get_state':
        return {
          ok: true,
          result: {
            instance: self?.instance ?? null,
            label: self?.label ?? null,
            ...deps.getState(),
          },
        };
      case 'send_message': {
        const text = String(payload.text ?? payload.message ?? '').trim();
        if (!text) throw new Error('send_message requires non-empty text');
        if (payload.submit === false) {
          deps.putDraft(text);
          return { ok: true, result: { drafted: true } };
        }
        await deps.sendMessage(text);
        const state = deps.getState();
        return {
          ok: true,
          result: {
            accepted: true,
            sessionId: state.sessionId,
            reply: state.lastAssistantMessage ?? '',
          },
        };
      }
      case 'open_session': {
        const sessionId = String(payload.sessionId ?? '').trim();
        if (!sessionId) throw new Error('open_session requires sessionId');
        deps.openSession(sessionId);
        return { ok: true, result: { opened: sessionId } };
      }
      default:
        throw new Error(`unknown action: ${String(req.action ?? '')}`);
    }
  } catch (err) {
    return { ok: false, result: err instanceof Error ? err.message : String(err) };
  }
}

let instanceInvoke: ((cmd: string, args?: Record<string, unknown>) => Promise<unknown>) | null = null;
let selfInstance: number | null = null;
let selfLabel: string | null = null;
let lastReportedSession: string | null = null;

/** 会话切换时把新的 sessionId 报给 Rust 注册表，供 list_pure_instances 展示。 */
export function reportInstanceSession(sessionId: string | null): void {
  if (!instanceInvoke) return;
  const next = sessionId && sessionId.trim() ? sessionId : null;
  if (next === lastReportedSession) return;
  lastReportedSession = next;
  void instanceInvoke('update_pure_instance_session', { sessionId: next }).catch(() => {});
}

export function selfInstanceNumber(): number | null {
  return selfInstance;
}

function applyInstanceIdentity(instance: number, label: string): void {
  selfInstance = instance;
  selfLabel = label;
  const badge = document.getElementById('titlebar-instance');
  if (badge) {
    badge.textContent = `#${instance}`;
    badge.title = `pure 实例 #${instance}`;
    badge.hidden = false;
  }
  document.title = `pure #${instance}`;
}

export async function setupInstanceControl(deps: InstanceControlDeps): Promise<void> {
  if (!isTauriRuntime()) return;
  try {
    const [{ invoke }, { getCurrentWindow }] = await Promise.all([
      import('@tauri-apps/api/core'),
      import('@tauri-apps/api/window'),
    ]);
    instanceInvoke = invoke as (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
    const win = getCurrentWindow();
    const label = win.label;

    // 先挂监听再注册：注册完成后别的窗口立刻就能发请求过来。
    // 必须用窗口级 listen（target = Window(label)），不能用全局 listen：
    // 全局监听的目标是 Any，Rust 的 emit_to 白名单对 Any 恒放行，所有窗口都会
    // 收到同一请求并抢答，发起窗口通常先答，get_state 就会报成自己。
    await win.listen<InstanceRequestEvent>('pure-instance-request', (event) => {
      const req = event.payload;
      if (!req || typeof req.requestId !== 'string') return;
      if (req.toLabel && req.toLabel !== label) return;
      void describeInstanceRequest(
        req,
        deps,
        selfInstance !== null && selfLabel !== null ? { instance: selfInstance, label: selfLabel } : null,
      ).then((outcome) => {
        void invoke('respond_pure_instance_request', {
          requestId: req.requestId,
          ok: outcome.ok,
          result: outcome.result,
        }).catch(() => {});
      });
    });

    const info = (await invoke('register_pure_instance', {
      sessionId: deps.getState().sessionId || null,
    })) as PureInstanceInfo;
    if (info && typeof info.instance === 'number' && typeof info.label === 'string') {
      applyInstanceIdentity(info.instance, info.label);
      lastReportedSession = deps.getState().sessionId || null;
    }
  } catch (err) {
    console.warn('[pure-instance] setup failed:', err);
  }
}
