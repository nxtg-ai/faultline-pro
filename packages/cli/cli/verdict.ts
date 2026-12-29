/**
 * Verdict mapping — engine `ClaimStatus` → the verdict vocabulary shared by the
 * `faultline guard` subcommand and the @nxtg/faultline-mcp server.
 *
 * ONE definition, two mounts. The guard's exit code and the MCP tool's output
 * must agree about what a claim's status means; two copies of this table would
 * eventually disagree, and the disagreement would be silent.
 *
 * The engine emits six statuses plus an ORTHOGONAL `apiError` flag. Neither
 * surface may flatten that into a three-value enum, because one of the six
 * ('unverified') carries two opposite meanings depending on `apiError`:
 *
 *   apiError=false → "we checked and found no support"   (a real verdict)
 *   apiError=true  → "we never checked" (429/503/network) (NOT a verdict)
 *
 * `packages/cli/types.ts` states the rule directly: "Consumers MUST distinguish
 * the two — silently treating an API failure as an unsupported claim is the
 * failure mode this flag exists to prevent." Collapsing them would let a rate
 * limit render as a caught hallucination, which is precisely the false-verdict
 * class this product exists to catch. So UNCHECKED is a distinct value, and
 * MIXED stays distinct from UNVERIFIED rather than being rounded down.
 *
 * The four verdict words are the API's own status words, upper-cased
 * (supported → SUPPORTED, contradicted → CONTRADICTED, mixed → MIXED,
 * unverified → UNVERIFIED), so a reader of the MCP tool, `faultline guard` and
 * the API sees one word for one status. Before this the words were VERIFIED,
 * REFUTED and UNSUPPORTED.
 */

import type { ClaimStatus, VerificationResult, Source } from '../types.js';
import { isNotCheckable } from '../lib/verdict-guard.js';

/**
 * Verdicts exposed by the guard CLI and the MCP server.
 *
 * SUPPORTED / CONTRADICTED / MIXED / UNVERIFIED are the API's status words,
 * upper-cased. A claim the judge said the sources do not address (the API
 * reports it `unverified` with `notCheckable`) reads UNVERIFIED and carries
 * `unchecked_reason: 'not_verifiable'`: it has the API's word but is no verdict
 * (hasVerdict is false).
 * UNCHECKED is NOT a verdict. It means verification did not run (a provider
 * failure, `skipped`, `loading`, or no verification record).
 */
export type Verdict = 'SUPPORTED' | 'CONTRADICTED' | 'UNVERIFIED' | 'MIXED' | 'UNCHECKED';

/** Why a claim is UNCHECKED. */
export type UncheckedReason = 'provider_error' | 'provider_out_of_credits' | 'provider_unparseable' | 'output_truncated' | 'not_verifiable';

/**
 * True when the claim went unchecked because of the provider call (an error, an
 * empty provider account, an unreadable reply, or a reply cut off at its output
 * ceiling), so the scan is degraded.
 */
export function isProviderUnchecked(reason: UncheckedReason | undefined | null): boolean {
  return reason === 'provider_error' || reason === 'provider_out_of_credits'
    || reason === 'provider_unparseable' || reason === 'output_truncated';
}

/** The subset of verdicts that represent a completed check. */
export const REAL_VERDICTS: readonly Verdict[] = ['SUPPORTED', 'CONTRADICTED', 'UNVERIFIED', 'MIXED'];

/** True when the verdict word is one of the API's four status words (not UNCHECKED). */
export function isRealVerdict(v: Verdict): boolean {
  return REAL_VERDICTS.includes(v);
}

/**
 * True when the claim has a verdict: one of the four words and no
 * `unchecked_reason`. A not-checkable claim (UNVERIFIED, 'not_verifiable') has
 * the API's word but no verdict: it is not counted, gated or scored as one.
 */
export function hasVerdict(c: Pick<ClaimVerdict, 'verdict' | 'unchecked_reason'>): boolean {
  return isRealVerdict(c.verdict) && c.unchecked_reason === undefined;
}

/**
 * Map one engine verification to an MCP verdict.
 *
 * `apiError` dominates: whatever status accompanies a provider failure, the
 * honest answer is UNCHECKED. 'loading' should never survive into a completed
 * scan, but if it does it is treated as UNCHECKED rather than guessed at.
 */
