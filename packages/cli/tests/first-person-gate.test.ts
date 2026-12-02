/**
 * The first-person gate (lib/verdict-guard.ts firstPersonVerdict), applied by
 * the verify runner after the judge on every path. A claim with a first-person
 * word outside quotation marks keeps the judge's verdict only when a source's
 * title or excerpts name its speaker (the context subject); otherwise it reads
 * unverified, is never billed, and a not-checkable flag becomes plain
 * unverified. Fixtures are synthetic; no network call is made.
 */
// Validates: 24 Nov mock session, gold row G01 (a first-person claim judged from another author's post)
import { describe, it, expect } from 'vitest';
import type { Claim, Source, VerificationResult } from '../types';
import {
  FIRST_PERSON_NO_SPEAKER_EXPLANATION, FIRST_PERSON_NO_SPEAKER_SOURCE_EXPLANATION, NOT_CHECKABLE_EXPLANATION,
  abstainWithoutSource, billingSummary, firstPersonVerdict, isBillableVerdict, notCheckableVerdict,
} from '../lib/verdict-guard';
import { runVerification, type Verifier } from '../cli/verify-runner';
import type { LLMProvider, Retriever } from '../providers/base_provider';

const claim = (text: string, subject?: string): Claim => ({ id: 'c1', text, type: 'fact', importance: 3, ...(subject ? { context: { subject } } : {}) });
const src = (title: string, excerpts?: string[]): Source => ({ title, uri: `https://evidence.example/${encodeURIComponent(title)}`, ...(excerpts ? { excerpts } : {}) });
const verdict = (status: VerificationResult['status'], sources: Source[]): VerificationResult => ({
  claimId: 'c1', status, explanation: 'The judge explanation.', sources,
  provenance: { provider: 'gemini', model: 'm', verifiedAt: '2026-12-01T00:00:00.000Z', retriever: 'parallel-search' },
});

describe('firstPersonVerdict', () => {
  const FIRST = 'Agents in our fleet ran 1,200 jobs last week.';

  it('a source whose title or excerpt names the speaker keeps the judge verdict (any case)', () => {
    for (const sources of [[src('Other blog'), src('Northwind Labs fleet report')], [src('Post', ['NORTHWIND LABS said the fleet ran 1,200 jobs.'])]]) {
      const v = verdict('contradicted', sources);
      expect(firstPersonVerdict(claim(FIRST, 'Northwind Labs'), v)).toBe(v);
    }
  });

  it('no source names the speaker: unverified, sources kept, not billable', () => {
    const v = verdict('supported', [src('Another company fleet'), src('Post', ['A different fleet ran 1,200 jobs.'])]);
    expect(isBillableVerdict(v)).toBe(true);
    const out = firstPersonVerdict(claim(FIRST, 'Northwind Labs'), v);
    expect(out.status).toBe('unverified');
    expect(out.explanation).toBe(FIRST_PERSON_NO_SPEAKER_SOURCE_EXPLANATION);
    expect(out.sources).toEqual(v.sources);
    expect(out.provenance).toEqual(v.provenance);
    expect(isBillableVerdict(out)).toBe(false);
    expect(billingSummary({ c1: out }).unbilled).toEqual([{ claimId: 'c1', reason: 'unverified' }]);
    // Stores re-apply abstainWithoutSource on read: it leaves the gated result as it is.
    expect(abstainWithoutSource(out)).toEqual(out);
  });

  it('no subject set: always unverified, whatever the sources say', () => {
    for (const status of ['supported', 'contradicted', 'mixed'] as const) {
      const out = firstPersonVerdict(claim(FIRST), verdict(status, [src('Northwind Labs fleet report')]));
      expect(out.status).toBe('unverified');
      expect(out.explanation).toBe(FIRST_PERSON_NO_SPEAKER_EXPLANATION);
    }
  });

  it('a not-checkable first-person claim becomes plain unverified, even when a source names the speaker', () => {
    const nc = notCheckableVerdict(verdict('supported', [src('Northwind Labs fleet report')]));
    expect(nc.explanation).toBe(NOT_CHECKABLE_EXPLANATION);
    const out = firstPersonVerdict(claim(FIRST, 'Northwind Labs'), nc);
    expect(out.status).toBe('unverified');
    expect(out).not.toHaveProperty('notCheckable');
    expect(out.explanation).toBe(FIRST_PERSON_NO_SPEAKER_SOURCE_EXPLANATION);
    expect(abstainWithoutSource(out)).toEqual(out);
  });

  it('left as given: a claim without first person, a quoted "I", an API error, an unverified verdict', () => {
    const v = verdict('supported', [src('Unrelated page')]);
    expect(firstPersonVerdict(claim('The harbour bridge opened in 1932.'), v)).toBe(v);
    expect(firstPersonVerdict(claim('The CEO said "I will resign" in March.'), v)).toBe(v);
    expect(firstPersonVerdict(claim('US exports rose 4% in 2024.'), v)).toBe(v);
    const err: VerificationResult = { claimId: 'c1', status: 'unverified', explanation: 'x', sources: [], apiError: true, apiErrorReason: 'rate_limited' };
    expect(firstPersonVerdict(claim(FIRST), err)).toBe(err);
    const unv = verdict('unverified', []);
    expect(firstPersonVerdict(claim(FIRST), unv)).toBe(unv);
    const nc = notCheckableVerdict(verdict('supported', []));
    expect(firstPersonVerdict(claim('The harbour bridge opened in 1932.'), nc)).toBe(nc);
  });

  it('a citation claim is not gated, even when its title holds a first-person word', () => {
    const v = verdict('supported', [src('Registry record')]);
    const cited: Claim = { ...claim('The work "What we owe the future" by MacAskill (2022) exists as cited.'), citation: { title: 'What we owe the future', authors: 'MacAskill', year: '2022' } };
    expect(firstPersonVerdict({ ...cited, text: 'The work What we owe the future by MacAskill (2022) exists as cited.' }, v)).toBe(v);
    // The same text without the citation object is gated (the title is unquoted here).
    expect(firstPersonVerdict(claim('The work What we owe the future by MacAskill (2022) exists as cited.'), v).status).toBe('unverified');
  });
});

