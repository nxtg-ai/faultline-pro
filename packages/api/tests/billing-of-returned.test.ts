// The billing a hosted MCP reply reports when max_claims returns only some claims.
import { describe, it, expect } from 'vitest';
import { billingOfReturned, NOT_RETURNED_REASON, withBilling } from '../src/lib/billing.js';

const SOURCE = [{ title: 'Source', uri: 'https://example.org/source' }];
const billable = (claimId: string) => ({ claimId, status: 'supported', sources: SOURCE, provenance: { retriever: 'engine' } });

const scan = {
  claims: [{ id: 'c1' }, { id: 'c2' }, { id: 'c3' }, { id: 'c4' }],
  verifications: {
    c3: billable('c3'),
    c1: billable('c1'),
    c2: { claimId: 'c2', status: 'unverified', sources: [] },
    c4: billable('c4'),
  },
};

describe('billingOfReturned', () => {
  it('bills the returned billable claims and lists the rest as not_returned, in claim order', () => {
    expect(billingOfReturned(scan, ['c3', 'c2'])).toEqual({
      billedClaims: 1,
      unbilledClaims: 3,
      unbilled: [
        { claimId: 'c1', reason: NOT_RETURNED_REASON },
        { claimId: 'c2', reason: 'unverified' },
        { claimId: 'c4', reason: NOT_RETURNED_REASON },
      ],
    });
  });

  it('equals the whole-scan billing when every claim is returned', () => {
    expect(billingOfReturned(scan, ['c1', 'c2', 'c3', 'c4'])).toEqual(withBilling(scan).billing);
  });

  it('does not list a returned claim that has no verification, and never reads inherited keys', () => {
    const sparse = { claims: [{ id: 'c1' }, { id: 'constructor' }], verifications: { c1: billable('c1') } };
    expect(billingOfReturned(sparse, ['c1', 'constructor'])).toEqual({ billedClaims: 1, unbilledClaims: 0, unbilled: [] });
  });

  it('bills nothing when nothing billable is returned', () => {
    expect(billingOfReturned(scan, ['c2']).billedClaims).toBe(0);
    expect(billingOfReturned(null, []).billedClaims).toBe(0);
  });
});
