/**
 * The claim extraction request is main's for every provider (no context asked).
 * Context comes from a second, separate call, made only for claims whose text
 * holds a reference word, one call per paragraph; a scan keeps only the fields
 * its paragraph check passes. The own-link mark is set by code from the
 * claim's source sentence. Claim text, coverage and the verify cap are the same
 * with context as without it. No network call is made: the Gemini SDK and fetch
 * are stubbed, and scan() runs on a registered fixture provider. Fixtures are synthetic.
 */
// Validates: context-fields pre-registration, items 1 to 3 (docs/research/2026-11-25-context-fields/PREREG.md)
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import type { Claim } from '../types';

const sdk = vi.hoisted(() => ({ requests: [] as any[], text: '[]', finishReason: 'STOP' }));
vi.mock('@google/genai', () => ({
  GoogleGenAI: class {
    models = {
      generateContent: async (req: any) => {
        sdk.requests.push(req);
        return { text: sdk.text, candidates: [{ finishReason: sdk.finishReason }], usageMetadata: {} };
      },
    };
  },
}));

import { extractClaims, extractClaimContext } from '../services/geminiService';
import { CONTEXT_FIELD_RULE, GEMINI_CONTEXT_CALL_SCHEMA, REFERENCE_WORDS, hasReferenceWord, hasFirstPersonWord, holdsOwnLink } from '../lib/claim-context';
import { createOpenAIProvider } from '../providers/openai_provider';
import { createClaudeProvider } from '../providers/claude_provider';
import { createPerplexityProvider } from '../providers/perplexity_provider';
import { registerProvider } from '../providers/registry';
import { scan, extractForFullScan, addClaimContext, markOwnLinks, CONTEXT_CALL_CLAIMS, CONTEXT_CALL_CONCURRENCY, CONTEXT_TEXT_CHARS } from '../cli/scan';

beforeEach(() => { sdk.requests = []; sdk.finishReason = 'STOP'; });

describe('the claim extraction request asks for no context', () => {
  it('gemini: no context in the response schema or the prompt', async () => {
    sdk.text = JSON.stringify([{ id: 'c1', text: 'Their spend rose 7%.', type: 'fact', importance: 3 }]);
    await extractClaims('The regional councils cut staff. Their spend rose 7%.', 'k');
    expect(sdk.requests).toHaveLength(1);
    const req = sdk.requests[0];
    expect(Object.keys(req.config.responseSchema.items.properties)).toEqual(['id', 'text', 'type', 'importance', 'citation']);
    expect(req.contents.parts[0].text).not.toMatch(/context|subject:/);
  });

  it('openai, claude and perplexity: no context in the prompt', async () => {
    const fetchMock = vi.fn(async (url: string) => ({
      ok: true, status: 200, statusText: 'OK',
      json: async () => (String(url).includes('anthropic')
        ? { content: [{ type: 'text', text: '[]' }], usage: {} }
        : { choices: [{ message: { content: '{"claims":[]}' } }], usage: {} }),
    }));
    vi.stubGlobal('fetch', fetchMock);
    try {
      await createOpenAIProvider('k').extractClaims('Some text to split.');
      await createClaudeProvider('k').extractClaims('Some text to split.');
      await createPerplexityProvider('k').extractClaims('Some text to split.');
    } finally {
      vi.unstubAllGlobals();
    }
    expect(fetchMock).toHaveBeenCalledTimes(3);
    for (const call of fetchMock.mock.calls) {
      const body = JSON.parse((call as any)[1].body);
      const content = body.messages[0].content;
      const text = typeof content === 'string' ? content : content.find((c: any) => typeof c.text === 'string').text;
      expect(text).not.toMatch(/context|subject:/);
    }
  });
});