describe('the verify runner applies the gate on the grounded and the sources path', () => {
  const sources = [src('A different author on fleet sizes', ['Their fleet ran 1,200 jobs.'])];
  const named = [src('Northwind Labs engineering blog', ['We ran 1,200 jobs.'])];
  const judgeReply = (status: VerificationResult['status'], s: Source[], extra: Partial<VerificationResult> = {}) => async (c: Claim) => ({ claimId: c.id, status, explanation: 'judge', sources: s, ...extra });

  const groundedVerifier = (verify: (c: Claim) => Promise<VerificationResult>): Verifier => ({
    provider: { name: 'G', modelId: 'g', extractClaims: async () => [], verifyClaim: verify, generateCritiqueAndPrompt: async () => ({ critique: '', improvedPrompt: '' }) } as LLMProvider,
    providerName: 'gemini', consensusRig: null,
  });
  const sourcesVerifier = (retrieved: Source[], judge: (c: Claim) => Promise<VerificationResult>): Verifier => ({
    provider: {
      name: 'G', modelId: 'g', extractClaims: async () => [], verifyClaim: judge,
      verifyClaimGrounded: async (c: Claim) => judge(c),
      generateCritiqueAndPrompt: async () => ({ critique: '', improvedPrompt: '' }),
    } as LLMProvider,
    providerName: 'gemini', consensusRig: null,
    groundedRig: { retriever: { name: 'parallel-search', retrieve: async () => retrieved } as Retriever },
  });

  it('grounded (google) path: unverified without a source naming the speaker, kept with one', async () => {
    const c = claim('We ran 1,200 jobs last week.', 'Northwind Labs');
    const without = await runVerification([c], groundedVerifier(judgeReply('contradicted', sources)));
    expect(without.verifications.c1).toMatchObject({ status: 'unverified', explanation: FIRST_PERSON_NO_SPEAKER_SOURCE_EXPLANATION });
    const withNamed = await runVerification([c], groundedVerifier(judgeReply('contradicted', named)));
    expect(withNamed.verifications.c1).toMatchObject({ status: 'contradicted', explanation: 'judge' });
  });

  it('sources (parallel) path: unverified without a naming source, kept with one; not checkable becomes plain unverified', async () => {
    const c = claim('My team ran 1,200 jobs last week.', 'Northwind Labs');
    const without = await runVerification([c], sourcesVerifier(sources, judgeReply('supported', sources)));
    expect(without.verifications.c1).toMatchObject({ status: 'unverified', explanation: FIRST_PERSON_NO_SPEAKER_SOURCE_EXPLANATION });
    expect(isBillableVerdict(without.verifications.c1)).toBe(false);
    const withNamed = await runVerification([c], sourcesVerifier(named, judgeReply('supported', named)));
    expect(withNamed.verifications.c1.status).toBe('supported');
    expect(isBillableVerdict(withNamed.verifications.c1)).toBe(true);
    const nc = await runVerification([c], sourcesVerifier(named, judgeReply('supported', named, { notCheckable: true })));
    expect(nc.verifications.c1.status).toBe('unverified');
    expect(nc.verifications.c1).not.toHaveProperty('notCheckable');
  });

  it('a claim without first person keeps the judge verdict on both paths', async () => {
    const c = claim('The fleet ran 1,200 jobs last week.');
    expect((await runVerification([c], groundedVerifier(judgeReply('contradicted', sources)))).verifications.c1.status).toBe('contradicted');
    expect((await runVerification([c], sourcesVerifier(sources, judgeReply('contradicted', sources)))).verifications.c1.status).toBe('contradicted');
  });

  it('the stream callback sees the gated result', async () => {
    const seen: VerificationResult[] = [];
    await runVerification([claim('We ran 1,200 jobs.')], groundedVerifier(judgeReply('supported', named)), { onClaimVerified: (_c, v) => { seen.push(v); } });
    expect(seen.map((v) => v.status)).toEqual(['unverified']);
  });
});

