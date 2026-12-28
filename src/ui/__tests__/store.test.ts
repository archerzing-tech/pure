import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { projectSessionEvents, projectTranscript } from '../transcriptProjection';
import { projectCanonicalSession } from '../sessionEvents';
import type { SessionEvent } from '../store';
import { addRunTurns, buildTranscriptToolExec, createSessionSnapshot, createSessionSnapshotFromLegacy, createSessionPlanProgressPersistence, dedupeFileWrites, groupFileWrites, lastSavedTranscript, limitRenderHistory, limitStoredMessages, loadSession, loadSessionStats, mergeSessionLogTail, mergeSessionSnapshotMetadata, mergeTranscriptDeltaWithLog, mergeStoredMetadata, normalizeFileWritePath, saveSession, saveSessionStats, turnCheckpointGateMs, upsertFileWrite, MAX_PERSISTED_MESSAGES, SESSION_LOG_TAIL_MAX_BYTES, type StoredMessage, type TranscriptDraft } from '../store';
import { modelNote } from '../../shared/modelVoice';
import type { Message } from '../../shared/types';
import type { Plan } from '../../coding-agent/types';

describe('long text attachment metadata', () => {
  it('round-trips attachment metadata in a session snapshot', () => {
    const attachments = [{ id: 'a1', name: 'pasted.txt', path: '/tmp/pasted.txt', size: 350, kind: 'text' as const }];
    const message: Message = { role: 'user', content: '已附加长文本文件：pasted.txt', attachments };
    const snapshot = createSessionSnapshot([message], [{ message, modelMessageIndex: 0, content: message.content, attachments }]);
    expect(snapshot.modelContext.messages[0].attachments).toEqual(attachments);
    expect(snapshot.transcript[0].attachments).toEqual(attachments);
  });
});
describe('回放工具结果去掉模型方言（2026-12-09）', () => {
  it('快照兜底正文尾部的通知原文不进人看的历史', () => {
    const note = modelNote('reuse', [['executed', 'false'], ['reason', 'identical-call']]);
    const exec = buildTranscriptToolExec({ toolName: 'read_file', content: `file body\n\n${note}` });
    expect(exec.resultText).toBe('file body');
  });

  it('已存的 resultText 同样去尾，不被「已有结果」绕过', () => {
    const note = modelNote('write', [['path', 'a.ts'], ['kind', 'first']]);
    const exec = buildTranscriptToolExec({
      toolName: 'write_file',
      content: 'raw body',
      toolExec: { toolName: 'write_file', success: true, duration: 1, resultText: `stored body\n\n${note}` },
    });
    expect(exec.resultText).toBe('stored body');
  });
});

describe('通知跟做率落盘（2026-12-09）', () => {
  it('跟做计数随 stats.json 往返，旧档缺字段读成 0', () => {
    const previousStorage = (globalThis as any).localStorage;
    const values = new Map<string, string>();
    (globalThis as any).localStorage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, value); },
      removeItem: (key: string) => { values.delete(key); },
    };
    try {
      const sessionId = `stats-note-follow-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      saveSessionStats(sessionId, {
        turns: 3,
        noteFollowThrough: { writeNotes: 2, writeFollowed: 1, parallelNotes: 1, parallelFollowed: 1 },
        searches: [], fileWrites: [], fileReads: [], commands: [],
      });
      expect(loadSessionStats(sessionId).noteFollowThrough)
        .toEqual({ writeNotes: 2, writeFollowed: 1, parallelNotes: 1, parallelFollowed: 1 });
      // 旧 stats.json 没有这一栏：读成 0，而不是 undefined 让面板报 NaN%。
      saveSessionStats(`${sessionId}-legacy`, { turns: 1, searches: [], fileWrites: [], fileReads: [], commands: [] });
      expect(loadSessionStats(`${sessionId}-legacy`).noteFollowThrough)
        .toEqual({ writeNotes: 0, writeFollowed: 0, parallelNotes: 0, parallelFollowed: 0 });
    } finally {
      (globalThis as any).localStorage = previousStorage;
    }
  });
});

describe('aux usage stats persistence (2026-12-26 backlog 5)', () => {
  it('round-trips separate reflect / sideAnswer counts and token usage, ignoring garbage', () => {
    const previousStorage = (globalThis as any).localStorage;
    const values = new Map<string, string>();
    (globalThis as any).localStorage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, value); },
      removeItem: (key: string) => { values.delete(key); },
    };
    try {
      const sessionId = `stats-aux-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      saveSessionStats(sessionId, {
        turns: 2,
        auxCalls: { reflect: 1, sideAnswer: 2, compaction: 3 },
        auxUsage: {
          reflect: { promptTokens: 1_200, completionTokens: 340 },
          sideAnswer: { promptTokens: 800, completionTokens: 90, cacheHitTokens: 600 },
          compaction: { promptTokens: 4_000, completionTokens: 500 },
        },
        compactionSavedTokens: 12_345,
        compactionEvictedMessages: 7,
        searches: [], fileWrites: [], fileReads: [], commands: [],
      });
      const loaded = loadSessionStats(sessionId);
      expect(loaded.auxCalls).toEqual({ reflect: 1, sideAnswer: 2, compaction: 3 });
      expect(loaded.auxUsage).toEqual({
        reflect: { promptTokens: 1_200, completionTokens: 340 },
        sideAnswer: { promptTokens: 800, completionTokens: 90, cacheHitTokens: 600 },
        compaction: { promptTokens: 4_000, completionTokens: 500 },
      });
      expect(loaded.compactionSavedTokens).toBe(12_345);
      expect(loaded.compactionEvictedMessages).toBe(7);

      const badId = `${sessionId}-bad`;
      saveSessionStats(badId, {
        turns: 1,
        auxCalls: { reflect: -1, bogus: Number.NaN } as any,
        auxUsage: { reflect: { promptTokens: -5, completionTokens: 'x' }, empty: {} } as any,
        compactionSavedTokens: Number.NaN as any,
        compactionEvictedMessages: -3 as any,
        searches: [], fileWrites: [], fileReads: [], commands: [],
      });
      const bad = loadSessionStats(badId);
      expect(bad.auxCalls).toBeUndefined();
      expect(bad.auxUsage).toBeUndefined();
      expect(bad.compactionSavedTokens).toBeUndefined();
      expect(bad.compactionEvictedMessages).toBeUndefined();
    } finally {
      (globalThis as any).localStorage = previousStorage;
    }
  });
});

