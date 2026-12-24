// src/engine/__tests__/FailurePolicy.test.ts
// v0.11 — repeated-error detection: the SAME call (tool + error message)
// failing over and over must escalate faster than the generic count ladder,
// with explicit "do not repeat this exact call" guidance.

import { describe, it, expect } from 'bun:test';
import { DefaultFailurePolicy, failureHistoryFromMemories } from '../FailurePolicy';
import type { FailureRecord, FailureAction } from '../../shared/types';

const toolError = (toolName: string, message: string, turnNumber = 1): FailureRecord => ({
  type: 'tool_error',
  message,
  turnNumber,
  toolName,
});

const llmError = (message: string, turnNumber = 1): FailureRecord => ({
  type: 'llm_error',
  message,
  turnNumber,
});

describe('DefaultFailurePolicy repeated-error detection (v0.11)', () => {
  it('treats 1 failure as a plain retry', () => {
    const policy = new DefaultFailurePolicy();
    const action = policy.decide([toolError('web_fetch', 'Unsupported content type: application/json')]);
    expect(action.kind).toBe('retry');
  });

  it('escalates to reflect with a Do-NOT-repeat hint when the SAME call fails twice', () => {
    const policy = new DefaultFailurePolicy();
    const action: FailureAction = policy.decide([
      toolError('web_fetch', 'Unsupported content type: application/json'),
      toolError('web_fetch', 'Unsupported content type: application/json'),
    ]);
    expect(action.kind).toBe('reflect');
    if (action.kind === 'reflect') {
      expect(action.hint).toContain('identical error');
      expect(action.hint).toContain('Do NOT make this exact call again');
      expect(action.hint).toContain('web_fetch');
    }
  });

  it('tells edit_file recovery to re-read instead of repeating a stale replacement', () => {
    const policy = new DefaultFailurePolicy();
    const action = policy.decide([toolError('edit_file', 'String not found in file: function renderList(). The file may have changed since it was read.')]);
    expect(action.kind).toBe('retry');
    if (action.kind === 'retry') {
      expect(action.hint).toContain('Re-read the current file');
      expect(action.hint).toContain('Do NOT repeat the same edit_file call');
      expect(action.hint).toContain('shorter exact context');
    }
  });

  it('tells Windows shell failures to write a temporary script instead of retrying the inline command', () => {
    const policy = new DefaultFailurePolicy();
    const action = policy.decide([toolError('execute_command', 'ParserError: 重定向运算符后面缺少文件规范 — curl.exe ... <<EOF')]);
    expect(action.kind).toBe('retry');
    if (action.kind === 'retry') {
      expect(action.hint).toContain('PowerShell, not bash');
      expect(action.hint).toContain('write a temporary `.mjs`/`.ps1`');
      expect(action.hint).toContain('Do NOT retry the same inline command');
    }
  });

  it('degrades on the 3rd identical repeat: skip the call and continue, do not abort', () => {
    const policy = new DefaultFailurePolicy();
    const action = policy.decide([
      toolError('download_file', 'download failed: connection reset'),
      toolError('download_file', 'download failed: connection reset'),
      toolError('download_file', 'download failed: connection reset'),
    ]);
    // A hard stop here killed multi-step work (a website build) over ONE
    // non-critical failing call — the model must be told to skip and continue.
    expect(action.kind).toBe('degrade');
    if (action.kind === 'degrade') {
      expect(action.reason).toContain('consecutive failures of the identical call');
      expect(action.reason).toContain('SKIP it now');
      expect(action.reason).toContain('CONTINUE the task');
    }
  });

  it('quarantines the call on the 5th identical repeat — enforced skip, not a stop', () => {
    const policy = new DefaultFailurePolicy();
    const err = () => toolError('download_file', 'download failed: connection reset');
    const action = policy.decide([err(), err(), err(), err(), err()]);
    // The model ignored the skip-it directive — words stop, the engine takes
    // over: the identical call is refused mechanically, but the TURN survives
    // so the model can route around the dead call (framework-reform 4a).
    expect(action.kind).toBe('degrade');
    if (action.kind === 'degrade') {
      expect(action.quarantineLastCall).toBe(true);
      expect(action.reason).toContain('QUARANTINED');
      expect(action.reason).toContain('CONTINUE the task');
    }
  });

  it('keeps a stop backstop for 8+ identical repeats (args kept escaping quarantine)', () => {
    const policy = new DefaultFailurePolicy();
    const err = () => toolError('download_file', 'download failed: connection reset');
    const action = policy.decide([err(), err(), err(), err(), err(), err(), err(), err()]);
    expect(action.kind).toBe('stop');
    if (action.kind === 'stop') {
      expect(action.reason).toContain('refusing the quarantined call');
    }
  });

  it('上游瞬时故障短阶梯：3 次同错就停，并说明不是请求被拒 (2026-12-24 判例)', () => {
    const policy = new DefaultFailurePolicy();
    const msg = '502 Bad Gateway: {"error":{"message":"WorkBuddy WBIPC 调用失败: write EPIPE","type":"upstream_error"}}';
    const a1 = policy.decide([llmError(msg)]);
    const a2 = policy.decide([llmError(msg), llmError(msg)]);
    const a3 = policy.decide([llmError(msg), llmError(msg), llmError(msg)]);
    expect(a1.kind).toBe('retry');
    expect(a2.kind).toBe('reflect');
    expect(a3.kind).toBe('stop');
    if (a3.kind === 'stop') {
      expect(a3.reason).toContain('transient upstream error');
      expect(a3.reason).toContain('request content was not rejected');
      expect(a3.reason).toContain('switch to another provider/model');
    }
  });

  it('分型阶梯：不同类型的失败不凑数，各走各的阶梯', () => {
    const policy = new DefaultFailurePolicy();
    // 2 条工具错误 + 2 条 llm 错误：旧混账口径数出「4 连败」→ reflect；
    // 分型后 llm 阶梯只看到 2 条 → retry。互不相干的失败不该互相抬轿。
    const mixed = policy.decide([
      toolError('web_fetch', 'HTTP 503'),
      toolError('web_fetch', 'HTTP 504'),
      llmError('model overloaded'),
      llmError('stream disconnected mid-response'),
    ]);
    expect(mixed.kind).toBe('retry');
    // 纯 4 条同型（消息互异）→ reflect 不变。
    const pure = policy.decide([
      toolError('read_file', 'm1'),
      toolError('read_file', 'm2'),
      toolError('read_file', 'm3'),
      toolError('read_file', 'm4'),
    ]);
    expect(pure.kind).toBe('reflect');
  });

  it('部分成功轮的失败不喂通用阶梯，但环检测器照旧全量计数', () => {
    const policy = new DefaultFailurePolicy();
    const mixedRound = (message: string): FailureRecord => ({ ...toolError('web_fetch', message), roundHadSuccess: true });
    // 4 条失败都发生在「轮里还有真实成功」的混合轮：基础设施活着，通用
    // 阶梯不升级（sameTypeCount=0 → 停在 retry 入口）。
    const mixed = policy.decide([mixedRound('m1'), mixedRound('m2'), mixedRound('m3'), mixedRound('m4')]);
    expect(mixed.kind).toBe('retry');
    // 环检测器不洗：同一调用跨轮硬试仍是死路，3 连 identical 照发 skip。
    const loop = policy.decide([mixedRound('same dead end'), mixedRound('same dead end'), mixedRound('same dead end')]);
    expect(loop.kind).toBe('degrade');
    if (loop.kind === 'degrade') {
      expect(loop.reason).toContain('SKIP it now');
    }
  });

  it('does NOT treat different errors from the same tool as repeats', () => {
    const policy = new DefaultFailurePolicy();
    // Same tool, different messages → distinct failures, generic count ladder.
    const action = policy.decide([
      toolError('web_fetch', 'Unsupported content type: application/json'),
      toolError('web_fetch', 'HTTP 429'),
      toolError('web_fetch', 'HTTP 503'),
    ]);
    // 3 distinct failures → reflect (count <= 4) but NOT the identical-repeat stop.
    expect(action.kind).toBe('reflect');
    if (action.kind === 'reflect') {
      expect(action.hint).not.toContain('Do NOT make this exact call again');
    }
  });

  it('does NOT treat the same error from different tools as a repeat', () => {
    const policy = new DefaultFailurePolicy();
    const action = policy.decide([
      toolError('web_fetch', 'timeout after 30s'),
      toolError('execute_command', 'timeout after 30s'),
    ]);
    // Different tools → no identical repeat → count=2 → retry.
    expect(action.kind).toBe('retry');
  });

  it('escalates same-CLASS failures even when the messages differ (v0.13)', () => {
    const policy = new DefaultFailurePolicy();
    // Three different URLs, three different network-flavored errors against
    // web_fetch — the identical-repeat detector must NOT be the only tripwire.
    const action3 = policy.decide([
      toolError('web_fetch', 'error sending request for url (https://a.example/x)'),
      toolError('web_fetch', 'connection reset by peer (https://b.example/y)'),
      toolError('web_fetch', 'dns resolution failed for cdn.example'),
    ]);
    expect(action3.kind).toBe('reflect');
    if (action3.kind === 'reflect') {
      expect(action3.hint).toContain('same class (network)');
      // v0.13 的阶梯文案：换等价来源/镜像 → 本地替代 → 跳过。旧断言锁的是
      // 更早的短句「换镜像或离线替代」，文案升级后测试一直红在 CI 上
      // （v4.11.0 发布时同样红），这里锁当前语义而不是旧措辞。
      expect(action3.hint).toContain('换等价来源或镜像');
      expect(action3.hint).toContain('离线副本');
    }
    // A 4th network-class failure → degrade with the skip-and-continue
    // directive instead of grinding to the generic ceiling.
    const action4 = policy.decide([
      toolError('web_fetch', 'error sending request for url (https://a.example/x)'),
      toolError('web_fetch', 'connection reset by peer (https://b.example/y)'),
      toolError('web_fetch', 'dns resolution failed for cdn.example'),
      toolError('web_fetch', 'fetch failed: network unreachable'),
    ]);
    expect(action4.kind).toBe('degrade');
    if (action4.kind === 'degrade') {
      expect(action4.reason).toContain('same class (network)');
      expect(action4.reason).toContain('CONTINUE the task');
    }
  });

  it('does not treat a single non-network error as part of a network-class loop', () => {
    const policy = new DefaultFailurePolicy();
    const action = policy.decide([
      toolError('web_fetch', 'error sending request for url (https://a.example/x)'),
      toolError('web_fetch', 'connection reset by peer (https://b.example/y)'),
      toolError('web_fetch', 'HTTP 404 — not found'),
    ]);
    // 2 network + 1 not-found: below every class threshold → generic ladder.
    expect(action.kind).toBe('reflect');
    if (action.kind === 'reflect') {
      expect(action.hint).not.toContain('same class (network)');
    }
  });

  it('applies repeat detection to llm_error failures too', () => {
    const policy = new DefaultFailurePolicy();
    const action = policy.decide([
      llmError('model overloaded'),
      llmError('model overloaded'),
      llmError('model overloaded'),
    ]);
    expect(action.kind).toBe('degrade');
  });

  describe('DefaultFailurePolicy web_search recovery guidance (v0.12)', () => {
    it('adds rephrase guidance to the retry hint on a first web_search failure', () => {
      const policy = new DefaultFailurePolicy();
      const action = policy.decide([toolError('web_search', 'Web search failed on all backends (DuckDuckGo: request timeout)')]);
      expect(action.kind).toBe('retry');
      if (action.kind === 'retry') {
        expect(action.hint).toContain('Do NOT repeat the same or a near-identical query');
        expect(action.hint).toContain('rephrase it');
        expect(action.hint).toContain('web_fetch');
      }
    });

    it('adds rephrase guidance on distinct repeated web_search failures (retry + reflect)', () => {
      const policy = new DefaultFailurePolicy();
      const retry = policy.decide([toolError('web_search', 'no results'), toolError('web_search', 'HTTP 429')]);
      expect(retry.kind).toBe('retry');
      if (retry.kind === 'retry') expect(retry.hint).toContain('rephrase it');

      const reflect = policy.decide([
        toolError('web_search', 'a'),
        toolError('web_search', 'b'),
        toolError('web_search', 'c'),
      ]);
      expect(reflect.kind).toBe('reflect');
      if (reflect.kind === 'reflect') {
        expect(reflect.hint).toContain('Do NOT repeat the same or a near-identical query');
      }
    });

    it('adds rephrase guidance to the identical-repeat reflect hint for web_search', () => {
      const policy = new DefaultFailurePolicy();
      const action = policy.decide([
        toolError('web_search', 'no results for the same query'),
        toolError('web_search', 'no results for the same query'),
      ]);
      expect(action.kind).toBe('reflect');
      if (action.kind === 'reflect') {
        expect(action.hint).toContain('Do NOT make this exact call again');
        expect(action.hint).toContain('Do NOT repeat the same or a near-identical query');
        expect(action.hint).toContain('rephrase it');
      }
    });

    it('adds rephrase guidance to the identical-repeat degrade reason for web_search', () => {
      const policy = new DefaultFailurePolicy();
      const action = policy.decide([
        toolError('web_search', 'no results for the exact same query'),
        toolError('web_search', 'no results for the exact same query'),
        toolError('web_search', 'no results for the exact same query'),
      ]);
      expect(action.kind).toBe('degrade');
      if (action.kind === 'degrade') {
        expect(action.reason).toContain('Do NOT repeat the same or a near-identical query');
        expect(action.reason).toContain('SKIP it now');
      }
    });

    it('does NOT add rephrase guidance for non-web_search tools', () => {
      const policy = new DefaultFailurePolicy();
      const action = policy.decide([toolError('execute_command', 'exit code 2'), toolError('execute_command', 'exit code 2')]);
      expect(action.kind).toBe('reflect');
      if (action.kind === 'reflect') {
        expect(action.hint).not.toContain('near-identical query');
      }
    });
  });

  describe('DefaultFailurePolicy logical-trap escape (v0.2)', () => {
    it('keeps the first failure a plain retry WITHOUT the trap hint', () => {
      const policy = new DefaultFailurePolicy();
      const action = policy.decide([toolError('read_file', 'file not found')]);
      expect(action.kind).toBe('retry');
      if (action.kind === 'retry') {
        expect(action.hint).not.toContain('logical trap');
      }
    });

    it('adds the trap-escape hint on the 2nd failure (after the first failed round)', () => {
      const policy = new DefaultFailurePolicy();
      const action = policy.decide([
        toolError('web_fetch', 'unsupported content type'),
        toolError('web_fetch', 'HTTP 503'),
      ]);
      expect(action.kind).toBe('retry');
      if (action.kind === 'retry') {
        expect(action.hint).toContain('logical trap');
        expect(action.hint).toContain('ORIGINAL user request');
      }
    });

    it('includes the trap-escape hint on reflect (3-4 failures)', () => {
      const policy = new DefaultFailurePolicy();
      const action = policy.decide([
        toolError('read_file', 'a'),
        toolError('web_fetch', 'b'),
        toolError('execute_command', 'c'),
      ]);
      expect(action.kind).toBe('reflect');
      if (action.kind === 'reflect') {
        expect(action.hint).toContain('logical trap');
        expect(action.hint).toContain('fundamentally different approach');
      }
    });

    it('includes the trap-escape hint on identical-repeat reflect', () => {
      const policy = new DefaultFailurePolicy();
      const action = policy.decide([
        toolError('web_fetch', 'same dead end'),
        toolError('web_fetch', 'same dead end'),
      ]);
      expect(action.kind).toBe('reflect');
      if (action.kind === 'reflect') {
        expect(action.hint).toContain('Do NOT make this exact call again');
        expect(action.hint).toContain('logical trap');
      }
    });
  });
});