describe('first-person source sentence (the claim rewritten into the third person)', () => {
  // Live render 2026-12-02 (G01 on MCP): the model rewrote "agents in our fleet" as "agents in the fleet",
  // so the claim text held no first-person word and the gate did not fire; the judge contradicted it.
  const TEXT = 'Northwind notes.\n\nIn one working session in September, agents in our fleet made the same kind of mistake 7 times. The harbour bridge opened in 1932.';
  const REWRITTEN = 'In one working session in September, agents in the fleet made the same kind of mistake 7 times.';

  it('markFirstPersonSources marks a claim whose source sentence is first person, even when the claim text is not', async () => {
    const { markFirstPersonSources } = await import('../cli/scan');
    const out = markFirstPersonSources(TEXT, [claim(REWRITTEN), { ...claim('The harbour bridge opened in 1932.'), id: 'c2' }]);
    expect(out).toHaveLength(2);
    expect(out[0].firstPersonSource).toBe(true);
    expect(out[1].firstPersonSource).toBeUndefined();
  });

  it('a text with no first-person sentence marks nothing and returns the same claims', async () => {
    const { markFirstPersonSources } = await import('../cli/scan');
    const claims = [claim('The harbour bridge opened in 1932.')];
    expect(markFirstPersonSources('The harbour bridge opened in 1932.', claims)).toBe(claims);
  });

  it('a first person word only inside a URL in the source sentence does not mark it', async () => {
    const { markFirstPersonSources } = await import('../cli/scan');
    const t = 'The audit [found 2,600 errors](https://example.org/we-compared-tools) in total.';
    expect(markFirstPersonSources(t, [claim('The audit found 2,600 errors in total.')])[0].firstPersonSource).toBeUndefined();
  });

  it('the gate fires on the mark: the rewritten claim is unverified unless a source names the speaker', () => {
    const marked = { ...claim(REWRITTEN), firstPersonSource: true };
    const out = firstPersonVerdict(marked, verdict('contradicted', [src('Other company outage report')]));
    expect(out.status).toBe('unverified');
    expect(out.explanation).toBe(FIRST_PERSON_NO_SPEAKER_EXPLANATION);
    const named = { ...claim(REWRITTEN, 'Northwind Labs'), firstPersonSource: true };
    expect(firstPersonVerdict(named, verdict('supported', [src('Northwind Labs fleet report')])).status).toBe('supported');
  });

  it('without the mark the rewritten claim is not gated (the mark is the only change)', () => {
    const v = verdict('contradicted', [src('Other company outage report')]);
    expect(firstPersonVerdict(claim(REWRITTEN), v)).toBe(v);
  });
});
