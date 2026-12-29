/**
 * Weakest-Link Formatter Tests (N-142)
 *
 * Validates: N-08 (Weakest-Link Detection — CLI formatter output)
 *
 * Covers formatWeakestLinkAnalysis() in cli/weakest.ts — a pure formatter with
 * zero prior tests (13% branch coverage). Tests cover every branch:
 *   WF1–WF3  : null-weakestClaim guard (short-circuit return)
 *   WF4      : no percentage, no score and no grade (GoPMO 1.18.11.45)
 *   WF8–WF11 : statusIcon — all 4 known statuses + unknown fallback
 *   WF12–WF13: isWeakest label (true → "<< WEAKEST LINK", false → no label)
 *   WF14     : topN default (5) and custom slice
 *   WF15     : blank-line separator between entries
 */

import { describe, it, expect } from 'vitest';
import { formatWeakestLinkAnalysis } from '../cli/weakest';
import type { WeakestLinkAnalysis, ClaimFragility } from '../cli/weakest';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeClaim(overrides: Partial<ClaimFragility> = {}): ClaimFragility {
  return {
    claimId: 'c1',
    claimText: 'Some verifiable fact about the world.',
    claimType: 'fact',
    importance: 3,
    status: 'contradicted',
    confidenceScore: 0.5,
    fragilityScore: 0.7,
    fragilityReason: 'Contradicted by 2 sources.',
    ...overrides,
  };
}

