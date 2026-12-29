// NEXUS: never drop a sentence from checking (emma-soul ruling Dx3 3c631b78, P0 live on main)
/**
 * guaranteeClaimPerSentence used to count a sentence as covered when any claim
 * began like it (the first 40 normalised characters). A claim that changed a
 * detail after character 40 ("within 90 hours" checked as "within 90 days")
 * then left the sentence as written unchecked. Now a sentence is covered only
 * when a claim holds the whole sentence. Otherwise it is checked again as
 * written: a coverage re-check, never billed, never in the full-scan quote,
 * ranked after every extracted claim under the verify cap.
 *
 * Real path for the scan cases: scan() -> verify runner -> geminiService, the
 * Gemini SDK mocked at the module boundary and fetch stubbed for Parallel.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const sdk = vi.hoisted(() => ({
  extracted: [] as Array<Record<string, unknown>>,
  prompts: [] as string[],
}));

vi.mock('@google/genai', () => ({
  GoogleGenAI: class {
    models = {
      generateContent: async (params: { contents?: unknown }) => {
        const texts = (v: unknown): string[] => typeof v === 'string' ? [v]
          : Array.isArray(v) ? v.flatMap(texts)
          : v && typeof v === 'object' ? Object.entries(v as Record<string, unknown>).flatMap(([k, x]) => (k === 'text' || k === 'parts') ? texts(x) : [])
          : [];
        const prompt = texts(params.contents).join('\n');
        sdk.prompts.push(prompt);
        if (!prompt.includes('Claim: "')) return { text: JSON.stringify(sdk.extracted), candidates: [{ finishReason: 'STOP' }] };
        return { text: JSON.stringify({ status: 'supported', sourcesAddressClaim: true, explanation: 'judge words' }), candidates: [{ finishReason: 'STOP' }] };
      },
    };
  },
}));

import { scan, guaranteeClaimPerSentence, extractForFullScan, splitSentences, filterClaimsForVerification } from '../cli/scan';
import { rankEligibleClaims } from '../cli/verify-cap';
import { citationSpans, isInsideReferences } from '../lib/citation';
import { withRecheckAllowance } from '../lib/recheck-allowance';
import { isBillableVerdict, billableVerdictCount, billingSummary } from '../lib/verdict-guard';
import type { Claim, VerificationResult } from '../types';

const claim = (id: string, text: string, importance = 3): Claim => ({ id, text, type: 'fact', importance });

const HOURS = 'The airline allows refunds for all customers travelling within 90 hours.';
const DAYS = 'The airline allows refunds for all customers travelling within 90 days.';
const FIRST = 'Example Air operates flights.';

describe('a sentence is covered only by a claim that holds all of it', () => {
  it('90 hours checked as 90 days: the sentence as written is checked again (it was dropped before)', () => {
    const out = guaranteeClaimPerSentence(`${FIRST} ${HOURS}`, [claim('c1', FIRST), claim('c2', DAYS)]);
    const recheck = out.filter((c) => c.coverageRecheck === true);
    expect(recheck).toHaveLength(1);
    expect(recheck[0]).toMatchObject({ text: HOURS, type: 'fact', coverageRecheck: true });
    expect(recheck[0].id.startsWith('s')).toBe(true);
  });

  it('a claim that holds the whole sentence covers it: no re-check', () => {
    const out = guaranteeClaimPerSentence(`${FIRST} ${HOURS}`, [claim('c1', FIRST), claim('c2', HOURS)]);
    expect(out.map((c) => c.id)).toEqual(['c1', 'c2']);
  });

  it('Option A: a sentence no claim relates to is a coverage re-check too, never an ordinary billed claim', () => {
    // Before Option A (emma-soul ruling, item 3) this sentence became an ordinary
    // importance-3 claim, billed like an extracted one.
    const out = guaranteeClaimPerSentence(`${FIRST} ${HOURS}`, [claim('c1', FIRST)]);
    expect(out).toHaveLength(2);
    expect(out[1]).toEqual({ id: 's2', text: HOURS, type: 'fact', importance: 3, coverageRecheck: true });
  });

  it('the re-check keeps the importance of the claim that began like it, at least 2, so it stays eligible', () => {
    const low = guaranteeClaimPerSentence(`${FIRST} ${HOURS}`, [claim('c1', FIRST), claim('c2', DAYS, 1)]);
    expect(low.find((c) => c.coverageRecheck)?.importance).toBe(2);
    const high = guaranteeClaimPerSentence(`${FIRST} ${HOURS}`, [claim('c1', FIRST), claim('c2', DAYS, 5)]);
    expect(high.find((c) => c.coverageRecheck)?.importance).toBe(5);
  });
});

describe('the holes the codex seat found in df6c239', () => {
  it('a single-sentence input gets the same guarantee', () => {
    const out = guaranteeClaimPerSentence(HOURS, [claim('c1', DAYS)]);
    expect(out.filter((c) => c.coverageRecheck === true).map((c) => c.text)).toEqual([HOURS]);
    expect(guaranteeClaimPerSentence(HOURS, [claim('c1', HOURS)]).map((c) => c.id)).toEqual(['c1']);
  });

  it('a decimal point is kept: "1.5 mg" is not covered by "15 mg"', () => {
    const dose = 'The recommended starting dose for adults is 1.5 mg per day.';
    const out = guaranteeClaimPerSentence(`${FIRST} ${dose}`, [claim('c1', FIRST), claim('c2', 'The recommended starting dose for adults is 15 mg per day.')]);
    expect(out.filter((c) => c.coverageRecheck === true).map((c) => c.text)).toEqual([dose]);
    // The same figure written the same way still covers it.
    expect(guaranteeClaimPerSentence(`${FIRST} ${dose}`, [claim('c1', FIRST), claim('c2', dose)]).map((c) => c.id)).toEqual(['c1', 'c2']);
  });

  it('a percent sign is kept: "90%" is not covered by "90"', () => {
    const pct = 'Customers who travel within the same week receive 90% of the fare back.';
    const out = guaranteeClaimPerSentence(`${FIRST} ${pct}`, [claim('c1', FIRST), claim('c2', 'Customers who travel within the same week receive 90 of the fare back.')]);
    expect(out.filter((c) => c.coverageRecheck === true).map((c) => c.text)).toEqual([pct]);
  });

  it('a claim that holds the sentence but denies it does not cover it', () => {
    const dose = 'The recommended starting dose for adults is 1.5 mg per day.';
    for (const denial of [`It is not true that ${dose}`, `It is false that ${dose}`, `Nobody says that ${dose}`]) {
      const out = guaranteeClaimPerSentence(`${FIRST} ${dose}`, [claim('c1', FIRST), claim('c2', denial)]);
      expect(out.filter((c) => c.text === dose)).toHaveLength(1);
    }
    // A sentence that is itself negative is covered by a claim that keeps the negation.
    const neg = 'Refunds are not available after travel has been completed.';
    expect(guaranteeClaimPerSentence(`${FIRST} ${neg}`, [claim('c1', FIRST), claim('c2', neg)]).map((c) => c.id)).toEqual(['c1', 'c2']);
  });
});

describe('under the verify cap a re-check never displaces an extracted claim', () => {
  it('ranks every re-check after every extracted claim, whatever the importance', () => {
    const ranked = rankEligibleClaims([
      { ...claim('s9', HOURS, 5), coverageRecheck: true },
      claim('c1', FIRST, 2),
      claim('c2', DAYS, 3),
    ]);
    expect(ranked.map((c) => c.id)).toEqual(['c2', 'c1', 's9']);
  });
});

describe('a re-check verdict is never billed', () => {
  const billable: VerificationResult = {
    claimId: 's9', status: 'supported', explanation: 'x',
    sources: [{ title: 'T', uri: 'https://example.com/a' }],
    provenance: { provider: 'gemini', model: 'm', verifiedAt: '2026-11-23T00:00:00Z', retriever: 'parallel-search' },
  } as VerificationResult;

  it('isBillableVerdict refuses it; billingSummary names coverage_recheck', () => {
    expect(isBillableVerdict(billable)).toBe(true);
    const recheck = { ...billable, coverageRecheck: true };
    expect(isBillableVerdict(recheck)).toBe(false);
    expect(billableVerdictCount({ c2: { ...billable, claimId: 'c2' }, s9: recheck })).toBe(1);
    expect(billingSummary({ c2: { ...billable, claimId: 'c2' }, s9: recheck })).toEqual({
      billedClaims: 1, unbilledClaims: 1, unbilled: [{ claimId: 's9', reason: 'coverage_recheck' }],
    });
  });
});

// ── Option A follow-up (emma-soul ruling Dx3 96ddf9f6, item 3) ───────────────
// One rule: any input sentence that no claim holds in full is checked again as
// written and never billed, single or multi. The four leads below apply it.

/** Says the same thing as HOURS but does not begin like it (no 40-character match either way). */
const REWORDED = 'Customers travelling within 90 days can get a refund.';

