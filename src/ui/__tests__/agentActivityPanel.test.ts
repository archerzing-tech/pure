import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { GlobalRegistrator } from '@happy-dom/global-registrator';
import { ChatController } from '../chat';
import { createAgentActivityPanel, isAgentActivityActive, mergeAgentActivity } from '../agentActivityPanel';
import type { SessionAgentActivity, SessionSnapshotV2 } from '../store';

beforeAll(() => {
  GlobalRegistrator.register();
});

beforeEach(() => {
  document.body.innerHTML = '<div id="agent-activity-host"></div><main id="chat"></main>';
});

afterAll(() => {
  GlobalRegistrator.unregister();
});

function activity(overrides: Partial<SessionAgentActivity> = {}): SessionAgentActivity {
  return {
    callId: 'call-1',
    agentName: 'researcher',
    agentRole: '负责资料调研',
    status: 'running',
    state: 'THINK',
    inputSnippet: '查找相关资料',
    ...overrides,
  };
}

describe('agent activity panel', () => {
  it('shows multiple agents and updates their current status without removing completed rows', () => {
    const panel = createAgentActivityPanel();
    document.body.appendChild(panel.el);
    panel.update([
      activity(),
      activity({ callId: 'call-2', agentName: 'code_reviewer', state: 'ACT', inputSnippet: '检查实现' }),
    ]);

    expect(panel.el.querySelectorAll('.agent-worker')).toHaveLength(2);
    expect(panel.el.querySelectorAll('.agent-worker')).toHaveLength(2);
    // Cards are minimal: the Agent badge + machine id + start time only.
    expect(panel.el.textContent).toContain('Agent');

    panel.update([activity({ status: 'done', state: 'TERMINATE', output: '找到 8 个来源', durationMs: 4200 }), activity({ callId: 'call-2', state: 'VERIFY' })]);

    expect(panel.el.querySelectorAll('.agent-worker')).toHaveLength(2);
    expect(panel.el.querySelector('[data-call-id="call-1"]')?.className).toContain('agent-worker--done');
    // Terminal state is conveyed by the badge color (row state class), not text.
    expect(panel.el.querySelector('[data-call-id="call-1"]')?.querySelector('.agent-worker-badge')?.textContent).toBe('Agent');
  });

  it('counts only explicit non-terminal lifecycle states as active', () => {
    expect(isAgentActivityActive(activity({ lifecycle: 'tool_running' }))).toBe(true);
    expect(isAgentActivityActive(activity({ lifecycle: 'verifying' }))).toBe(true);
    expect(isAgentActivityActive(activity({ lifecycle: 'done', status: 'done' }))).toBe(false);
    expect(isAgentActivityActive(activity({ lifecycle: 'failed', status: 'failed' }))).toBe(false);
    expect(isAgentActivityActive(activity({ lifecycle: 'cancelled', status: 'cancelled' }))).toBe(false);
    // 第 2 期第四刀：自愈重试中的支仍在干活，不能被归进已完成队列。
    expect(isAgentActivityActive(activity({ lifecycle: 'retrying' }))).toBe(true);
    // 闸前预出卡（2026-11-16 bug1）：waiting-for-approval 的支是真实在场的
    // 委派，必须算活跃，否则闸前卡一露头就落进「已完成」组。
    expect(isAgentActivityActive(activity({ lifecycle: 'queued' }))).toBe(true);
  });

  it('queued 卡按介入口径排进活跃组顶部（不进已完成组）', () => {
    const panel = createAgentActivityPanel();
    document.body.appendChild(panel.el);
    panel.update([
      activity({ callId: 'done-1', lifecycle: 'done', status: 'done', startedAt: 1000, durationMs: 5000 }),
      activity({ callId: 'queued-1', lifecycle: 'queued', status: 'running', lastUpdatedAt: 9000 }),
    ]);
    const cards = panel.el.querySelectorAll('.agent-worker');
    expect(cards).toHaveLength(2);
    expect(cards[0]?.getAttribute('data-call-id')).toBe('queued-1');
    panel.el.remove();
  });

  it('keeps the quotable run id as a chip on the floating card (the transcript card carries none)', () => {
    const panel = createAgentActivityPanel();
    document.body.appendChild(panel.el);
    panel.update([activity({ agentId: 'ag-493f7261' })]);

    const chip = panel.el.querySelector('[data-call-id="call-1"] .agent-worker-id');
    expect(chip?.textContent).toBe('ag-493f7261');
    panel.el.remove();
  });

  it('retires the SESSION id chip (2026-11-12 reversal): rail carries cards only', () => {
    // 2026-09-23 的会话 id 行被 2026-11-12 用户反转：主对话右上角不再显示
    // session id。rail 只剩卡片列表，任何会话切换路径都不得再长出 id 行。
    const panel = createAgentActivityPanel('session_1758624000000');
    document.body.appendChild(panel.el);
    panel.update([activity()], { sessionId: 'session_1758624000000' });
    expect(panel.el.querySelector('.agent-activity-session')).toBeNull();

    // 会话切换重置后依旧没有 id 行（换人换会话都不复活）
    panel.update([activity({ callId: 'w', agentName: 'deep_thinker' })], { sessionId: 'session_999' });
    expect(panel.el.querySelector('.agent-activity-session')).toBeNull();
    expect(panel.el.querySelector('.agent-activity-list')).toBeTruthy();
    panel.el.remove();
  });

  it('keeps task context when a later activity update only changes the state', () => {
    const initial = activity({ inputSnippet: '检查权限边界', startedAt: 1234, timeoutMs: 60000 });
    const merged = mergeAgentActivity(initial, { callId: initial.callId, agentName: initial.agentName, state: 'VERIFY' });
    expect(merged.state).toBe('VERIFY');
    expect(merged.inputSnippet).toBe('检查权限边界');
    expect(merged.startedAt).toBe(1234);
    expect(merged.timeoutMs).toBe(60000);
  });

  it('keeps the newest sequenced lifecycle state authoritative', () => {
    const initial = activity({ sequence: 2, lifecycle: 'tool_running', toolName: 'read_file' });
    const stale = activity({ sequence: 1, lifecycle: 'started', toolName: undefined });
    const current = mergeAgentActivity(initial, stale);
    expect(current.lifecycle).toBe('tool_running');
    expect(current.toolName).toBe('read_file');
  });

  it('bounds the carried output and tool trace so one delegation cannot bloat every save', () => {
    const trace = Array.from({ length: 50 }, (_, i) => ({ name: `tool-${i}`, status: 'completed' as const }));
    const merged = mergeAgentActivity(undefined, {
      callId: 'call-bounded',
      agentName: 'researcher',
      output: 'x'.repeat(5_000),
      toolTrace: trace,
    });
    expect(merged.output).toHaveLength(2_000);
    expect(merged.toolTrace).toHaveLength(20);
    // The tail survives — the newest tool calls are the ones a reader needs.
    expect(merged.toolTrace?.at(-1)?.name).toBe('tool-49');

    // A payload already inside the bound is passed through untouched.
    const small = mergeAgentActivity(undefined, { callId: 'call-small', agentName: 'researcher', output: '找到 4 个来源' });
    expect(small.output).toBe('找到 4 个来源');
    expect(mergeAgentActivity(small, { callId: 'call-small', agentName: 'researcher', state: 'VERIFY' }).output).toBe('找到 4 个来源');
  });

  it('mounts the saved activity trace when a session is restored', () => {
    const snapshot: SessionSnapshotV2 = {
      version: 3,
      modelContext: { messages: [{ role: 'user', content: '执行多步任务' }] },
      events: [{ id: 'user-1', type: 'user', content: '执行多步任务' }],
      transcript: [],
      uiState: {
        agentActivities: [activity({ status: 'done', output: '已完成第一部分' })],
      },
    };
    const chat = new ChatController();
    chat.loadFromStorage(snapshot);
    chat.mountAgentActivityPanel();

    const panel = document.querySelector('[data-agent-activity-rail="true"]');
    expect(panel).not.toBeNull();
    // Cards show the machine id in full, no status text.
    expect(panel?.textContent).toContain('researcher');
    expect(panel?.textContent).toContain('Agent');
    expect(panel?.textContent).not.toContain('已完成第一部分');
    expect(panel?.querySelector('.agent-worker-trace')).toBeNull();
    expect(panel?.querySelector('.agent-activity-history')).toBeNull();
  });

  it('keeps tool details out of the activity roster', () => {
    const panel = createAgentActivityPanel();
    document.body.appendChild(panel.el);
    panel.update([activity({
      lifecycle: 'tool_running',
      toolName: 'read_file',
      toolTrace: [
        { name: 'read_file', args: 'src/ui/chat.ts', status: 'completed' },
        { name: 'web_search', args: 'rust retry best practices', status: 'running' },
      ],
    })]);

    expect(panel.el.querySelector('.agent-worker-trace')).toBeNull();
    expect(panel.el.querySelectorAll('.agent-worker')).toHaveLength(1);
    // Cards carry only WHO is working + when it joined — no status or
    // tool-call detail.
    expect(panel.el.textContent).toContain('Agent');
    expect(panel.el.textContent).not.toContain('执行工具');
    expect(panel.el.textContent).not.toContain('正在执行 read_file');
    expect(panel.el.textContent).not.toContain('rust retry best practices');
  });

  it('never shows tool-like roles (bash_executor) as agent cards', () => {
    const panel = createAgentActivityPanel();
    document.body.appendChild(panel.el);
    // bash_executor is a TOOL the model delegates to — the agent roster is
    // for agents/subagents only.
    panel.update([activity({ callId: 't', agentName: 'bash_executor', lifecycle: 'started', status: 'running' })]);
    expect(panel.el.querySelectorAll('.agent-worker')).toHaveLength(0);
    panel.el.remove();
  });

  it('keeps a terminal card in live mode — the roster shows every dispatched agent', async () => {
    const panel = createAgentActivityPanel('s1');
    document.body.appendChild(panel.el);
    panel.update([activity({ callId: 'a', agentName: 'code_editor', lifecycle: 'started', status: 'running', startedAt: Date.now() })]);
    expect(panel.el.querySelectorAll('.agent-worker')).toHaveLength(1);

    // Work finishes: the card STAYS (marked done). It used to fade after a
    // 2s dwell, which hid a serial delegation queue — the user only ever saw
    // the currently-running agent, never the ones already finished.
    panel.update([activity({ callId: 'a', agentName: 'code_editor', lifecycle: 'done', status: 'done', startedAt: Date.now() })]);
    expect(panel.el.querySelectorAll('.agent-worker')).toHaveLength(1);
    await Bun.sleep(140);
    expect(panel.el.querySelectorAll('.agent-worker')).toHaveLength(1);
    expect(panel.el.querySelector('[data-call-id="a"]')?.className).toContain('agent-worker--done');
    // A repeated terminal report does not duplicate or resurrect anything.
    panel.update([activity({ callId: 'a', agentName: 'code_editor', lifecycle: 'done', status: 'done', startedAt: Date.now() })]);
    expect(panel.el.querySelectorAll('.agent-worker')).toHaveLength(1);
    panel.el.remove();
  });

  it('keeps every card in the historical trace', async () => {
    const panel = createAgentActivityPanel('s1');
    document.body.appendChild(panel.el);
    panel.update([activity({ callId: 'a', agentName: 'code_editor', lifecycle: 'done', status: 'done', startedAt: Date.now() })], { historical: true });
    expect(panel.el.querySelectorAll('.agent-worker')).toHaveLength(1);
    await Bun.sleep(120);
    expect(panel.el.querySelectorAll('.agent-worker')).toHaveLength(1);
    panel.el.remove();
  });

  it('renders repeated delegations of the same agent under the bare name (no （1）（2）… suffixes)', () => {
    const panel = createAgentActivityPanel();
    document.body.appendChild(panel.el);
    panel.update([
      activity({ callId: 'd1', agentName: 'ui_designer', instanceNo: 1, lifecycle: 'done', status: 'done' }),
      activity({ callId: 'd2', agentName: 'ui_designer', instanceNo: 2, lifecycle: 'tool_running' }),
      activity({ callId: 'd3', agentName: 'ui_designer', instanceNo: 3, lifecycle: 'started', status: 'running' }),
      activity({ callId: 's1', agentName: 'code_editor', lifecycle: 'started', status: 'running' }),
    ]);

    expect(panel.el.querySelectorAll('.agent-worker')).toHaveLength(4);
    const nameOf = (id: string): string =>
      panel.el.querySelector(`[data-call-id="${id}"] .agent-worker-name`)?.textContent ?? '';
    // The instance number stays dispatch-order bookkeeping — the card itself
    // shows the plain agent name, however many times it was delegated.
    expect(nameOf('d1')).toBe('ui_designer');
    expect(nameOf('d2')).toBe('ui_designer');
    expect(nameOf('d3')).toBe('ui_designer');
    expect(nameOf('s1')).toBe('code_editor');
    panel.el.remove();
  });

  it('keeps one flat row per active agent without a parallel sub-view', () => {
    const now = Date.now();
    const panel = createAgentActivityPanel();
    document.body.appendChild(panel.el);
    panel.update([
      activity({ callId: 'a', agentName: 'researcher', startedAt: now }),
      activity({ callId: 'b', agentName: 'deep_thinker', startedAt: now + 300 }),
    ]);

    expect(panel.el.querySelectorAll('.agent-worker')).toHaveLength(2);
    expect(panel.el.querySelectorAll('.agent-worker')).toHaveLength(2);
    expect(panel.el.querySelectorAll('.agent-activity-parallel')).toHaveLength(0);
    expect(panel.el.querySelector('[data-call-id="a"]')?.className).toContain('agent-worker--active');
  });

  it('keeps the clickable affordance across updates (hover cursor survives the className rewrite)', () => {
    // 2026-11-12 真机反馈回归锁：--clickable 只在首次创建时挂，update 的
    // 整串 className 重写曾把它抹掉——卡能点但 hover 没有手型。
    const panel = createAgentActivityPanel('s1', { onOpenAgent: () => {} });
    document.body.appendChild(panel.el);
    panel.update([activity()]);
    expect(panel.el.querySelector('[data-call-id="call-1"]')?.className).toContain('agent-worker--clickable');
    panel.update([activity({ status: 'done', state: 'TERMINATE', output: '结论', durationMs: 4200 })]);
    expect(panel.el.querySelector('[data-call-id="call-1"]')?.className).toContain('agent-worker--clickable');
    // 无 hooks 时永不亮可点（没有点击行为却给手型是撒谎）。
    const plain = createAgentActivityPanel();
    document.body.appendChild(plain.el);
    plain.update([activity()]);
    expect(plain.el.querySelector('[data-call-id="call-1"]')?.className).not.toContain('agent-worker--clickable');
  });

  it('does not create extra markup for agents started at different times', () => {
    const now = Date.now();
    const panel = createAgentActivityPanel();
    document.body.appendChild(panel.el);
    panel.update([
      activity({ callId: 'a', agentName: 'researcher', startedAt: now }),
      activity({ callId: 'b', agentName: 'deep_thinker', startedAt: now + 60_000 }),
    ]);

    expect(panel.el.querySelectorAll('.agent-worker')).toHaveLength(2);
    expect(panel.el.querySelectorAll('.agent-activity-parallel')).toHaveLength(0);
    expect(panel.el.querySelectorAll('.agent-worker')).toHaveLength(2);
  });

  it('keeps active and completed agents in the same flat list', () => {
    const panel = createAgentActivityPanel();
    document.body.appendChild(panel.el);
    panel.update([activity({ lifecycle: 'tool_running', toolName: 'search_files' }), activity({ callId: 'call-2', lifecycle: 'done', status: 'done' })]);

    expect(panel.el.querySelectorAll('.agent-worker')).toHaveLength(2);
    expect(panel.el.querySelector('.agent-activity-history-list')).toBeNull();

    panel.update([activity({ lifecycle: 'tool_running', toolName: 'search_files' })], { historical: true });
    // No rail header anymore — and historical cards are minimal too: who + run
    // id, no tool-call detail, no clock (2026-11-16：时间只在工作台显示).
    expect(panel.el.textContent).not.toContain('协作记录');
    expect(panel.el.textContent).not.toContain('上次停留在 search_files');
    expect(panel.el.textContent).not.toContain('search_files');
    expect(panel.el.querySelector('.agent-worker-time')).toBeNull();
    expect(panel.el.textContent).not.toMatch(/\d{2}:\d{2}:\d{2}/);
  });

  it('rail 卡不显示时间（2026-11-16 用户定案：时间只在子 agent 工作台）', () => {
    const panel = createAgentActivityPanel();
    document.body.appendChild(panel.el);
    panel.update([activity({ lifecycle: 'started', status: 'running', startedAt: Date.now() - 60_000 })]);
    expect(panel.el.querySelector('.agent-worker-time')).toBeNull();
    expect(panel.el.textContent).not.toMatch(/\d{2}:\d{2}:\d{2}/);
  });

  it('keeps the activity rail outside the conversation stream', () => {
    const host = document.getElementById('agent-activity-host')!;
    const chat = document.getElementById('chat')!;
    const panel = createAgentActivityPanel();
    host.appendChild(panel.el);
    panel.update([activity({ lifecycle: 'tool_running', toolName: 'read_file' })]);

    expect(host.contains(panel.el)).toBe(true);
    expect(chat.contains(panel.el)).toBe(false);
    expect(panel.el.querySelector('.agent-activity-list')).not.toBeNull();
  });

  it('slides in a newly activated agent exactly once per session (mail-like entry)', () => {
    const panel = createAgentActivityPanel('s1');
    document.body.appendChild(panel.el);
    panel.update([activity({ callId: 'a', lifecycle: 'started', status: 'running' })], { sessionId: 's1' });

    // First activation animates in from the rail edge like a new mail card.
    expect(panel.el.querySelector('[data-call-id="a"]')?.className).toContain('agent-worker--entering');

    // Progressing the SAME agent (state/tool updates) never replays the entry.
    panel.update([activity({ callId: 'a', lifecycle: 'tool_running', toolName: 'read_file' })], { sessionId: 's1' });
    expect(panel.el.querySelector('[data-call-id="a"]')?.className).not.toContain('agent-worker--entering');

    // A genuinely NEW agent still arrives with the animation.
    panel.update([
      activity({ callId: 'a', lifecycle: 'tool_running', toolName: 'read_file' }),
      activity({ callId: 'b', lifecycle: 'started', status: 'running', agentName: 'code_editor' }),
    ], { sessionId: 's1' });
    expect(panel.el.querySelector('[data-call-id="a"]')?.className).not.toContain('agent-worker--entering');
    expect(panel.el.querySelector('[data-call-id="b"]')?.className).toContain('agent-worker--entering');
  });

  it('never animates restored (historical) activity', () => {
    const panel = createAgentActivityPanel('s1');
    document.body.appendChild(panel.el);
    panel.update([activity({ lifecycle: 'tool_running', toolName: 'read_file' })], { historical: true, sessionId: 's1' });
    expect(panel.el.querySelector('[data-call-id="call-1"]')?.className).not.toContain('agent-worker--entering');
  });

  it('lights up branch events on the card: resumed gets an accent ring, retrying a pulse (第 2 期第四刀)', () => {
    const panel = createAgentActivityPanel();
    document.body.appendChild(panel.el);
    panel.update([activity({ callId: 'r', lifecycle: 'started', status: 'running', resumed: true })]);
    expect(panel.el.querySelector('[data-call-id="r"]')?.className).toContain('agent-worker--resumed');

    // 自愈重试：脉冲类 + 悬停说明第几次——卡片本身不加文字，守住四行契约（id 独占一行）。
    panel.update([activity({ callId: 'r', lifecycle: 'started', status: 'running', resumed: true, attempt: 2 })]);
    const row = panel.el.querySelector('[data-call-id="r"]') as HTMLElement;
    expect(row.className).toContain('agent-worker--retrying');
    expect(row.title).toContain('自愈重试第 2 次');

    // 终态卡片不再亮灯（亮灯描述的是"正在自己纠错"）。
    panel.update([activity({ callId: 'r', lifecycle: 'cancelled', status: 'cancelled', attempt: 2 })]);
    expect(panel.el.querySelector('[data-call-id="r"]')?.className).not.toContain('agent-worker--retrying');
    panel.el.remove();
  });

  it('never leaks an agent card across sessions on a shared panel', () => {
    const panel = createAgentActivityPanel('s1');
    document.body.appendChild(panel.el);
    panel.update([activity({ callId: 'flight-agent', agentName: 'researcher', lifecycle: 'started', status: 'running' })], { sessionId: 's1' });
    expect(panel.el.textContent).toContain('researcher');

    // Switching the panel to a different session drops the previous session's
    // rows entirely — the flight agent card cannot animate or persist under
    // the weather conversation.
    panel.update([activity({ callId: 'weather-agent', agentName: 'deep_thinker', lifecycle: 'started', status: 'running' })], { sessionId: 's2' });
    expect(panel.el.textContent).not.toContain('researcher');
    expect(panel.el.textContent).toContain('deep_thinker');

    // Returning to the flight session re-shows only its own agent — no trace
    // of the weather conversation survives in this panel.
    panel.update([activity({ callId: 'flight-agent', lifecycle: 'started', status: 'running', agentName: 'researcher' })], { sessionId: 's1' });
    expect(panel.el.textContent).toContain('researcher');
    expect(panel.el.textContent).not.toContain('deep_thinker');
    expect(panel.el.querySelectorAll('.agent-worker')).toHaveLength(1);
  });
});

