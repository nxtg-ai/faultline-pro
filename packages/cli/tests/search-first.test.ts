// Validates: GoPMO 1.18.11.36 (a check on the caller's own Gemini key searches first, then judges)
/**
 * verifyClaim with a Gemini key alone is two requests: a Google search that
 * only reports findings, then a judge with no search tool. Asked to do both at
 * once, the model often skipped the search. Each test sets what the first
 * search, the second search and the judge reply; the SDK is mocked at the
 * module boundary.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { requestKind, type GeminiRequest } from './gemini-search-judge.js';
import type { Claim } from '../types.js';

type Reply = Record<string, unknown> | Error;
const sdk = vi.hoisted(() => ({ requests: [] as unknown[], searches: [] as unknown[], judge: {} as unknown }));
vi.mock('@google/genai', () => ({
  GoogleGenAI: class {
    models = {
      generateContent: async (req: GeminiRequest) => {
        sdk.requests.push(req);
        const reply = (requestKind(req) === 'search' ? sdk.searches.shift() : sdk.judge) as Reply | undefined;
        if (reply === undefined) throw new Error('unexpected request');
        if (reply instanceof Error) throw reply;
        return reply;
      },
    };
  },
}));

import { SEARCH_REFUSED_EXPLANATION, verifyClaim } from '../services/geminiService.js';
import { captureUsage } from '../lib/usage-sink.js';
import { NO_SOURCE_EXPLANATION, isBillableVerdict } from '../lib/verdict-guard.js';

const CLAIM: Claim = { id: 'c1', text: 'Northwind opened its Harbour office in 2019.', type: 'fact', importance: 4 };
const FOUND = 'northwind.example: the Harbour office opened on 4 March 2019.';
const PAGE = { title: 'Northwind', uri: 'https://northwind.example/harbour' };

/** A search reply. Each reply has its own token counts, so a cost recorded for the wrong request shows. */
const search = (text: string, pages: unknown[], tokens: number, queries: string[] = [], finishReason = 'STOP') => ({
  text,
  usageMetadata: { promptTokenCount: tokens, candidatesTokenCount: tokens + 1 },
  candidates: [{
    finishReason,
    groundingMetadata: {
      groundingChunks: pages.map((web) => ({ web })), webSearchQueries: queries,
      searchEntryPoint: { renderedContent: `<div>${queries.join(',')}</div>` },
    },
  }],
});
const judge = (text: string, finishReason = 'STOP') => ({
  text, usageMetadata: { promptTokenCount: 700, candidatesTokenCount: 70 }, candidates: [{ finishReason }],
});
const SUPPORTED = '{"status":"supported","sourcesAddressClaim":true,"explanation":"Opened in March 2019."}';

const requests = () => sdk.requests as Array<GeminiRequest & { contents: string }>;
const kinds = () => requests().map(requestKind);
const run = () => captureUsage(() => verifyClaim(CLAIM, 'key'));
const legsOf = (legs: Awaited<ReturnType<typeof run>>['legs']) =>
  legs.map((l) => [l.callType, l.isGrounding, l.inputTokens, l.outputTokens, l.searchQueries]);

