import { billingSummary, claimOrderOf, isBillableVerdict, type BillingSummary } from '@nxtg/faultline/lib/verdict-guard.js';

/**
 * `result` with `billing` added: how many of its claims were billed, how many
 * were not, and why each was not (billingSummary). Computed from the
 * verifications the caller is given, after every read guard, so a cached or
 * stored result carries it too. Unbilled claims are listed in the result's
 * claim order. It reports billing and changes none of it:
 * the claim meter and the scan quota decide on their own, with the same rule.
 */
export function withBilling<T extends object>(result: T, alreadyBilled?: ReadonlySet<string>): T & { billing: BillingSummary } {
  return { ...result, billing: billingFor(result, alreadyBilled) };
}

/**
 * billingSummary for what this response bills. A claim in `alreadyBilled` (billed
 * earlier under the same scan id: a repeat inside the replay window,
 * docs/billing-event.md rule 3) is billed nothing now, and is listed as unbilled
 * with the reason `already_billed`, in the result's claim order.
 */
export function billingFor(result: object, alreadyBilled?: ReadonlySet<string>): BillingSummary {
  const verifications = (result as { verifications?: unknown }).verifications;
  const order = claimOrderOf(result);
  const summary = billingSummary(verifications, order);
  if (!alreadyBilled || alreadyBilled.size === 0 || !verifications || typeof verifications !== 'object' || Array.isArray(verifications)) return summary;
  const repeated = Object.entries(verifications as Record<string, unknown>)
    .filter(([claimId, v]) => alreadyBilled.has(claimId) && isBillableVerdict(v))
    .map(([claimId]) => claimId);
  if (repeated.length === 0) return summary;
  const rank = new Map(order.map((id, i) => [id, i] as const));
  const at = (id: string): number => rank.get(id) ?? order.length;
  const unbilled = [...summary.unbilled, ...repeated.map((claimId) => ({ claimId, reason: 'already_billed' }))]
    .sort((a, b) => at(a.claimId) - at(b.claimId));
  return { billedClaims: summary.billedClaims - repeated.length, unbilledClaims: unbilled.length, unbilled };
}