describe('Option A: single-sentence input', () => {
  it('a reworded one-sentence input is re-checked as written', () => {
    const out = guaranteeClaimPerSentence(HOURS, [claim('c1', REWORDED)]);
    expect(out).toEqual([
      claim('c1', REWORDED),
      { id: 's2', text: HOURS, type: 'fact', importance: 3, coverageRecheck: true },
    ]);
  });

  it('a one-sentence input no claim was extracted for is re-checked as written', () => {
    expect(guaranteeClaimPerSentence(HOURS, [])).toEqual([
      { id: 's1', text: HOURS, type: 'fact', importance: 3, coverageRecheck: true },
    ]);
  });
});

describe('lead a: a claim typed opinion (or interpretation) does not cover a factual sentence', () => {
  const FACT = 'Example Air carried 4.2 million passengers in 2025.';

  it('a factual sentence held only by an opinion claim is re-checked as written', () => {
    for (const type of ['opinion', 'interpretation'] as const) {
      const out = guaranteeClaimPerSentence(`${FIRST} ${FACT}`, [claim('c1', FIRST), { ...claim('c2', FACT), type }]);
      expect(out.filter((c) => c.coverageRecheck === true)).toEqual([
        { id: 's3', text: FACT, type: 'fact', importance: 3, coverageRecheck: true },
      ]);
    }
  });

  it('a view that holds a figure is factual: "I believe ... 4.2 million ... in 2025" is re-checked', () => {
    const view = 'I believe Example Air carried 4.2 million passengers in 2025.';
    const out = guaranteeClaimPerSentence(`${FIRST} ${view}`, [claim('c1', FIRST), { ...claim('c2', view), type: 'opinion' }]);
    expect(out.filter((c) => c.coverageRecheck === true).map((c) => c.text)).toEqual([view]);
  });

  it('a sentence that is only an opinion stays covered by its opinion claim (no re-check)', () => {
    for (const view of ['I think the new cabin design is lovely.', 'In my opinion Paris is lovely.']) {
      const out = guaranteeClaimPerSentence(`${FIRST} ${view}`, [claim('c1', FIRST), { ...claim('c2', view), type: 'opinion' }]);
      expect(out.map((c) => c.id)).toEqual(['c1', 'c2']);
    }
  });
});