describe('session stats persistence', () => {
  it('round-trips the number of LLM interaction turns', () => {
    const previousStorage = (globalThis as any).localStorage;
    const values = new Map<string, string>();
    (globalThis as any).localStorage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, value); },
      removeItem: (key: string) => { values.delete(key); },
    };
    try {
      const sessionId = `stats-turns-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      saveSessionStats(sessionId, { turns: 4, searches: [], fileWrites: [], fileReads: [], commands: [] });
      expect(loadSessionStats(sessionId).turns).toBe(4);
    } finally {
      (globalThis as any).localStorage = previousStorage;
    }
  });
});

describe('右侧栏是会话的数据化呈现（跨关闭/隔天不重置）', () => {
  const withStorage = (fn: () => void): void => {
    const previousStorage = (globalThis as any).localStorage;
    const values = new Map<string, string>();
    (globalThis as any).localStorage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, value); },
      removeItem: (key: string) => { values.delete(key); },
    };
    try { fn(); } finally { (globalThis as any).localStorage = previousStorage; }
  };

  it('累计轮次按会话落盘，旧档用峰值播种后继续累加', () => {
    withStorage(() => {
      const sessionId = `stats-total-turns-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      // 昨天的旧档只有峰值：恢复时播种为累计值，不归零。
      saveSessionStats(sessionId, { turns: 5, searches: [], fileWrites: [], fileReads: [], commands: [] });
      const restored = loadSessionStats(sessionId);
      expect(restored.totalTurns).toBe(5);
      expect(addRunTurns(restored, 3)).toBe(true);
      expect(restored.totalTurns).toBe(8);
      expect(restored.turns).toBe(5); // 峰值口径不变
      saveSessionStats(sessionId, restored);
      expect(loadSessionStats(sessionId).totalTurns).toBe(8);
      // 今天再跑一次 run，低于昨天峰值也必须接着涨。
      const again = loadSessionStats(sessionId);
      addRunTurns(again, 2);
      expect(again.totalTurns).toBe(10);
    });
  });

  it('无效轮数不记账', () => {
    withStorage(() => {
      const stats = { turns: 1, totalTurns: 4, searches: [], fileWrites: [], fileReads: [], commands: [] };
      expect(addRunTurns(stats, Number.NaN)).toBe(false);
      expect(addRunTurns(stats, 0)).toBe(false);
      expect(stats.totalTurns).toBe(4);
    });
  });

  it('轮次、token、缓存、文件读写一起随会话往返', () => {
    withStorage(() => {
      const sessionId = `stats-session-scoped-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      saveSessionStats(sessionId, {
        turns: 3,
        totalTurns: 11,
        usage: { promptTokens: 100, completionTokens: 20, cacheHitTokens: 60, cacheMissTokens: 40 },
        fileWrites: [{ path: '/tmp/a.ts', ts: 1, success: true }],
        fileReads: [{ path: '/tmp/b.ts', ts: 2 }],
        searches: [],
        commands: [],
      });
      const loaded = loadSessionStats(sessionId);
      expect(loaded.totalTurns).toBe(11);
      expect(loaded.turns).toBe(3);
      expect(loaded.usage?.cacheHitTokens).toBe(60);
      expect(loaded.fileWrites.map((w) => w.path)).toEqual(['/tmp/a.ts']);
      expect(loaded.fileReads.map((r) => r.path)).toEqual(['/tmp/b.ts']);
    });
  });
});

describe('session stats persistence', () => {
  it('round-trips the per-session compaction counter (2026-12 埋点)', () => {
    // 压缩次数与 usage 同住 stats.json：命中率掉时得能回答「压过几次」。
    // 加载路径的白名单会重写对象，漏掉这个字段等于埋点白做。
    const previousStorage = (globalThis as any).localStorage;
    const values = new Map<string, string>();
    (globalThis as any).localStorage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, value); },
      removeItem: (key: string) => { values.delete(key); },
    };
    try {
      const sessionId = `stats-compactions-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      saveSessionStats(sessionId, { turns: 9, compactions: 3, searches: [], fileWrites: [], fileReads: [], commands: [] });
      const loaded = loadSessionStats(sessionId);
      expect(loaded.compactions).toBe(3);
      expect(loaded.turns).toBe(9);
      // 旧档没有这个字段：归零而不是 undefined，面板不用分支。
      saveSessionStats(`${sessionId}-legacy`, { turns: 1, searches: [], fileWrites: [], fileReads: [], commands: [] });
      expect(loadSessionStats(`${sessionId}-legacy`).compactions).toBe(0);
    } finally {
      (globalThis as any).localStorage = previousStorage;
    }
  });

  it('round-trips the cross-turn command-reuse hit counter (2026-12-06 第 4 步)', () => {
    // 复用命中与 commands 分开落盘：灰度期间要能回答「省了几次真实执行」，
    // 加载路径的白名单漏掉这个字段等于埋点白做。
    const previousStorage = (globalThis as any).localStorage;
    const values = new Map<string, string>();
    (globalThis as any).localStorage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, value); },
      removeItem: (key: string) => { values.delete(key); },
    };
    try {
      const sessionId = `stats-reuse-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      saveSessionStats(sessionId, { turns: 2, commandReuseHits: 3, searches: [], fileWrites: [], fileReads: [], commands: [] });
      expect(loadSessionStats(sessionId).commandReuseHits).toBe(3);
      // 旧档没有这个字段：归零而不是 undefined。
      saveSessionStats(`${sessionId}-legacy`, { turns: 1, searches: [], fileWrites: [], fileReads: [], commands: [] });
      expect(loadSessionStats(`${sessionId}-legacy`).commandReuseHits).toBe(0);
    } finally {
      (globalThis as any).localStorage = previousStorage;
    }
  });

  it('round-trips first-token latency records', () => {
    const previousStorage = (globalThis as any).localStorage;
    const values = new Map<string, string>();
    (globalThis as any).localStorage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, value); },
      removeItem: (key: string) => { values.delete(key); },
    };
    try {
      const sessionId = `stats-ttft-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      saveSessionStats(sessionId, {
        turns: 1,
        searches: [],
        fileWrites: [],
        fileReads: [],
        commands: [],
        turnTimings: [{ ts: 1_728_000_000_000, ttftMs: 8420, probeMs: 12, contextMs: 340, engineMs: 210, totalMs: 15_230 }],
      });
      const loaded = loadSessionStats(sessionId);
      // The load-path normalizer whitelists fields — turnTimings must survive it.
      expect(loaded.turnTimings).toEqual([
        { ts: 1_728_000_000_000, ttftMs: 8420, probeMs: 12, contextMs: 340, engineMs: 210, totalMs: 15_230 },
      ]);

      // 第 2 期第四刀：分支账（turnTimings.branches）也要跟着往返——它记的是
      // 本回合的叫停/续跑/自愈重试流水，丢失就等于观测白做。
      saveSessionStats(sessionId, {
        turns: 1,
        searches: [],
        fileWrites: [],
        fileReads: [],
        commands: [],
        turnTimings: [{
          ts: 1_728_000_000_001,
          ttftMs: 1200,
          probeMs: 3,
          contextMs: 40,
          engineMs: 180,
          totalMs: 9000,
          branches: [
            { at: 1_728_000_000_002, callId: 'call_b', agentName: 'researcher', kind: 'branch_aborted', outcome: 'paused' },
            { at: 1_728_000_000_003, callId: 'call_b', agentName: 'researcher', kind: 'branch_resumed' },
            { at: 1_728_000_000_004, callId: 'call_b', agentName: 'researcher', kind: 'branch_retrying', attempt: 2, cause: 'transient 503' },
          ],
        }],
      });
      const withBranches = loadSessionStats(sessionId);
      expect(withBranches.turnTimings?.[0].branches).toEqual([
        { at: 1_728_000_000_002, callId: 'call_b', agentName: 'researcher', kind: 'branch_aborted', outcome: 'paused' },
        { at: 1_728_000_000_003, callId: 'call_b', agentName: 'researcher', kind: 'branch_resumed' },
        { at: 1_728_000_000_004, callId: 'call_b', agentName: 'researcher', kind: 'branch_retrying', attempt: 2, cause: 'transient 503' },
      ]);
    } finally {
      (globalThis as any).localStorage = previousStorage;
    }
  });
});

