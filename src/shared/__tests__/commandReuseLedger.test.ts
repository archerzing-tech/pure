import { describe, it, expect } from 'bun:test';
import {
  createCommandReuseLedger, normalizeCommandReuseLedger, recordCommandRun,
  lookupCommandRun, markCommandReused, clearCommandReuseLedger,
  createCommandReuseSession, crossTurnDedupeEnabled,
  MAX_COMMAND_REUSE_ENTRIES, MAX_COMMAND_REUSE_TEXT,
} from '../commandReuseLedger';

const run = (args: string, text: string, worldGen = 0, at = 1) =>
  recordCommandRun(createCommandReuseLedger(), { toolName: 'execute_command', argsJson: args, text, worldGen, at });

describe('commandReuseLedger（跨回合命令复用账本）', () => {
  it('同参同代命中，参数键顺序无关', () => {
    const ledger = run('{"command":"bun test","cwd":"/a"}', 'ok');
    expect(lookupCommandRun(ledger, 'execute_command', '{"cwd":"/a","command":"bun test"}', 0)?.text).toBe('ok');
  });

  it('代际不同或工具不同都 miss', () => {
    const ledger = run('{"command":"bun test"}', 'ok');
    expect(lookupCommandRun(ledger, 'execute_command', '{"command":"bun test"}', 1)).toBeUndefined();
    expect(lookupCommandRun(ledger, 'read_file', '{"command":"bun test"}', 0)).toBeUndefined();
  });

  it('重写同 key 覆盖旧输出并重置命中数', () => {
    let ledger = run('{"command":"bun test"}', 'old');
    ledger = markCommandReused(ledger, 'execute_command', '{"command":"bun test"}', 0);
    expect(ledger.entries[0].hits).toBe(1);
    ledger = run('{"command":"bun test"}', 'new');
    expect(ledger.entries).toHaveLength(1);
    expect(ledger.entries[0].text).toBe('new');
    expect(ledger.entries[0].hits).toBe(0);
  });

  it('正文截断、条目上限、换代清账', () => {
    let ledger = createCommandReuseLedger();
    ledger = recordCommandRun(ledger, { toolName: 'execute_command', argsJson: '{"command":"big"}', text: 'x'.repeat(MAX_COMMAND_REUSE_TEXT + 100), worldGen: 0, at: 1 });
    expect(ledger.entries[0].text).toHaveLength(MAX_COMMAND_REUSE_TEXT);
    for (let i = 0; i < MAX_COMMAND_REUSE_ENTRIES + 5; i++) {
      ledger = recordCommandRun(ledger, { toolName: 'execute_command', argsJson: `{"command":"t${i}"}`, text: 'ok', worldGen: 0, at: i + 2 });
    }
    expect(ledger.entries.length).toBe(MAX_COMMAND_REUSE_ENTRIES);
    expect(clearCommandReuseLedger(ledger, 1).entries).toHaveLength(0);
  });

  it('会话端口：同代命中记一次命中，换代后旧账不再命中', () => {
    const session = createCommandReuseSession();
    expect(session.lookup('execute_command::{"command":"bun test"}')).toBeUndefined();
    session.record('execute_command::{"command":"bun test"}', 'ok');
    expect(session.lookup('execute_command::{"command":"bun test"}')).toBe('ok');
    // 命中不改变输出，只计数（计数对外不暴露，这里验行为稳定）。
    expect(session.lookup('execute_command::{"command":"bun test"}')).toBe('ok');
    session.bumpWorld();
    expect(session.lookup('execute_command::{"command":"bun test"}')).toBeUndefined();
    // 换代后重新记录：新代内可再命中。
    session.record('execute_command::{"command":"bun test"}', 'ok again');
    expect(session.lookup('execute_command::{"command":"bun test"}')).toBe('ok again');
  });

  it('会话端口：命中按调用方来源分开计数（子 agent 的命中宿主看不到）', () => {
    const session = createCommandReuseSession();
    session.record('k', 'ok');
    expect(session.hits?.()).toEqual({ main: 0, subagent: 0 });
    expect(session.lookup('k')).toBe('ok');
    expect(session.lookup('k', 'subagent')).toBe('ok');
    expect(session.lookup('k', 'subagent')).toBe('ok');
    expect(session.hits?.()).toEqual({ main: 1, subagent: 2 });
    // 换代不把历史计数清零：那是观测账，不是命中判据。
    session.bumpWorld();
    expect(session.hits?.()).toEqual({ main: 1, subagent: 2 });
  });

  it('会话端口：同 key 覆盖输出，不累积条目', () => {
    const session = createCommandReuseSession();
    session.record('k', 'old');
    session.record('k', 'new');
    expect(session.lookup('k')).toBe('new');
  });

  it('灰度开关默认关闭，只有 PURE_CROSS_TURN_DEDUPE=1 才打开', () => {
    const saved = process.env.PURE_CROSS_TURN_DEDUPE;
    try {
      delete process.env.PURE_CROSS_TURN_DEDUPE;
      expect(crossTurnDedupeEnabled()).toBe(false);
      process.env.PURE_CROSS_TURN_DEDUPE = '0';
      expect(crossTurnDedupeEnabled()).toBe(false);
      process.env.PURE_CROSS_TURN_DEDUPE = '1';
      expect(crossTurnDedupeEnabled()).toBe(true);
    } finally {
      if (saved === undefined) delete process.env.PURE_CROSS_TURN_DEDUPE;
      else process.env.PURE_CROSS_TURN_DEDUPE = saved;
    }
  });

  it('快照回放只接受本版结构并收敛超限字段', () => {
    const good = run('{"command":"bun test"}', 'ok');
    expect(normalizeCommandReuseLedger(good)).toEqual(good);
    expect(normalizeCommandReuseLedger({ version: 99, entries: good.entries })).toEqual(createCommandReuseLedger());
    const dirty = {
      version: 1,
      entries: [
        { key: 'a', text: 'y'.repeat(MAX_COMMAND_REUSE_TEXT + 10), worldGen: 0, at: 1 },
        { key: 'a', text: 'dup', worldGen: 0, at: 2 },
        { key: 'b', text: 'z', worldGen: Number.NaN, at: 1 },
      ],
    };
    const clean = normalizeCommandReuseLedger(dirty);
    expect(clean.entries).toHaveLength(1);
    expect(clean.entries[0].text).toHaveLength(MAX_COMMAND_REUSE_TEXT);
    expect(normalizeCommandReuseLedger(null)).toEqual(createCommandReuseLedger());
  });
});