describe('lead b: a short sentence is considered when it carries a checkable fact, not by word count', () => {
  it('splitSentences keeps a two-word statement and drops pure fragments', () => {
    expect(splitSentences('Sales doubled. Yes. Thank you. Step 1. Table 2. Founded 1998. Okay.'))
      .toEqual(['Sales doubled.', 'Founded 1998.']);
  });

  it('a two-word factual sentence no claim holds is re-checked; "Yes." and "Table 2." are not', () => {
    const out = guaranteeClaimPerSentence(`${FIRST} Sales doubled. Yes. Table 2.`, [claim('c1', FIRST)]);
    expect(out.filter((c) => c.coverageRecheck === true)).toEqual([
      { id: 's2', text: 'Sales doubled.', type: 'fact', importance: 3, coverageRecheck: true },
    ]);
  });
});

describe('lead c: a citation reference is matched whole, not on its first 40 characters', () => {
  const REF = 'Roe, J., & Doe, A. (2021). Synthetic benchmarks for imaginary tasks. Journal of Invented Results, 12(3), 45-67.';
  // Its first 40 normalised characters are exactly the cited title.
  const BODY = 'Synthetic benchmarks for imaginary tasks cut evaluation costs by 90 percent.';
  const cite: Claim = {
    id: 'c1', text: 'The work "Synthetic benchmarks for imaginary tasks" by Roe, J., & Doe, A. (2021) exists as cited.',
    type: 'fact', importance: 3,
    citation: { title: 'Synthetic benchmarks for imaginary tasks', authors: 'Roe, J., & Doe, A.', year: '2021', raw: REF },
  };

  it('isInsideReferences: a body sentence that only begins like a reference is not inside it', () => {
    const spans = citationSpans(`${BODY}\n${REF}`, [cite]);
    expect(spans).toHaveLength(1);
    expect(isInsideReferences(BODY, spans)).toBe(false);
    // Every fragment of the reference itself still is.
    expect(isInsideReferences('Synthetic benchmarks for imaginary tasks.', spans)).toBe(true);
  });

  it('the body sentence is re-checked as written; the reference adds no field claims', () => {
    const out = guaranteeClaimPerSentence(`${BODY}\n${REF}`, [cite]);
    expect(out.slice(1)).toEqual([{ id: 's2', text: BODY, type: 'fact', importance: 3, coverageRecheck: true }]);
  });
});