describe('session save ordering', () => {
  it('serializes consecutive snapshots and keeps the newest snapshot', async () => {
    const previousStorage = (globalThis as any).localStorage;
    const values = new Map<string, string>();
    (globalThis as any).localStorage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, value); },
      removeItem: (key: string) => { values.delete(key); },
    };
    try {
      const sessionId = `save-order-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      await Promise.all([
        saveSession(sessionId, createSessionSnapshot([{ role: 'user', content: 'first' }], [{ message: { role: 'user', content: 'first' }, modelMessageIndex: 0 }])),
        saveSession(sessionId, createSessionSnapshot([{ role: 'user', content: 'second' }], [{ message: { role: 'user', content: 'second' }, modelMessageIndex: 0 }])),
      ]);
      const loaded = await loadSession(sessionId);
      expect(loaded?.snapshot.modelContext.messages[0]?.content).toBe('second');
      expect(loaded?.snapshot.revision).toBe(2);
    } finally {
      (globalThis as any).localStorage = previousStorage;
    }
  });
});

describe('session snapshot revision', () => {
  it('assigns an increasing revision to consecutive saves', async () => {
    const previousStorage = (globalThis as any).localStorage;
    const values = new Map<string, string>();
    (globalThis as any).localStorage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, value); },
      removeItem: (key: string) => { values.delete(key); },
    };
    try {
      const sessionId = `revision-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const message = { role: 'user' as const, content: 'revision' };
      await saveSession(sessionId, createSessionSnapshot([message], [{ message, modelMessageIndex: 0 }]));
      await saveSession(sessionId, createSessionSnapshot([message], [{ message, modelMessageIndex: 0 }]));
      expect((await loadSession(sessionId))?.snapshot.revision).toBe(2);
    } finally {
      (globalThis as any).localStorage = previousStorage;
    }
  });
});

describe('localStorage quota', () => {
  /** Storage that rejects any single value over `limit` — what WebKit throws
   *  (QuotaExceededError) once the ~5MB origin budget is exhausted. */
  function quotaBoundStorage(limit: number): { values: Map<string, string>; storage: Record<string, unknown> } {
    const values = new Map<string, string>();
    return {
      values,
      storage: {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => {
          if (value.length > limit) {
            const error = new Error('QuotaExceededError');
            error.name = 'QuotaExceededError';
            throw error;
          }
          values.set(key, value);
        },
        removeItem: (key: string) => { values.delete(key); },
      },
    };
  }

  it('degrades to a bounded history instead of losing the session', async () => {
    const previousStorage = (globalThis as any).localStorage;
    // Budget sits between the two payload sizes this fixture produces: the full
    // 200-message snapshot serializes to ~630KB (message + event + transcript
    // entry per turn), the degraded 40-message one to ~295KB.
    const { values, storage } = quotaBoundStorage(400_000);
    (globalThis as any).localStorage = storage;
    try {
      const sessionId = `quota-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const messages = Array.from({ length: 200 }, (_, i) => ({
        role: 'user' as const,
        content: `msg-${i}-`.padEnd(1_000, 'x'),
      }));
      const drafts = messages.map((message, i) => ({ message, modelMessageIndex: i }));
      // The full 200-message payload is well over the simulated budget.
      await saveSession(sessionId, createSessionSnapshot(messages, drafts));

      const loaded = await loadSession(sessionId);
      expect(loaded?.snapshot.modelContext.messages).toHaveLength(40);
      // Degrading drops the OLDEST turns: the newest one must survive.
      expect(loaded?.snapshot.modelContext.messages.at(-1)?.content).toBe(messages.at(-1)?.content);
      expect(values.get('pure_last_session')).toBe(sessionId);
    } finally {
      (globalThis as any).localStorage = previousStorage;
    }
  });
});

describe('empty sessions are not sessions', () => {
  it('saveSession skips a conversation with zero messages entirely', async () => {
    const previousStorage = (globalThis as any).localStorage;
    const values = new Map<string, string>();
    (globalThis as any).localStorage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, value); },
      removeItem: (key: string) => { values.delete(key); },
    };
    try {
      const sessionId = `empty-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      await saveSession(sessionId, createSessionSnapshot([], []));
      // Nothing persisted: no session file, no index row, no "last session".
      expect(await loadSession(sessionId)).toBeNull();
      expect(values.get('pure_last_session')).toBeUndefined();
    } finally {
      (globalThis as any).localStorage = previousStorage;
    }
  });
});

describe('session plan progress persistence adapter', () => {
  it('coalesces model snapshots and persists the latest canonical progress', async () => {
    const previousStorage = (globalThis as any).localStorage;
    const values = new Map<string, string>();
    (globalThis as any).localStorage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, value); },
      removeItem: (key: string) => { values.delete(key); },
    };
    try {
      const sessionId = `plan-progress-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const plan: Plan = {
        steps: [
          { id: '1', action: '准备', description: '', expectedOutcome: '' },
          { id: '2', action: '实现', description: '', expectedOutcome: '' },
        ],
        reasoning: '',
      };
      const message: Message = { role: 'user', content: '执行计划' };
      const base = createSessionSnapshot([message], [{ message, modelMessageIndex: 0 }]);
      await saveSession(sessionId, base);
      const persistence = createSessionPlanProgressPersistence(sessionId);
      persistence.persist({ plan, currentPlan: 1, currentTodo: 1, status: 'active' });
      persistence.persist({ plan, currentPlan: 2, currentTodo: 1, status: 'active' });
      await persistence.flush();

      const loaded = await loadSession(sessionId);
      expect(loaded?.snapshot.uiState.planProgress?.currentPlan).toBe(2);
      expect(loaded?.snapshot.uiState.planState?.planNumber).toBe(2);
      persistence.dispose();
    } finally {
      (globalThis as any).localStorage = previousStorage;
    }
  });
});

describe('mergeStoredMetadata', () => {
  it('carries stored-only analysis and thinking over to a rebuilt transcript', () => {
    const prev: StoredMessage[] = [
      { role: 'user', content: '做一个监控大屏' },
      { role: 'assistant', content: '', analysis: '这是一个省市网络监控项目…', thinkingPhases: [{ text: '先理解需求', assistantIndex: 0 }] },
    ];
    const next: StoredMessage[] = [
      { role: 'user', content: '做一个监控大屏' },
      { role: 'assistant', content: '已完成。' },
    ];
    const merged = mergeStoredMetadata(prev, next);
    expect(merged[1].analysis).toContain('省市网络监控项目');
    expect(merged[1].thinkingPhases?.[0]?.text).toBe('先理解需求');
  });

  it('lets the current turn overwrite the previous analysis', () => {
    const prev: StoredMessage[] = [{ role: 'assistant', content: '', analysis: '旧分析', thinking: '旧思考' }];
    const next: StoredMessage[] = [{ role: 'assistant', content: '', analysis: '新分析' }];
    const merged = mergeStoredMetadata(prev, next);
    expect(merged[0].analysis).toBe('新分析');
    expect(merged[0].thinking).toBe('旧思考');
  });

  it('preserves the rendered display snapshot for earlier turns', () => {
    const prev: StoredMessage[] = [{ role: 'assistant', content: '', displayContent: '![图表](x.png)\n```chart\nvalue: 1\n```' }];
    const next: StoredMessage[] = [{ role: 'assistant', content: '' }];
    const merged = mergeStoredMetadata(prev, next);
    expect(merged[0].displayContent).toContain('```chart');
  });

  it('does not merge across a role mismatch or missing positions', () => {
    expect(mergeStoredMetadata([{ role: 'assistant', content: '', analysis: 'x' }], [{ role: 'user', content: 'hi' }])[0]?.analysis).toBeUndefined();
    expect(mergeStoredMetadata([{ role: 'assistant', content: '', analysis: 'x' }], [])).toEqual([]);
  });
});