describe('the context call (gemini)', () => {
  const PARA = 'The regional councils cut staff in 2024. Their spend rose 7% against the prior year.';

  it('one request with the paragraph and only the claims given, the context schema and the field rule', async () => {
    sdk.text = JSON.stringify([{ id: 'c2', subject: 'The regional councils' }]);
    const reply = await extractClaimContext(PARA, [{ id: 'c2', text: 'Their spend rose 7% against the prior year.' }], 'k');
    expect(reply).toEqual([{ id: 'c2', subject: 'The regional councils' }]);
    expect(sdk.requests).toHaveLength(1);
    const req = sdk.requests[0];
    expect(req.config.responseSchema).toEqual(GEMINI_CONTEXT_CALL_SCHEMA);
    const prompt: string = req.contents.parts[0].text;
    expect(prompt).toContain(CONTEXT_FIELD_RULE);
    expect(prompt).toContain(JSON.stringify(PARA));
    expect(prompt).toContain('{"id":"c2","text":"Their spend rose 7% against the prior year."}');
    expect(prompt).not.toContain('decompose');
  });

  it('a truncated reply throws; an empty reply is no fields; no claims means no call', async () => {
    sdk.text = '[{"id":"c2"';
    sdk.finishReason = 'MAX_TOKENS';
    await expect(extractClaimContext(PARA, [{ id: 'c2', text: 'Their spend rose.' }], 'k')).rejects.toThrow(/cut off/);
    sdk.finishReason = 'STOP';
    sdk.text = '';
    expect(await extractClaimContext(PARA, [{ id: 'c2', text: 'Their spend rose.' }], 'k')).toEqual([]);
    sdk.requests = [];
    expect(await extractClaimContext(PARA, [], 'k')).toEqual([]);
    expect(sdk.requests).toHaveLength(0);
  });
});

describe('reference words and first-person words (code, not the model)', () => {
  it('the fixed reference list, matched as whole words in any case', () => {
    expect(REFERENCE_WORDS).toEqual(['their', 'its', 'it', 'they', 'them', 'this', 'these', 'those', 'he', 'him', 'his', 'she', 'her', 'hers', 'that same day', 'the same day', 'the survey', 'the paper', 'the study', 'the report', 'I', 'we', 'our', 'ours', 'us', 'my', 'me']);
    for (const t of ['Their spend rose.', 'It rose 5%.', 'Sales fell THAT  SAME DAY.', 'The Survey found 40%.', 'I founded the firm.', 'Revenue at ours grew.', 'It\'s up 3%.']) {
      expect(hasReferenceWord(t)).toBe(true);
    }
    for (const t of ['The harbour bridge opened in 1932.', 'Item counts rose.', 'Theirs is a myth.', 'Sheds were rebuilt.', 'Hershey sold bars.', 'Mean usage fell.', 'Meteor showers peak in August.', 'A surveyor found 40%.']) {
      expect(hasReferenceWord(t)).toBe(false);
    }
  });

  it('first person: whole words outside quotation marks', () => {
    for (const t of ['We cut costs by 30%.', 'Agents in our fleet run daily.', 'I wrote 40 papers.', 'They hired me in 2019.', 'Revenue for us doubled.', 'We’re the largest supplier.', 'He said "fine" and we left.']) {
      expect(hasFirstPersonWord(t)).toBe(true);
    }
    for (const t of [
      'The CEO said "I will resign" in March.',
      'The memo read “we failed” twice.',
      'The banner read ‘our best year’ in 2023.',
      'The harbour bridge opened in 1932.',
      'US exports rose 4% in 2024.',
      'The ME/CFS cohort grew.',
      'The Phase I trial enrolled 300 patients.',
      'World War I ended in 1918.',
      'Traffic on I-95 fell 8%.',
      'The fee applies to renewals, i.e. annual plans.',
      'A.I. spending rose 40% in 2025.',
      'The work "Attention" by Vaswani, A., Polosukhin, I. (2017) exists as cited.',
      'The paper by Polosukhin, I. appeared in 2017.',
    ]) {
      expect(hasFirstPersonWord(t)).toBe(false);
    }
    // An unclosed quotation mark removes nothing; a straight single quote is not a quotation mark.
    expect(hasFirstPersonWord('The CEO said "I will resign in March.')).toBe(true);
    expect(hasFirstPersonWord("The memo read 'we failed' twice.")).toBe(true);
  });
});

