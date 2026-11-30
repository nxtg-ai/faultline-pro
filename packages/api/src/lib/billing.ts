import { billingSummary, claimOrderOf, type BillingSummary } from '@nxtg/faultline/lib/verdict-guard.js';

/**
 * `result` with `billing` added: how many of its claims were billed, how many
 * were not, and why each was not (billingSummary). Computed from the
 * verifications the caller is given, after every read guard, so a cached or
 * stored result carries it too. Unbilled claims are listed in the result's
 * claim order. It reports billing and changes none of it:
 * the claim meter and the scan quota decide on their own, with the same rule.
 */
export function withBilling<T extends object>(result: T): T & { billing: BillingSummary } {
  return { ...result, billing: billingSummary((result as { verifications?: unknown }).verifications, claimOrderOf(result)) };
}

/** The unbilled reason of a claim a reply left out (hosted MCP `max_claims`). */
export const NOT_RETURNED_REASON = 'not_returned';

/**
 * The billing of a reply that returns only some of a scan's claims (the hosted
 * MCP tool with `max_claims`): the returned claims as billingSummary reads
 * them, and every claim left out unbilled with reason `not_returned`, in the
 * scan's claim order. `billedClaims` is the number the claim meter commits for
 * that reply.
 */
export function billingOfReturned(result: unknown, returnedClaimIds: readonly string[]): BillingSummary {
  const verifications = (result as { verifications?: unknown } | null)?.verifications;
  const all: Record<string, unknown> =
    verifications && typeof verifications === 'object' && !Array.isArray(verifications)
      ? (verifications as Record<string, unknown>)
      : {};
  const order = claimOrderOf(result);
  const returned = new Set(returnedClaimIds);
  const returnedVerifications: Record<string, unknown> = {};
  // A returned claim with no verification is not listed, as billingSummary would not list it.
  for (const id of returnedClaimIds) if (Object.hasOwn(all, id)) returnedVerifications[id] = all[id];
  const summary = billingSummary(returnedVerifications, order);
  const leftOut = [...new Set([...order, ...Object.keys(all)])]
    .filter((id) => !returned.has(id))
    .map((claimId) => ({ claimId, reason: NOT_RETURNED_REASON }));
  const rank = new Map(order.map((id, i) => [id, i] as const));
  const at = (id: string): number => rank.get(id) ?? order.length;
  const unbilled = [...summary.unbilled, ...leftOut].sort((a, b) => at(a.claimId) - at(b.claimId));
  return { billedClaims: summary.billedClaims, unbilledClaims: unbilled.length, unbilled };
}