describe('session snapshot separation', () => {
  it('keeps uploaded images in both the model context and restored transcript entry', () => {
    const image = { dataUrl: 'data:image/png;base64,AAAA', mimeType: 'image/png', name: 'shot.png', path: '/tmp/shot.png', sizeBytes: 4 };
    const message: Message = { role: 'user', content: '请解析图片', images: [image] };
    const snapshot = createSessionSnapshot([message], [{ message, modelMessageIndex: 0, content: '请解析图片', images: [image] }]);
    expect(snapshot.modelContext.messages[0]?.images?.[0]).toEqual(image);
    expect(snapshot.transcript[0]?.images?.[0]).toEqual(image);
  });

  it('keeps UI display content out of modelContext', () => {
    const modelMessages: Message[] = [
      { role: 'assistant', content: '' },
    ];
    const drafts: TranscriptDraft[] = [{
      message: modelMessages[0],
      modelMessageIndex: 0,
      content: '界面专用的恢复内容',
      displayOverride: true,
      thinking: '只展示在界面的思考过程',
    }];
    const snapshot = createSessionSnapshot(modelMessages, drafts);
    expect(snapshot.modelContext.messages[0]?.content).toBe('');
    expect(snapshot.modelContext.messages[0]).not.toHaveProperty('displayContent');
    expect(snapshot.transcript[0]?.content).toBe('界面专用的恢复内容');
    expect(snapshot.transcript[0]?.thinking).toBe('只展示在界面的思考过程');
  });

  it('migrates legacy display metadata without feeding it back into model context', () => {
    const snapshot = createSessionSnapshotFromLegacy([{
      role: 'assistant',
      content: '',
      displayContent: '旧会话界面内容',
      analysis: '旧会话分析',
    }]);
    expect(snapshot.modelContext.messages[0]?.content).toBe('');
    expect(snapshot.transcript[0]?.content).toBe('旧会话界面内容');
    expect(snapshot.transcript[0]?.analysis).toBe('旧会话分析');
  });

  it('keeps tool and plan presentation data outside the model message', () => {
    const modelMessages: Message[] = [
      { role: 'assistant', content: '', toolCalls: [{ id: 'call-1', index: 0, function: { name: 'read_file', arguments: '{"path":"src/app.ts"}' } }] },
      { role: 'tool', content: 'file contents', toolCallId: 'call-1', toolName: 'read_file' },
    ];
    const stored: StoredMessage[] = [
      { role: 'assistant', content: '', tool_calls: modelMessages[0].toolCalls, planState: { plan: { steps: [] } as never, planNumber: 1, todoNumber: 2, started: true } },
      { role: 'tool', content: 'file contents', tool_call_id: 'call-1', name: 'read_file', toolExec: { toolName: 'read_file', success: true, duration: 4, args: { path: 'src/app.ts' }, resultText: 'file contents' } },
    ];
    const snapshot = createSessionSnapshot(modelMessages, stored);
    expect(snapshot.modelContext.messages[0]?.toolCalls?.[0]?.function.name).toBe('read_file');
    expect(snapshot.transcript[1]?.toolExec?.args).toEqual({ path: 'src/app.ts' });
    expect(snapshot.uiState.planState?.todoNumber).toBe(2);
    expect(snapshot.modelContext.messages[0]).not.toHaveProperty('toolExec');
  });

  it('preserves prior UI metadata while the model message remains canonical', () => {
    const previous = createSessionSnapshotFromLegacy([{
      role: 'assistant',
      content: 'canonical answer',
      displayContent: 'rich previous rendering',
      thinking: 'previous reasoning',
    }]);
    const next = createSessionSnapshot([
      { role: 'assistant', content: 'canonical answer' },
    ], [{
      role: 'assistant',
      content: 'canonical answer',
    }]);
    const merged = mergeSessionSnapshotMetadata(previous, next);
    expect(merged.modelContext.messages[0]?.content).toBe('canonical answer');
    expect(merged.transcript[0]?.content).toBe('rich previous rendering');
    expect(merged.transcript[0]?.thinking).toBe('previous reasoning');
  });

  it('falls back to the model position when canonical content changes its derived id', () => {
    const previous = createSessionSnapshotFromLegacy([{
      role: 'assistant',
      content: '旧 canonical 内容',
      displayContent: '富媒体展示内容',
      thinking: '旧思考',
    }]);
    const next = createSessionSnapshot([
      { role: 'assistant', content: '更新后的 canonical 内容' },
    ], [{
      message: { role: 'assistant', content: '更新后的 canonical 内容' },
      modelMessageIndex: 0,
      content: '更新后的 canonical 内容',
    }]);
    const merged = mergeSessionSnapshotMetadata(previous, next);
    expect(merged.modelContext.messages[0]?.content).toBe('更新后的 canonical 内容');
    expect(merged.transcript[0]?.content).toBe('富媒体展示内容');
    expect(merged.transcript[0]?.thinking).toBe('旧思考');
  });

  it('allows an explicitly cleared plan state to stay cleared', () => {
    const previous = createSessionSnapshotFromLegacy([{
      role: 'assistant',
      content: 'paused',
      planState: { plan: { steps: [] } as never, planNumber: 1, todoNumber: 1, started: false },
    }]);
    const next = createSessionSnapshot([{ role: 'assistant', content: 'cancelled' }], [{
      role: 'assistant',
      content: 'cancelled',
    }]);
    expect(mergeSessionSnapshotMetadata(previous, next).uiState.planState).toBeNull();
  });

  it('persists a completed plan state with the complete flag so the chat plan card can be restored', () => {
    const plan = { steps: [{ id: '1', action: '拆模块', description: '', expectedOutcome: '模块边界清晰' }], reasoning: '' };
    const modelMessages: Message[] = [{ role: 'assistant', content: '完成' }];
    const snapshot = createSessionSnapshot(modelMessages, [{
      message: modelMessages[0],
      modelMessageIndex: 0,
      content: '完成',
      planState: { plan, planNumber: 1, todoNumber: 2, started: true, complete: true },
    }]);
    expect(snapshot.uiState.planState).toEqual({ plan, planNumber: 1, todoNumber: 2, started: true, complete: true });
  });

  it('persists the plan card snapshot and carries it across re-persists', () => {
    const plan = { steps: [{ id: '1', action: '拆模块', description: '', expectedOutcome: '模块边界清晰' }], reasoning: '' };
    const card = { plan, currentPlan: 2, currentTodo: 1, complete: true };
    const modelMessages: Message[] = [{ role: 'assistant', content: '完成' }];
    const snapshot = createSessionSnapshot(modelMessages, [{
      message: modelMessages[0],
      modelMessageIndex: 0,
      content: '完成',
      planCard: card,
    }]);
    expect(snapshot.transcript[0]?.planCard).toEqual(card);
    // 后续回合重建 transcript 时不再携带 planCard，靠合并保留上一回合的卡片。
    const next = createSessionSnapshot(modelMessages, [{
      message: modelMessages[0],
      modelMessageIndex: 0,
      content: '完成',
    }]);
    expect(mergeSessionSnapshotMetadata(snapshot, next).transcript[0]?.planCard).toEqual(card);
  });

  it('persists the canonical plan progress separately from the legacy cursor', () => {
    const plan = { steps: [{ id: '1', action: '拆模块', description: '', expectedOutcome: '模块边界清晰' }, { id: '2', action: '验证', description: '', expectedOutcome: '验证通过' }], reasoning: '' };
    const progress = { plan, currentPlan: 2, currentTodo: 1, status: 'active' as const };
    const snapshot = createSessionSnapshot(
      [{ role: 'assistant', content: '执行中' }],
      [{ message: { role: 'assistant', content: '执行中' }, modelMessageIndex: 0, content: '执行中' }],
      { planProgress: progress, planState: { plan, planNumber: 2, todoNumber: 1, started: true } },
    );

    expect(snapshot.uiState.planProgress).toEqual(progress);
    expect(snapshot.uiState.planState?.planNumber).toBe(2);
    expect(snapshot.modelContext.messages[0]).not.toHaveProperty('planProgress');
  });
});