// Live smoke, gold row G03: "we" inside a cjr.org URL made the coverage re-check claim first person.
describe('a word inside a URL is not the writer\'s word', () => {
  const G03 = "Columbia's Tow Center put [2,600 queries to eight AI search tools](https://www.cjr.org/tow_center/we-compared-eight-ai-search-engines-theyre-all-bad-at-citing-news.php) and found that they cited the wrong source.";

  it('the G03 sentence is not first person (the "we" is in the link target)', () => {
    expect(hasFirstPersonWord(G03)).toBe(false);
  });

  it('our, my, us, their, this in a markdown target, a bare URL or a www. host match neither check', () => {
    for (const t of [
      'Sales rose 5% [per the filing](https://example.org/our-results/my-data/us/their-report/this-year).',
      'Sales rose 5% (https://example.org/our-results/my-data/us/their-report/this-year).',
      'Sales rose 5% per www.our-my-us-their-this.example/report.',
      'Sales rose 5%](https://example.org/our/my/us/their/this).',
    ]) {
      expect(hasFirstPersonWord(t)).toBe(false);
      expect(hasReferenceWord(t)).toBe(false);
    }
  });

  it('the same words in the link TEXT still match', () => {
    expect(hasFirstPersonWord('Sales rose 5% [in our filing](https://example.org/report).')).toBe(true);
    expect(hasFirstPersonWord('Sales rose 5% [for us](https://example.org/report).')).toBe(true);
    expect(hasReferenceWord('Sales rose 5% [in their filing](https://example.org/report).')).toBe(true);
    expect(hasReferenceWord('Sales rose 5% [this year](https://example.org/report).')).toBe(true);
  });
});

describe('the own-link test', () => {
  it('a markdown link or a bare URL', () => {
    expect(holdsOwnLink('Fares rose 4%, per [the review](https://evidence.example/fares).')).toBe(true);
    expect(holdsOwnLink('Fares rose 4% (https://evidence.example/fares).')).toBe(true);
    expect(holdsOwnLink('Fares rose 4% (see www.evidence.example/fares).')).toBe(true);
    expect(holdsOwnLink('Fares rose 4% according to the review.')).toBe(false);
    expect(holdsOwnLink('Fares rose [4%] (in 2025).')).toBe(false);
  });

  it('marks the claims mapped to the sentence with its own link, and only those; a model-set mark is not trusted', () => {
    const text = 'Average fares rose 4% in 2025, according to [the fare review](https://evidence.example/fares). Station upgrades finished on schedule across the network. Ridership grew 6% (https://evidence.example/riders).';
    const claims: Claim[] = [
      { id: 'c1', text: 'Average fares rose 4% in 2025.', type: 'fact', importance: 3 },
      { id: 'c2', text: 'Station upgrades finished on schedule across the network.', type: 'fact', importance: 3 },
      { id: 'c3', text: 'Ridership grew 6%.', type: 'fact', importance: 3 },
      { id: 'c4', text: 'A rewritten claim that matches no sentence.', type: 'fact', importance: 3 },
    ];
    const marked = markOwnLinks(text, claims);
    expect(marked.map((c) => c.ownLink === true)).toEqual([true, false, true, false]);
    expect(marked[1]).toBe(claims[1]);
    expect(markOwnLinks('No links anywhere in this text at all.', claims)).toBe(claims);
  });
});