describe('lead d: a synthetic claim never pushes an extracted claim past the verify cap', () => {
  it('an extracted importance-2 claim is verified first under a cap of 1', () => {
    const claims = guaranteeClaimPerSentence(`${FIRST} ${HOURS}`, [claim('c1', FIRST, 2)]);
    expect(claims.map((c) => c.id)).toEqual(['c1', 's2']);
    expect(filterClaimsForVerification(claims, 1).map((c) => c.id)).toEqual(['c1']);
    expect(rankEligibleClaims(claims).map((c) => c.id)).toEqual(['c1', 's2']);
  });
});

describe('coverage matches whole words (ruling Dx3 979a827f, item 2)', () => {
  it('"Ice rose." is not covered by a claim about the price that rose', () => {
    const out = guaranteeClaimPerSentence(`${FIRST} Ice rose.`, [claim('c1', FIRST), claim('c2', 'The price rose 5% in May.')]);
    expect(out.filter((c) => c.coverageRecheck === true).map((c) => c.text)).toEqual(['Ice rose.']);
  });

  it('"Sales fell in May." is not covered by "Wholesales fell in May"', () => {
    const out = guaranteeClaimPerSentence(`${FIRST} Sales fell in May.`, [claim('c1', FIRST), claim('c2', 'Wholesales fell in May')]);
    expect(out.filter((c) => c.coverageRecheck === true).map((c) => c.text)).toEqual(['Sales fell in May.']);
    // The same words, whole, still cover it.
    expect(guaranteeClaimPerSentence(`${FIRST} Sales fell in May.`, [claim('c1', FIRST), claim('c2', 'Sales fell in May')]).map((c) => c.id)).toEqual(['c1', 'c2']);
  });

  it('a reference covers a sentence only on whole words: "Ice rose." is not inside "Why the price rose"', () => {
    const ref = 'Doe, J. (2020). Why the price rose. Journal of Invented Results, 4(2), 1-9.';
    const spans = citationSpans(ref, [{ id: 'c1', text: 'x', type: 'fact', importance: 3, citation: { title: 'Why the price rose', authors: 'Doe, J.', year: '2020', raw: ref } }]);
    expect(isInsideReferences('Ice rose.', spans)).toBe(false);
    expect(isInsideReferences('Why the price rose.', spans)).toBe(true);
  });
});