describe('session event projection', () => {
  it('keeps event order and preserves tool result pairing metadata', () => {
    const events: SessionEvent[] = [
      { id: 'u1', type: 'user', content: '读取文件' },
      { id: 'a1', type: 'assistant', content: '开始处理' },
      { id: 'c1', type: 'tool_call', toolCallId: 'call-1', toolName: 'read_file', toolCalls: [{ id: 'call-1', toolName: 'read_file', args: { path: 'src/app.ts' } }] },
      { id: 'r1', type: 'tool_result', toolCallId: 'call-1', toolName: 'read_file', content: '内容', toolExec: { toolName: 'read_file', success: true, duration: 3, args: { path: 'src/app.ts' }, resultText: '内容' } },
      { id: 'a2', type: 'assistant', content: '完成' },
    ];
    expect(projectSessionEvents(events).map((block) => block.type)).toEqual(['user', 'assistant', 'tool', 'assistant']);
    expect(projectSessionEvents([{ id: 'u', type: 'user', content: '请求\n[粘贴图片/截图: /tmp/image.png]\n/tmp/image.png' }])[0]).toMatchObject({ type: 'user', content: '请求' });
    const tool = projectSessionEvents(events).find((block) => block.type === 'tool');
    expect(tool?.type === 'tool' && tool.exec.toolName).toBe('read_file');
    expect(tool?.type === 'tool' && tool.exec.args).toEqual({ path: 'src/app.ts' });
  });

  it('does not render internal tool_call events as visible duplicate rows', () => {
    const blocks = projectSessionEvents([
      { id: 'call', type: 'tool_call', toolCallId: 'x', toolName: 'read_file' },
      { id: 'result', type: 'tool_result', toolCallId: 'x', toolName: 'read_file', content: 'ok' },
    ]);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.type).toBe('tool');
  });

  it('pairs event-only tool results with the preceding call and marks missing results stopped', () => {
    const blocks = projectSessionEvents([
      { id: 'u', type: 'user', content: '读取两个文件' },
      {
        id: 'a',
        type: 'assistant',
        content: '开始读取',
        toolCalls: [
          { id: 'one', toolName: 'read_file', args: { path: 'one.ts' } },
          { id: 'two', toolName: 'read_file', args: { path: 'two.ts' } },
        ],
      },
      { id: 'r', type: 'tool_result', toolCallId: 'one', content: 'one contents' },
      { id: 'a2', type: 'assistant', content: '已停止。' },
    ]);

    expect(blocks.map((block) => block.type)).toEqual(['user', 'assistant', 'tool', 'tool', 'assistant']);
    expect(blocks[2]).toMatchObject({ type: 'tool', stopped: false, exec: { toolName: 'read_file', args: { path: 'one.ts' }, resultText: 'one contents' } });
    expect(blocks[3]).toMatchObject({ type: 'tool', stopped: true, exec: { toolName: 'read_file', args: { path: 'two.ts' } } });
  });

  it('keeps event order when tool calls and results are interleaved across assistant events', () => {
    const blocks = projectSessionEvents([
      { id: 'u', type: 'user', content: '检查' },
      { id: 'a1', type: 'assistant', content: '先读文件' },
      { id: 'c1', type: 'tool_call', toolCallId: 'call-1', toolName: 'read_file', toolCalls: [{ id: 'call-1', toolName: 'read_file', args: { path: 'a.ts' } }] },
      { id: 'r1', type: 'tool_result', toolCallId: 'call-1', content: 'a' },
      { id: 'a2', type: 'assistant', content: '继续处理' },
      { id: 'c2', type: 'tool_call', toolCallId: 'call-2', toolName: 'list_files', toolCalls: [{ id: 'call-2', toolName: 'list_files', args: { path: '.' } }] },
      { id: 'r2', type: 'tool_result', toolCallId: 'call-2', content: 'b' },
    ]);

    expect(blocks.map((block) => block.type)).toEqual(['user', 'assistant', 'tool', 'assistant', 'tool']);
    expect(blocks[2]).toMatchObject({ type: 'tool', exec: { args: { path: 'a.ts' } } });
    expect(blocks[4]).toMatchObject({ type: 'tool', exec: { toolName: 'list_files', args: { path: '.' } } });
  });

  it('uses event-first projection when events exist and transcript fallback when they do not', () => {
    const eventSession: SessionEvent[] = [
      { id: 'u', type: 'user', content: 'event source' },
      { id: 'a', type: 'assistant', content: 'event answer' },
    ];
    expect(projectCanonicalSession(eventSession, [{ id: 'legacy', modelMessageIndex: 0, role: 'assistant', content: 'legacy answer' }]).map((block) => block.type)).toEqual(['user', 'assistant']);
    expect(projectCanonicalSession([], [{ id: 'legacy', modelMessageIndex: 0, role: 'assistant', content: 'legacy answer' }])).toEqual([{ type: 'assistant', content: 'legacy answer', isPlanPause: false }]);
  });

  it('encodes assistant tool calls into the v3 event stream in transcript order', () => {
    const user: Message = { role: 'user', content: '读取文件' };
    const assistant: Message = {
      role: 'assistant',
      content: '',
      toolCalls: [{ id: 'call-1', index: 0, function: { name: 'read_file', arguments: '{"path":"src/app.ts"}' } }],
    };
    const tool: Message = { role: 'tool', content: '内容', toolCallId: 'call-1', toolName: 'read_file' };
    const snapshot = createSessionSnapshot(
      [user, assistant, tool],
      [
        { message: user, modelMessageIndex: 0 },
        { message: assistant, modelMessageIndex: 1 },
        { message: tool, modelMessageIndex: 2 },
      ],
    );

    expect(snapshot.events.map((event) => event.type)).toEqual(['user', 'tool_call', 'tool_result']);
    expect(snapshot.events[1]).toMatchObject({ type: 'tool_call', toolCallId: 'call-1', toolName: 'read_file', toolCalls: [{ id: 'call-1', args: { path: 'src/app.ts' } }] });
    expect(snapshot.events[2]).toMatchObject({ type: 'tool_result', toolCallId: 'call-1', toolName: 'read_file', content: '内容' });
  });
});

describe('transcript projection', () => {
  it('keeps an explicitly persisted artifact card exactly once', () => {
    const blocks = projectTranscript([{
      id: 'assistant-1',
      modelMessageIndex: 0,
      role: 'assistant',
      content: '已完成',
      artifacts: [{ path: 'index.html' }],
    }]);
    expect(blocks.filter((block) => block.type === 'artifact')).toHaveLength(1);
  });
});

