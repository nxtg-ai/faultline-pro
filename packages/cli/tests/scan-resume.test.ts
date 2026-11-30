/**
 * scan() can continue a partly recorded scan (the billing event, docs/billing-event.md
 * rule 3: a dropped stream retried within 7 days serves the recorded verdicts and
 * verifies only the rest).
 *
 * `resume` carries the claims the first run extracted and the verdicts it recorded.
 * The resumed scan runs no extraction, picks the same claims to verify (same ranking,
 * same cap), verifies only those without a recorded verdict, and reports each newly
 * verified claim with its position among all verified claims.
 *
 * Validates: billing event rule 3 (replay of a partly recorded request)
 */
import { describe, it, expect } from 'vitest';
import { scan, filterClaimsForVerification } from '../cli/scan.js';
import { getProvider } from '../providers/registry.js';
import type { Claim, VerificationResult } from '../types.js';

// The mock provider extracts one fact per sentence (importance 3, 3, 4, 4, 5, ...).
const FIVE = 'Alpha holds. Bravo holds. Charlie holds. Delta holds. Echo holds.';

interface Seen { claimId: string; index: number; total: number }

async function run(options: Parameters<typeof scan>[7]): Promise<{ seen: Seen[]; result: Awaited<ReturnType<typeof scan>> }> {
  const seen: Seen[] = [];
  const result = await scan(FIVE, 'mock', undefined, undefined, undefined,
    (claim, _verdict, index, total) => { seen.push({ claimId: claim.id, index, total }); }, undefined, options);
  return { seen, result };
}

describe('scan() resume', () => {
  it('reports the extracted claims once, before any verify', async () => {
    const extracted: Claim[][] = [];
    const order: string[] = [];
    await scan(FIVE, 'mock', undefined, undefined, undefined, (claim) => { order.push(`verify:${claim.id}`); }, undefined, {
      onClaimsExtracted: (claims) => { extracted.push(claims); order.push('extracted'); },
    });
    expect(extracted.length).toBe(1);
    expect(extracted[0].map((c) => c.id)).toEqual(['c1', 'c2', 'c3', 'c4', 'c5']);
    expect(order[0]).toBe('extracted');
  });

  it('verifies only the claims without a recorded verdict, in their original positions, with no extraction', async () => {
    const first = await run({ verifyCap: 4 });
    const toVerify = filterClaimsForVerification(first.result.claims, 4).map((c) => c.id);
    expect(toVerify.length).toBe(4);
    // The first run recorded two verdicts before it was cut off.
    const recorded: Record<string, VerificationResult> = {
      [toVerify[0]]: { ...first.result.verifications[toVerify[0]], explanation: 'recorded earlier' },
      [toVerify[2]]: { ...first.result.verifications[toVerify[2]], explanation: 'recorded earlier' },
    };
    // A provider whose extraction would fail proves no extraction runs.
    const mock = getProvider('', 'mock');
    const extractClaims = mock.extractClaims;
    let extractions = 0;
    (mock.constructor.prototype as { extractClaims: typeof extractClaims }).extractClaims = async function (this: unknown, text: string) {
      extractions += 1;
      return extractClaims.call(this, text);
    };
    try {
      const resumed = await run({ verifyCap: 4, resume: { claims: first.result.claims, verifications: recorded } });
      expect(extractions).toBe(0);
      expect(resumed.seen).toEqual([
        { claimId: toVerify[1], index: 1, total: 4 },
        { claimId: toVerify[3], index: 3, total: 4 },
      ]);
      expect(resumed.result.claims).toEqual(first.result.claims);
      expect(Object.keys(resumed.result.verifications)).toEqual(toVerify);
      expect(resumed.result.verifications[toVerify[0]].explanation).toBe('recorded earlier');
      expect(resumed.result.verifications[toVerify[2]].explanation).toBe('recorded earlier');
      expect(resumed.result.verifications[toVerify[1]].explanation).not.toBe('recorded earlier');
      expect(resumed.result.verification).toEqual(first.result.verification);
      expect(resumed.result.inputSha256).toBe(first.result.inputSha256);
    } finally {
      (mock.constructor.prototype as { extractClaims: typeof extractClaims }).extractClaims = extractClaims;
    }
  });

  it('a fully recorded resume verifies nothing and returns the recorded verdicts', async () => {
    const first = await run({ verifyCap: 3 });
    const resumed = await run({ verifyCap: 3, resume: { claims: first.result.claims, verifications: first.result.verifications } });
    expect(resumed.seen).toEqual([]);
    expect(resumed.result.verifications).toEqual(first.result.verifications);
  });

  it('a recorded verdict for a claim outside the cap is not returned', async () => {
    const first = await run({ verifyCap: 2 });
    const outside = first.result.claims.find((c) => !(c.id in first.result.verifications)) as Claim;
    const recorded = { ...first.result.verifications, [outside.id]: { claimId: outside.id, status: 'supported', explanation: 'x', sources: [] } as VerificationResult };
    const resumed = await run({ verifyCap: 2, resume: { claims: first.result.claims, verifications: recorded } });
    expect(Object.keys(resumed.result.verifications).sort()).toEqual(Object.keys(first.result.verifications).sort());
  });
});
