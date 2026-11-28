import { CanonicalState, type QueueState, isTerminalState } from './states.ts';

/**
 * Deterministic transition rules mapping each state to its permitted target states.
 */
const ALLOWED_TRANSITIONS: Record<QueueState, ReadonlySet<QueueState>> = {
  [CanonicalState.QUEUED]: new Set([
    CanonicalState.PREPARING,
    CanonicalState.ABORTED, // e.g. /cancel while queued
  ]),

  [CanonicalState.PREPARING]: new Set([
    CanonicalState.RUNNING,
    CanonicalState.FAILED_RETRYABLE,
    CanonicalState.ABORTED,
  ]),

  [CanonicalState.RUNNING]: new Set([
    CanonicalState.PAUSED_WAITING_VERIFICATION,
    CanonicalState.AWAITING_INPUT,
    CanonicalState.FAILED_RETRYABLE,
    CanonicalState.ABORTED,
  ]),

  [CanonicalState.PAUSED_WAITING_VERIFICATION]: new Set([
    CanonicalState.COMPLETING, // authorized submit confirmed
    CanonicalState.RUNNING, // admin issued /resolve to update fields
    CanonicalState.REJECTED, // admin issued /rejected
    CanonicalState.SUBMISSION_UNCERTAIN, // crash or network drop during submit attempt
    CanonicalState.ABORTED, // timeout after 24h
  ]),

  [CanonicalState.AWAITING_INPUT]: new Set([
    CanonicalState.RUNNING, // input provided
    CanonicalState.ABORTED, // admin cancelled or timed out
  ]),

  [CanonicalState.COMPLETING]: new Set([
    CanonicalState.DONE, // archive created and verified
    CanonicalState.ABORTED, // archive integrity failure
  ]),

  [CanonicalState.SUBMISSION_UNCERTAIN]: new Set([
    CanonicalState.COMPLETING, // admin verified external submission succeeded
    CanonicalState.ABORTED, // admin verified external submission failed
  ]),

  [CanonicalState.FAILED_RETRYABLE]: new Set([
    CanonicalState.QUEUED, // re-enqueued after backoff
    CanonicalState.ABORTED, // retries exhausted
  ]),

  // Terminal states allow no further transitions
  [CanonicalState.DONE]: new Set(),
  [CanonicalState.REJECTED]: new Set(),
  [CanonicalState.ABORTED]: new Set(),
};

/**
 * Validates whether a state transition is legal according to the canonical matrix.
 */
export function isValidTransition(from: QueueState, to: QueueState): boolean {
  if (from === to) return false;
  const allowed = ALLOWED_TRANSITIONS[from];
  return allowed ? allowed.has(to) : false;
}

/**
 * Enforces transition validation, throwing an informative error if invalid.
 */
export function assertValidTransition(from: QueueState, to: QueueState, jobUuid?: string): void {
  if (!isValidTransition(from, to)) {
    throw new Error(
      `Invalid state transition for job ${jobUuid || 'unknown'}: cannot transition from '${from}' to '${to}'`
    );
  }
}