/**
 * 浮动 rail 的命中面：透明空隙不得吃点击。
 *
 * 事故（2026-10-07 用户报「最右上角设置按钮有时被多个子 agent 卡片遮住、点不动」）：
 * host 是 pointer-events:none 的浮层（让对话在它后面照常可交互），可 rail 把
 * pointer-events 在**整个盒子**上打开——包括顶部那段专门用来避开设置按钮的
 * padding。按钮 top:12px、z-index 20 高于 host 的 18，但按钮一旦处于
 * pointer-events:none（指针在窗口外）状态，那块区域的点击就落在子 agent 卡片上。
 * 只有卡片本身可交互，空隙一律穿透。
 */
describe('activity rail hit surface', () => {
  const styles = readFileSync(new URL('../styles.css', import.meta.url), 'utf-8');
  const critical = readFileSync(new URL('../critical.css', import.meta.url), 'utf-8');

  function block(source: string, selector: string): string {
    const start = source.indexOf(selector);
    expect(start).toBeGreaterThan(-1);
    const open = source.indexOf('{', start);
    const close = source.indexOf('}', open);
    return source.slice(open, close);
  }

  it('leaves the rail gaps (incl. the settings-button strip) click-through', () => {
    for (const sheet of [critical, styles]) {
      expect(block(sheet, '.agent-activity-rail {')).toContain('pointer-events: none');
      expect(block(sheet, '.agent-activity-rail > *')).toContain('pointer-events: auto');
    }
  });

  it('keeps the top padding at least as tall as the floating button', () => {
    // 按钮高 ≈ 36px 且 top:12px（styles.css）→ 空隙必须 > 48px，否则卡片会
    // 贴着按钮压上去（z-index 上按钮在上，视觉上仍然挤）。
    // 间距走 --sp-* 令牌（默认 --spacing: 12px 时 --sp-N = N px）。
    expect(block(styles, '.agent-activity-rail {')).toMatch(/padding:\s*var\(--sp-(\d+)\)/);
    const padding = Number(block(styles, '.agent-activity-rail {').match(/padding:\s*var\(--sp-(\d+)\)/)?.[1] ?? 0);
    expect(padding).toBeGreaterThan(48);
  });

  it('reveals the corner chrome when the window regains focus', () => {
    // Alt+Tab/点任务栏把窗口拉回前台时指针可能不产生 mousemove：不补这一次，
    // 右上角按钮会停在 pointer-events:none，那片区域的点击穿透到卡片上。
    const main = readFileSync(new URL('../main.ts', import.meta.url), 'utf-8');
    expect(main).toContain("window.addEventListener('focus', revealChrome)");
    expect(main).toContain("document.addEventListener('mouseenter', revealChrome");
  });
});

