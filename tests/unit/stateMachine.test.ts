import test from 'node:test';
import assert from 'node:assert/strict';
import { CanonicalState, isTerminalState, isQueueLockingState } from '../../src/domain/states.ts';
import { isValidTransition, assertValidTransition } from '../../src/domain/transitions.ts';

test('Canonical State Machine: State Classifications', () => {
  // Terminal states must release queue mutex
  assert.equal(isTerminalState(CanonicalState.DONE), true);
  assert.equal(isTerminalState(CanonicalState.REJECTED), true);
  assert.equal(isTerminalState(CanonicalState.ABORTED), true);
  assert.equal(isTerminalState(CanonicalState.RUNNING), false);
  assert.equal(isTerminalState(CanonicalState.PAUSED_WAITING_VERIFICATION), false);

  // Queue-locking states must enforce single-worker lock
  assert.equal(isQueueLockingState(CanonicalState.PREPARING), true);
  assert.equal(isQueueLockingState(CanonicalState.RUNNING), true);
  assert.equal(isQueueLockingState(CanonicalState.PAUSED_WAITING_VERIFICATION), true);
  assert.equal(isQueueLockingState(CanonicalState.AWAITING_INPUT), true);
  assert.equal(isQueueLockingState(CanonicalState.COMPLETING), true);
  assert.equal(isQueueLockingState(CanonicalState.SUBMISSION_UNCERTAIN), true);
  assert.equal(isQueueLockingState(CanonicalState.QUEUED), false);
  assert.equal(isQueueLockingState(CanonicalState.DONE), false);
});

test('State Machine Transitions: Permitted Transitions', () => {
  assert.equal(isValidTransition(CanonicalState.QUEUED, CanonicalState.PREPARING), true);
  assert.equal(isValidTransition(CanonicalState.PREPARING, CanonicalState.RUNNING), true);
  assert.equal(isValidTransition(CanonicalState.RUNNING, CanonicalState.PAUSED_WAITING_VERIFICATION), true);
  assert.equal(isValidTransition(CanonicalState.RUNNING, CanonicalState.AWAITING_INPUT), true);
  assert.equal(isValidTransition(CanonicalState.AWAITING_INPUT, CanonicalState.RUNNING), true);
  assert.equal(isValidTransition(CanonicalState.PAUSED_WAITING_VERIFICATION, CanonicalState.COMPLETING), true);
  assert.equal(isValidTransition(CanonicalState.PAUSED_WAITING_VERIFICATION, CanonicalState.REJECTED), true);
  assert.equal(isValidTransition(CanonicalState.PAUSED_WAITING_VERIFICATION, CanonicalState.RUNNING), true);
  assert.equal(isValidTransition(CanonicalState.PAUSED_WAITING_VERIFICATION, CanonicalState.SUBMISSION_UNCERTAIN), true);
  assert.equal(isValidTransition(CanonicalState.SUBMISSION_UNCERTAIN, CanonicalState.COMPLETING), true);
  assert.equal(isValidTransition(CanonicalState.SUBMISSION_UNCERTAIN, CanonicalState.ABORTED), true);
  assert.equal(isValidTransition(CanonicalState.COMPLETING, CanonicalState.DONE), true);
});

test('State Machine Transitions: Prohibited / Invalid Transitions', () => {
  // Same state transition is invalid
  assert.equal(isValidTransition(CanonicalState.RUNNING, CanonicalState.RUNNING), false);

  // Direct QUEUED to DONE bypasses preparation and verification
  assert.equal(isValidTransition(CanonicalState.QUEUED, CanonicalState.DONE), false);

  // Direct RUNNING to DONE bypasses human verification gate
  assert.equal(isValidTransition(CanonicalState.RUNNING, CanonicalState.DONE), false);

  // Terminal states cannot transition to anything
  assert.equal(isValidTransition(CanonicalState.DONE, CanonicalState.RUNNING), false);
  assert.equal(isValidTransition(CanonicalState.REJECTED, CanonicalState.QUEUED), false);
  assert.equal(isValidTransition(CanonicalState.ABORTED, CanonicalState.RUNNING), false);

  // assertValidTransition throws
  assert.throws(
    () => assertValidTransition(CanonicalState.RUNNING, CanonicalState.DONE, 'test-uuid'),
    /cannot transition from 'RUNNING' to 'DONE'/
  );
});