describe('DefaultFailurePolicy cross-session acceleration (E1.2)', () => {
  const historyOf = (count: number, lesson = '') => ({
    lookup: (toolName: string | undefined, errorClass: string) => {
      if (toolName === 'web_fetch' && errorClass === 'network') return { count, lesson };
      return { count: 0, lesson: '' };
    },
  });

  it('reflects with the recorded lesson on the FIRST failure of a known trap', () => {
    const policy = new DefaultFailurePolicy(historyOf(2, 'switch to the mirror registry'));
    const action = policy.decide([toolError('web_fetch', 'Error sending request: connection refused')]);
    expect(action.kind).toBe('reflect');
    if (action.kind === 'reflect') {
      expect(action.hint).toContain('Past session(s) already recorded 2 failure(s)');
      expect(action.hint).toContain('switch to the mirror registry');
      expect(action.hint).toContain('"network"');
    }
  });

  it('moves the second repeat of a known trap straight to degrade', () => {
    const policy = new DefaultFailurePolicy(historyOf(1));
    const action = policy.decide([
      toolError('web_fetch', 'Error sending request: connection refused'),
      toolError('web_fetch', 'Error sending request: connection refused'),
    ]);
    expect(action.kind).toBe('degrade');
    if (action.kind === 'degrade') {
      expect(action.reason).toContain('This is a repeat — SKIP the failing call now');
      expect(action.reason).toContain('CONTINUE the task');
    }
  });

  it('keeps the stock session-local ladder for a NEW trap even with history present', () => {
    const policy = new DefaultFailurePolicy(historyOf(3, 'irrelevant lesson'));
    // read_file + not-found was never recorded by this history stub.
    const action = policy.decide([toolError('read_file', 'No such file or directory: src/app.ts')]);
    expect(action.kind).toBe('retry');
  });

  it('never accelerates a generic-class failure, even when the tool was seen before', () => {
    const policy = new DefaultFailurePolicy({
      lookup: () => ({ count: 5, lesson: 'anything' }),
    });
    // 'same dead end' classifies as generic — no transferable signal.
    const action = policy.decide([toolError('web_fetch', 'same dead end')]);
    expect(action.kind).toBe('retry');
  });

  it('behaves as the stock ladder when no history is injected', () => {
    const policy = new DefaultFailurePolicy(undefined);
    const action = policy.decide([toolError('web_fetch', 'Error sending request: connection refused')]);
    expect(action.kind).toBe('retry');
  });
});