function makeAnalysis(overrides: Partial<WeakestLinkAnalysis> = {}): WeakestLinkAnalysis {
  const c = makeClaim();
  return {
    weakestClaim: c,
    rankedClaims: [c],
    argumentStrength: 'fragile',
    strengthScore: 0.3,
    summary: 'Most fragile: Some verifiable fact... (contradicted, importance 3/5)',
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// WF1–WF3 — null-weakestClaim guard
// ---------------------------------------------------------------------------

describe('formatWeakestLinkAnalysis — null guard', () => {
  it('WF1: returns no-claims message when weakestClaim is null', () => {
    const result = formatWeakestLinkAnalysis({
      weakestClaim: null,
      rankedClaims: [],
      argumentStrength: 'resilient',
      strengthScore: 1.0,
      summary: 'No verified claims to analyze.',
    });
    expect(result).toBe('No verified claims to analyze for weakest-link detection.');
  });

  it('WF2: no-claims return does not contain strength header', () => {
    const result = formatWeakestLinkAnalysis({ weakestClaim: null, rankedClaims: [], argumentStrength: 'resilient', strengthScore: 1.0, summary: '' });
    expect(result).not.toContain('Weakest-Link Analysis');
    expect(result).not.toContain('Argument Strength');
  });

  it('WF3: result string is non-empty even for null case', () => {
    const result = formatWeakestLinkAnalysis({ weakestClaim: null, rankedClaims: [], argumentStrength: 'resilient', strengthScore: 1.0, summary: '' });
    expect(result.length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// WF4 — no figure and no grade
// ---------------------------------------------------------------------------

describe('formatWeakestLinkAnalysis — no figure that nobody measured', () => {
  it.each(['contradicted', 'mixed', 'unverified', 'supported', 'loading'])('WF4: %s: a verdict in words, no percentage, no score, no grade', (status) => {
    const c = makeClaim({ status, confidenceScore: 0.85, fragilityScore: 0.66 });
    const result = formatWeakestLinkAnalysis(makeAnalysis({ weakestClaim: c, rankedClaims: [c], argumentStrength: 'critical', strengthScore: 0.34, summary: 'x (fragility: 0.66). Argument strength: CRITICAL.' }));
    expect(result).not.toMatch(/%|0\.\d|1\.00|confidence|fragil|critical|strength|\u2588/i);
    expect(result).toMatch(/^     (Contradicted by its sources|Its sources disagree|No source settles it|Supported by its sources|Not checked)$/m);
  });
});

// ---------------------------------------------------------------------------
// WF8–WF11 — statusIcon via claim entry output
// ---------------------------------------------------------------------------

describe('formatWeakestLinkAnalysis — statusIcon', () => {
  it('WF8: contradicted status shows [X] icon', () => {
    const result = formatWeakestLinkAnalysis(makeAnalysis({
      rankedClaims: [makeClaim({ status: 'contradicted' })],
      weakestClaim: makeClaim({ status: 'contradicted' }),
    }));
    expect(result).toContain('[X]');
  });

  it('WF9: supported status shows [v] icon', () => {
    const result = formatWeakestLinkAnalysis(makeAnalysis({
      rankedClaims: [makeClaim({ status: 'supported' })],
      weakestClaim: makeClaim({ status: 'supported' }),
    }));
    expect(result).toContain('[v]');
  });

  it('WF10: mixed status shows [?] icon', () => {
    const result = formatWeakestLinkAnalysis(makeAnalysis({
      rankedClaims: [makeClaim({ status: 'mixed' })],
      weakestClaim: makeClaim({ status: 'mixed' }),
    }));
    expect(result).toContain('[?]');
  });

  it('WF11: unknown status falls back to [?] icon (??-operator branch)', () => {
    const result = formatWeakestLinkAnalysis(makeAnalysis({
      rankedClaims: [makeClaim({ status: 'loading' })],
      weakestClaim: makeClaim({ status: 'loading' }),
    }));
    // 'loading' is not in STATUS_ICONS → ?? '[?]' fallback
    expect(result).toContain('[?]');
  });
});

// ---------------------------------------------------------------------------
// WF12–WF13 — isWeakest label (first vs subsequent claims)
// ---------------------------------------------------------------------------

describe('formatWeakestLinkAnalysis — WEAKEST LINK label', () => {
  it('WF12: first claim (rank 1) gets "<< WEAKEST LINK" label', () => {
    const claims = [
      makeClaim({ claimId: 'c1', fragilityScore: 0.9 }),
      makeClaim({ claimId: 'c2', fragilityScore: 0.5 }),
    ];
    const result = formatWeakestLinkAnalysis(makeAnalysis({ rankedClaims: claims, weakestClaim: claims[0] }));
    expect(result).toContain('<< WEAKEST LINK');
  });

  it('WF13: second claim (rank 2) does NOT get "<< WEAKEST LINK" label', () => {
    const claims = [
      makeClaim({ claimId: 'c1', claimText: 'First claim.', fragilityScore: 0.9 }),
      makeClaim({ claimId: 'c2', claimText: 'Second claim.', fragilityScore: 0.5 }),
    ];
    const result = formatWeakestLinkAnalysis(makeAnalysis({ rankedClaims: claims, weakestClaim: claims[0] }));
    // Only one occurrence of the label
    const occurrences = (result.match(/<< WEAKEST LINK/g) ?? []).length;
    expect(occurrences).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// WF14 — topN slicing
// ---------------------------------------------------------------------------

describe('formatWeakestLinkAnalysis — topN limit', () => {
  it('WF14: topN=2 shows only 2 claims out of 4 in rankedClaims', () => {
    const claims = [
      makeClaim({ claimId: 'c1', claimText: 'Claim one about AI.' }),
      makeClaim({ claimId: 'c2', claimText: 'Claim two about data.' }),
      makeClaim({ claimId: 'c3', claimText: 'Claim three about models.' }),
      makeClaim({ claimId: 'c4', claimText: 'Claim four about safety.' }),
    ];
    const result = formatWeakestLinkAnalysis(makeAnalysis({ rankedClaims: claims, weakestClaim: claims[0] }), 2);
    expect(result).toContain('The 2 weakest claims:');
    expect(result).toContain('"Claim one about AI."');
    expect(result).toContain('"Claim two about data."');
    expect(result).not.toContain('"Claim three about models."');
    expect(result).not.toContain('"Claim four about safety."');
  });
});

// ---------------------------------------------------------------------------
// WF15 — separator, summary, strength icons
// ---------------------------------------------------------------------------

describe('formatWeakestLinkAnalysis — structure', () => {
  it('WF15: blank line appears between claims (not after last claim)', () => {
    const claims = [
      makeClaim({ claimId: 'c1', claimText: 'First entry.' }),
      makeClaim({ claimId: 'c2', claimText: 'Second entry.' }),
    ];
    const result = formatWeakestLinkAnalysis(makeAnalysis({ rankedClaims: claims, weakestClaim: claims[0] }));
    // blank line between entries: "First entry." is followed by a blank line before "2."
    expect(result).toMatch(/"First entry\."\n[^\n]+\n\n\s+2\./);
  });

  it('WF19: header and separator line always present when weakestClaim exists', () => {
    const result = formatWeakestLinkAnalysis(makeAnalysis());
    expect(result).toContain('Weakest-Link Analysis');
    expect(result).toContain('\u2550'.repeat(21));
  });
});