describe('a scan asks for the context of every claim, from the whole text', () => {
  const P1 = 'The Lakeside water board published an annual report in March.';
  const P2 = 'Their repair backlog fell by a third compared with the year before. Leak reports also dropped across the northern district.';
  const TEXT = `${P1}\n\n${P2}`;
  const base: Claim[] = [
    { id: 'c1', text: P1, type: 'fact', importance: 3 },
    { id: 'c2', text: 'Their repair backlog fell by a third compared with the year before.', type: 'fact', importance: 4 },
    { id: 'c3', text: 'Leak reports also dropped across the northern district.', type: 'fact', importance: 3 },
  ];
  let extracted: Claim[] = base;
  // The subject stands in the paragraph before c2's: kept. c3's time is in no part of the text: dropped.
  let contextReply: unknown = [
    { id: 'c2', subject: 'The Lakeside water board', baseline: 'the year before' },
    { id: 'c3', time: 'in the first quarter' },
  ];
  let contextError: Error | null = null;
  const contextCalls: Array<{ paragraph: string; claims: Array<{ id: string; text: string }> }> = [];
  const judged: Claim[] = [];
  let savedKey: string | undefined;

  beforeAll(() => {
    savedKey = process.env.GEMINI_API_KEY;
    process.env.GEMINI_API_KEY = 'fixture-unused';
    registerProvider('context-fixture', () => ({
      name: 'Context fixture',
      modelId: 'fixture-v1',
      extractClaims: async (): Promise<Claim[]> => extracted.map((c) => ({ ...c })),
      extractContext: async (paragraph: string, claims: Array<{ id: string; text: string }>) => {
        contextCalls.push({ paragraph, claims: claims.map((c) => ({ ...c })) });
        if (contextError) throw contextError;
        return contextReply;
      },
      verifyClaim: async (c: Claim) => { judged.push(c); return { claimId: c.id, status: 'supported', explanation: 'ok', sources: [] }; },
      generateCritiqueAndPrompt: async () => ({ critique: '', improvedPrompt: '' }),
    }) as never);
  });
  afterAll(() => { if (savedKey === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = savedKey; });
  beforeEach(() => {
    judged.length = 0;
    contextCalls.length = 0;
    contextError = null;
    extracted = base;
    contextReply = [
      { id: 'c2', subject: 'The Lakeside water board', baseline: 'the year before' },
      { id: 'c3', time: 'in the first quarter' },
    ];
  });

  it('scan(): one context call with the whole text and every claim; checked context reaches the claim and the verify call', async () => {
    const r = await scan(TEXT, 'context-fixture');
    expect(contextCalls).toEqual([{ paragraph: TEXT, claims: base.map((c) => ({ id: c.id, text: c.text })) }]);
    const byId = Object.fromEntries(r.claims.map((c) => [c.id, c]));
    expect(byId.c2.context).toEqual({ subject: 'The Lakeside water board', baseline: 'the year before' });
    expect(byId.c3).not.toHaveProperty('context');
    expect(byId.c1).not.toHaveProperty('context');
    expect(r.claims.map((c) => c.text)).toEqual(base.map((c) => c.text));
    expect(judged.find((c) => c.id === 'c2')?.context).toEqual({ subject: 'The Lakeside water board', baseline: 'the year before' });
  });

  // A true sentence with no word that points back was called false, because nobody asked what it was about.
  it('a sentence that reads as complete gets the name in the heading above it', async () => {
    const text = '## The Lind Lighthouse\n\nThe tower was raised in 1861.\n\nTwelve keepers lived there.';
    extracted = [{ id: 'c1', text: 'Twelve keepers lived there.', type: 'fact', importance: 3 }];
    contextReply = [{ id: 'c1', subject: 'The Lind Lighthouse', time: '1861' }];
    const r = await scan(text, 'context-fixture');
    expect(r.claims.find((c) => c.id === 'c1')?.context).toEqual({ subject: 'The Lind Lighthouse', time: '1861' });
  });

  it('a sentence the text holds twice is not asked about: nobody can tell which one is meant', async () => {
    const text = '## Northwind\n\nSales fell 10% in May.\n\n## Southwind\n\nSales fell 10% in May.\n\nCosts rose 4%.';
    extracted = [{ id: 'c1', text: 'Sales fell 10% in May.', type: 'fact', importance: 3 }, { id: 'c2', text: 'Costs rose 4%.', type: 'fact', importance: 3 }];
    contextReply = [{ id: 'c1', subject: 'Northwind' }, { id: 'c2', subject: 'Southwind' }];
    const r = await scan(text, 'context-fixture');
    expect(contextCalls.map((c) => c.claims.map((x) => x.id))).toEqual([['c2']]);
    expect(r.claims.find((c) => c.id === 'c1')).not.toHaveProperty('context');
    expect(r.claims.find((c) => c.id === 'c2')?.context).toEqual({ subject: 'Southwind' });
  });

  it('a context or own-link mark on the extraction reply is removed, never trusted', async () => {
    extracted = [base[0], base[1], { ...base[2], context: { subject: 'The Lakeside water board' }, ownLink: true }];
    const r = await scan(TEXT, 'context-fixture');
    const c3 = r.claims.find((c) => c.id === 'c3')!;
    expect(c3).not.toHaveProperty('context');
    expect(c3).not.toHaveProperty('ownLink');
  });

  it('an answer that gives no field: no claim carries context', async () => {
    const text = `${P1}\n\nLeak reports also dropped across the northern district.`;
    extracted = [base[0], base[2]];
    contextReply = [{ id: 'c1' }, { id: 'c3' }];
    const r = await scan(text, 'context-fixture');
    expect(contextCalls).toHaveLength(1);
    for (const c of r.claims) expect(c).not.toHaveProperty('context');
    for (const c of judged) expect(c).not.toHaveProperty('context');
  });

  it('a failed or malformed context call: the scan goes on and no claim carries context', async () => {
    contextError = new Error('provider 503');
    const failed = await scan(TEXT, 'context-fixture');
    // Asked once for all, then once as two halves, and no more.
    expect(contextCalls.map((c) => c.claims.map((x) => x.id))).toEqual([['c1', 'c2', 'c3'], ['c1', 'c2'], ['c3']]);
    for (const c of failed.claims) expect(c).not.toHaveProperty('context');
    contextError = null;
    for (const reply of [{ id: 'c2', baseline: 'the year before' }, 'text', null, [{ id: 'c2', baseline: 'the year before' }, { id: 'c2', baseline: 'the year before' }]]) {
      contextReply = reply;
      const r = await scan(TEXT, 'context-fixture');
      for (const c of r.claims) expect(c).not.toHaveProperty('context');
    }
  });

  it('a nearly empty answer is asked again as two halves, once, and what the first gave is kept', async () => {
    const text = `${P1}\n\n${Array.from({ length: 8 }, (_, i) => `Pump ${i + 1} ran for ${i + 11} hours.`).join(' ')}`;
    const claims: Claim[] = Array.from({ length: 8 }, (_, i) => ({ id: `c${i + 1}`, text: `Pump ${i + 1} ran for ${i + 11} hours.`, type: 'fact', importance: 3 }));
    const subject = P1.split(' ').slice(0, 3).join(' ');
    const run = async (answered: number[]) => { const asked: number[] = []; const out = await addClaimContext(text, claims, { extractContext: async (_t: string, cs: ReadonlyArray<{ id: string }>) => { const n = answered[asked.length] ?? 0; asked.push(cs.length); return cs.slice(0, n).map((c) => ({ id: c.id, subject })); } }); return { asked, got: out.filter((c) => c.context).length }; };
    expect(await run([1, 4, 4])).toEqual({ asked: [8, 4, 4], got: 8 });
    expect(await run([1, 0, 0])).toEqual({ asked: [8, 4, 4], got: 1 });
    expect(await run([3])).toEqual({ asked: [8], got: 3 });
  });

  it('the same sentence once plain and once bold counts as said twice', async () => {
    const text = '## Northwind\n\nSales fell 10% in May.\n\n## Southwind\n\n**Sales fell 10% in May.**';
    const asked: string[] = [];
    await addClaimContext(text, [{ id: 'c1', text: 'Sales fell 10% in May.', type: 'fact', importance: 3 }], { extractContext: async (_t: string, cs: ReadonlyArray<{ id: string }>) => { asked.push(...cs.map((c) => c.id)); return []; } });
    expect(asked).toEqual([]);
  });

  it('two claims with one id get no context: nobody can tell which one the answer is for', async () => {
    const twins: Claim[] = [{ ...base[0], id: 'c1' }, { ...base[2], id: 'c1' }];
    const out = await addClaimContext(TEXT, twins, { extractContext: async () => [{ id: 'c1', subject: 'The Lakeside water board' }] });
    for (const c of out) expect(c).not.toHaveProperty('context');
  });

  it('a long text: a call holds 15,000 characters before its first claim and its last claim in full', async () => {
    const filler = 'Quiet words fill this part of the report without a figure. '.repeat(200);
    const long = `Output rose 41% that year${', in every one of the northern harbours and their yards'.repeat(80)}.`;
    const text = `Lakeside report\n\n${filler.repeat(3)}\n\n## Region North\n\n${filler}\n\n${long}\n\n${filler.repeat(3)}`;
    let seen = '';
    await addClaimContext(text, [{ id: 'c1', text: long, type: 'fact', importance: 3 }], { extractContext: async (t: string) => { seen = t; return []; } });
    expect(long.length).toBeGreaterThan(3_000);
    expect(seen).toContain('## Region North');
    expect(seen).toContain(long);
    expect(seen.length).toBeLessThan(text.length);
  });

  it('a call that failed for all claims is answered for the half that works', async () => {
    const out = await addClaimContext(TEXT, base, {
      extractContext: async (_text: string, cs: ReadonlyArray<{ id: string }>) => {
        if (cs.length > 2 || cs[0]!.id === 'c1') throw new Error('cut off');
        return cs.map((c) => ({ id: c.id, subject: 'The Lakeside water board' }));
      },
    });
    expect(out.map((c) => c.context)).toEqual([undefined, undefined, { subject: 'The Lakeside water board' }]);
  });

  it('a long text goes in parts: each call holds the opening, the headings before its claims and the claims themselves', async () => {
    const filler = 'Quiet words fill this part of the report without a figure. '.repeat(500);
    const parts = Array.from({ length: 4 }, (_, i) => `## Region ${'ABCD'[i]}\n\nOutput rose ${i + 1}1% that year.\n\n${filler}`);
    const text = `The Lakeside water board, annual report\n\n${parts.join('\n\n')}`;
    expect(text.length).toBeGreaterThan(CONTEXT_TEXT_CHARS * 2);
    const claims: Claim[] = parts.map((_, i) => ({ id: `c${i + 1}`, text: `Output rose ${i + 1}1% that year.`, type: 'fact', importance: 3 }));
    const asked: Array<{ text: string; ids: string[] }> = [];
    const out = await addClaimContext(text, claims, {
      extractContext: async (part: string, cs: ReadonlyArray<{ id: string }>) => {
        asked.push({ text: part, ids: cs.map((c) => c.id) });
        return cs.map((c) => ({ id: c.id, subject: 'The Lakeside water board', scope: `Region ${'ABCD'[Number(c.id.slice(1)) - 1]}` }));
      },
    });
    expect(asked.flatMap((a) => a.ids).sort()).toEqual(['c1', 'c2', 'c3', 'c4']);
    for (const a of asked) {
      expect(a.text.length).toBeLessThanOrEqual(CONTEXT_TEXT_CHARS + 100);
      expect(a.text.startsWith('The Lakeside water board, annual report')).toBe(true);
    }
    expect(out.map((c) => c.context)).toEqual(['A', 'B', 'C', 'D'].map((r) => ({ subject: 'The Lakeside water board', scope: `Region ${r}` })));
  });

  describe('a scan that checks only some claims', () => {
    const many = Array.from({ length: CONTEXT_CALL_CLAIMS * 5 }, (_, i) => `Output rose ${i + 1}% against the year before in region ${i + 1}.`);
    const claimsOf = (list: string[]): Claim[] => list.map((t, i) => ({ id: `c${i + 1}`, text: t, type: 'fact' as const, importance: 2 }));
    const askedFor = async (list: string[], checked?: ReadonlySet<number>) => {
      const calls: Array<{ text: string; ids: string[] }> = [];
      const out = await addClaimContext(list.join(' '), claimsOf(list), { extractContext: async (t: string, cs: ReadonlyArray<{ id: string }>) => { calls.push({ text: t, ids: cs.map((c) => c.id) }); return cs.map((c) => ({ id: c.id, subject: 'Output' })); } }, checked);
      return { calls, out };
    };

    it('one call is enough: the same call with every claim, whatever is checked', async () => {
      const few = many.slice(0, CONTEXT_CALL_CLAIMS);
      expect((await askedFor(few, new Set([3]))).calls).toEqual((await askedFor(few)).calls);
      expect((await askedFor(few, new Set([3]))).calls).toHaveLength(1);
    });

    it('several calls would be needed: only the checked claims and those of the three sentences before each', async () => {
      const { calls, out } = await askedFor(many, new Set([1, 100]));
      expect(calls.map((c) => c.ids)).toEqual([['c1', 'c2', 'c98', 'c99', 'c100', 'c101']]);
      expect(calls[0]!.text).toBe(many.join(' '));
      expect(out[100]!.context).toEqual({ subject: 'Output' });
      expect(out[150]!.context).toBeUndefined();
      expect(out.map((c) => c.text)).toEqual(many);
    });

    it('nothing said about the checked ones, or a full check: every claim is asked about', async () => {
      expect((await askedFor(many)).calls.flatMap((c) => c.ids)).toHaveLength(many.length);
    });

    it('a checked claim that matches no sentence is asked about in its own part of a long text', async () => {
      const section = (name: string, n: number): string => `${name} annual report.\n\n${Array.from({ length: 90 }, (_, i) => `${name} shipped ${n + i} crates of dried fruit from the northern quay to the inland depot during that week of the season.`).join(' ')}`;
      const text = `${['Northwind Mills', 'Eastwind Mills', 'Southwind Mills', 'Westwind Mills'].map((n, k) => section(n, 1000 * (k + 1))).join('\n\n')} The number of people hurt at work dropped to 7777.`;
      expect(text.length).toBeGreaterThan(CONTEXT_TEXT_CHARS);
      const stated = text.split(/(?<=\.)\s+/).filter((t) => t.includes('shipped'));
      const claims = claimsOf([...stated, 'There were 7777 workplace injuries.']);
      const calls: Array<{ text: string; ids: string[] }> = [];
      await addClaimContext(text, claims, { extractContext: async (t: string, cs: ReadonlyArray<{ id: string }>) => { calls.push({ text: t, ids: cs.map((c) => c.id) }); return []; } }, new Set([0, claims.length - 1]));
      const own = calls.find((c) => c.ids.includes(`c${claims.length}`))!;
      expect(own.text).toContain('dropped to 7777');
      expect(own.text).toContain('Westwind Mills');
    });

    it('a claim far under its heading in a very long text still sees the heading, as it does when all are asked about', async () => {
      const filler = (name: string, n: number): string[] => Array.from({ length: n }, (_, i) => `${name} moved ${i + 100} crates of dried fruit from the northern quay to the inland depot in week ${i} of the season.`);
      const early = filler('Eastwind Mills', 120);
      const under = filler('It', 190);
      const text = `${early.join(' ')}\n\n## Lakeside Water Board, annual report 2023\n\n${under.join(' ')}`;
      const long = `${text} ${filler('The harbour', 120).join(' ')}`;
      expect(long.length).toBeGreaterThan(CONTEXT_TEXT_CHARS);
      const claims = claimsOf([...early, ...under, ...filler('The harbour', 120)]);
      // The whole list asks in groups of 40: this claim is near the end of one that begins 12,500 characters under the heading.
      const target = early.length + 158;
      expect(long.indexOf(under[158]!) - long.indexOf('## Lakeside')).toBeGreaterThan(15_000);
      const shown = async (checked?: ReadonlySet<number>): Promise<string[]> => {
        const texts: string[] = [];
        await addClaimContext(long, claims, { extractContext: async (t: string, cs: ReadonlyArray<{ id: string }>) => { if (cs.some((c) => c.id === `c${target + 1}`)) texts.push(t); return cs.map((c) => ({ id: c.id, subject: 'x' })); } }, checked);
        return texts;
      };
      const [all, few] = [await shown(), await shown(new Set([target]))];
      expect(all[0]).toContain('Lakeside Water Board');
      expect(few[0]).toContain('Lakeside Water Board');
    });

    it('scan(): eight checked of two hundred take one call; a full check and its estimate ask about all', async () => {
      const calls: number[] = [];
      registerProvider('long-text-fixture', () => ({
        name: 'Long text fixture', modelId: 'fixture-v1',
        extractClaims: async () => claimsOf(many).map((c, i) => ({ ...c, importance: i % 25 === 24 ? 3 : 2 })),
        extractContext: async (_t: string, cs: ReadonlyArray<{ id: string }>) => { calls.push(cs.length); return cs.map((c) => ({ id: c.id, subject: 'Output' })); },
        verifyClaim: async (c: Claim) => ({ claimId: c.id, status: 'supported', explanation: 'ok', sources: [] }),
        generateCritiqueAndPrompt: async () => ({ critique: '', improvedPrompt: '' }),
      }) as never);
      const saved = process.env.GEMINI_API_KEY; process.env.GEMINI_API_KEY = 'fixture-unused';
      try {
        const r = await scan(many.join(' '), 'long-text-fixture');
        expect(calls).toEqual([32]);
        const checkedIds = Object.keys(r.verifications);
        expect(checkedIds).toHaveLength(8);
        expect(r.claims.filter((c) => checkedIds.includes(c.id)).every((c) => c.context?.subject === 'Output')).toBe(true);
        calls.length = 0;
        await extractForFullScan(many.join(' '), 'long-text-fixture');
        expect(calls.reduce((a, b) => a + b, 0)).toBe(200);
      } finally { if (saved === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = saved; }
    });
  });

  it('CONTEXT_CALL_CLAIMS claims at most in one call, at most CONTEXT_CALL_CONCURRENCY calls at once', async () => {
    const sentences = Array.from({ length: CONTEXT_CALL_CLAIMS * 5 + 1 }, (_, i) => `Output rose ${i + 1}% against the year before in region ${i + 1}.`);
    const claims: Claim[] = sentences.map((p, i) => ({ id: `c${i + 1}`, text: p, type: 'fact', importance: 3 }));
    let inFlight = 0;
    let peak = 0;
    const asked: number[] = [];
    const out = await addClaimContext(sentences.join('\n\n'), claims, {
      extractContext: async (_text: string, cs: ReadonlyArray<{ id: string }>) => {
        inFlight += 1; peak = Math.max(peak, inFlight); asked.push(cs.length);
        await new Promise((r) => setTimeout(r, 5));
        inFlight -= 1;
        return cs.map((c) => ({ id: c.id, baseline: 'the year before' }));
      },
    });
    expect(asked).toEqual([...Array(5).fill(CONTEXT_CALL_CLAIMS), 1]);
    expect(peak).toBe(CONTEXT_CALL_CONCURRENCY);
    for (const c of out) expect(c.context).toEqual({ baseline: 'the year before' });
  });

  it('a provider without the context call gives no context and makes no call', async () => {
    const out = await addClaimContext(TEXT, base.map((c) => ({ ...c, context: { baseline: 'the year before' } })), {});
    for (const c of out) expect(c).not.toHaveProperty('context');
  });

  it('claims, coverage and the verify cap are the same with context as without it', async () => {
    contextReply = [];
    const plain = await scan(TEXT, 'context-fixture', undefined, undefined, undefined, undefined, undefined, { verifyCap: 2 });
    contextReply = [{ id: 'c2', baseline: 'the year before' }];
    const ctx = await scan(TEXT, 'context-fixture', undefined, undefined, undefined, undefined, undefined, { verifyCap: 2 });
    expect(ctx.claims.find((c) => c.id === 'c2')?.context).toEqual({ baseline: 'the year before' });
    const strip = (cs: Claim[]) => cs.map(({ context: _c, ...rest }) => rest);
    expect(strip(ctx.claims)).toEqual(plain.claims);
    expect(Object.keys(ctx.verifications)).toEqual(Object.keys(plain.verifications));
    expect(ctx.verification).toEqual(plain.verification);
  });

  it('extractForFullScan(): the same call and check, and the same units', async () => {
    const est = await extractForFullScan(TEXT, 'context-fixture');
    expect(contextCalls).toHaveLength(1);
    expect(est.claims.find((c) => c.id === 'c2')?.context).toEqual({ subject: 'The Lakeside water board', baseline: 'the year before' });
    expect(est.claims.find((c) => c.id === 'c3')).not.toHaveProperty('context');
    contextReply = [];
    const plain = await extractForFullScan(TEXT, 'context-fixture');
    expect(est.units).toBe(plain.units);
    expect(est.factClaims).toBe(plain.factClaims);
  });
});

// 24 Nov mock session, gold row G01: a first-person claim ("agents in our fleet") had no subject set,
// so the judge used another author's post. The context call's rule names first person and asks for the named speaker.
describe('context rule: first person', () => {
  it('asks the context call to set the subject for first-person claims from the speaker the text names', () => {
    expect(CONTEXT_FIELD_RULE).toMatch(/first person \(I, we, our, ours, us, my, me\)/);
    expect(CONTEXT_FIELD_RULE).toContain('copy the name of the person or organization the text says is speaking');
  });
});