describe('bounded session messages', () => {
  it('preserves the system prompt and newest messages', () => {
    const messages = Array.from({ length: MAX_PERSISTED_MESSAGES + 3 }, (_, i) => ({
      role: i === 0 ? 'system' : 'user',
      content: String(i),
    }));
    const bounded = limitStoredMessages(messages);
    expect(bounded).toHaveLength(MAX_PERSISTED_MESSAGES);
    expect(bounded[0].role).toBe('system');
    expect(bounded.at(-1)?.content).toBe(String(MAX_PERSISTED_MESSAGES + 2));
  });

  it('keeps the plan-pause marker and assessment on the newest message when truncating', () => {
    const messages: StoredMessage[] = Array.from({ length: MAX_PERSISTED_MESSAGES + 2 }, (_, i) => ({
      role: 'user',
      content: String(i),
    }));
    messages.push({
      role: 'assistant',
      content: '计划先列到这里…',
      isPlanPause: true,
      assessment: {
        intent: 'modify',
        riskLevel: 'medium',
        reversibility: 'partially-reversible',
        impact: '可能波及多个模块。',
        recommendation: '先做只读探针。',
        requiresProbe: true,
        requiresConfirmation: false,
      },
    });
    const bounded = limitStoredMessages(messages);
    expect(bounded.at(-1)?.isPlanPause).toBe(true);
    expect(bounded.at(-1)?.assessment?.riskLevel).toBe('medium');
    expect(bounded.at(-1)?.content).toBe('计划先列到这里…');
  });

  it('never separates an assistant tool call from its tool result', () => {
    const messages = [
      { role: 'system', content: 'system' },
      { role: 'user', content: 'old' },
      { role: 'assistant', content: '', tool_calls: [{ id: 'old-call' }] },
      { role: 'tool', content: 'old result', tool_call_id: 'old-call' },
      { role: 'assistant', content: 'old answer' },
      { role: 'user', content: 'new' },
      { role: 'assistant', content: '', tool_calls: [{ id: 'new-call' }] },
      { role: 'tool', content: 'new result', tool_call_id: 'new-call' },
      { role: 'assistant', content: 'new answer', planState: { plan: {} as never, planNumber: 2, todoNumber: 1, started: true } },
    ];
    const bounded = limitStoredMessages(messages, 6);
    expect(bounded.map((message) => message.role)).toEqual(['system', 'user', 'assistant', 'tool', 'assistant']);
    expect(bounded.some((message) => message.tool_call_id === 'old-call')).toBe(false);
    expect(bounded.some((message) => message.tool_call_id === 'new-call')).toBe(true);
    expect(bounded.at(-1)?.planState?.planNumber).toBe(2);
  });
});

describe('file write activity deduplication', () => {
  it('normalizes equivalent relative path spellings', () => {
    expect(normalizeFileWritePath('./src\\app.ts')).toBe('src/app.ts');
    expect(normalizeFileWritePath(' src//app.ts ')).toBe('src/app.ts');
  });

  it('normalizes dot segments and absolute path separators', () => {
    expect(normalizeFileWritePath('./src/../src/app.ts')).toBe('src/app.ts');
    expect(normalizeFileWritePath('/Users/me/project/../project/app.ts')).toBe('/Users/me/project/app.ts');
  });

  it('treats workspace-relative and workspace-absolute paths as one file', () => {
    const entries = [{ path: '/workspace/src/app.ts', ts: 1, success: true }];
    upsertFileWrite(entries, { path: 'src/app.ts', ts: 2, success: false }, '/workspace');
    expect(entries).toEqual([{ path: 'src/app.ts', ts: 2, success: false }]);
  });

  it('keeps only the latest entry for each file', () => {
    expect(dedupeFileWrites([
      { path: 'src/app.ts', ts: 1, success: true },
      { path: './src/app.ts', ts: 2, success: false },
      { path: 'README.md', ts: 3, success: true },
    ])).toEqual([
      { path: 'src/app.ts', ts: 2, success: false },
      { path: 'README.md', ts: 3, success: true },
    ]);
  });

  it('updates an existing file row instead of appending a duplicate', () => {
    const entries = [{ path: 'src/app.ts', ts: 1, success: true }];
    upsertFileWrite(entries, { path: './src/app.ts', ts: 2, success: false });
    expect(entries).toEqual([{ path: 'src/app.ts', ts: 2, success: false }]);
  });

  it('groups paths and keeps the most recent write status ordered by time', () => {
    expect(groupFileWrites([
      { path: 'README.md', ts: 3, success: true },
      { path: './src/app.ts', ts: 1, success: true },
      { path: 'src/app.ts', ts: 4, success: false },
      { path: 'old.ts', ts: 2, success: true },
    ])).toEqual([
      { path: 'src/app.ts', ts: 4, success: false },
      { path: 'README.md', ts: 3, success: true },
      { path: 'old.ts', ts: 2, success: true },
    ]);
  });

  it('does not let an older persisted entry replace a newer status', () => {
    expect(dedupeFileWrites([
      { path: 'src/app.ts', ts: 9, success: true },
      { path: './src/app.ts', ts: 3, success: false },
    ])).toEqual([{ path: 'src/app.ts', ts: 9, success: true }]);
  });
});

describe('session paused state persistence (第 3 期刀 2)', () => {
  it('round-trips uiState.paused through save/load and stays absent on legacy snapshots', async () => {
    const previousStorage = (globalThis as any).localStorage;
    const values = new Map<string, string>();
    (globalThis as any).localStorage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, value); },
      removeItem: (key: string) => { values.delete(key); },
    };
    try {
      const message: Message = { role: 'user', content: '跑一半的任务' };
      const sessionId = `paused-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      await saveSession(sessionId, createSessionSnapshot([message], [{ message, modelMessageIndex: 0 }], { paused: true }));
      const loaded = await loadSession(sessionId);
      expect(loaded?.snapshot.uiState.paused).toBe(true);

      // 旧档没有这个字段：normalize 透传后仍为 undefined，恢复侧不得误报暂停。
      const legacyId = `${sessionId}-legacy`;
      await saveSession(legacyId, createSessionSnapshot([message], [{ message, modelMessageIndex: 0 }]));
      expect((await loadSession(legacyId))?.snapshot.uiState.paused).toBeUndefined();
    } finally {
      (globalThis as any).localStorage = previousStorage;
    }
  });
});

// TurnCheckpoint 落盘节流档位（2026-11-09 Windows 主线程洪水刀4）：检查点
// invoke 的全量消息账在 WebView2 上由主线程解析，大快照降频换主线程呼吸空间。
// A2（2026-11-13 性能审计）：转写条目 id 复用——同位置 + 同内容沿用旧 id，
// 只有新增条目才重新哈希。旧行为是每次保存对每条消息 stringify 两次再逐字符
// FNV（单张 3.74MB 截图实测 ≈9.8ms/次）。
describe('snapshot transcript id reuse (A2)', () => {
  it('reuses ids for unchanged entries and only mints ids for appended messages', () => {
    const first: Message[] = [
      { role: 'user', content: '你好' },
      { role: 'assistant', content: '第一轮回复' },
    ];
    const base = createSessionSnapshot(first, [
      { message: first[0], modelMessageIndex: 0 },
      { message: first[1], modelMessageIndex: 1 },
    ]);

    const next: Message[] = [...first, { role: 'user', content: '第二轮' }];
    const grown = createSessionSnapshot(next, [
      { message: next[0], modelMessageIndex: 0 },
      { message: next[1], modelMessageIndex: 1 },
      { message: next[2], modelMessageIndex: 2 },
    ], {}, [], base.transcript);

    expect(grown.transcript.slice(0, 2).map(entry => entry.id)).toEqual(base.transcript.map(entry => entry.id));
    expect(base.transcript.map(entry => entry.id)).not.toContain(grown.transcript[2].id);
  });

  it('keeps identical messages on distinct ids, before and after reuse', () => {
    const message: Message = { role: 'user', content: '同样的提问' };
    const drafts: TranscriptDraft[] = [0, 1].map(index => ({ message, modelMessageIndex: index }));
    const first = createSessionSnapshot([message, message], drafts);
    expect(first.transcript[0].id).not.toBe(first.transcript[1].id);

    const again = createSessionSnapshot([message, message], drafts, {}, [], first.transcript);
    expect(again.transcript.map(entry => entry.id)).toEqual(first.transcript.map(entry => entry.id));
  });

  it('remembers the last saved transcript so the next build can reuse it', async () => {
    const previousStorage = (globalThis as any).localStorage;
    const values = new Map<string, string>();
    (globalThis as any).localStorage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, value); },
      removeItem: (key: string) => { values.delete(key); },
    };
    try {
      const message: Message = { role: 'user', content: '记住我' };
      const sessionId = `id-reuse-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const snapshot = createSessionSnapshot([message], [{ message, modelMessageIndex: 0 }]);
      await saveSession(sessionId, snapshot);
      expect(lastSavedTranscript(sessionId).map(entry => entry.id)).toEqual(snapshot.transcript.map(entry => entry.id));
    } finally {
      (globalThis as any).localStorage = previousStorage;
    }
  });
});

