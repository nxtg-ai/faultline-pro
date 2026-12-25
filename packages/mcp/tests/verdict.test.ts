import { describe, it, expect } from 'vitest';
import {
  toVerdict,
  toClaimVerdict,
  toRiskScore,
  isRealVerdict,
  type Verdict,
} from '../src/verdict.js';
import type { VerificationResult } from '@nxtg/faultline/types.js';
import { abstainWithoutSource, NO_SOURCE_EXPLANATION } from '@nxtg/faultline/lib/verdict-guard.js';

describe('the MCP verdict word is the API status word', () => {
  // Validates: emma-soul ruling, MCP verify_claims shows the same status word as the API.
  it('each API status maps to its MCP verdict: the four words upper-cased, not checkable keeps its reason, apiError stays UNCHECKED', () => {
    const result = (status: VerificationResult['status'], extra: Partial<VerificationResult> = {}): VerificationResult => ({
      claimId: 'c1', status, explanation: `judge said ${status}`, sources: [{ title: 't', uri: 'https://evidence.example/a' }], ...extra,
    });
    for (const status of ['supported', 'contradicted', 'mixed', 'unverified'] as const) {
      const entry = toClaimVerdict('A claim.', result(status));
      expect(entry.verdict).toBe(status.toUpperCase());
      expect(entry).not.toHaveProperty('unchecked_reason');
      expect(entry.note).toBe(`judge said ${status}`);
    }
    // Not checkable: the API reports it unverified, so the word is UNVERIFIED; the reason and note stay.
    const nc = toClaimVerdict('A claim.', { ...result('unverified'), notCheckable: true, explanation: 'The sources found do not address this claim.' });
    expect(nc.verdict).toBe('UNVERIFIED');
    expect(nc.unchecked_reason).toBe('not_verifiable');
    expect(nc.note).toBe('The sources found do not address this claim.');
    // A provider failure is not a verdict: UNCHECKED with its reason, whatever status it carries.
    const err = toClaimVerdict('A claim.', result('unverified', { apiError: true, apiErrorReason: 'rate_limited' }));
    expect(err.verdict).toBe('UNCHECKED');
    expect(err.unchecked_reason).toBe('provider_error');
  });
});

describe('toVerdict — engine ClaimStatus mapping', () => {
  it('maps supported to SUPPORTED', () => {
    expect(toVerdict('supported')).toBe('SUPPORTED');
  });

  it('maps contradicted to CONTRADICTED', () => {
    expect(toVerdict('contradicted')).toBe('CONTRADICTED');
  });

  it('keeps mixed distinct rather than rounding it to UNVERIFIED', () => {
    expect(toVerdict('mixed')).toBe('MIXED');
  });

  it('maps a genuinely-checked unverified to UNVERIFIED', () => {
    expect(toVerdict('unverified', false)).toBe('UNVERIFIED');
  });

  it('maps skipped to UNCHECKED', () => {
    expect(toVerdict('skipped')).toBe('UNCHECKED');
  });

  it('maps loading to UNCHECKED rather than guessing', () => {
    expect(toVerdict('loading')).toBe('UNCHECKED');
  });
});

describe('toVerdict — apiError dominance (the false-verdict guard)', () => {
  // This is the core safety property: a provider failure must never render as
  // a verdict about the claim. packages/cli/types.ts is explicit that treating
  // an API failure as an unsupported claim is the failure mode to prevent.
  it('returns UNCHECKED for an apiError unverified, NOT UNVERIFIED', () => {
    expect(toVerdict('unverified', true)).toBe('UNCHECKED');
    expect(toVerdict('unverified', true)).not.toBe('UNVERIFIED');
  });

  it('returns UNCHECKED even when a stale status accompanies the error', () => {
    const statuses = ['supported', 'contradicted', 'mixed', 'skipped', 'loading'] as const;
    for (const s of statuses) {
      expect(toVerdict(s, true)).toBe('UNCHECKED');
    }
  });
});

describe('isRealVerdict', () => {
  it('treats the four checked outcomes as real', () => {
    for (const v of ['SUPPORTED', 'CONTRADICTED', 'UNVERIFIED', 'MIXED'] as Verdict[]) {
      expect(isRealVerdict(v)).toBe(true);
    }
  });

  it('does not treat UNCHECKED as a verdict', () => {
    expect(isRealVerdict('UNCHECKED')).toBe(false);
  });
});

