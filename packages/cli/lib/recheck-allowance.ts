/**
 * The allowance a caller sets on coverage re-checks (Claim.coverageRecheck).
 *
 * A re-check is never billed, so a caller that meters a key bounds how many it
 * gives away: before the verify stage checks a re-check, it asks the allowance
 * in scope. A refused re-check is not checked (no provider call) and its result
 * says why (`recheckNotChecked`). With no allowance in scope (the CLI, an
 * unmetered key) every re-check is checked, as before.
 *
 * CONCURRENCY: AsyncLocalStorage-scoped like lib/usage-sink.ts, so concurrent
 * scans for different keys never read each other's allowance.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { Claim } from '../types.js';

/** Why a re-check was not checked. */
export type RecheckRefusal =
  /** The key's free re-checks for the month are used up. */
  | 'recheck_limit_reached'
  /** The re-check could not be recorded against the key, so it was not run. */
  | 'recheck_not_recorded';

export const RECHECK_REFUSALS: readonly RecheckRefusal[] = ['recheck_limit_reached', 'recheck_not_recorded'];

export interface RecheckAllowance {
  /**
   * Called once per re-check, synchronously, right before its provider call.
   * `true` lets it run (and counts it); a refusal code means it is not checked.
   */
  take(claim: Claim): true | RecheckRefusal;
}

const storage = new AsyncLocalStorage<RecheckAllowance | undefined>();

/** Run `fn` with `allowance` in scope (undefined: no bound, every re-check runs). */
export function withRecheckAllowance<T>(allowance: RecheckAllowance | undefined, fn: () => Promise<T>): Promise<T> {
  return storage.run(allowance, fn);
}

/** Ask the allowance in scope whether `claim`, a re-check, may be checked. True with none in scope. */
export function takeRecheck(claim: Claim): true | RecheckRefusal {
  const allowance = storage.getStore();
  return allowance ? allowance.take(claim) : true;
}

const REFUSAL_TEXT: Record<RecheckRefusal, string> = {
  recheck_limit_reached: 'Not checked: this sentence would be checked again as written, free of charge, but the free re-checks for this key are used up for the month.',
  recheck_not_recorded: 'Not checked: this free re-check could not be recorded, so it was not run.',
};

/** The customer-safe explanation for a refused re-check. */
export function recheckRefusalText(reason: RecheckRefusal): string {
  return REFUSAL_TEXT[reason];
}