describe('failureHistoryFromMemories (E1.2 snapshot builder)', () => {
  it('aggregates error_pattern records by tool and class, and skips other types', () => {
    const history = failureHistoryFromMemories([
      { type: 'error_pattern', content: 'Stopped by failure policy: Error sending request: connection refused (tool: web_fetch). reason' },
      { type: 'error_pattern', content: 'Stopped by failure policy: connection reset by peer (tool: web_fetch). reason' },
      { type: 'successful_pattern', content: 'Error sending request: connection refused (tool: web_fetch)' },
    ]);
    const entry = history.lookup('web_fetch', 'network');
    expect(entry.count).toBe(2);
    expect(entry.lesson).toContain('connection refused');
    expect(history.lookup('other_tool', 'network').count).toBe(0);
    expect(history.lookup('web_fetch', 'timeout').count).toBe(0);
  });

  it('skips unclassifiable (generic) records — no transferable signal', () => {
    const history = failureHistoryFromMemories([
      { type: 'error_pattern', content: 'Stopped by failure policy: same dead end (tool: web_fetch). reason' },
    ]);
    expect(history.lookup('web_fetch', 'generic').count).toBe(0);
  });

  it('returns an empty history for an empty memory list', () => {
    const history = failureHistoryFromMemories([]);
    expect(history.lookup('web_fetch', 'network')).toEqual({ count: 0, lesson: '' });
  });
});