export function toVerdict(status: ClaimStatus, apiError?: boolean): Verdict {
  if (apiError) return 'UNCHECKED';

  switch (status) {
    case 'supported':
      return 'SUPPORTED';
    case 'contradicted':
      return 'CONTRADICTED';
    case 'mixed':
      return 'MIXED';
    case 'unverified':
      // Genuinely checked, no supporting evidence found.
      return 'UNVERIFIED';
    case 'skipped':
    case 'loading':
      return 'UNCHECKED';
  }
}

/** A single claim as presented over MCP. */
export interface ClaimVerdict {
  claim: string;
  verdict: Verdict;
  /** First supporting/contradicting source URL, when the verifier returned one. */
  evidence_url?: string;
  /** Every source URL the verdict was grounded in. */
  evidence_urls: string[];
  /** The verifier's explanation. */
  note: string;
  /**
   * Why this claim has no verdict: the provider errored ('provider_error'), the
   * provider account is out of credits ('provider_out_of_credits', a re-run will
   * not help until it has credits), its
   * reply could not be read ('provider_unparseable', ours, not a verdict), its
   * reply was cut off at the output ceiling ('output_truncated'), or the claim
   * was not verifiable ('not_verifiable': no verification record, or the
   * judge said the sources do not address it, `notCheckable`; that claim reads
   * UNVERIFIED, the API's word, and keeps this reason). Distinct from a claim
   * checked and found unverified.
   */
  unchecked_reason?: UncheckedReason;
  /** What the verdict rests on, the same labels as the API's `disposition` (lib/disposition.ts). Absent on a claim that was not checked. */
  disposition?: VerificationResult['disposition'];
}

function firstUri(sources: Source[] | undefined): string | undefined {
  const uri = sources?.find((s) => typeof s?.uri === 'string' && s.uri.length > 0)?.uri;
  return uri || undefined;
}

/**
 * The reply reasons and an empty provider account pass through by name; every
 * other call failure reads as 'provider_error'.
 */
function providerUncheckedReason(reason: VerificationResult['apiErrorReason']): UncheckedReason {
  return reason === 'provider_unparseable' || reason === 'output_truncated' || reason === 'provider_out_of_credits'
    ? reason
    : 'provider_error';
}

/** Build the MCP-facing claim entry from an engine claim + its verification. */
export function toClaimVerdict(
  claimText: string,
  verification: VerificationResult | undefined,
): ClaimVerdict {
  // No verification record at all — the claim was extracted but never verified.
  if (!verification) {
    return {
      claim: claimText,
      verdict: 'UNCHECKED',
      evidence_urls: [],
      note: 'No verification was performed for this claim.',
      unchecked_reason: 'not_verifiable',
    };
  }

  // A claim the sources do not address: the API reports it unverified, so it reads
  // UNVERIFIED, and keeps 'not_verifiable' below. It is not a provider failure.
  const notCheckable = isNotCheckable(verification);
  const verdict = notCheckable ? 'UNVERIFIED' : toVerdict(verification.status, verification.apiError);
  const sources = Array.isArray(verification.sources) ? verification.sources : [];
  const evidence_urls = sources
    .map((s) => s?.uri)
    .filter((u): u is string => typeof u === 'string' && u.length > 0);

  const entry: ClaimVerdict = {
    claim: claimText,
    verdict,
    evidence_urls,
    note: verification.explanation ?? '',
  };

  const evidence_url = firstUri(sources);
  if (evidence_url) entry.evidence_url = evidence_url;
  if (Array.isArray(verification.disposition) && verification.disposition.length > 0) entry.disposition = verification.disposition;

  if (notCheckable) {
    entry.unchecked_reason = 'not_verifiable';
  } else if (verdict === 'UNCHECKED') {
    entry.unchecked_reason = !verification.apiError ? 'not_verifiable' : providerUncheckedReason(verification.apiErrorReason);
  }

  return entry;
}

/**
 * Risk score, 0-100, derived from the engine's own `overallRisk` band.
 *
 * Higher means more risk. This is a presentation of the engine's band, not a
 * second opinion — the engine remains the single scorer (spec: wrapper-only).
 */
const RISK_SCORE: Record<string, number> = {
  low: 15,
  medium: 45,
  high: 75,
  critical: 95,
};

export function toRiskScore(overallRisk: string): number {
  return RISK_SCORE[overallRisk] ?? 50;
}