describe('turnCheckpointGateMs', () => {
  it('small accumulations stay on the fast 3s tier', () => {
    expect(turnCheckpointGateMs(0)).toBe(3000);
    expect(turnCheckpointGateMs(512 * 1024 - 1)).toBe(3000);
  });

  it('heavy accumulations drop to the 12s tier', () => {
    expect(turnCheckpointGateMs(512 * 1024)).toBe(12000);
    expect(turnCheckpointGateMs(8 * 1024 * 1024)).toBe(12000);
  });

  it('thresholds are injectable (contract lock)', () => {
    expect(turnCheckpointGateMs(100, 1000, 5000, 100)).toBe(5000);
    expect(turnCheckpointGateMs(99, 1000, 5000, 100)).toBe(1000);
  });
});

// 渲染史解耦（2026-11-17）：对话窗口从 400 放宽到 800（还原不全的源头是
// 直播数组与快照同上限），渲染史（transcript/events）改走自己的条目数+字节
// 双预算护栏——消息窗口放宽后快照体量天花板由它守（11MB 判例不许复辟）。
describe('render history budget（2026-11-17 解耦刀）', () => {
  // 与 store 内 renderHistoryCost 同口径的廉价成本（长度求和）。
  type Item = { id: string; role: string; content: string };
  const costOf = (e: Item): number => e.content.length;
  const isUserHead = (e: Item): boolean => e.role === 'user';

  it('conversation window is the widened 800（决策锁）', () => {
    expect(MAX_PERSISTED_MESSAGES).toBe(800);
  });

  it('keeps the same array untouched when everything fits the budget', () => {
    const items = [
      { id: 'u1', role: 'user', content: '第一问' },
      { id: 'a1', role: 'assistant', content: '回答' },
    ];
    const result = limitRenderHistory<Item>(items, costOf, isUserHead, 2400, 5 * 1024 * 1024);
    expect(result).toBe(items);
  });

  it('keeps the tail over the entry budget and reopens at a user turn head', () => {
    const items: Item[] = [];
    for (let turn = 0; turn < 30; turn++) {
      items.push({ id: `u${turn}`, role: 'user', content: `问题${turn}` });
      items.push({ id: `a${turn}`, role: 'assistant', content: `回答${turn}` });
    }
    // 预算 12 条：尾留 12 条 = 回合 24-29；起点恰落在 u24（回合头）。
    const result = limitRenderHistory<Item>(items, costOf, isUserHead, 12, 5 * 1024 * 1024);
    expect(result).toHaveLength(12);
    expect(result[0].content).toBe('问题24');
    expect(result.at(-1)?.content).toBe('回答29');
  });

  it('keeps the tail under the byte budget and refuses to drag a fat turn back', () => {
    const fat = 'x'.repeat(400_000);
    const items: Item[] = [
      { id: 'u0', role: 'user', content: '带大工具结果的回合' },
      { id: 'a0', role: 'assistant', content: fat },
      { id: 'a0b', role: 'assistant', content: fat },
      { id: 'a0c', role: 'assistant', content: fat },
      { id: 'a0d', role: 'assistant', content: fat },
      { id: 'a0e', role: 'assistant', content: fat },
      { id: 'u1', role: 'user', content: '轻回合' },
      { id: 'a1', role: 'assistant', content: '轻回答' },
    ];
    // 字节预算 1MB：尾留装下 2 条 fat（800k）+ 轻回合；断点落在第 3 条 fat，
    // 松弛护栏（256k）挡住它进起点——巨物回合不拖回，宁以半截回合开屏。
    const result = limitRenderHistory<Item>(items, costOf, isUserHead, 2400, 1024 * 1024);
    expect(result.map((e) => e.id)).toEqual(['a0d', 'a0e', 'u1', 'a1']);
  });

  it('widens past the entry budget to avoid opening with a half-turn fragment', () => {
    const items: Item[] = [];
    for (let turn = 0; turn < 10; turn++) {
      items.push({ id: `u${turn}`, role: 'user', content: `问题${turn}` });
      items.push({ id: `t${turn}`, role: 'tool', content: `工具${turn}` });
      items.push({ id: `a${turn}`, role: 'assistant', content: `回答${turn}` });
    }
    // 条目预算 4 条：尾留 a8/u9/t9/a9 → 起点前移过 t8/a8 到回合头 u8
    // （小条目前移受松弛护栏放行，边界完整性优先于精确条数）。
    const result = limitRenderHistory<Item>(items, costOf, isUserHead, 4, 5 * 1024 * 1024);
    expect(result.map((e) => e.id)).toEqual(['u8', 't8', 'a8', 'u9', 't9', 'a9']);
  });
});

describe('mergeSessionLogTail (P1-a 恢复路径接日志尾)', () => {
  const snapshotWith = (messages: Message[], foldedThrough?: number) => {
    const snapshot = createSessionSnapshot(
      messages,
      messages.map((message, modelMessageIndex) => ({ message, modelMessageIndex })),
    );
    return foldedThrough === undefined ? snapshot : { ...snapshot, foldedThrough };
  };
  const turnLine = (ts: number, messages: unknown[]) =>
    JSON.stringify({ ts, kind: 'turn_messages', actor: 'gui', payload: { messages } });

  it('旧会话（无 foldedThrough）原样返回且不读日志', async () => {
    const snapshot = snapshotWith([{ role: 'user', content: 'old' }]);
    let reads = 0;
    const result = await mergeSessionLogTail(snapshot, async () => {
      reads++;
      return turnLine(1, [{ role: 'assistant', content: 'tail' }]);
    });
    expect(reads).toBe(0);
    expect(result.snapshot).toBe(snapshot);
    expect(result.mergedMessages).toBe(0);
  });

  it('只追加水位之后的 turn_messages，且不改 transcript', async () => {
    const snapshot = snapshotWith([{ role: 'user', content: 'old' }], 100);
    let requestedMax = 0;
    const result = await mergeSessionLogTail(snapshot, async (maxBytes) => {
      requestedMax = maxBytes;
      return [
        turnLine(90, [{ role: 'assistant', content: 'already-folded' }]),
        JSON.stringify({ ts: 95, kind: 'receipt', actor: 'gui', payload: { text: 'x' } }),
        turnLine(101, [{ role: 'assistant', content: 'tail-1' }, { role: 'assistant', content: 'tail-2' }]),
      ].join('\n');
    });
    expect(requestedMax).toBe(SESSION_LOG_TAIL_MAX_BYTES);
    expect(result.mergedMessages).toBe(2);
    expect(result.snapshot.modelContext.messages.map((m) => m.content))
      .toEqual(['old', 'tail-1', 'tail-2']);
    // 转录没有尾部卡片元数据：宁可缺，不伪造。
    expect(result.snapshot.transcript).toBe(snapshot.transcript);
    // P1-d：水位推进到本次并入的最后一条，下一次保存才不会写回旧值。
    expect(result.snapshot.foldedThrough).toBe(101);
  });

  it('恢复推进水位：连续两次恢复不会重复追加同一段尾部', async () => {
    const snapshot = snapshotWith([{ role: 'user', content: 'old' }], 100);
    const log = [
      turnLine(101, [{ role: 'assistant', content: 'tail-1' }]),
      turnLine(105, [{ role: 'assistant', content: 'tail-2' }]),
    ].join('\n');
    const first = await mergeSessionLogTail(snapshot, async () => log);
    expect(first.mergedMessages).toBe(2);
    expect(first.snapshot.foldedThrough).toBe(105);

    // 模拟「恢复后保存」：把返回的快照再次交给恢复路径，同一段日志不应再进消息。
    const second = await mergeSessionLogTail(first.snapshot, async () => log);
    expect(second.mergedMessages).toBe(0);
    expect(second.snapshot.modelContext.messages).toHaveLength(3);
  });

  it('水位相等不重复计入（ts ≤ foldedThrough 已在快照里）', async () => {
    const snapshot = snapshotWith([{ role: 'user', content: 'old' }], 100);
    const result = await mergeSessionLogTail(
      snapshot,
      async () => turnLine(100, [{ role: 'assistant', content: 'folded' }]),
    );
    expect(result.mergedMessages).toBe(0);
    expect(result.snapshot).toBe(snapshot);
  });

  it('坏行跳过，不影响同一批里的好行', async () => {
    const snapshot = snapshotWith([{ role: 'user', content: 'old' }], 100);
    const result = await mergeSessionLogTail(
      snapshot,
      async () => ['{not-json', turnLine(101, [{ role: 'assistant', content: 'tail' }])].join('\n'),
    );
    expect(result.mergedMessages).toBe(1);
    expect(result.snapshot.modelContext.messages.at(-1)?.content).toBe('tail');
  });

  it('尾读失败退回快照，不让恢复失败', async () => {
    const snapshot = snapshotWith([{ role: 'user', content: 'old' }], 100);
    const result = await mergeSessionLogTail(snapshot, async () => {
      throw new Error('read_session_events unavailable');
    });
    expect(result.snapshot).toBe(snapshot);
    expect(result.mergedMessages).toBe(0);
  });

  it('接线锁：两条恢复入口都必须走日志尾合并', () => {
    const source = readFileSync('src/ui/store.ts', 'utf-8');
    const lastStart = source.indexOf('export async function loadLastSession');
    const sessionStart = source.indexOf('export async function loadSession');
    expect(lastStart).toBeGreaterThan(-1);
    expect(sessionStart).toBeGreaterThan(lastStart);
    expect(source.slice(lastStart, sessionStart)).toContain('mergeLogTailFromDisk');
    expect(source.slice(sessionStart)).toContain('mergeLogTailFromDisk');
  });
});

