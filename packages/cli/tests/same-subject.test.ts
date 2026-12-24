// GoPMO 1.18.11.7.162: "contradicted" stands only on evidence about the same subject and time as the claim.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const generateContent = vi.fn();
vi.mock('@google/genai', () => ({ GoogleGenAI: class { models = { generateContent }; } }));

import { retrieveThenVerify } from '../cli/verify-runner';
import { isInventedLabel, scan } from '../cli/scan';
import { registerProvider } from '../providers/registry';
import { sameSubjectAnswerOf, sameSubjectPrompt, witnessAnswerOf, witnessPrompt } from '../lib/claim-context';
import { isBillableVerdict, OTHER_SUBJECT_EXPLANATION, SUBJECT_UNKNOWN_EXPLANATION, WITNESS_NOTE } from '../lib/verdict-guard';
import { ROUNDED_NOTE, onlyRounded } from '../lib/open-figure';
import { askSameSubject, askWitness } from '../services/geminiService';
import { captureUsage } from '../lib/usage-sink';
import type { Claim, VerificationResult } from '../types';

const claim: Claim = { id: 'c1', text: 'Output rose 12% that year.', type: 'fact', importance: 3, context: { subject: 'Northwind Mills', time: '2024' } };
const SOURCE = { title: 'Southwind Mills annual report', uri: 'https://example.org/southwind', snippet: 'Output rose 3% in 2024.' };
const retriever = { name: 'fixture-search', retrieve: async () => [SOURCE] };

const judgeWith = (status: VerificationResult['status'], ask?: (...a: unknown[]) => Promise<unknown>, extra: Partial<VerificationResult> = {}) => {
  const asked: unknown[][] = [];
  const provider = {
    name: 'judge', modelId: 'judge-model',
    verifyClaimGrounded: async () => ({ claimId: 'c1', status, explanation: 'The report gives 3%.', sources: [SOURCE], ...extra }),
    ...(ask ? { askSameSubject: async (...a: unknown[]) => { asked.push(a); return ask(...a); } } : {}),
  };
  return { provider: provider as never, asked };
};

