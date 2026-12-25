// @vitest-environment node
/**
 * Byte identity for a claim without context, and the context case beside it.
 *
 * tests/fixtures/main-verify-requests.json was captured from main (e370fa4),
 * which has no context code, through scripts/lib/request-capture.mjs:
 * the exact Parallel search request and Gemini judge request the engine sends
 * for three claims on the parallel grounding path. Its google cases were captured
 * the same way from feat/search-first (94fb00b), which has no context code either:
 * there a check is a Google search, the same search in other words when the first
 * brings no page, and a judge request. A claim without context must still produce
 * exactly those bytes. The context case must not: each search carries the context
 * terms and the judge prompt the context block, and nothing else moves.
 *
 * Also: the Parallel search cache keys a search with context terms apart from
 * the claim text alone, and keys a search without them exactly as on main.
 *
 * tests/fixtures/main-scan-requests.json holds every request a whole scan sent
 * on origin/main (extraction, searches, judges), captured from main's own engine
 * code by scripts/lib/request-capture.mjs captureScanRequests. A paragraph whose
 * claims have no reference word must send exactly those requests and no context
 * call; the own-link line appears only for a claim whose sentence links its source.
 *
 * Changed in both fixtures since the capture, by replacing exactly these and nothing else
 * (2026-12-24, GoPMO 1.18.11.7.162): the rule of the parallel judge (KNOWING_JUDGE_RULE), the
 * two Google search wordings of 0.12.6, and a link in a Parallel search, now read as its text.
 */
// Validates: context-fields pre-registration, items 4, 5 and 6 (docs/research/2026-11-25-context-fields/PREREG.md)
import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fixture from './fixtures/main-verify-requests.json';
import scanFixture from './fixtures/main-scan-requests.json';

// Module-level model constants are read at import: set them before the engine loads.
process.env.FAULTLINE_GEMINI_MODEL = fixture.geminiModel;
delete process.env.FAULTLINE_GEMINI_FALLBACK_MODEL;
delete process.env.FAULTLINE_PARALLEL_MODE;
delete process.env.FAULTLINE_GEMINI_EXTRACTION_MODEL;
delete process.env.FAULTLINE_GEMINI_EXTRACTION_FALLBACK_MODEL;
delete process.env.FAULTLINE_GROUNDING;

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

type Capture = typeof import('../../../scripts/lib/request-capture.mjs');
let capture: Capture;
let engine: Awaited<ReturnType<Capture['loadEngine']>>;

beforeAll(async () => {
  capture = await import('../../../scripts/lib/request-capture.mjs');
  engine = await capture.loadEngine(REPO_ROOT);
});

const bodyOf = (serialised: string) => JSON.parse(serialised.slice(serialised.indexOf('\n') + 1));
const promptOf = (serialised: string): string => bodyOf(serialised).contents[0].parts[0].text;

