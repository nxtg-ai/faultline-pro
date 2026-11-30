// The holder the hosted MCP endpoint uses to bill only the claims its reply returns.
import { describe, it, expect } from 'vitest';
import type { FastifyRequest } from 'fastify';
import { commitClaims, HELD_COMMIT_HEADER, HeldScanCommits } from '../src/plugins/claim-meter.js';
import type { ClaimReservation, CommittedClaim } from '../src/store/claim-meter.js';

const SOURCE = [{ title: 'Source', uri: 'https://example.org/source' }];
const SCAN_ID = 'scan-1b4e28ba-2fa1-41d2-883f-0016d3cca427';
const RESULT = {
  verifications: Object.fromEntries(['c1', 'c2', 'c3'].map((id) => [id, {
    claimId: id, status: 'supported', sources: SOURCE, provenance: { retriever: 'engine', provider: 'gemini' },
  }])),
};

/** A reservation that records what it was asked to do. */
function fakeReservation() {
  const log = { commits: [] as Array<{ scanId: string; claims: CommittedClaim[] }>, releases: 0 };
  const reservation = {
    commit: (scanId: string, claims: CommittedClaim[]) => { log.commits.push({ scanId, claims }); return claims.length; },
    release: () => { log.releases += 1; },
  } as unknown as ClaimReservation;
  return { reservation, log };
}

function scanRequest(reservation: ClaimReservation, headers: Record<string, string> = {}): FastifyRequest {
  return { method: 'POST', routeOptions: { url: '/scan' }, headers, claimReservation: reservation } as unknown as FastifyRequest;
}

describe('HeldScanCommits', () => {
  it('a POST /scan naming a live holder hands its commit over, and the holder commits only the returned claims', () => {
    const held = new HeldScanCommits();
    const { reservation, log } = fakeReservation();
    const request = scanRequest(reservation, { [HELD_COMMIT_HEADER]: held.token });
    expect(commitClaims(request, SCAN_ID, RESULT, 'gemini')).toBe(0);
    expect(log.commits).toEqual([]);
    expect(request.claimReservation).toBeUndefined();
    expect(held.commitReturned(SCAN_ID, ['c2', 'not-a-claim'])).toBe(1);
    expect(log.commits.map((c) => [c.scanId, c.claims.map((x) => x.claimId)])).toEqual([['1b4e28ba-2fa1-41d2-883f-0016d3cca427', ['c2']]]);
    expect(log.releases).toBe(1);
    expect(held.commitReturned(SCAN_ID, ['c1'])).toBe(0);
    held.releaseAll();
  });

  it('releaseAll frees a held reservation, commits nothing and retires the token', () => {
    const held = new HeldScanCommits();
    const first = fakeReservation();
    commitClaims(scanRequest(first.reservation, { [HELD_COMMIT_HEADER]: held.token }), SCAN_ID, RESULT, 'gemini');
    held.releaseAll();
    expect(first.log.commits).toEqual([]);
    expect(first.log.releases).toBe(1);
    // The retired token is no longer honoured: the scan commits on its own.
    const second = fakeReservation();
    expect(commitClaims(scanRequest(second.reservation, { [HELD_COMMIT_HEADER]: held.token }), SCAN_ID, RESULT, 'gemini')).toBe(3);
  });

  it('a live token on any route other than POST /scan is ignored', () => {
    const held = new HeldScanCommits();
    const { reservation, log } = fakeReservation();
    const request = { ...scanRequest(reservation, { [HELD_COMMIT_HEADER]: held.token }), routeOptions: { url: '/scan/deep' } } as unknown as FastifyRequest;
    expect(commitClaims(request, SCAN_ID, RESULT, 'gemini')).toBe(3);
    expect(log.commits).toHaveLength(1);
    held.releaseAll();
  });
});
