// src/shared/__tests__/failureStatus.test.ts
// B3.6 — the failure-ladder fact must mirror the policy's own counts and the
// thresholds that actually fire, and it must be delivered once per streak.

import { describe, it, expect } from 'bun:test';
import {
  FAILURE_LADDER,
  failureLadderStatus,
  recordFailureStatus,
  resetFailureStatus,
  resetFailureStatusForTests,
  takeFailureStatusFacts,
} from '../failureStatus';
import type { FailureRecord } from '../types';

const toolError = (toolName: string, message: string, roundHadSuccess = false): FailureRecord => ({
  type: 'tool_error',
  message,
  turnNumber: 1,
  toolName,
  ...(roundHadSuccess ? { roundHadSuccess: true as const } : {}),
});

describe('failureLadderStatus (B3.6)', () => {
  it('counts same-type, identical and class repeats with the policy predicates', () => {
    const failures = [
      toolError('web_fetch', 'connection reset'),
      toolError('web_fetch', 'connection timed out'),
      toolError('web_fetch', 'connection reset'),
    ];
    const status = failureLadderStatus(failures, { kind: 'reflect', hint: 'x' });
    expect(status).not.toBeNull();
    expect(status!.sameTypeCount).toBe(3);
    expect(status!.identicalRepeats).toBe(2);
    expect(status!.failureClass).not.toBe('generic');
    expect(status!.classRepeats).toBe(3);
    expect(status!.actionKind).toBe('reflect');
  });

  it('excludes partial-success rounds from same-type count but not from repeats', () => {
    const failures = [
      toolError('edit_file', 'String not found in file', true),
      toolError('edit_file', 'String not found in file', true),
    ];
    const status = failureLadderStatus(failures, { kind: 'reflect', hint: 'x' });
    expect(status!.sameTypeCount).toBe(0);
    expect(status!.identicalRepeats).toBe(2);
  });

  it('returns null with no failures', () => {
    expect(failureLadderStatus([], { kind: 'retry', hint: 'x' })).toBeNull();
  });
});

describe('failure status facts delivery (B3.6)', () => {
  it('renders counts, the real thresholds and the dead-end summary', () => {
    resetFailureStatusForTests();
    const failures = [
      toolError('edit_file', 'String not found in file: renderList()'),
      toolError('edit_file', 'String not found in file: renderList()'),
      toolError('edit_file', 'String not found in file: renderList()'),
    ];
    recordFailureStatus('s1', failures, { kind: 'degrade', reason: 'skip it' });

    const facts = takeFailureStatusFacts('s1');
    expect(facts).toContain('FAILURE LADDER');
    expect(facts).toContain('last verdict "degrade"');
    expect(facts).toContain('3 identical repeat(s)');
    expect(facts).toContain('edit_file');
    expect(facts).toContain(`quarantine at ${FAILURE_LADDER.identicalQuarantineAt} repeats`);
    expect(facts).toContain(`stop at ${FAILURE_LADDER.identicalStopAt}`);
    expect(facts).toContain('Dead ends this streak: edit_file ×3');

    // Read-and-clear: the fact belongs to the previous turn, not every turn.
    expect(takeFailureStatusFacts('s1')).toBe('');
  });

  it('keeps sessions apart', () => {
    resetFailureStatusForTests();
    recordFailureStatus('a', [toolError('read_file', 'boom')], { kind: 'retry', hint: 'x' });
    expect(takeFailureStatusFacts('b')).toBe('');
    expect(takeFailureStatusFacts('a')).toContain('read_file');
  });

  it('drops the status after a clean round (reset)', () => {
    resetFailureStatusForTests();
    recordFailureStatus('s2', [toolError('read_file', 'boom')], { kind: 'retry', hint: 'x' });
    resetFailureStatus('s2');
    expect(takeFailureStatusFacts('s2')).toBe('');
  });

  it('does not call a single failure a dead end', () => {
    resetFailureStatusForTests();
    recordFailureStatus('s3', [toolError('read_file', 'ENOENT')], { kind: 'retry', hint: 'x' });
    const facts = takeFailureStatusFacts('s3');
    expect(facts).toContain('FAILURE LADDER');
    expect(facts).not.toContain('Dead ends this streak');
  });
});