describe('the same-subject question', () => {
  it('yes: the claim stays contradicted, with the judge\'s words and sources', async () => {
    const { provider, asked } = judgeWith('contradicted', async () => 'yes');
    const r = await retrieveThenVerify(claim, provider, 'gemini', retriever as never);
    expect(r).toMatchObject({ status: 'contradicted', explanation: 'The report gives 3%.', sources: [SOURCE] });
    expect(asked).toEqual([[claim, 'The report gives 3%.', [SOURCE]]]);
  });

  it.each([['no', OTHER_SUBJECT_EXPLANATION], ['cannot tell', SUBJECT_UNKNOWN_EXPLANATION]])('%s: the claim reads unverified, keeps its sources and is not billed', async (answer, explanation) => {
    const { provider } = judgeWith('contradicted', async () => answer);
    const r = await retrieveThenVerify(claim, provider, 'gemini', retriever as never);
    expect(r).toMatchObject({ status: 'unverified', explanation, sources: [SOURCE], provenance: { retriever: 'fixture-search' } });
    expect(r.apiError).toBeUndefined();
    expect(isBillableVerdict(r)).toBe(false);
  });

  it('is asked with the sources the judge saw, never a copy of the customer\'s own text', async () => {
    const { provider, asked } = judgeWith('contradicted', async () => 'yes');
    const [a, b] = ['Output rose 12% that year, the best since the war.', 'The mill was rebuilt in brick after the great fire.'];
    const copy = { title: 'Our own page', uri: 'https://example.org/own', snippet: `${a} ${b}` };
    await retrieveThenVerify({ ...claim, text: a, sourceSentences: [{ sentence: a, neighbours: [b] }] } as Claim, provider, 'gemini', { name: 'fixture-search', retrieve: async () => [copy, SOURCE] } as never);
    expect(asked[0]![2]).toEqual([SOURCE]);
  });

  it('no answer: the claim was not checked, never called false', async () => {
    const { provider } = judgeWith('contradicted', async () => { throw new Error('503 provider down'); });
    const r = await retrieveThenVerify(claim, provider, 'gemini', retriever as never);
    expect(r).toMatchObject({ status: 'unverified', apiError: true });
    expect(isBillableVerdict(r)).toBe(false);
  });

  it.each(['supported', 'mixed', 'unverified'] as const)('%s: never asked', async (status) => {
    const { provider, asked } = judgeWith(status, async () => 'no');
    expect((await retrieveThenVerify(claim, provider, 'gemini', retriever as never)).status).toBe(status);
    expect(asked).toEqual([]);
  });

  it('a cited work is never asked about, and a provider that cannot ask keeps its verdict', async () => {
    const { provider, asked } = judgeWith('contradicted', async () => 'no');
    const work = { ...claim, citation: { title: 'The Slow Quay' } } as Claim;
    expect((await retrieveThenVerify(work, provider, 'gemini', retriever as never)).status).toBe('contradicted');
    expect(asked).toEqual([]);
    expect((await retrieveThenVerify(claim, judgeWith('contradicted').provider, 'openai', retriever as never)).status).toBe('contradicted');
  });

  it('the question holds the claim, what it is about, why it was called false and the evidence', () => {
    const p = sameSubjectPrompt(claim, 'The report gives 3%.', [SOURCE]);
    for (const part of ['"Output rose 12% that year."', '- Subject: Northwind Mills', '- Time: 2024', '"The report gives 3%."', '[1] Southwind Mills annual report (https://example.org/southwind)', 'Output rose 3% in 2024.']) expect(p).toContain(part);
    expect(sameSubjectPrompt({ text: 'Water boils at 90 C at sea level.' }, 'x', [])).toContain('says nothing more about it');
  });

  it('only the three answers count', () => {
    expect(sameSubjectAnswerOf({ same: 'yes' })).toBe('yes');
    expect(sameSubjectAnswerOf([{ same: 'cannot tell' }])).toBe('cannot tell');
    for (const reply of [{ same: 'maybe' }, {}, null, 'yes', []]) expect(sameSubjectAnswerOf(reply)).toBeUndefined();
  });
});