describe('a claim without context sends the bytes the engine sent before there was context', () => {
  it('the fixture holds the search and the judge for every parallel case, and both searches and the judge for every google case', () => {
    expect(fixture.capturedFrom).toBe('main e370fa4');
    expect(fixture.googleCapturedFrom).toMatch(/^feat\/search-first [0-9a-f]{7}$/);
    expect(fixture.cases.map((c) => c.grounding)).toEqual(['parallel', 'google', 'parallel', 'google', 'parallel', 'google']);
    const gemini = new RegExp(`^POST https://generativelanguage\\.googleapis\\.com/v1beta/models/${fixture.geminiModel}:generateContent\\n`);
    for (const c of fixture.cases) {
      expect(c.judge).toMatch(gemini);
      expect(bodyOf(c.judge).tools).toBeUndefined();
      if (c.grounding === 'parallel') {
        expect(c.search).toMatch(/^POST https:\/\/api\.parallel\.ai\/v1\/search\n/);
        continue;
      }
      expect(c.searchAgain).not.toBe(c.search);
      for (const search of [c.search, c.searchAgain!]) {
        expect(search).toMatch(gemini);
        expect(bodyOf(search).tools).toEqual([{ googleSearch: {} }]);
        expect(promptOf(search)).toContain(c.claim.text);
      }
    }
  });

  for (const c of fixture.cases) {
    it(`${c.claim.id} on ${c.grounding}: ${c.grounding === 'google' ? 'both searches and the judge request are byte-identical to feat/search-first' : 'search and judge request are byte-identical to main'}`, async () => {
      const got = await capture.captureClaimRequests(engine, c.claim, { grounding: c.grounding, parallelMode: 'advanced' });
      expect(got.requests).toBe(c.grounding === 'google' ? 3 : 2);
      expect(got.search).toBe(c.search);
      expect(got.searchAgain).toBe(c.searchAgain ?? null);
      expect(got.judge).toBe(c.judge);
      expect(got.judgeSha).toBe(capture.sha256(c.judge));
    });
  }

  it('an empty context object is no context', async () => {
    for (const c of fixture.cases.slice(0, 2)) {
      const got = await capture.captureClaimRequests(engine, { ...c.claim, context: {} }, { grounding: c.grounding });
      expect(got.search).toBe(c.search);
      expect(got.searchAgain).toBe(c.searchAgain ?? null);
      expect(got.judge).toBe(c.judge);
    }
  });

  it('a context whose every field the claim text already holds changes the judge prompt but not the search', async () => {
    for (const c of fixture.cases.slice(0, 2)) { // "The harbour bridge opened to traffic in 1932."
      const got = await capture.captureClaimRequests(engine, { ...c.claim, context: { time: '1932' } }, { grounding: c.grounding });
      expect(got.search).toBe(c.search);
      expect(got.searchAgain).toBe(c.searchAgain ?? null);
      expect(got.judge).not.toBe(c.judge);
      expect(promptOf(got.judge!)).toContain('- Time: 1932');
    }
  });
});

describe('a claim with context', () => {
  const ctx = { subject: 'the city transport board', scope: 'commuter services' };

  it('parallel: the search adds the terms to the objective and as one more query; the judge prompt adds the block', async () => {
    const c = fixture.cases[0];
    const got = await capture.captureClaimRequests(engine, { ...c.claim, context: ctx }, { grounding: 'parallel' });
    const main = bodyOf(c.search!);
    const search = bodyOf(got.search!);
    expect(search.objective).toBe(main.objective.replace('1932."', '1932." (context from the text it was taken from: the city transport board commuter services)'));
    expect(search.search_queries).toEqual([...main.search_queries, 'city transport board commuter services']);
    expect({ ...search, objective: undefined, search_queries: undefined }).toEqual({ ...main, objective: undefined, search_queries: undefined });

    const prompt = promptOf(got.judge!);
    const block = '\n\n    CONTEXT RULE: the claim was taken from a longer text. Judge it as applying to this context, copied from that text:\n'
      + '    - Subject: the city transport board\n    - Scope: commuter services\n'
      + '    Evidence about a different subject, scope, time or baseline neither supports nor contradicts the claim.';
    expect(prompt).toContain(block);
    // Remove the block and the prompt is main's, byte for byte: nothing else moved.
    expect(prompt.replace(block, '')).toBe(promptOf(c.judge!));
    expect(prompt).not.toContain('When you search');
  });

  it('parallel: a claim of more than 12 content words still sends the context terms in its queries', async () => {
    const c = fixture.cases[2];
    const main = bodyOf(c.search!);
    expect(main.search_queries).toHaveLength(2);
    expect(main.search_queries.join(' ')).not.toContain('quarter');
    const got = await capture.captureClaimRequests(engine, { ...c.claim, context: { scope: 'commuter services' } }, { grounding: 'parallel' });
    expect(bodyOf(got.search!).search_queries).toEqual([...main.search_queries, 'commuter services']);
  });

  it('google: both searches add only the terms, and the judge prompt adds only the block', async () => {
    const c = fixture.cases[1];
    const got = await capture.captureClaimRequests(engine, { ...c.claim, context: ctx }, { grounding: 'google' });
    const terms = 'the city transport board commuter services';
    const added: Array<[string, string, string]> = [
      [got.search!, c.search, `\nThe claim is about, copied from the text it was taken from: ${terms}`],
      [got.searchAgain!, c.searchAgain!, `${terms} `],
      [got.judge!, c.judge, '\n\n    CONTEXT RULE: the claim was taken from a longer text. Judge it as applying to this context, copied from that text:\n'
        + '    - Subject: the city transport board\n    - Scope: commuter services\n'
        + '    Evidence about a different subject, scope, time or baseline neither supports nor contradicts the claim.'],
    ];
    for (const [sent, plain, addition] of added) {
      const prompt = promptOf(sent);
      expect(prompt.split(addition)).toHaveLength(2);
      // Take the addition out and the prompt is the one without context, byte for byte.
      expect(prompt.replace(addition, '')).toBe(promptOf(plain));
      // The rest of the request (model, tools, config) is too.
      expect(sent.slice(0, sent.indexOf('\n'))).toBe(plain.slice(0, plain.indexOf('\n')));
      expect({ ...bodyOf(sent), contents: undefined }).toEqual({ ...bodyOf(plain), contents: undefined });
    }
  });
});

