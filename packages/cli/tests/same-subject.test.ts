// GoPMO 1.18.11.7.162: "contradicted" stands only on evidence about the same subject and time as the claim.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const generateContent = vi.fn();
vi.mock('@google/genai', () => ({ GoogleGenAI: class { models = { generateContent }; } }));

import { retrieveThenVerify } from '../cli/verify-runner';
import { isInventedLabel, isReadFromAddress, scan } from '../cli/scan';
import { registerProvider } from '../providers/registry';
import { sameSubjectAnswerOf, sameSubjectPrompt, claimQuestionOf, claimQuestionPrompt, secondOpinionOf, secondOpinionPrompt } from '../lib/claim-context';
import { isBillableVerdict, OTHER_SUBJECT_EXPLANATION, SUBJECT_UNKNOWN_EXPLANATION, KNOWN_RIGHT_NOTE, SECOND_OPINION_NOTE } from '../lib/verdict-guard';
import { onlyRounded } from '../lib/open-figure';
import { askClaimQuestion, askSameSubject, askSecondOpinion } from '../services/geminiService';
import { captureUsage } from '../lib/usage-sink';
import type { Claim, Source, VerificationResult } from '../types';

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

describe('a second opinion with its own search', () => {
  const FOUND: Source = { title: 'Mill register', uri: 'https://register.example/northwind', snippet: 'Northwind Mills: 12%.' };
  const Q = { question: 'What was the output growth of Northwind Mills in 2024?', queries: ['Northwind Mills output 2024'] };
  const setup = (over: { second?: unknown; same?: string; status?: VerificationResult['status']; found?: Source[]; failAt?: 'question' | 'search' | 'opinion' } = {}) => {
    const { second = { verdict: 'supported', fact: 'Output grew 12%.', sources: [FOUND] }, same = 'yes', status = 'contradicted', found = [FOUND], failAt } = over;
    const seen: Array<[string, unknown[]]> = [];
    const step = (name: string, at: string, value: unknown) => async (...a: unknown[]) => { seen.push([name, a]); if (failAt === at) throw new Error('503'); return value; };
    const provider = { name: 'judge', modelId: 'm', verifyClaimGrounded: async () => ({ claimId: 'c1', status, explanation: 'The report gives 3%.', sources: [SOURCE] }), askSameSubject: async () => same, askClaimQuestion: step('question', 'question', Q), askSecondOpinion: step('opinion', 'opinion', second) };
    return { seen, run: (c = claim) => retrieveThenVerify(c, provider as never, 'gemini', { ...(retriever as object), lookUp: step('search', 'search', found) } as never) };
  };

  it('holds the claim to be right against evidence about the same thing: mixed, never contradicted, its pages first', async () => {
    const r = await setup().run();
    expect(r).toMatchObject({ status: 'mixed', sources: [FOUND, SOURCE] });
    expect(r.explanation).toBe(`The report gives 3%. ${SECOND_OPINION_NOTE} It says: Output grew 12%.`);
  });

  it.each(['contradicted', 'unknown'])('%s: evidence about the same thing stands', async (verdict) => {
    expect(await setup({ second: { verdict, fact: 'x', sources: [] } }).run()).toMatchObject({ status: 'contradicted', sources: [SOURCE], explanation: 'The report gives 3%.' });
  });

  it.each(['supported', 'contradicted'])('%s with a page decides when the first evidence is about something else', async (verdict) => {
    expect(await setup({ same: 'no', second: { verdict, fact: 'Output grew 12%.', sources: [FOUND] } }).run()).toMatchObject({ status: verdict, sources: [FOUND], explanation: 'Output grew 12%.' });
  });

  it.each(['supported', 'contradicted'])('%s decides nothing when the text does not say what the claim is about: unverified', async (verdict) => {
    expect(await setup({ same: 'cannot tell', second: { verdict, fact: 'Another mill grew 12%.', sources: [FOUND] } }).run()).toMatchObject({ status: 'unverified', sources: [SOURCE], explanation: SUBJECT_UNKNOWN_EXPLANATION });
  });

  it('right only from what the model knows: mixed, and the note does not speak of a page', async () => {
    const r = await setup({ second: { verdict: 'supported', fact: 'It grew 12%.', sources: [] } }).run();
    expect(r).toMatchObject({ status: 'mixed', sources: [SOURCE], explanation: `The report gives 3%. ${KNOWN_RIGHT_NOTE} It says: It grew 12%.` });
  });

  it('every call has ended before the claim returns, also when the first question fails: no cost comes late', async () => {
    let ended = 0;
    const slow = (value: unknown) => async () => { await new Promise((r) => setTimeout(r, 15)); ended++; return value; };
    const provider = { name: 'judge', modelId: 'm', verifyClaimGrounded: async () => ({ claimId: 'c1', status: 'contradicted', explanation: 'x', sources: [SOURCE] }), askSameSubject: async () => { throw new Error('503'); }, askClaimQuestion: slow(Q), askSecondOpinion: slow({ verdict: 'unknown', fact: '', sources: [] }) };
    const r = await retrieveThenVerify(claim, provider as never, 'gemini', { ...(retriever as object), lookUp: slow([FOUND]) } as never);
    expect(r.apiError).toBe(true);
    expect(ended).toBe(3);
  });

  it.each([['supported', []], ['contradicted', []], ['unknown', [FOUND]]])('%s without a page of its own decides nothing: unverified', async (verdict, sources) => {
    expect(await setup({ same: 'no', second: { verdict, fact: 'known', sources } }).run()).toMatchObject({ status: 'unverified', sources: [SOURCE] });
  });

  it.each(['question', 'search', 'opinion'] as const)('a failed %s leaves the verdict to the first evidence', async (failAt) => {
    const r = await setup({ failAt }).run();
    expect(r.status).toBe('contradicted');
    expect(r.apiError).toBeUndefined();
  });

  it('a page that copies the text under check is no finding', async () => {
    const c = { ...claim, sourceSentences: [{ sentence: 'Output at Northwind Mills grew by twelve percent in 2024.', neighbours: ['It was the best year since the mill was opened in 1974.'] }] };
    const s = setup({ found: [{ title: 'Copy', uri: 'https://copy.example', snippet: 'Output at Northwind Mills grew by twelve percent in 2024. It was the best year since the mill was opened in 1974.' }] });
    await s.run(c);
    expect(s.seen.map(([n]) => n)).toEqual(['question', 'search']);
  });

  it('is asked about contradicted claims only, and sees neither the reason nor the first sources', async () => {
    for (const status of ['supported', 'mixed', 'unverified'] as const) { const s = setup({ status }); expect((await s.run()).status).toBe(status); expect(s.seen).toEqual([]); }
    const s = setup(); await s.run();
    expect(s.seen).toEqual([['question', [claim]], ['search', [Q.question, Q.queries]], ['opinion', [claim, [FOUND]]]]);
    const p = secondOpinionPrompt(claim, [FOUND]);
    expect(p).toContain('- Subject: Northwind Mills');
    expect(p).toContain('[1] Mill register\nhttps://register.example/northwind\nNorthwind Mills: 12%.');
    expect(p).not.toMatch(/Southwind|3%/);
    expect(claimQuestionPrompt(claim)).toContain('- Subject: Northwind Mills');
  });

  it('reads only its own answers, and only pages that were found', () => {
    expect(secondOpinionOf({ verdict: 'supported', fact: ' f ', sources: [1, 2, 0, '1'] }, [FOUND])).toEqual({ verdict: 'supported', fact: 'f', sources: [FOUND] });
    expect(secondOpinionOf({ verdict: 'unknown' }, [FOUND])).toEqual({ verdict: 'unknown', fact: '', sources: [] });
    for (const r of [{ verdict: 'mixed' }, {}, null, 'supported', []]) expect(secondOpinionOf(r, [FOUND])).toBeUndefined();
    expect(claimQuestionOf({ question: ' q? ', queries: ['a', ' ', 3, 'b', 'c', 'd'] })).toEqual({ question: 'q?', queries: ['a', 'b', 'c'] });
    for (const r of [{ question: '', queries: ['a'] }, { question: 'q', queries: [] }, null]) expect(claimQuestionOf(r)).toBeUndefined();
  });

  it('on Gemini: two calls without a search tool, both costs recorded', async () => {
    generateContent.mockReset();
    const reply = (text: string) => ({ text, candidates: [{ finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 200, candidatesTokenCount: 20 } });
    generateContent.mockResolvedValueOnce(reply(JSON.stringify(Q))).mockResolvedValueOnce(reply('{"fact":"x","verdict":"supported","sources":[1]}'));
    const { result, legs } = await captureUsage(async () => [await askClaimQuestion(claim, 'k'), await askSecondOpinion(claim, [FOUND], 'k')]);
    expect(result).toEqual([Q, { verdict: 'supported', fact: 'x', sources: [FOUND] }]);
    for (const [call] of generateContent.mock.calls) expect(call.config.tools).toBeUndefined();
    expect(legs.map((l) => [l.callType, l.isGrounding])).toEqual([['extraction', false], ['second-opinion:gemini', false]]);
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

  it('reads supported only on a page the second opinion found, with its fact; the figures alone never decide', async () => {
    const PAGE: Source = { title: 'Annual report', uri: 'https://report.example', snippet: 'up 10.3%' };
    const run = (text: string, explanation: string, verdict: string, pages: Source[]) => retrieveThenVerify({ ...claim, text }, { name: 'judge', modelId: 'm', verifyClaimGrounded: async () => ({ claimId: 'c1', status: 'contradicted', explanation, sources: [SOURCE] }), askSameSubject: async () => 'yes', askClaimQuestion: async () => ({ question: 'q', queries: ['q'] }), askSecondOpinion: async () => ({ verdict, fact: 'It rose 10.3%.', sources: pages }) } as never, 'gemini', { ...(retriever as object), lookUp: async () => [PAGE] } as never);
    expect(await run('Output rose 10.3%.', 'It rose 10%.', 'supported', [PAGE])).toMatchObject({ status: 'supported', explanation: 'It rose 10.3%.', sources: [PAGE] });
    expect((await run('Output rose 10.3%.', 'It fell 10%.', 'supported', [])).status).toBe('mixed');
    for (const [text, why] of [['Sales rose 10.3% in 2023.', 'Sales fell 10% in 2023.'], ['Net loss was $4.6 million.', 'It was a net profit of $5 million.'], ['Revenue was $1.4 billion.', 'Revenue was $1 billion.']]) {
      for (const verdict of ['contradicted', 'unknown']) expect((await run(text!, why!, verdict, [PAGE])).status).toBe('contradicted');
    }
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
    for (const t of ['Northwind news reference', 'Northwind report preview reference', 'Harbour statistics link']) expect(isInventedLabel(TEXT, t)).toBe(true);
    for (const t of ['Bees prefer wild sources.', 'The bridge is a rail link', 'Northwind has a reference']) expect(isInventedLabel(TEXT, t)).toBe(false);
    for (const t of ['Northwind cites source 3', 'The harbour was linked to source 2', 'Northwind relies on three sources.', 'The report cites 12 references.', 'Northwind counted 40 ships in 2025.', 'Oslo is linked to Bergen by 2 links']) expect(isInventedLabel(TEXT, t)).toBe(false);
  });

  const LINKED = 'The harbour counted 40 ships, and 86% of owners were asked. https://example.org/blog/harbour-gift-trends-2026| Mooring rose. [Port survey](https://example.org/a%20port-ownership-statistics) See example.com/news/quay-wall-report too.';

  it('words that stand only in an address are not a claim of the writer', () => {
    for (const t of ['harbour gift trends 2026', 'Harbour Gift Trends 2026.', 'port ownership statistics', 'quay wall report']) expect(isReadFromAddress(LINKED, t)).toBe(true);
  });

  it('words the text itself says, a claim that names an address, and words of neither, stay', () => {
    for (const t of ['The harbour counted 40 ships', 'Port survey', 'Mooring rose.', 'example.com/news/quay-wall-report exists', 'Example.com', 'Harbour trends rose in 2026', '', '...']) expect(isReadFromAddress(LINKED, t)).toBe(false);
    // Said in the text and again in the address: the writer's own words.
    expect(isReadFromAddress('Mooring fees rose 5%. https://example.org/mooring-fees-rose-5', 'Mooring fees rose 5%')).toBe(false);
  });

  it('an address ends at a table bar and at a quote mark: the next cell is the writer\'s', () => {
    for (const t of ['|https://example.org/a|Harbour fees rose 5% in Oslo|', '{"url":"https://example.org/a","text":"Harbour fees rose 5% in Oslo"}']) expect(isReadFromAddress(t, 'Harbour fees rose 5% in Oslo')).toBe(false);
  });

  it.each([
    ['The company closed its Oslo office last year (https://example.org/northwind-closed-oslo-office).', ['Northwind closed Oslo office'], 1],
    ['The company closed its Oslo office last year (https://example.org/northwind-closed-oslo-office). Its fleet grew to 40 ships in 2025.', ['Northwind closed Oslo office'], 1],
    ['Here is this week\'s reading for you all. The company closed its Oslo office last year (https://example.org/northwind-closed-oslo-office).', ['Northwind closed Oslo office'], 1],
    ['The company closed its Oslo office last year.\nSource: [Harbour News](https://example.org/northwind-closed-oslo-office)', ['Northwind closed Oslo office', { title: 'Harbour News' }], 1],
    ['https://example.org/harbour-gift-trends-2026', ['harbour gift trends 2026'], 0],
  ])('scan(): when that wording was the only fact, the text\'s own sentences are checked: %s', async (text, extracted, billed) => {
    registerProvider('only-address-fixture', () => ({
      name: 'Only address fixture', modelId: 'fixture-v1',
      extractClaims: async (): Promise<Claim[]> => extracted.map((t, i) => (typeof t === 'string' ? { id: `c${i + 1}`, text: t, type: 'fact', importance: 2 } : { id: `c${i + 1}`, text: `The work "${t.title}" exists as cited.`, type: 'fact', importance: 3, citation: t })),
      verifyClaim: async (c: Claim) => ({ claimId: c.id, status: 'supported', explanation: 'ok', sources: [] }),
      generateCritiqueAndPrompt: async () => ({ critique: '', improvedPrompt: '' }),
    }) as never);
    const saved = process.env.GEMINI_API_KEY; process.env.GEMINI_API_KEY = 'fixture-unused';
    try {
      const { claims } = await scan(text, 'only-address-fixture');
      expect(claims.map((c) => c.text)).not.toContain(extracted[0]);
      expect(claims.filter((c) => c.coverageRecheck !== true)).toHaveLength(billed);
      if (billed > 0) expect(claims.find((c) => c.coverageRecheck !== true)!.text).toContain('The company closed its Oslo office last year');
      if (text.includes('fleet')) expect(claims.some((c) => c.text.includes('40 ships') && c.coverageRecheck === true)).toBe(true);
    } finally { if (saved === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = saved; }
  });

  it('scan(): the address wording is dropped; a sentence whose only claim it was is checked as written', async () => {
    registerProvider('address-fixture', () => ({
      name: 'Address fixture', modelId: 'fixture-v1',
      extractClaims: async (): Promise<Claim[]> => ['The harbour counted 40 ships in 2025.', 'harbour gift trends 2026', 'Northwind buys Southwind'].map((text, i) => ({ id: `c${i + 1}`, text, type: 'fact', importance: 2 })),
      verifyClaim: async (c: Claim) => ({ claimId: c.id, status: 'supported', explanation: 'ok', sources: [] }),
      generateCritiqueAndPrompt: async () => ({ critique: '', improvedPrompt: '' }),
    }) as never);
    const saved = process.env.GEMINI_API_KEY; process.env.GEMINI_API_KEY = 'fixture-unused';
    try {
      const text = 'The harbour counted 40 ships in 2025. https://example.org/harbour-gift-trends-2026\n\nNorthwind bought Southwind for 3 million dollars. https://example.org/northwind-buys-southwind';
      const claims = (await scan(text, 'address-fixture')).claims.map((c) => c.text);
      expect(claims.filter((c) => /^harbour gift trends|^Northwind buys/i.test(c))).toEqual([]);
      expect(claims).toHaveLength(2);
      expect(claims[0]).toBe('The harbour counted 40 ships in 2025.');
      expect(claims[1]).toContain('Northwind bought Southwind for 3 million dollars.');
    } finally { if (saved === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = saved; }
  });
});
