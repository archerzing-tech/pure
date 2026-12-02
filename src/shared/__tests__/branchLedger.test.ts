import { describe, expect, it } from 'bun:test';
import { renderBranchLedger, type BranchLedgerEntry } from '../branchLedger';

function entry(overrides: Partial<BranchLedgerEntry> = {}): BranchLedgerEntry {
  return {
    callId: 'call_abc123',
    agentName: 'code_editor',
    state: 'running',
    role: '负责实现的前端工程师',
    inputSnippet: '实现登录表单',
    ...overrides,
  };
}

describe('renderBranchLedger', () => {
  it('无在飞支时零注入（空串，不产生空块）', () => {
    expect(renderBranchLedger([])).toBe('');
    expect(renderBranchLedger([entry({ callId: '  ' })])).toBe('');
  });

  it('带上量级事实：elapsed 与 tokens（B3.1 补全）', () => {
    const out = renderBranchLedger([entry({ elapsedMs: 134_000, tokensUsed: 18_400 })]);
    expect(out).toContain('elapsed=2m14s');
    expect(out).toContain('tokens=18k');
    // 缺字段时不出现半截键值（不给模型 undefined 噪音）。
    const bare = renderBranchLedger([entry()]);
    expect(bare).not.toContain('elapsed=');
    expect(bare).not.toContain('tokens=');
    expect(bare).not.toContain('undefined');
  });

  it('按分支状态给出可照抄的 call_id / 角色 / 状态 / 任务片段', () => {
    const out = renderBranchLedger([entry(), entry({ callId: 'call_def456', agentName: 'researcher', state: 'delegating', role: undefined })]);
    expect(out).toContain('<live_branches>');
    expect(out).toContain('call_id=call_abc123 role=负责实现的前端工程师 state=running task=实现登录表单');
    // role 缺省时退回 agentName，不让行里出现 role=undefined。
    expect(out).toContain('call_id=call_def456 role=researcher state=delegating');
    expect(out).not.toContain('undefined');
  });

  it('是花名册不是指令：只陈述现状，不出现「应该停/应该派」的处方', () => {
    const out = renderBranchLedger([entry()]);
    expect(out).toContain('a roster, not an order');
    expect(out).toContain('says what exists, not what to do');
    expect(out.toLowerCase()).not.toContain('you should');
  });

  it('任务片段压成一行并按长度截断，原因随行', () => {
    const out = renderBranchLedger([
      entry({
        state: 'paused',
        cause: '用户\n插话暂停',
        inputSnippet: `多行任务书\n${'细节'.repeat(80)}`,
      }),
    ]);
    const row = out.split('\n').find((line) => line.startsWith('- call_id=')) ?? '';
    expect(row).toContain('state=paused');
    expect(row).toContain('cause=用户 插话暂停');
    expect(row).not.toContain('\n');
    expect(row.length).toBeLessThan(240);
  });

  it('行数封顶，超出部分显式披露而不是静默丢', () => {
    const many = Array.from({ length: 14 }, (_, i) => entry({ callId: `call_${i}` }));
    const out = renderBranchLedger(many);
    expect(out.split('\n').filter((line) => line.startsWith('- call_id='))).toHaveLength(12);
    expect(out).toContain('(2 more not listed)');
  });

  it('不改入参数组（纯函数）', () => {
    const rows = [entry(), entry({ callId: 'call_x' })];
    const snapshot = rows.map((row) => ({ ...row }));
    renderBranchLedger(rows);
    expect(rows).toEqual(snapshot);
  });
});
