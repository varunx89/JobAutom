/**
 * Canonical Queue and Application States
 */

export const CanonicalState = {
  QUEUED: 'QUEUED',
  PREPARING: 'PREPARING',
  RUNNING: 'RUNNING',
  PAUSED_WAITING_VERIFICATION: 'PAUSED_WAITING_VERIFICATION',
  AWAITING_INPUT: 'AWAITING_INPUT',
  SUBMITTING: 'SUBMITTING',
  COMPLETING: 'COMPLETING',
  DONE: 'DONE',
  REJECTED: 'REJECTED',
  FAILED_RETRYABLE: 'FAILED_RETRYABLE',
  ABORTED: 'ABORTED',
  SUBMISSION_UNCERTAIN: 'SUBMISSION_UNCERTAIN',
} as const;

export type QueueState = typeof CanonicalState[keyof typeof CanonicalState];

/**
 * Terminal states represent the final resolution of an application.
 * Once reached, the queue lock is released and the worker may dequeue the next job.
 */
export const TERMINAL_STATES = new Set<QueueState>([
  CanonicalState.DONE,
  CanonicalState.REJECTED,
  CanonicalState.ABORTED,
]);

/**
 * Queue-locking states hold the exclusive single-worker execution lock.
 * While any job is in one of these states, Concurrency = 1 prohibits dequeuing another item.
 */
export const QUEUE_LOCKING_STATES = new Set<QueueState>([
  CanonicalState.PREPARING,
  CanonicalState.RUNNING,
  CanonicalState.PAUSED_WAITING_VERIFICATION,
  CanonicalState.AWAITING_INPUT,
  CanonicalState.SUBMITTING,
  CanonicalState.COMPLETING,
  CanonicalState.SUBMISSION_UNCERTAIN,
]);

export function isTerminalState(state: QueueState): boolean {
  return TERMINAL_STATES.has(state);
}

export function isQueueLockingState(state: QueueState): boolean {
  return QUEUE_LOCKING_STATES.has(state);
}