describe('end to end through scan() and the full-scan estimate', () => {
  const mockFetch = vi.fn();
  const ENV = ['GEMINI_API_KEY', 'OPENAI_API_KEY', 'PARALLEL_API_KEY', 'FAULTLINE_GROUNDING', 'FAULTLINE_PARALLEL_MODE'];
  let saved: Record<string, string | undefined>;
  beforeEach(() => {
    saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
    process.env.GEMINI_API_KEY = 'g';
    process.env.PARALLEL_API_KEY = 'p';
    delete process.env.OPENAI_API_KEY;
    delete process.env.FAULTLINE_GROUNDING;
    delete process.env.FAULTLINE_PARALLEL_MODE;
    sdk.prompts.length = 0;
    sdk.extracted = [
      { id: 'c1', text: FIRST, type: 'fact', importance: 3 },
      { id: 'c2', text: DAYS, type: 'fact', importance: 4 },
    ];
    mockFetch.mockReset();
    mockFetch.mockImplementation(async () => new Response(JSON.stringify({
      search_id: 's', results: [{ url: 'https://p.example/policy', title: 'Policy', excerpts: ['Refunds within 90 days.'] }],
    }), { status: 200 }));
    vi.stubGlobal('fetch', mockFetch);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    for (const k of ENV) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  it('scan(): a claim that only changes a word of its sentence is checked as the sentence, once, and billed once', async () => {
    const result = await scan(`${FIRST} ${HOURS}`, 'gemini', undefined, undefined, undefined, undefined, undefined, { grounding: 'parallel' });
    expect(result.claims.map((c) => [c.id, c.text])).toEqual([['c1', FIRST], ['c2', HOURS]]);
    expect(sdk.prompts.some((p) => p.includes(`Claim: "${HOURS}"`))).toBe(true);
    expect(sdk.prompts.some((p) => p.includes(`Claim: "${DAYS}"`))).toBe(false);
    expect(billingSummary(result.verifications)).toMatchObject({ billedClaims: 2, unbilled: [] });
  });

  it('scan(): the sentence as written is verified, and its verdict is not billed', async () => {
    // Two claims from one sentence: neither stands for it, so the sentence itself is a re-check.
    sdk.extracted = [{ id: 'c1', text: 'The airline allows refunds for all customers.', type: 'fact', importance: 3 }, { id: 'c2', text: DAYS, type: 'fact', importance: 4 }];
    const result = await scan(HOURS, 'gemini', undefined, undefined, undefined, undefined, undefined, { grounding: 'parallel' });
    const recheck = result.claims.find((c) => c.coverageRecheck === true);
    expect(recheck?.text).toBe(HOURS);
    const v = result.verifications[recheck!.id];
    expect(v).toBeDefined();
    expect(v.status).toBe('supported');
    expect(v.coverageRecheck).toBe(true);
    expect(sdk.prompts.some((p) => p.includes(`Claim: "${HOURS}"`))).toBe(true);
    const billing = billingSummary(result.verifications);
    expect(billing.billedClaims).toBe(2);
    expect(billing.unbilled).toEqual([{ claimId: recheck!.id, reason: 'coverage_recheck' }]);
  });

  it('extractForFullScan: the re-check is a fact claim to verify, and it counts in the units quoted', async () => {
    // Eight extracted facts that each begin like their sentence but change it, and eight
    // re-checks. Ruling Dx3 979a827f: a re-check is never billed but counts at admission
    // (the quote) as if billable, so 16 fact claims quote 2 units (it was 1 before).
    const pairs = Array.from({ length: 8 }, (_, i) => [
      `The airline allows refunds for all customers travelling within ${i + 1}0 hours.`,
      `The airline allows refunds for all customers travelling within ${i + 1}0 days.`,
    ]);
    sdk.extracted = pairs.map(([, said], i) => ({ id: `c${i + 1}`, text: said, type: 'fact', importance: 3 }));
    const est = await extractForFullScan(pairs.map(([written]) => written).join(' '), 'gemini');
    expect(est.claims.filter((c) => c.coverageRecheck === true)).toHaveLength(8);
    expect(est.factClaims).toBe(16);
    expect(est.units).toBe(2);
  });

  const judged = (): string[] => sdk.prompts.filter((p) => p.includes('Claim: "'));

  it('Option A ends the double charge: a reworded claim and the sentence as written are billed once, not twice', async () => {
    // On main the sentence became an ordinary importance-3 claim, so the reworded
    // claim c2 and the added claim were both billed for the one sentence.
    sdk.extracted = [
      { id: 'c1', text: FIRST, type: 'fact', importance: 3 },
      { id: 'c2', text: REWORDED, type: 'fact', importance: 4 },
    ];
    const result = await scan(`${FIRST} ${HOURS}`, 'gemini', undefined, undefined, undefined, undefined, undefined, { grounding: 'parallel' });
    expect(billingSummary(result.verifications)).toEqual({
      billedClaims: 2, unbilledClaims: 1, unbilled: [{ claimId: 's3', reason: 'coverage_recheck' }],
    });
    expect(result.claims.map((c) => [c.id, c.coverageRecheck === true])).toEqual([['c1', false], ['c2', false], ['s3', true]]);
    expect(Object.keys(result.verifications).sort()).toEqual(['c1', 'c2', 's3']);
    expect(judged()).toHaveLength(3);
  });

  it('Option A, single sentence: a reworded one-sentence input is verified as written, unbilled', async () => {
    sdk.extracted = [{ id: 'c1', text: REWORDED, type: 'fact', importance: 4 }];
    const result = await scan(HOURS, 'gemini', undefined, undefined, undefined, undefined, undefined, { grounding: 'parallel' });
    expect(result.claims.map((c) => c.id)).toEqual(['c1', 's2']);
    expect(result.verifications.s2?.coverageRecheck).toBe(true);
    expect(judged().some((p) => p.includes(`Claim: "${HOURS}"`))).toBe(true);
    expect(billingSummary(result.verifications)).toEqual({
      billedClaims: 1, unbilledClaims: 1, unbilled: [{ claimId: 's2', reason: 'coverage_recheck' }],
    });
  });

  it('lead d end to end: under a cap of 1 the extracted importance-2 claim is verified, the re-check is listed unchecked', async () => {
    sdk.extracted = [{ id: 'c1', text: FIRST, type: 'fact', importance: 2 }];
    const result = await scan(`${FIRST} ${HOURS}`, 'gemini', undefined, undefined, undefined, undefined, undefined, { grounding: 'parallel', verifyCap: 1 });
    expect(Object.keys(result.verifications)).toEqual(['c1']);
    expect(result.verification).toEqual({ cap: 1, eligibleClaims: 2, verifiedClaims: 1, uncheckedClaims: 1, uncheckedClaimIds: ['s2'] });
  });

  it('an extraction with no fact claim is a failed extraction, not a scan of free re-checks (ruling Dx3 979a827f)', async () => {
    for (const extracted of [[], [{ id: 'c1', text: HOURS, type: 'opinion', importance: 3 }]]) {
      sdk.extracted = extracted;
      await expect(extractForFullScan(`${FIRST} ${HOURS}`, 'gemini')).rejects.toMatchObject({ name: 'ExtractionError', reason: 'no_fact_claims' });
      await expect(scan(`${FIRST} ${HOURS}`, 'gemini', undefined, undefined, undefined, undefined, undefined, { grounding: 'parallel' }))
        .rejects.toMatchObject({ name: 'ExtractionError', reason: 'no_fact_claims' });
    }
    expect(judged()).toHaveLength(0);
  });

  it('a re-check the allowance in scope refuses is not checked: no provider call, skipped, with its reason', async () => {
    sdk.extracted = [
      { id: 'c1', text: FIRST, type: 'fact', importance: 3 },
      { id: 'c2', text: REWORDED, type: 'fact', importance: 4 },
    ];
    const asked: string[] = [];
    const result = await withRecheckAllowance({ take: (c) => { asked.push(c.id); return 'recheck_limit_reached'; } },
      () => scan(`${FIRST} ${HOURS}`, 'gemini', undefined, undefined, undefined, undefined, undefined, { grounding: 'parallel' }));
    expect(asked).toEqual(['s3']);
    expect(judged()).toHaveLength(2);
    expect(judged().some((p) => p.includes(`Claim: "${HOURS}"`))).toBe(false);
    expect(result.verifications.s3).toMatchObject({ status: 'skipped', sources: [], coverageRecheck: true, recheckNotChecked: 'recheck_limit_reached' });
    expect(result.degraded).toBe(false);
    expect(billingSummary(result.verifications)).toEqual({
      billedClaims: 2, unbilledClaims: 1, unbilled: [{ claimId: 's3', reason: 'recheck_limit_reached' }],
    });
  });

  it('a text with no sentence to check and no claim is still an empty scan, not an error', async () => {
    sdk.extracted = [];
    const est = await extractForFullScan('Thanks!', 'gemini');
    expect(est).toMatchObject({ claims: [], factClaims: 0, units: 0 });
  });
});