describe('DefaultFailurePolicy context-window overflow (structural stop)', () => {
  const provider400 = '400 bad request {"error":{"message":"This model\'s maximum context length is 65536 tokens. However, your messages resulted in 81234 tokens.","type":"invalid_request_error"}}';

  it('classifies provider context-length 400s as the context class', async () => {
    const { classifyFailure } = await import('../../shared/netGuard');
    expect(classifyFailure(provider400)).toBe('context');
    expect(classifyFailure('400 bad request {"error":{"code":"context_length_exceeded"}}')).toBe('context');
    // Anthropic route words the same 400 differently.
    expect(classifyFailure('400 bad request: prompt is too long: 81234 tokens > 65536 maximum')).toBe('context');
    // A generic 400 must NOT be swept into it.
    expect(classifyFailure('400 bad request {"error":{"message":"invalid api format"}}')).not.toBe('context');
  });

  it('stops on the second context rejection instead of grinding the retry ladder', () => {
    const policy = new DefaultFailurePolicy();
    // First rejection: one retry is fair (provider blips happen).
    expect(policy.decide([llmError(provider400)]).kind).not.toBe('stop');
    // Second one: structural — every injected retry directive makes the next
    // request strictly larger. The field wedge: 8 ladder rounds of guidance
    // inflation, then "已中断：连续多次尝试失败" with the session wedged.
    const action = policy.decide([llmError(provider400, 2), llmError(provider400, 3)]);
    expect(action.kind).toBe('stop');
    if (action.kind === 'stop') {
      expect(action.reason).toContain('Context window exhausted');
      expect(action.reason).toContain('maximum context length');
    }
  });

  it('does NOT stop on tool-level context errors (subagent blew its own window is bypassable)', () => {
    // 2026-11-01 审查判例：context stop 只数 llm_error。工具（子代理/委派）
    // 打爆它自己的窗口是任务可绕的——拆小输入重试即可；「1 条任意旧失败 +
    // 1 条工具 context」的凑数不该 stop 掉整个回合。
    const policy = new DefaultFailurePolicy();
    const toolCtx = toolError('subagent', 'maximum context length is 8192 tokens, however messages resulted in 12000 tokens');
    // One stale unrelated failure + one tool context failure: previously this
    // combination reached the stop via the old count-based check.
    const mixed = policy.decide([toolError('web_fetch', 'HTTP 503'), toolCtx]);
    expect(mixed.kind).not.toBe('stop');
    // Even two tool-level context failures stay on the class ladder.
    expect(policy.decide([toolCtx, toolError('subagent', 'context length exceeded')]).kind).not.toBe('stop');
  });

  it('5 连败 verify_failure 确定性止损：带归因尾句、不带 QUARANTINE 措辞（HY4 空轮判例）', () => {
    // verify 账本记录没有 toolName/callArgs（验证器评的是产出），引擎的隔离
    // 登记只认工具错误——策略照发「已隔离、引擎将拒绝」就是向模型撒谎。
    // 但同错验证 5 连败已证明降级换法无效（每轮空转、同一句验证反馈），
    // 继续 degrade 只会白烧到 8 连败再落通用文案。改为 stop，理由带
    // sanitizeInterruptedReason 可锚定的归因尾句（与 identical 止损同形）。
    const policy = new DefaultFailurePolicy();
    const verifyError = (message: string, turnNumber = 1): FailureRecord => ({ type: 'verify_failure', message, turnNumber });
    const action = policy.decide([
      verifyError('expected 3 rows, got 0'),
      verifyError('expected 3 rows, got 0', 2),
      verifyError('expected 3 rows, got 0', 3),
      verifyError('expected 3 rows, got 0', 4),
      verifyError('expected 3 rows, got 0', 5),
    ]);
    expect(action.kind).toBe('stop');
    if (action.kind === 'stop') {
      expect(action.reason).not.toContain('QUARANTINED');
      expect(action.reason).toContain('consecutive failures of the same verification');
      expect(action.reason).toContain('expected 3 rows, got 0');
    }
    expect('quarantineLastCall' in action).toBe(false);
  });

  it('gateway 拦截 2 连即定性止损，不再磨阶梯（2026-11-02 内网 NetentSec SWG 判例）', () => {
    // 403 带网关自产页 = 请求被中间网络设备的策略拦下：重试改变不了网关
    // 策略，磨 8 轮阶梯纯烧预算。2 连即 stop，归因直说「网关拦的、源站
    // 没够着」，出路给全（拆小/减附件/换网/找管理员）。
    const policy = new DefaultFailurePolicy();
    const gw = (turnNumber: number): FailureRecord => ({
      type: 'llm_error',
      message: '403 Forbidden: <html><body>NetentSec SWG: request blocked by policy</body></html>',
      turnNumber,
    });
    // 首次失败仍给一次重试机会（偶发 403 可能是瞬时波动）。
    expect(policy.decide([gw(1)]).kind).not.toBe('stop');
    const action = policy.decide([gw(1), gw(2)]);
    expect(action.kind).toBe('stop');
    if (action.kind === 'stop') {
      expect(action.reason).toContain('blocked by a network gateway');
      expect(action.reason).toContain('not a provider outage');
      expect(action.reason).toContain('NetentSec');
    }
  });
});