describe('the Parallel search cache key is the full search query', () => {
  let dir: string;
  afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

  it('without context terms the key is main\'s (mode and claim text); with them it is the whole request', async () => {
    const { CachedParallelSearchRetriever } = await import('../providers/parallel_search_cache');
    dir = mkdtempSync(path.join(tmpdir(), 'ctx-cache-'));
    const r = new CachedParallelSearchRetriever('k', { dir, mode: 'read' }, { mode: 'advanced' });
    const text = 'The harbour bridge opened to traffic in 1932.';
    const mainKey = createHash('sha256').update(`advanced\n${text}`).digest('hex');
    expect(r.cacheFile(text)).toBe(path.join(dir, `${mainKey}.json`));
    expect(r.cacheFile(text, '')).toBe(r.cacheFile(text));
    const withTerms = r.cacheFile(text, 'the city transport board');
    expect(withTerms).not.toBe(r.cacheFile(text));
    expect(withTerms).toBe(path.join(dir, `${createHash('sha256').update(`request\n${JSON.stringify(r.requestBody(text, 'the city transport board'))}`).digest('hex')}.json`));
    expect(r.cacheFile(text, 'another board')).not.toBe(withTerms);
  });

  it('a search with context never reads the reply stored for the claim text alone', async () => {
    const { CachedParallelSearchRetriever, RetrievalCacheMiss } = await import('../providers/parallel_search_cache');
    const { retrieveThenVerify } = await import('../cli/verify-runner');
    dir = mkdtempSync(path.join(tmpdir(), 'ctx-cache-'));
    const r = new CachedParallelSearchRetriever('k', { dir, mode: 'read' }, { mode: 'advanced' });
    const text = 'The harbour bridge opened to traffic in 1932.';
    writeFileSync(r.cacheFile(text), JSON.stringify({ results: [{ url: 'https://evidence.example/cached', title: 'Cached', excerpts: ['x'] }] }));
    expect(readdirSync(dir)).toHaveLength(1);

    // The stored reply serves the claim without context ...
    expect((await r.retrieve(text)).map((s) => s.uri)).toEqual(['https://evidence.example/cached']);
    // ... and not the same claim with context: read mode misses, so nothing is searched.
    await expect(r.callAPI(text, 'the city transport board')).rejects.toBeInstanceOf(RetrievalCacheMiss);

    const judge = { name: 'judge', modelId: 'judge-model', verifyClaimGrounded: async () => ({ claimId: 'c1', status: 'supported' as const, explanation: 'x', sources: [] }) };
    const plain = await retrieveThenVerify({ id: 'c1', text, type: 'fact', importance: 3 }, judge as never, 'gemini', r);
    expect(plain.apiError).toBeUndefined();
    const withContext = await retrieveThenVerify({ id: 'c1', text, type: 'fact', importance: 3, context: { subject: 'the city transport board' } }, judge as never, 'gemini', r);
    expect(withContext.apiError).toBe(true);
    expect(existsSync(r.cacheFile(text, 'the city transport board'))).toBe(false);
  });
});