describe('mergeTranscriptDeltaWithLog (P1-b 读侧：检查点转录草稿恢复)', () => {
  const snapshotWith = (messages: Message[], foldedThrough?: number) => {
    const snapshot = createSessionSnapshot(
      messages,
      messages.map((message, modelMessageIndex) => ({ message, modelMessageIndex })),
    );
    return foldedThrough === undefined ? snapshot : { ...snapshot, foldedThrough };
  };
  const turnLine = (ts: number, messages: unknown[]) =>
    JSON.stringify({ ts, kind: 'turn_messages', actor: 'gui', payload: { messages } });
  const deltaLine = (ts: number, drafts: unknown[]) =>
    JSON.stringify({ ts, kind: 'transcript_delta', actor: 'gui', payload: { drafts } });

  it('水位之后的草稿接回 transcript：下标、角色、工具行都在', async () => {
    const snapshot = snapshotWith([{ role: 'user', content: 'old' }], 100);
    const log = [
      turnLine(101, [
        { role: 'assistant', content: 'tail' },
        { role: 'tool', content: 'ok', toolCallId: 'call-1', toolName: 'read_file' },
      ]),
      deltaLine(101, [
        { message: { role: 'assistant', content: 'tail' }, modelMessageIndex: 1 },
        { message: { role: 'tool', content: 'ok', toolCallId: 'call-1', toolName: 'read_file' }, modelMessageIndex: 2 },
      ]),
    ].join('\n');
    const result = await mergeSessionLogTail(snapshot, async () => log);
    expect(result.mergedTranscript).toBe(2);
    expect(result.snapshot.transcript).toHaveLength(3);
    expect(result.snapshot.transcript[1]).toMatchObject({ modelMessageIndex: 1, role: 'assistant', content: 'tail' });
    expect(result.snapshot.transcript[2]).toMatchObject({ role: 'tool', toolCallId: 'call-1', toolName: 'read_file' });
    // id 仍唯一（重复读取时按 id 的关联不能串）。
    const ids = result.snapshot.transcript.map(entry => entry.id);
    expect(new Set(ids).size).toBe(ids.length);
    // 快照带 events 时投影只读 events（projectCanonicalSession）——只补
    // transcript 会让尾巴在界面上继续消失。
    const blocks = projectCanonicalSession(result.snapshot.events, result.snapshot.transcript);
    expect(blocks.map(block => block.type)).toEqual(['user', 'assistant', 'tool']);
  });

  it('只有 transcript_delta 没有 turn_messages 时也要恢复（旧实现直接返回了快照）', async () => {
    const snapshot = snapshotWith([{ role: 'user', content: 'old' }], 100);
    const result = await mergeSessionLogTail(
      snapshot,
      async () => deltaLine(101, [{ message: { role: 'assistant', content: 'tail' }, modelMessageIndex: 1 }]),
    );
    expect(result.mergedMessages).toBe(0);
    expect(result.mergedTranscript).toBe(1);
    expect(result.snapshot.modelContext.messages).toHaveLength(1);
    expect(result.snapshot.transcript.at(-1)?.content).toBe('tail');
  });

  it('水位内的草稿不重复接（ts ≤ foldedThrough 已在快照里）', async () => {
    const snapshot = snapshotWith([{ role: 'user', content: 'old' }], 100);
    const result = await mergeSessionLogTail(
      snapshot,
      async () => deltaLine(100, [{ message: { role: 'assistant', content: 'folded' }, modelMessageIndex: 1 }]),
    );
    expect(result.mergedTranscript).toBe(0);
    expect(result.snapshot).toBe(snapshot);
  });

  it('下标已存在时不重复追加（幂等：恢复→保存→再恢复）', async () => {
    const snapshot = snapshotWith([{ role: 'user', content: 'old' }], 100);
    const log = deltaLine(101, [{ message: { role: 'assistant', content: 'tail' }, modelMessageIndex: 1 }]);
    const first = await mergeSessionLogTail(snapshot, async () => log);
    const second = await mergeSessionLogTail(first.snapshot, async () => log);
    expect(second.mergedTranscript).toBe(0);
    expect(second.snapshot.transcript).toBe(first.snapshot.transcript);
    expect(second.snapshot.transcript).toHaveLength(2);
  });

  it('截断标记如实上报（恢复提示不能假装完整）', async () => {
    const snapshot = snapshotWith([{ role: 'user', content: 'old' }], 100);
    const result = await mergeSessionLogTail(
      snapshot,
      async () => deltaLine(101, [
        { message: { role: 'assistant', content: 'long…\n…[checkpoint truncated 120 chars]' }, modelMessageIndex: 1 },
      ]),
    );
    expect(result.mergedTranscript).toBe(1);
    expect(result.transcriptTruncated).toBe(true);
  });

  it('旧会话（无 foldedThrough）不接草稿', () => {
    const snapshot = snapshotWith([{ role: 'user', content: 'old' }]);
    const events = [JSON.parse(deltaLine(101, [{ message: { role: 'assistant', content: 'tail' }, modelMessageIndex: 1 }]))];
    const result = mergeTranscriptDeltaWithLog(snapshot.transcript, undefined, events as never);
    expect(result.appended).toBe(0);
    expect(result.transcript).toEqual(snapshot.transcript);
  });
});
