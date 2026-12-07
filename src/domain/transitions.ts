import { CanonicalState, type QueueState } from './states.ts';

/**
 * Deterministic transition rules mapping each state to its permitted target states.
 */
export const ALLOWED_TRANSITIONS: Record<QueueState, ReadonlySet<QueueState>> = {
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
    CanonicalState.REJECTED,
  ]),

  [CanonicalState.PAUSED_WAITING_VERIFICATION]: new Set([
    CanonicalState.SUBMITTING, // authorized one-time checkpoint approval (/done)
    CanonicalState.RUNNING, // admin issued /resolve to update fields
    CanonicalState.REJECTED, // admin issued /rejected
    CanonicalState.ABORTED, // admin /cancel, /force_unlock, or 24h timeout
  ]),

  [CanonicalState.AWAITING_INPUT]: new Set([
    CanonicalState.RUNNING, // input provided
    CanonicalState.REJECTED, // admin rejected while waiting for input
    CanonicalState.ABORTED, // admin cancelled or timed out
  ]),

  [CanonicalState.SUBMITTING]: new Set([
    CanonicalState.COMPLETING, // genuine submission confirmation received
    CanonicalState.AWAITING_INPUT, // post-click OTP / security-code / human input challenge (e.g. Greenhouse email OTP)
    CanonicalState.SUBMISSION_UNCERTAIN, // crash, timeout, or ambiguous submit outcome
    CanonicalState.ABORTED, // explicit pre-submit fail-closed abort (never silent on uncertain)
  ]),

  [CanonicalState.COMPLETING]: new Set([
    CanonicalState.DONE, // archive created and verified
    CanonicalState.SUBMISSION_UNCERTAIN, // post-submit ambiguity during completion
    CanonicalState.ABORTED, // archive integrity failure / force unlock
  ]),

  [CanonicalState.SUBMISSION_UNCERTAIN]: new Set([
    CanonicalState.COMPLETING, // admin confirmed external submission succeeded (/confirm_submitted)
    CanonicalState.FAILED_RETRYABLE, // admin confirmed non-submission (/confirm_not_submitted retry or /resolve)
    CanonicalState.ABORTED, // admin confirmed external submission failed (--abort / retries exhausted) or force_unlock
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