// ── Gated context ────────────────────────────────────────────────────────────
// tests/fixtures/main-scan-requests.json holds every request a whole scan sends on
// origin/main (e370fa4), captured through scripts/lib/request-capture.mjs
// captureScanRequests from main's own engine code with a transport that sends nothing.

const OWN_LINK_LINE = '\n\n    This sentence cites its own source. If that source gives a different number for the same thing, the claim is contradicted, not mixed.';
const CONTEXT_BLOCK = /\n\n {4}CONTEXT RULE:[\s\S]*?neither supports nor contradicts the claim\./;
const NORTHWIND_P1 = 'Northwind Rail reported a record winter season across the coastal routes. Their ticket revenue rose 9% against the previous winter.';

describe('a whole scan: extraction is main\'s; one context call holds the text and its claims', () => {
  it('the fixture was captured from main, on the same model, with no context call', () => {
    expect(scanFixture.capturedFrom).toMatch(/^origin\/main [0-9a-f]{7}$/);
    expect(scanFixture.geminiModel).toBe(fixture.geminiModel);
    expect(scanFixture.cases.map((c) => c.name)).toEqual(['no-reference-word', 'reference-word-and-own-link']);
    for (const c of scanFixture.cases) {
      expect(c.extraction).toHaveLength(1);
      expect(c.context).toEqual([]);
      expect(c.judge.length).toBeGreaterThan(0);
      expect(c.search).toHaveLength(c.judge.length);
    }
  });

  it('claims with nothing to add: one context call, and with no answer the extraction, search and judge requests are main\'s', async () => {
    const c = scanFixture.cases[0];
    const got = await capture.captureScanRequests(engine, c.text, c.extractionReply);
    expect(got.extraction).toEqual(c.extraction);
    expect(got.context).toHaveLength(1);
    expect(promptOf(got.context[0])).toContain('The harbour bridge opened to traffic in 1932');
    expect(got.search).toEqual(c.search);
    expect(got.judge).toEqual(c.judge);
    // The extraction request asks for no context at all.
    expect(got.extraction[0]).not.toMatch(/context|subject:|\\"subject\\"/i);
  });

  it('a checked field: extraction is still main\'s, and only that claim\'s search and judge change', async () => {
    const c = scanFixture.cases[1];
    const contextReply = JSON.stringify([{ id: 'c2', subject: 'Northwind Rail', baseline: 'the previous winter', time: 'in the 2025 season' }]);
    const got = await capture.captureScanRequests(engine, c.text, c.extractionReply, { contextReply });
    expect(got.extraction).toEqual(c.extraction);

    expect(got.context).toHaveLength(1);
    const asked = promptOf(got.context[0]);
    expect(asked).toContain(`Text: ${JSON.stringify(c.text)}`);
    expect(asked).toContain('{"id":"c2","text":"Their ticket revenue rose 9% against the previous winter."}');

    // Searches: every claim but c2 sends main's; c2's adds the checked subject and not the invented time.
    const isC2 = (s: string) => s.includes('Their ticket revenue');
    expect(got.search.filter((s) => !isC2(s))).toEqual(c.search.filter((s) => !isC2(s)));
    const c2 = got.search.filter(isC2);
    expect(c2).toHaveLength(1);
    expect(bodyOf(c2[0]).objective).toContain('(context from the text it was taken from: Northwind Rail)');
    expect(c2[0]).not.toContain('2025 season');

    // Judges: with the context block and the own-link line taken out, each is main's.
    const prompts = got.judge.map(promptOf);
    expect(prompts.map((p) => p.replace(CONTEXT_BLOCK, '').replace(OWN_LINK_LINE, '')).sort()).toEqual(c.judge.map(promptOf).sort());
    for (const p of prompts) {
      expect(CONTEXT_BLOCK.test(p)).toBe(p.includes('Their ticket revenue'));
      // The line is in the judge of every claim from the sentence with its own link, and in no other.
      expect(p.includes(OWN_LINK_LINE)).toBe(p.includes('Average fares rose 4%'));
    }
    expect(prompts.filter((p) => p.includes(OWN_LINK_LINE)).length).toBeGreaterThan(0);
    const changed = (j: string) => /Their ticket revenue|Average fares/.test(promptOf(j));
    expect(got.judge.filter((j) => !changed(j))).toEqual(c.judge.filter((j) => !changed(j)));
    expect(got.judge.filter((j) => !changed(j)).length).toBeGreaterThan(0);
  });

  const SENTENCE_BEFORE = 'Northwind Rail reported a record winter season across the coastal routes.';
  /** c2 ("Their ticket revenue ...") leans on the sentence before it; every other request is main's. */
  const onlyC2HasTheSentenceBefore = (got: { search: string[]; judge: string[] }, c: { search: string[]; judge: string[] }): void => {
    const isC2 = (s: string) => s.includes('Their ticket revenue');
    expect(got.search.filter((s) => !isC2(s))).toEqual(c.search.filter((s) => !isC2(s)));
    expect(got.search.filter(isC2).map((s) => bodyOf(s).objective)).toEqual([expect.stringContaining(`(context from the text it was taken from: ${SENTENCE_BEFORE})`)]);
    const prompts = got.judge.map(promptOf);
    expect(prompts.map((p) => p.replace(CONTEXT_BLOCK, '').replace(OWN_LINK_LINE, '')).sort()).toEqual(c.judge.map(promptOf).sort());
    for (const p of prompts) expect(p.includes(`- Scope: ${SENTENCE_BEFORE}`)).toBe(isC2(p));
  };

  it('an unreadable context reply: "their" is read with the sentence before it, nothing else changes', async () => {
    const c = scanFixture.cases[1];
    const got = await capture.captureScanRequests(engine, c.text, c.extractionReply, { contextReply: 'not json at all' });
    expect(got.extraction).toEqual(c.extraction);
    // Once for all claims, then once as two halves.
    expect(got.context).toHaveLength(3);
    onlyC2HasTheSentenceBefore(got, c);
  });

  it('a context reply with a field the text does not hold, or for a claim not asked about: none of it is kept', async () => {
    const c = scanFixture.cases[1];
    const contextReply = JSON.stringify([{ id: 'c2', subject: 'Southwind Ferries' }, { id: 'c99', subject: 'Northwind Rail' }]);
    const got = await capture.captureScanRequests(engine, c.text, c.extractionReply, { contextReply });
    expect(JSON.stringify(got)).not.toContain('Southwind');
    onlyC2HasTheSentenceBefore(got, c);
  });
});