// A5（2026-11-13 性能审计）：活动轨每拍不再整表 replaceChildren + appendChild。
// 顺序/成员没变时零结构变更（动画不重启），变了才最小移动。
describe('agent activity panel structure (A5)', () => {
  it('leaves the list untouched when the roster and order are unchanged', async () => {
    const panel = createAgentActivityPanel();
    document.body.appendChild(panel.el);
    const roster = () => [activity(), activity({ callId: 'call-2', agentName: 'code_reviewer' })];
    panel.update(roster());

    const list = panel.el.querySelector('.agent-activity-list')!;
    let mutations = 0;
    const observer = new MutationObserver((records) => { mutations += records.length; });
    observer.observe(list, { childList: true });

    // 同一批活动再刷两拍（事件流的常态：状态/名字/时间都没变）。
    panel.update(roster());
    panel.update(roster());
    await new Promise((resolve) => setTimeout(resolve, 0));
    observer.disconnect();

    expect(mutations).toBe(0);
    expect(list.querySelectorAll('.agent-worker')).toHaveLength(2);
  });

  it('keeps the same card nodes when a new agent is prepended', async () => {
    const panel = createAgentActivityPanel();
    document.body.appendChild(panel.el);
    panel.update([activity()]);
    const existing = panel.el.querySelector('[data-call-id="call-1"]');

    panel.update([
      activity(),
      activity({ callId: 'call-2', agentName: 'code_reviewer', startedAt: 10 }),
      activity({ callId: 'call-3', agentName: 'ui_designer', startedAt: 20 }),
    ]);
    await new Promise((resolve) => setTimeout(resolve, 0));

    // 同一个 DOM 节点（没有重建 / 摘挂 → 呼吸与重试脉冲不会从头开始）。
    expect(panel.el.querySelector('[data-call-id="call-1"]')).toBe(existing);
    const order = [...panel.el.querySelectorAll('.agent-worker')].map((el) => (el as HTMLElement).dataset.callId);
    expect(order).toEqual(['call-3', 'call-2', 'call-1']);
  });

  it('drops cards that left the roster', () => {
    const panel = createAgentActivityPanel();
    document.body.appendChild(panel.el);
    panel.update([activity(), activity({ callId: 'call-2', agentName: 'code_reviewer' })]);
    panel.update([activity({ callId: 'call-2', agentName: 'code_reviewer' })]);
    expect(panel.el.querySelector('[data-call-id="call-1"]')).toBeNull();
    expect(panel.el.querySelectorAll('.agent-worker')).toHaveLength(1);
  });
});
