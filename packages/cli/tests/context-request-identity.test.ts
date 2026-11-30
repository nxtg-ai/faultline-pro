// @vitest-environment node
/**
 * Byte identity for a claim without context, and the context case beside it.
 *
 * tests/fixtures/main-verify-requests.json was captured from main (2f84a98)
 * before any context code existed, through scripts/lib/request-capture.mjs:
 * the exact Parallel search request and Gemini judge request the engine sends
 * for three claims, on the parallel and the google grounding paths. A claim
 * without context must still produce exactly those bytes. The context case must
 * not: its search carries the context terms and its judge prompt the context block.
 *
 * Also: the Parallel search cache keys a search with context terms apart from
 * the claim text alone, and keys a search without them exactly as on main.
 */
// Validates: context-fields pre-registration, items 4, 5 and 6 (docs/research/2026-11-25-context-fields/PREREG.md)
import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fixture from './fixtures/main-verify-requests.json';

// Module-level model constants are read at import: set them before the engine loads.
process.env.FAULTLINE_GEMINI_MODEL = fixture.geminiModel;
delete process.env.FAULTLINE_GEMINI_FALLBACK_MODEL;
delete process.env.FAULTLINE_PARALLEL_MODE;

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

describe('a claim without context sends the bytes main sent', () => {
  it('the fixture holds both requests for every parallel case and the judge for every google case', () => {
    expect(fixture.cases.length).toBe(6);
    for (const c of fixture.cases) {
      expect(c.judge).toMatch(new RegExp(`^POST https://generativelanguage\\.googleapis\\.com/v1beta/models/${fixture.geminiModel}:generateContent\\n`));
      if (c.grounding === 'parallel') expect(c.search).toMatch(/^POST https:\/\/api\.parallel\.ai\/v1\/search\n/);
      else expect(c.search).toBeNull();
    }
  });

  for (const c of fixture.cases) {
    it(`${c.claim.id} on ${c.grounding}: search and judge request are byte-identical to main`, async () => {
      const got = await capture.captureClaimRequests(engine, c.claim, { grounding: c.grounding, parallelMode: 'advanced' });
      expect(got.search).toBe(c.search);
      expect(got.judge).toBe(c.judge);
      expect(got.judgeSha).toBe(capture.sha256(c.judge));
    });
  }

  it('an empty context object is no context', async () => {
    const c = fixture.cases[0];
    const got = await capture.captureClaimRequests(engine, { ...c.claim, context: {} }, { grounding: 'parallel' });
    expect(got.search).toBe(c.search);
    expect(got.judge).toBe(c.judge);
  });

  it('a context whose every field the claim text already holds changes the judge prompt but not the search', async () => {
    const c = fixture.cases[0]; // "The harbour bridge opened to traffic in 1932."
    const got = await capture.captureClaimRequests(engine, { ...c.claim, context: { time: '1932' } }, { grounding: 'parallel' });
    expect(got.search).toBe(c.search);
    expect(got.judge).not.toBe(c.judge);
    expect(promptOf(got.judge!)).toContain('- Time: 1932');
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

  it('google: the one grounded call adds the block with the search hint', async () => {
    const c = fixture.cases[1];
    const got = await capture.captureClaimRequests(engine, { ...c.claim, context: ctx }, { grounding: 'google' });
    const prompt = promptOf(got.judge!);
    expect(prompt).toContain('    When you search, include: the city transport board commuter services');
    const block = prompt.slice(prompt.indexOf('\n\n    CONTEXT RULE'), prompt.indexOf('\n\n    1. Search'));
    expect(block.length).toBeGreaterThan(0);
    expect(prompt.replace(block, '')).toBe(promptOf(c.judge!));
    // The rest of the request (tools, config, model) is main's.
    expect({ ...bodyOf(got.judge!), contents: undefined }).toEqual({ ...bodyOf(c.judge!), contents: undefined });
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