describe('the own-link line', () => {
  it('parallel: a claim with ownLink adds exactly the line to the judge prompt; the search is main\'s', async () => {
    const c = fixture.cases[0];
    const got = await capture.captureClaimRequests(engine, { ...c.claim, ownLink: true }, { grounding: 'parallel' });
    expect(got.search).toBe(c.search);
    const prompt = promptOf(got.judge!);
    expect(prompt).toContain(`Claim: "${c.claim.text}"${OWN_LINK_LINE}\n\n    Retrieved sources:`);
    expect(prompt.replace(OWN_LINK_LINE, '')).toBe(promptOf(c.judge!));
  });

  it('google: the judge request adds exactly the line; both searches are unchanged', async () => {
    const c = fixture.cases[1];
    const got = await capture.captureClaimRequests(engine, { ...c.claim, ownLink: true }, { grounding: 'google' });
    expect(got.search).toBe(c.search);
    expect(got.searchAgain).toBe(c.searchAgain);
    const prompt = promptOf(got.judge!);
    expect(prompt).toContain(OWN_LINK_LINE);
    expect(prompt.replace(OWN_LINK_LINE, '')).toBe(promptOf(c.judge!));
  });

  it('ownLink false or absent: the search and judge requests are main\'s', async () => {
    const c = fixture.cases[0];
    const got = await capture.captureClaimRequests(engine, { ...c.claim, ownLink: false }, { grounding: 'parallel' });
    expect(got.judge).toBe(c.judge);
    expect(got.search).toBe(c.search);
  });
});