describe('toClaimVerdict', () => {
  const verification = (over: Partial<VerificationResult> = {}): VerificationResult => ({
    claimId: 'c1',
    status: 'supported',
    explanation: 'Confirmed by census data.',
    sources: [{ title: 'Census', uri: 'https://census.gov/x' }],
    ...over,
  });

  it('surfaces the first source as evidence_url and all of them as evidence_urls', () => {
    const result = toClaimVerdict('Population is 331m.', verification({
      sources: [
        { title: 'A', uri: 'https://a.example/1' },
        { title: 'B', uri: 'https://b.example/2' },
      ],
    }));
    expect(result.evidence_url).toBe('https://a.example/1');
    expect(result.evidence_urls).toEqual(['https://a.example/1', 'https://b.example/2']);
  });

  it('omits evidence_url when the verifier returned no sources', () => {
    const result = toClaimVerdict('X', verification({ sources: [] }));
    expect(result.evidence_url).toBeUndefined();
    expect(result.evidence_urls).toEqual([]);
  });

  it('labels a provider failure as provider_error, not a missing-evidence verdict', () => {
    const result = toClaimVerdict(
      'X',
      verification({ status: 'unverified', apiError: true, sources: [] }),
    );
    expect(result.verdict).toBe('UNCHECKED');
    expect(result.unchecked_reason).toBe('provider_error');
  });

  it('labels a reply cut off at its output ceiling as output_truncated (GoPMO 1.18.11.7.18)', () => {
    const result = toClaimVerdict(
      'X',
      verification({ status: 'unverified', apiError: true, apiErrorReason: 'output_truncated', sources: [] }),
    );
    expect(result.verdict).toBe('UNCHECKED');
    expect(result.unchecked_reason).toBe('output_truncated');
  });

  it('labels a skipped claim as not_verifiable', () => {
    const result = toClaimVerdict('I think blue is nice.', verification({ status: 'skipped' }));
    expect(result.verdict).toBe('UNCHECKED');
    expect(result.unchecked_reason).toBe('not_verifiable');
  });

  it('returns UNCHECKED when no verification record exists at all', () => {
    const result = toClaimVerdict('Orphan claim', undefined);
    expect(result.verdict).toBe('UNCHECKED');
    expect(result.unchecked_reason).toBe('not_verifiable');
    expect(result.note).toMatch(/no verification/i);
  });

  it('tolerates a malformed sources field without throwing', () => {
    const result = toClaimVerdict(
      'X',
      verification({ sources: undefined as unknown as VerificationResult['sources'] }),
    );
    expect(result.evidence_urls).toEqual([]);
  });
});

describe('toRiskScore', () => {
  it('increases monotonically with the engine risk band', () => {
    expect(toRiskScore('low')).toBeLessThan(toRiskScore('medium'));
    expect(toRiskScore('medium')).toBeLessThan(toRiskScore('high'));
    expect(toRiskScore('high')).toBeLessThan(toRiskScore('critical'));
  });

  it('falls back to a mid score on an unknown band rather than claiming safety', () => {
    expect(toRiskScore('nonsense')).toBe(50);
  });
});

// Validates: GoPMO 1.18.11.7.22 grounding terms, no modify
describe('an abstained grounded verdict over MCP', () => {
  it('carries Faultline\'s note only: no Google explanation, link, chip or query', () => {
    const grounded = {
      claimId: 'c1',
      status: 'supported',
      explanation: 'Google grounded wording.',
      sources: [{ title: 'No link', uri: '/relative' }],
      searchEntryPoint: { renderedContent: '<div>chip</div>' },
      webSearchQueries: ['eiffel tower'],
      provenance: { provider: 'gemini', model: 'm', verifiedAt: 'T', retriever: 'gemini-grounding', retrievedAt: 'T' },
    } as VerificationResult;
    const entry = toClaimVerdict('The Eiffel Tower is in Paris.', abstainWithoutSource(grounded));
    expect(Object.keys(entry).length).toBeGreaterThan(0);
    expect(entry.verdict).toBe('UNVERIFIED');
    expect(entry.note).toBe(NO_SOURCE_EXPLANATION);
    expect(entry.evidence_urls).toEqual([]);
    const json = JSON.stringify(entry);
    expect(json).not.toContain('chip');
    expect(json).not.toContain('eiffel tower');
    expect(json).not.toContain('Google grounded wording');
  });
});