beforeEach(() => {
  sdk.requests = [];
  sdk.searches = [];
  sdk.judge = judge(SUPPORTED);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => { vi.restoreAllMocks(); });

describe('the search', () => {
  // 0.12.5 asked for "the exact figures, dates and names": some replies (3 of 16 for one sentence) were a bare list of them, and nothing for the judge to weigh.
  it('both wordings ask what each page says about the claim, in a full sentence', async () => {
    sdk.searches = [search('none', [], 100), search(FOUND, [PAGE], 200)];
    await run();
    const asked = requests().filter((r) => requestKind(r) === 'search').map((r) => r.contents);
    expect(asked).toHaveLength(2);
    for (const text of asked) expect(text).toMatch(/what it says about the claim, in a full sentence/);
  });

  it('a first search with a source is the only one', async () => {
    sdk.searches = [search(FOUND, [PAGE], 100), search('unused', [PAGE], 200)];
    const { result } = await run();
    expect(kinds()).toEqual(['search', 'judge']);
    expect(result).toMatchObject({ status: 'supported', explanation: 'Opened in March 2019.', sources: [PAGE] });
    expect(isBillableVerdict(result)).toBe(true);
  });

  it('asks only for findings: the claim is in it, no verdict is asked for', async () => {
    sdk.searches = [search(FOUND, [PAGE], 100)];
    await run();
    const [first] = requests();
    expect(first.contents).toContain(CLAIM.text);
    expect(first.contents).not.toMatch(/supported|contradicted|JSON/);
    expect(first.config!.responseSchema).toBeUndefined();
  });

  it.each([
    ['no page', []],
    ['only pages without an address', [{ title: 'No address' }, { title: 'Empty', uri: '' }]],
  ])('a first search with %s is asked again in other words, and the second one is used', async (_name, pages) => {
    sdk.searches = [search('from memory', pages, 100, ['first query']), search(FOUND, [PAGE], 200, ['second query'])];
    const { result } = await run();
    expect(kinds()).toEqual(['search', 'search', 'judge']);
    const [first, second, judged] = requests();
    expect(second.contents).not.toBe(first.contents);
    expect(second.contents).toContain(CLAIM.text);
    expect(judged.contents).toContain(FOUND);
    expect(judged.contents).not.toContain('from memory');
    expect(result.status).toBe('supported');
    expect(result.sources).toEqual([PAGE]);
    expect(result.webSearchQueries).toEqual(['second query']);
    expect(result.searchEntryPoint).toEqual({ renderedContent: '<div>second query</div>' });
  });

  it('no source after both: no judge request, and the claim is unverified, not billed', async () => {
    sdk.searches = [search('from memory', [], 100), search('from memory', [], 200)];
    const { result } = await run();
    expect(kinds()).toEqual(['search', 'search']);
    expect(result).toMatchObject({ status: 'unverified', noSourceAbstain: true, explanation: NO_SOURCE_EXPLANATION, sources: [] });
    expect(result.apiError).toBeUndefined();
    expect(isBillableVerdict(result)).toBe(false);
  });

  it.each([
    ['first', [search(FOUND, [PAGE], 100, [], 'MAX_TOKENS')], ['search']],
    ['second', [search('', [], 100), search('', [], 200, [], 'MAX_TOKENS')], ['search', 'search']],
  ])('a %s search cut at its ceiling reads as truncated, not as nothing found', async (_name, searches, sent) => {
    sdk.searches = searches;
    const { result, legs } = await run();
    expect(kinds()).toEqual(sent);
    expect(result).toMatchObject({ status: 'unverified', apiError: true, apiErrorReason: 'output_truncated', sources: [] });
    expect('noSourceAbstain' in result).toBe(false);
    // The cut search still cost money.
    expect(legs).toHaveLength(sent.length);
  });
});

describe('the context of a claim, in the search', () => {
  const ABOUT = 'the coastal branch';
  /** The two searches sent for a claim when the first brings no page. */
  const searchesFor = async (claim: Claim): Promise<string[]> => {
    sdk.requests = [];
    sdk.searches = [search('', [], 100), search(FOUND, [PAGE], 200)];
    await captureUsage(() => verifyClaim(claim, 'key'));
    expect(kinds()).toEqual(['search', 'search', 'judge']);
    return requests().slice(0, 2).map((r) => r.contents);
  };
  const RETURN = 'one line for each source, with its site and what it says about the claim, in a full sentence with its exact figures, dates and names.';
  const PLAIN = [
    `Search the web for evidence relevant to this claim. Return what you found: ${RETURN}\n\nClaim: "${CLAIM.text}"`,
    `Use Google Search now. Search query: ${CLAIM.text}\n\nReturn what the results say: ${RETURN}`,
  ];

  it('both wordings carry the terms the claim text lacks, and only those', async () => {
    // The claim's own text already names the office, so only the subject is added.
    expect(await searchesFor({ ...CLAIM, context: { subject: ABOUT, scope: 'Harbour office' } })).toEqual([
      `${PLAIN[0]}\nThe claim is about, copied from the text it was taken from: ${ABOUT}`,
      PLAIN[1].replace('Search query: ', `Search query: ${ABOUT} `),
    ]);
  });

  it.each<[string, Claim]>([
    ['no context', CLAIM],
    ['an empty context', { ...CLAIM, context: {} }],
    ['a context its own text already holds', { ...CLAIM, context: { scope: 'Harbour office', time: '2019' } }],
  ])('a claim with %s sends the plain wording', async (_name, claim) => {
    expect(await searchesFor(claim)).toEqual(PLAIN);
  });
});

describe('a search Google blocked or stopped', () => {
  const NOT_CHECKED = { status: 'unverified', apiError: true, apiErrorReason: 'provider_error', sources: [] };
  const noCandidate = { text: '', candidates: [], usageMetadata: {} };
  const blockedPrompt = { text: '', promptFeedback: { blockReason: 'SAFETY' }, candidates: [], usageMetadata: {} };

  it.each<[string, () => Record<string, unknown>]>([
    ['stopped for recitation, with a page and part of the text', () => search(FOUND, [PAGE], 100, [], 'RECITATION')],
    ['stopped by a safety filter, empty', () => search('', [], 100, [], 'SAFETY')],
    ['a page and no findings', () => search('  ', [PAGE], 100)],
    ['no candidate', () => noCandidate],
    ['a blocked prompt', () => blockedPrompt],
  ])('%s, twice: no judge, and the claim is not checked, never "no source found"', async (_name, reply) => {
    sdk.searches = [reply(), reply()];
    const { result } = await run();
    expect(kinds()).toEqual(['search', 'search']);
    expect(result).toMatchObject(NOT_CHECKED);
    expect('noSourceAbstain' in result).toBe(false);
    expect(isBillableVerdict(result)).toBe(false);
  });

  it('a stopped first search is asked again, and only the second one is judged', async () => {
    sdk.searches = [search('half of it', [{ title: 'Other', uri: 'https://other.example/' }], 100, [], 'RECITATION'), search(FOUND, [PAGE], 200)];
    const { result } = await run();
    expect(requests()[2].contents).not.toContain('half of it');
    expect(result).toMatchObject({ status: 'supported', sources: [PAGE] });
  });

  it('one search that ran and found nothing is a real "no source found"', async () => {
    sdk.searches = [search('from memory', [], 100), search('', [], 200, [], 'SAFETY')];
    expect((await run()).result).toMatchObject({ status: 'unverified', noSourceAbstain: true });
  });
});

describe('a search Google refuses with a 429, as it does for every search on a free key', () => {
  const quota = () => Object.assign(new Error('{"error":{"code":429,"message":"You exceeded your current quota, please check your plan and billing details.","status":"RESOURCE_EXHAUSTED"}}'), { status: 429 });

  it('not checked, one request, and the text names billing as well as the rate limit', async () => {
    sdk.searches = [quota()];
    const { result } = await run();
    expect(kinds()).toEqual(['search']);
    expect(result).toMatchObject({ status: 'unverified', apiError: true, apiErrorReason: 'rate_limited', explanation: SEARCH_REFUSED_EXPLANATION, sources: [] });
    expect(SEARCH_REFUSED_EXPLANATION).toMatch(/not part of Google's free tier: turn on billing/);
    expect(SEARCH_REFUSED_EXPLANATION).toMatch(/daily limit on searches at midnight Pacific/);
    expect(isBillableVerdict(result)).toBe(false);
  });

  it('a refused judge is an ordinary rate limit: the search did run', async () => {
    sdk.searches = [search(FOUND, [PAGE], 100)];
    sdk.judge = quota();
    const { result } = await run();
    expect(result.explanation).not.toBe(SEARCH_REFUSED_EXPLANATION);
    expect(result.apiError).toBe(true);
  });
});

describe('the mark that a search ran', () => {
  const OFF_TOPIC = '{"status":"supported","sourcesAddressClaim":false,"explanation":"Another office."}';
  it.each<[string, () => void]>([
    ['the findings were about something else', () => { sdk.searches = [search(FOUND, [PAGE], 100, ['q'])]; sdk.judge = judge(OFF_TOPIC); }],
    ['the search found no page', () => { sdk.searches = [search('', [], 100, ['q']), search('', [], 200, ['q'])]; }],
    ['the judge failed after it', () => { sdk.searches = [search(FOUND, [PAGE], 100)]; sdk.judge = new Error('503 overloaded'); }],
    ['all went well', () => { sdk.searches = [search(FOUND, [PAGE], 100)]; }],
  ])('stays when %s', async (_name, setUp) => {
    setUp();
    expect((await run()).result.searched).toBe(true);
  });

  it('is not there when the model answered from memory, or Google refused the search', async () => {
    sdk.searches = [search('from memory', [], 100), search('from memory', [], 200)];
    expect((await run()).result).not.toHaveProperty('searched');
    sdk.searches = [Object.assign(new Error('{"error":{"code":429,"status":"RESOURCE_EXHAUSTED"}}'), { status: 429 })];
    expect((await run()).result).not.toHaveProperty('searched');
  });
});

describe('the pages shown', () => {
  it('are the three most of the findings rest on, not the first three listed', async () => {
    const pages = ['a', 'b', 'c', 'd', 'e'].map((n) => ({ title: n, uri: `https://${n}.example/` }));
    const reply = search(FOUND, pages, 100);
    (reply.candidates[0].groundingMetadata as Record<string, unknown>).groundingSupports = [
      { groundingChunkIndices: [4, 2] }, { groundingChunkIndices: [4] }, { groundingChunkIndices: [99] }, {}, null,
    ];
    sdk.searches = [reply];
    expect((await run()).result.sources.map((s) => s.title)).toEqual(['e', 'c', 'a']);
  });
});

describe('the judge', () => {
  it('must say whether the findings address the claim, and "no" makes it not checkable', async () => {
    sdk.searches = [search(FOUND, [PAGE], 100)];
    sdk.judge = judge('{"status":"contradicted","sourcesAddressClaim":false,"explanation":"About another office."}');
    const { result } = await run();
    expect(requests()[1].config!.responseSchema.required).toContain('sourcesAddressClaim');
    expect(requests()[1].config!.responseSchema.properties).toHaveProperty('sourcesAddressClaim');
    expect(result).toMatchObject({ status: 'unverified', notCheckable: true });
    expect(isBillableVerdict(result)).toBe(false);
  });

  it('has no search tool, is held to one JSON object, and holds the claim and the findings', async () => {
    sdk.searches = [search(FOUND, [PAGE], 100)];
    await run();
    const judged = requests()[1];
    expect(judged.config!.tools).toBeUndefined();
    expect(judged.config!.responseMimeType).toBe('application/json');
    expect(judged.config!.responseSchema.type).toBe('OBJECT');
    expect(judged.config!.responseSchema.required).toContain('status');
    expect(judged.contents).toContain(`Claim: "${CLAIM.text}"`);
    expect(judged.contents).toContain(FOUND);
    expect(judged.contents).toContain('ONLY the search findings');
  });

  it.each([
    ['cut at its ceiling', judge(SUPPORTED, 'MAX_TOKENS'), 'output_truncated'],
    ['unreadable', judge('It looks right to me.'), 'provider_unparseable'],
  ])('a judge reply that is %s is not a verdict, and carries no source', async (_name, reply, reason) => {
    sdk.searches = [search(FOUND, [PAGE], 100, ['q'])];
    sdk.judge = reply;
    const { result, legs } = await run();
    expect(result).toMatchObject({ status: 'unverified', apiError: true, apiErrorReason: reason, sources: [] });
    expect('searchEntryPoint' in result).toBe(false);
    expect(legs).toHaveLength(2);
  });

  it('a judge request that fails is not checked; the search that ran is still recorded', async () => {
    sdk.searches = [search(FOUND, [PAGE], 100)];
    sdk.judge = new Error('503 overloaded');
    const { result, legs } = await run();
    expect(kinds()).toEqual(['search', 'judge']);
    expect(result).toMatchObject({ status: 'unverified', apiError: true, sources: [] });
    expect(result.provenance).toBeUndefined();
    expect(legs.map((l) => l.callType)).toEqual(['grounded-retrieve:gemini']);
  });
});

describe('what each request costs', () => {
  it('each search and the judge are recorded under their own name, with their own tokens and queries', async () => {
    sdk.searches = [search('', [], 100, ['a']), search(FOUND, [PAGE], 200, ['b', 'c'])];
    const { legs } = await run();
    expect(legsOf(legs)).toEqual([
      ['grounded-retrieve:gemini', true, 100, 101, 1],
      ['grounded-retrieve:gemini', true, 200, 201, 2],
      ['grounded-verify:gemini', false, 700, 70, undefined],
    ]);
  });

  it('two searches that found nothing are both recorded, and no judge is', async () => {
    sdk.searches = [search('', [], 100, ['a']), search('', [], 200)];
    const { legs } = await run();
    expect(legsOf(legs)).toEqual([
      ['grounded-retrieve:gemini', true, 100, 101, 1],
      ['grounded-retrieve:gemini', true, 200, 201, 0],
    ]);
  });
});