describe('the second witness: what the model knows itself', () => {
  const judge = (witness: () => Promise<unknown>, same = 'yes', explanation = 'The report gives 3%.', status: VerificationResult['status'] = 'contradicted') => {
    const seen: unknown[][] = [];
    return { seen, provider: { name: 'judge', modelId: 'm', verifyClaimGrounded: async () => ({ claimId: 'c1', status, explanation, sources: [SOURCE] }), askSameSubject: async () => same, askWitness: async (...a: unknown[]) => { seen.push(a); return witness(); } } as never };
  };
  const run = (p: ReturnType<typeof judge>) => retrieveThenVerify(claim, p.provider, 'gemini', retriever as never);

  it('knows the claim to be right: mixed, never contradicted, with the sources and a note', async () => {
    const r = await run(judge(async () => 'supported'));
    expect(r).toMatchObject({ status: 'mixed', sources: [SOURCE], explanation: `The report gives 3%. ${WITNESS_NOTE}` });
  });

  it.each(['contradicted', 'unknown'])('%s: the evidence stands', async (answer) => {
    expect((await run(judge(async () => answer))).status).toBe('contradicted');
  });

  it('that fails leaves the verdict to the evidence', async () => {
    const r = await run(judge(async () => { throw new Error('503'); }));
    expect(r.status).toBe('contradicted');
    expect(r.apiError).toBeUndefined();
  });

  it('cannot save evidence about something else: that stays unverified', async () => {
    expect((await run(judge(async () => 'supported', 'no'))).status).toBe('unverified');
  });

  it('is asked about contradicted claims only, and is shown neither the reason nor the sources', async () => {
    for (const s of ['supported', 'mixed', 'unverified'] as const) { const j = judge(async () => 'supported', 'yes', 'x', s); expect((await run(j)).status).toBe(s); expect(j.seen).toEqual([]); }
    const j = judge(async () => 'unknown'); await run(j);
    expect(j.seen).toEqual([[claim]]);
    const p = witnessPrompt(claim);
    expect(p).toContain('- Subject: Northwind Mills');
    expect(p).not.toMatch(/Southwind|3%|contradicted by/);
    expect(p).toContain('without searching');
  });

  it('only its three answers count', () => {
    for (const a of ['supported', 'contradicted', 'unknown']) expect(witnessAnswerOf({ verdict: a })).toBe(a);
    for (const r of [{ verdict: 'mixed' }, {}, null, 'supported', []]) expect(witnessAnswerOf(r)).toBeUndefined();
  });

  it('on Gemini: one call without a search tool, its cost recorded', async () => {
    generateContent.mockReset();
    generateContent.mockResolvedValue({ text: '{"known":"x","verdict":"supported"}', candidates: [{ finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 200, candidatesTokenCount: 20 } });
    const { result, legs } = await captureUsage(() => askWitness(claim, 'k'));
    expect(result).toBe('supported');
    expect(generateContent.mock.calls[0]![0].config.tools).toBeUndefined();
    expect(legs).toEqual([expect.objectContaining({ callType: 'witness:gemini', inputTokens: 200, outputTokens: 20, isGrounding: false })]);
  });
});

describe('a source that only rounds the text\'s figure', () => {
  it.each<[string, string]>([
    ['Fee revenue rose 10.3% to $5.323 billion.', 'The sources confirm $5.323 billion but state the increase was 10%, not 10.3%.'],
    ['The tower is 8,848.86 metres high.', 'Sources give 8,849 metres.'],
    ['Sales were $14.96 million.', 'The report says $15 million.'],
  ])('is no contradiction: %s', (text, why) => expect(onlyRounded(text, why)).toBe(true));

  it.each<[string, string]>([
    ['Fee revenue rose 10.3%.', 'The report gives 11%.'],
    ['Fee revenue rose 10.3% in 2024.', 'It rose 10%, and that was in 2023.'],
    ['Fee revenue rose 10.3% to $5.3 billion.', 'It rose 10% to $6.1 billion.'],
    ['Diluted earnings were $19.21.', 'Diluted earnings were $18.21.'],
    ['The mill has 10.3 hectares.', 'The mill has 10 workers.'],
    ['Fee revenue rose 10%.', 'The report gives 10.3%.'],
    ['Fee revenue rose.', 'It fell.'],
  ])('is not made of another figure: %s / %s', (text, why) => expect(onlyRounded(text, why)).toBe(false));

  it('reads supported, with a note', async () => {
    const provider = { name: 'judge', modelId: 'm', verifyClaimGrounded: async () => ({ claimId: 'c1', status: 'contradicted', explanation: 'It rose 10%.', sources: [SOURCE] }), askSameSubject: async () => 'yes' };
    const r = await retrieveThenVerify({ ...claim, text: 'Output rose 10.3%.' }, provider as never, 'gemini', retriever as never);
    expect(r).toMatchObject({ status: 'supported', explanation: `It rose 10%. ${ROUNDED_NOTE}` });
  });
});

describe('askSameSubject on Gemini', () => {
  const reply = (text: string, finishReason = 'STOP') => ({ text, candidates: [{ content: { parts: [{ text }] }, finishReason }], usageMetadata: { promptTokenCount: 900, candidatesTokenCount: 40, thoughtsTokenCount: 60 } });
  beforeEach(() => generateContent.mockReset());

  it('one call on the judge\'s model, held to the three answers, with its cost recorded', async () => {
    generateContent.mockResolvedValue(reply('{"claimIsAbout":"Northwind","evidenceIsAbout":"Southwind","same":"no"}'));
    const { result, legs } = await captureUsage(() => askSameSubject(claim, 'x', [SOURCE], 'k'));
    expect(result).toBe('no');
    expect(generateContent).toHaveBeenCalledTimes(1);
    expect(generateContent.mock.calls[0]![0].config.responseSchema.properties.same.enum).toEqual(['yes', 'no', 'cannot tell']);
    expect(legs).toEqual([expect.objectContaining({ callType: 'same-subject:gemini', inputTokens: 900, outputTokens: 100, isGrounding: false })]);
  });

  it('a rate limit on the judge goes to its fallback model, as for the judge itself', async () => {
    vi.resetModules();
    vi.stubEnv('FAULTLINE_GEMINI_MODEL', 'gemini-3.1-pro-preview'); vi.stubEnv('FAULTLINE_GEMINI_FALLBACK_MODEL', 'gemini-4-carbon');
    try {
      const fresh = await import('../services/geminiService');
      generateContent.mockRejectedValueOnce(Object.assign(new Error('{"error":{"code":429,"status":"RESOURCE_EXHAUSTED"}}'), { status: 429 })).mockResolvedValueOnce(reply('{"same":"yes"}'));
      await expect(fresh.askSameSubject(claim, 'x', [SOURCE], 'k')).resolves.toBe('yes');
      expect(generateContent.mock.calls.map((c) => c[0].model)).toEqual(['gemini-3.1-pro-preview', 'gemini-4-carbon']);
    } finally { vi.unstubAllEnvs(); }
  });

  it.each([['an answer outside the three', reply('{"same":"perhaps"}')], ['no JSON', reply('no idea')], ['a cut-off reply', reply('{"same":"no"}', 'MAX_TOKENS')]])('%s: rejects, so the claim reads not checked', async (_name, r) => {
    generateContent.mockResolvedValue(r);
    await expect(askSameSubject(claim, 'x', [SOURCE], 'k')).rejects.toThrow();
  });
});

describe('a bare address never becomes a claim with a label of ours', () => {
  const TEXT = 'Northwind Harbour Office counted 40 ships in 2025.\n\nhttps://example.org/a\nhttps://example.org/b\n\nSource 2 is a leaflet.';

  it('scan(): the label is dropped, the statement stays', async () => {
    registerProvider('label-fixture', () => ({
      name: 'Label fixture', modelId: 'fixture-v1',
      extractClaims: async (): Promise<Claim[]> => ['Northwind Harbour Office counted 40 ships in 2025.', 'Northwind reference 1', 'Harbour Office link'].map((text, i) => ({ id: `c${i + 1}`, text, type: 'fact', importance: 2 })),
      verifyClaim: async (c: Claim) => ({ claimId: c.id, status: 'supported', explanation: 'ok', sources: [] }),
      generateCritiqueAndPrompt: async () => ({ critique: '', improvedPrompt: '' }),
    }) as never);
    const saved = process.env.GEMINI_API_KEY; process.env.GEMINI_API_KEY = 'fixture-unused';
    try {
      const claims = (await scan(TEXT, 'label-fixture')).claims.map((c) => c.text);
      expect(claims).toContain('Northwind Harbour Office counted 40 ships in 2025.');
      expect(claims.filter((c) => /reference 1|office link/i.test(c))).toEqual([]);
    } finally { if (saved === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = saved; }
  });

  it('a statement, and a label the text itself holds, are not such a label', () => {
    expect(isInventedLabel(TEXT, 'Northwind reference 1')).toBe(true);
    expect(isInventedLabel(TEXT, 'Reference 2')).toBe(true);
    for (const t of ['United Nations source 1', 'Harbour Office source #1']) expect(isInventedLabel(TEXT, t)).toBe(true);
    expect(isInventedLabel(TEXT, 'Source 2')).toBe(false);
    expect(isInventedLabel(TEXT, 'Northwind harbour report source 1')).toBe(true);
    for (const t of ['Northwind cites source 3', 'The harbour was linked to source 2', 'Northwind relies on three sources.', 'The report cites 12 references.', 'Northwind counted 40 ships in 2025.', 'Oslo is linked to Bergen by 2 links']) expect(isInventedLabel(TEXT, t)).toBe(false);
  });
});
