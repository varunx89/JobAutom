import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CanonicalState,
  type QueueState,
  TERMINAL_STATES,
  QUEUE_LOCKING_STATES,
  isTerminalState,
  isQueueLockingState,
} from '../../src/domain/states.ts';
import {
  ALLOWED_TRANSITIONS,
  isValidTransition,
  assertValidTransition,
} from '../../src/domain/transitions.ts';

const ALL_12_STATES: QueueState[] = [
  CanonicalState.QUEUED,
  CanonicalState.PREPARING,
  CanonicalState.RUNNING,
  CanonicalState.PAUSED_WAITING_VERIFICATION,
  CanonicalState.AWAITING_INPUT,
  CanonicalState.SUBMITTING,
  CanonicalState.COMPLETING,
  CanonicalState.DONE,
  CanonicalState.REJECTED,
  CanonicalState.FAILED_RETRYABLE,
  CanonicalState.ABORTED,
  CanonicalState.SUBMISSION_UNCERTAIN,
];

test('Canonical State Machine: 12 States, 7 Locking States, 3 Terminal States', () => {
  assert.equal(Object.keys(CanonicalState).length, 12);
  assert.equal(TERMINAL_STATES.size, 3);
  assert.equal(QUEUE_LOCKING_STATES.size, 7);

  // Terminal states
  assert.equal(isTerminalState(CanonicalState.DONE), true);
  assert.equal(isTerminalState(CanonicalState.REJECTED), true);
  assert.equal(isTerminalState(CanonicalState.ABORTED), true);
  for (const s of ALL_12_STATES) {
    if (s !== CanonicalState.DONE && s !== CanonicalState.REJECTED && s !== CanonicalState.ABORTED) {
      assert.equal(isTerminalState(s), false, `${s} must not be terminal`);
    }
  }

  // Queue-locking states (7 states)
  const expectedLocking = new Set<QueueState>([
    CanonicalState.PREPARING,
    CanonicalState.RUNNING,
    CanonicalState.PAUSED_WAITING_VERIFICATION,
    CanonicalState.AWAITING_INPUT,
    CanonicalState.SUBMITTING,
    CanonicalState.COMPLETING,
    CanonicalState.SUBMISSION_UNCERTAIN,
  ]);

  for (const s of ALL_12_STATES) {
    assert.equal(
      isQueueLockingState(s),
      expectedLocking.has(s),
      `Locking classification mismatch for ${s}`
    );
  }
});

test('State Machine Transitions: Exhaustive 12x12 Transition Matrix', () => {
  const expectedMatrix: Record<QueueState, ReadonlySet<QueueState>> = {
    QUEUED: new Set(['PREPARING', 'ABORTED']),
    PREPARING: new Set(['RUNNING', 'FAILED_RETRYABLE', 'ABORTED']),
    RUNNING: new Set(['PAUSED_WAITING_VERIFICATION', 'AWAITING_INPUT', 'FAILED_RETRYABLE', 'ABORTED', 'REJECTED']),
    PAUSED_WAITING_VERIFICATION: new Set(['SUBMITTING', 'RUNNING', 'REJECTED', 'ABORTED']),
    AWAITING_INPUT: new Set(['RUNNING', 'REJECTED', 'ABORTED']),
    SUBMITTING: new Set(['COMPLETING', 'AWAITING_INPUT', 'SUBMISSION_UNCERTAIN', 'ABORTED']),
    COMPLETING: new Set(['DONE', 'SUBMISSION_UNCERTAIN', 'ABORTED']),
    SUBMISSION_UNCERTAIN: new Set(['COMPLETING', 'FAILED_RETRYABLE', 'ABORTED']),
    FAILED_RETRYABLE: new Set(['QUEUED', 'ABORTED']),
    DONE: new Set(),
    REJECTED: new Set(),
    ABORTED: new Set(),
  };

  for (const from of ALL_12_STATES) {
    assert.deepEqual(ALLOWED_TRANSITIONS[from], expectedMatrix[from], `ALLOWED_TRANSITIONS mismatch for ${from}`);
    for (const to of ALL_12_STATES) {
      const expected = from !== to && expectedMatrix[from].has(to);
      assert.equal(
        isValidTransition(from, to),
        expected,
        `Transition ${from} -> ${to} expected ${expected}`
      );
    }
  }
});

test('State Machine Transitions: Disallowed Shortcuts & Terminal Immutability', () => {
  // Forbidden shortcuts from CONF-01 / CONF-02 / R4
  assert.equal(isValidTransition(CanonicalState.RUNNING, CanonicalState.COMPLETING), false);
  assert.equal(isValidTransition(CanonicalState.RUNNING, CanonicalState.DONE), false);
  assert.equal(isValidTransition(CanonicalState.PAUSED_WAITING_VERIFICATION, CanonicalState.COMPLETING), false);
  assert.equal(isValidTransition(CanonicalState.PAUSED_WAITING_VERIFICATION, CanonicalState.FAILED_RETRYABLE), false);
  assert.equal(isValidTransition(CanonicalState.PAUSED_WAITING_VERIFICATION, CanonicalState.SUBMISSION_UNCERTAIN), false);
  assert.equal(isValidTransition(CanonicalState.SUBMISSION_UNCERTAIN, CanonicalState.REJECTED), false);
  assert.equal(isValidTransition(CanonicalState.QUEUED, CanonicalState.DONE), false);
  assert.equal(isValidTransition(CanonicalState.SUBMITTING, CanonicalState.DONE), false);

  // Terminal states cannot transition
  for (const terminal of TERMINAL_STATES) {
    for (const target of ALL_12_STATES) {
      assert.equal(isValidTransition(terminal, target), false);
    }
  }

  assert.throws(
    () => assertValidTransition(CanonicalState.PAUSED_WAITING_VERIFICATION, CanonicalState.COMPLETING, 'test-uuid'),
    /cannot transition from 'PAUSED_WAITING_VERIFICATION' to 'COMPLETING'/
  );
});
