// @vitest-environment node
/**
 * The context-fields study tooling: scripts/request-identity.mjs (request hashes
 * per claim and their comparison) and scripts/context-fields-study.mjs (the
 * context-case runner), run against this checkout's engine with the capture
 * transport, the mock provider or injected fakes. No model or search call is made.
 */
// Validates: context-fields pre-registration, "Procedure" (docs/research/2026-11-25-context-fields/PREREG.md)
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sentenceIndexesOfClaim as engineMap, splitSentences, guaranteeClaimPerSentence } from '../cli/scan';
import type { Claim } from '../types';

process.env.FAULTLINE_GEMINI_MODEL = 'gemini-study-test-model';
delete process.env.FAULTLINE_GEMINI_FALLBACK_MODEL;

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
let dir: string;
beforeAll(() => { dir = mkdtempSync(path.join(tmpdir(), 'ctx-study-')); });
afterAll(() => { rmSync(dir, { recursive: true, force: true }); });

const jsonl = (rows: unknown[]) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
const readRows = (file: string) => readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

describe('request-identity.mjs', () => {
  type Mod = typeof import('../../../scripts/request-identity.mjs');
  let ri: Mod;
  const silent = () => undefined;
  beforeAll(async () => { ri = await import('../../../scripts/request-identity.mjs'); });

  const G0_ROWS = [
    { claim: 'The ferry service between the two islands began in 1958.', label: 'true' },
    { claim: 'The national library holds more than nine million items.', label: 'false' },
    { claim: 'A glacier in the northern range retreated 40 metres last year.', label: 'not_enough_evidence' },
  ];

  it('loads G0 rows with the line number as id, and {id, text} rows by id', () => {
    const g0 = path.join(dir, 'g0.jsonl');
    writeFileSync(g0, jsonl(G0_ROWS));
    expect(ri.loadClaims(g0).map((c) => [c.id, c.text, c.type, c.importance])).toEqual(G0_ROWS.map((r, i) => [String(i), r.claim, 'fact', 3]));
    const named = path.join(dir, 'named.jsonl');
    writeFileSync(named, jsonl([{ id: 'ac-1', text: 'A refund request may be made within 90 days.' }]));
    expect(ri.loadClaims(named)[0].id).toBe('ac-1');
    writeFileSync(named, jsonl([{ id: 'x', text: 'One.' }, { id: 'x', text: 'Two.' }]));
    expect(() => ri.loadClaims(named)).toThrow(/repeats/);
  });

  it('two captures of the same checkout match on every claim, on both grounding paths', async () => {
    const g0 = path.join(dir, 'g0.jsonl');
    writeFileSync(g0, jsonl(G0_ROWS));
    for (const grounding of ['parallel', 'google']) {
      const a = path.join(dir, `a-${grounding}.jsonl`);
      const b = path.join(dir, `b-${grounding}.jsonl`);
      expect(await ri.main(['capture', '--claims', g0, '--out', a, '--engine-root', REPO_ROOT, '--grounding', grounding], silent)).toBe(0);
      expect(await ri.main(['capture', '--claims', g0, '--out', b, '--grounding', grounding], silent)).toBe(0);
      const rows = readRows(a);
      expect(rows).toHaveLength(3);
      for (const r of rows) {
        expect(r.judgeSha).toMatch(/^[0-9a-f]{64}$/);
        expect(r.searchSha).toMatch(/^[0-9a-f]{64}$/);
        // The own-key search is asked a second time in other words when it brings no page.
        if (grounding === 'google') expect(r.searchAgainSha).toMatch(/^[0-9a-f]{64}$/);
        else expect('searchAgainSha' in r).toBe(false);
        expect(new Set([r.searchSha, r.searchAgainSha, r.judgeSha]).size).toBe(3);
      }
      expect(new Set(rows.map((r) => r.searchSha)).size).toBe(3);
      expect(new Set(rows.map((r) => r.judgeSha)).size).toBe(3);
      const log: string[] = [];
      expect(await ri.main(['compare', a, b], (l: string) => log.push(l))).toBe(0);
      expect(log.join('\n')).toContain('RESULT: IDENTICAL');
    }
  });

  it('a request that differs on every claim is a mismatch on every claim (the check can fail)', async () => {
    const g0 = path.join(dir, 'g0.jsonl');
    const ctx = path.join(dir, 'g0-ctx.jsonl');
    writeFileSync(ctx, jsonl(G0_ROWS.map((r) => ({ ...r, context: { scope: 'among coastal towns' } }))));
    const a = path.join(dir, 'm.jsonl');
    const b = path.join(dir, 'c.jsonl');
    expect(await ri.main(['capture', '--claims', g0, '--out', a], silent)).toBe(0);
    expect(await ri.main(['capture', '--claims', ctx, '--out', b], silent)).toBe(0);
    const r = ri.compareFiles(a, b);
    expect(r.matches).toBe(0);
    expect(r.mismatches.map((m) => m.id)).toEqual(['0', '1', '2']);
    expect(r.mismatches.every((m) => m.why.includes('search request differs') && m.why.includes('judge request differs'))).toBe(true);
    expect(await ri.main(['compare', a, b], silent)).toBe(1);
  });

  it('google: context changes both searches and the judge, and a change to any one of the three is a mismatch', async () => {
    const plain = path.join(dir, 'a-google.jsonl');
    const ctx = path.join(dir, 'c-google.jsonl');
    expect(await ri.main(['capture', '--claims', path.join(dir, 'g0-ctx.jsonl'), '--out', ctx, '--grounding', 'google'], silent)).toBe(0);
    const why = 'search request differs, second search request differs, judge request differs';
    expect(ri.compareFiles(plain, ctx)).toEqual({ matches: 0, mismatches: ['0', '1', '2'].map((id) => ({ id, why })) });

    const rows = readRows(plain);
    const other = readRows(ctx);
    const one = path.join(dir, 'one-google.jsonl');
    for (const [key, reason] of [['searchSha', 'search request differs'], ['searchAgainSha', 'second search request differs'], ['judgeSha', 'judge request differs']]) {
      writeFileSync(one, jsonl([rows[0], { ...rows[1], [key]: other[1][key] }, rows[2]]));
      expect(ri.compareFiles(plain, one)).toEqual({ matches: 2, mismatches: [{ id: '1', why: reason }] });
    }
    // A checkout whose google path is one call has no search hash: never equal to one that has.
    writeFileSync(one, jsonl(rows.map(({ searchAgainSha: _again, ...r }) => ({ ...r, searchSha: null }))));
    expect(ri.compareFiles(plain, one).matches).toBe(0);
  });

  it('one changed byte of one hash, a missing id, a missing hash, a repeated id and an empty pair all fail', async () => {
    const a = path.join(dir, 'a-parallel.jsonl');
    const rows = readRows(a);
    const write = (name: string, rs: unknown[]) => { const f = path.join(dir, name); writeFileSync(f, rs.length ? jsonl(rs) : ''); return f; };
    const flip = (h: string) => (h[0] === '0' ? '1' : '0') + h.slice(1);
    expect(ri.compareFiles(a, write('flip.jsonl', [rows[0], { ...rows[1], judgeSha: flip(rows[1].judgeSha) }, rows[2]])).mismatches).toEqual([{ id: '1', why: 'judge request differs' }]);
    expect(ri.compareFiles(a, write('short.jsonl', rows.slice(0, 2))).mismatches).toEqual([{ id: '2', why: 'missing from short.jsonl' }]);
    expect(ri.compareFiles(write('nojudge.jsonl', [{ ...rows[0], judgeSha: null }, rows[1], rows[2]]), write('nojudge2.jsonl', [{ ...rows[0], judgeSha: null }, rows[1], rows[2]])).mismatches)
      .toEqual([{ id: '0', why: 'no judge request captured' }]);
    expect(ri.compareFiles(write('nosearch.jsonl', [{ ...rows[0], searchSha: null }, rows[1], rows[2]]), write('nosearch2.jsonl', [{ ...rows[0], searchSha: null }, rows[1], rows[2]])).mismatches)
      .toEqual([{ id: '0', why: 'no search request captured' }]);
    expect(ri.compareFiles(write('dupe.jsonl', [...rows, rows[0]]), a).mismatches[0].why).toMatch(/repeated/);
    const e1 = write('e1.jsonl', []);
    const e2 = write('e2.jsonl', []);
    expect(await ri.main(['compare', e1, e2], silent)).toBe(1);
    expect(await ri.main(['compare', a], silent)).toBe(2);
    expect(await ri.main(['capture', '--claims', path.join(dir, 'none.jsonl'), '--out', e1], silent)).toBe(2);
  });
});

describe('scripts/lib/sentence-map.mjs agrees with the engine', () => {
  type Map = typeof import('../../../scripts/lib/sentence-map.mjs');
  let sm: Map;
  beforeAll(async () => { sm = await import('../../../scripts/lib/sentence-map.mjs'); });

  const TEXTS = [
    'The museum opened in 1931 after a long campaign. It holds more than 4,000 works on paper. Visitors rose to 210,000 last year.',
    'Their repair backlog fell by a third. It is not true that leak reports rose. The dose was 1.5 mg, not 15 mg, in the trial.',
    'Northwind Rail reported a record winter.\n\nTheir ticket revenue rose 9% against the previous winter. Most growth came from weekend travel.',
  ];
  const CLAIMS = [
    'The museum opened in 1931 after a long campaign.', 'The museum holds more than 4,000 works on paper.', 'Visitors rose to 210,000 last year',
    'Their repair backlog fell by a third.', 'Leak reports rose.', 'It is not true that leak reports rose.', 'The dose was 15 mg in the trial.',
    'The dose was 1.5 mg, not 15 mg, in the trial.', 'Northwind Rail ticket revenue rose 9%.', 'Their ticket revenue rose 9% against the previous winter.',
    'Most growth came from weekend travel.', '%%%', 'A claim about something else entirely.',
  ];

  it('maps every claim to the same sentences as sentenceIndexesOfClaim', () => {
    let mappedPairs = 0;
    for (const text of TEXTS) {
      const sentences = splitSentences(text);
      for (const claim of CLAIMS) {
        const mine = sm.sentenceIndexesOfClaim(sentences, claim);
        expect(mine).toEqual(engineMap(sentences, claim));
        mappedPairs += mine.length;
      }
    }
    expect(mappedPairs).toBeGreaterThan(5);
  });

  it('a sentence guaranteeClaimPerSentence adds a claim for is mapped by that added claim', () => {
    const text = TEXTS[0];
    const sentences = splitSentences(text);
    const claims: Claim[] = [{ id: 'c1', text: 'The museum keeps more than 4,000 works on paper.', type: 'fact', importance: 3 }];
    const all = guaranteeClaimPerSentence(text, claims);
    const i = sm.targetSentenceIndex(sentences, 'It holds more than 4,000 works on paper.');
    expect(i).toBe(1);
    expect(all.filter((c) => sm.sentenceIndexesOfClaim(sentences, c.text).includes(i)).map((c) => c.text)).toEqual(['It holds more than 4,000 works on paper.']);
  });

  it('finds the target sentence across quote and whitespace differences; a non-sentence is not found', () => {
    const sentences = ['Their “fuel” spend fell.', 'Costs rose  sharply.'];
    expect(sm.targetSentenceIndex(sentences, 'Their "fuel" spend fell.')).toBe(0);
    expect(sm.targetSentenceIndex(sentences, 'Costs rose sharply.')).toBe(1);
    expect(sm.targetSentenceIndex(sentences, 'Costs rose.')).toBe(-1);
  });

  // Prereg amendment A1: a case may quote a fragment of its sentence.
  it('maps a fragment to the one sentence that contains it, and refuses an ambiguous fragment', () => {
    const sentences = [
      'The survey of 300 leaders found AI’s share rose from 0.4% to 2.7% in a year; most buyers increased spend.',
      'Revenue grew 12% in the quarter.',
      'Costs grew 12% in the quarter.',
    ];
    expect(sm.targetSentenceIndex(sentences, "found AI's share rose from 0.4% to 2.7% in a year")).toBe(0);
    expect(sm.targetSentenceIndex(sentences, 'grew 12% in the quarter')).toBe(-1);
    expect(sm.targetSentenceIndex(sentences, '')).toBe(-1);
  });

  it('maps a target the splitter cut in two to the sentence where it starts', () => {
    const sentences = ['Salesforce said on Nov. 5 that usage grew 21x.', 'In three months it doubled.'];
    expect(sm.targetSentenceIndex(sentences, 'Salesforce said on Nov. 5 that usage grew 21x. In three months it doubled.')).toBe(0);
  });
});

describe('context-fields-study.mjs', () => {
  type Mod = typeof import('../../../scripts/context-fields-study.mjs');
  let st: Mod;
  beforeAll(async () => { st = await import('../../../scripts/context-fields-study.mjs'); });

  const CASE = {
    id: 'T-01',
    paragraph: 'The coastal councils cut their maintenance budgets. Their road repair spend fell 12% in 2025. Residents noticed more potholes.',
    sentence: 'Their road repair spend fell 12% in 2025.',
    acceptable_verdicts: ['supported', 'unverified'],
    supported_only_from_hosts: ['councils.example'],
  };

  it('sourceRefs: host, title and the first 300 characters of the excerpts (else the snippet), for the right-subject check', () => {
    const long = 'x'.repeat(400);
    const refs = st.sourceRefs([
      { uri: 'https://Example.org/a', title: 'Annual report', excerpts: ['First part.', long] },
      { uri: 'https://news.example/b', title: 'Story', snippet: 'A snippet only.' },
      { uri: 'not a url', title: 7 },
    ]);
    expect(refs).toHaveLength(3);
    expect(refs[0]).toEqual({ host: 'example.org', title: 'Annual report', excerpt: ('First part. ' + long).slice(0, 300) });
    expect(refs[1]).toEqual({ host: 'news.example', title: 'Story', excerpt: 'A snippet only.' });
    expect(refs[2]).toEqual({ host: null, title: '', excerpt: '' });
    expect(st.sourceRefs(undefined)).toEqual([]);
    expect(st.sourceRefs([{ uri: 'https://c.example/x', title: 'Copy', excerpts: ['t'], copyOfInput: true }])[0].copyOfInput).toBe(true);
    expect('copyOfInput' in st.sourceRefs([{ uri: 'https://c.example/x', title: 'Not', excerpts: ['t'] }])[0]).toBe(false);
  });

  it('runs the real engine on the mock provider: one row per run, the mapped claim judged, paced per model call', async () => {
    const saved = process.env.GEMINI_API_KEY;
    process.env.GEMINI_API_KEY = 'unused-for-mock';
    try {
      const engine = await st.loadStudyEngine(REPO_ROOT);
      const out = path.join(dir, 'mock-study.jsonl');
      let paced = 0;
      const n = await st.runStudy({ engine, cases: [CASE], out, runs: 2, arm: 'test', grounding: 'google', provider: 'mock', pace: async () => { paced += 1; }, log: () => undefined });
      expect(n).toBe(2);
      const rows = readRows(out);
      expect(rows.map((r) => r.run)).toEqual([0, 1]);
      for (const r of rows) {
        expect(r).toMatchObject({ arm: 'test', caseId: 'T-01', provider: 'mock', sentenceIndex: 1, abstained: false, acceptable_verdicts: CASE.acceptable_verdicts, supported_only_from_hosts: ['councils.example'] });
        expect(r.extraction).toMatchObject({ ok: true, parseFailure: false, noClaims: false, extractedCount: 3, claimsCount: 3, coverageRechecks: 0 });
        expect(r.matched).toHaveLength(1);
        // The mock judges supported with no source; the engine's no-source rule reports it unverified.
        expect(r.matched[0]).toMatchObject({ judged: true, status: 'unverified', notCheckable: false, apiError: false, context: null, judgeFallback: false });
        expect(r.matched[0].text).toContain('Their road repair spend fell 12%');
      }
      expect(paced).toBe(4); // per run: one extraction and one judge call
      // --resume skips the rows already written.
      expect(await st.runStudy({ engine, cases: [CASE], out, runs: 2, arm: 'test', grounding: 'google', provider: 'mock', resume: true, pace: async () => undefined, log: () => undefined })).toBe(0);
    } finally {
      if (saved === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = saved;
    }
  });

  /** A fake engine: extraction and verdicts as given, no provider at all. */
  const fakeEngine = (claims: Claim[] | Error, verdict: Record<string, unknown>) => ({
    root: '/fake',
    extractForFullScan: async () => { if (claims instanceof Error) throw claims; return { claims }; },
    splitSentences,
    resolveVerifier: () => ({ provider: {}, consensusRig: null, groundedRig: null, providerName: 'fake' }),
    runVerification: async (cs: Claim[]) => ({ verifications: Object.fromEntries(cs.map((c) => [c.id, { claimId: c.id, ...verdict }])) }),
    registerProvider: () => undefined,
    getProvider: () => ({}),
    parallelRetrieverFromEnv: () => ({}),
    captureUsage: async (fn: () => Promise<unknown>) => ({ result: await fn(), legs: [{ model: 'extract-model' }] }),
    isNotCheckable: (v: { notCheckable?: boolean }) => v?.notCheckable === true,
    isExtractionError: (e: { name?: string }) => e?.name === 'ExtractionError',
    extractionModel: 'extract-model',
    judgeModel: 'judge-model',
  });

  it('records the context, the source hosts, the judge model and a judge fallback of every mapped claim', async () => {
    const claims: Claim[] = [
      { id: 'c1', text: 'The coastal councils cut their maintenance budgets.', type: 'fact', importance: 3 },
      { id: 'c2', text: 'Their road repair spend fell 12% in 2025.', type: 'fact', importance: 4, context: { subject: 'The coastal councils' } },
      { id: 's4', text: 'Their road repair spend fell 12% in 2025.', type: 'fact', importance: 4, coverageRecheck: true },
      { id: 'c3', text: 'Their road repair spend fell 12% in 2025 according to us.', type: 'opinion', importance: 2 },
    ];
    const engine = fakeEngine(claims, {
      status: 'supported', sources: [{ title: 'a', uri: 'https://www.Councils.example/report' }, { title: 'b', uri: 'not a url' }],
      provenance: { model: 'judge-fallback-model', judgeFallback: true },
    });
    const row: any = await st.runCase(engine as never, CASE, 0, { arm: "x", provider: "gemini" });
    expect(row.matched.map((m: { id: string }) => m.id)).toEqual(['c2', 's4', 'c3']);
    expect(row.matched[0]).toMatchObject({ context: { subject: 'The coastal councils' }, status: 'supported', sourceHosts: ['www.councils.example'], judgeModel: 'judge-fallback-model', judgeFallback: true });
    expect(row.matched[1]).toMatchObject({ coverageRecheck: true, context: null });
    expect(row.matched[2]).toMatchObject({ type: 'opinion', judged: false });
    expect(row.extraction).toMatchObject({ coverageRechecks: 1, claimsCount: 4, models: ['extract-model'], fallbackModel: null });
    expect(row.judgeFallbackUsed).toBe(true);
    expect(row.judgeApiError).toBe(false);
    expect(row.abstained).toBe(false);
  });

  it('abstains when no fact claim maps to the sentence, when every judged one is not checkable, and when the sentence is not found', async () => {
    const other: Claim[] = [{ id: 'c1', text: 'The coastal councils cut their maintenance budgets.', type: 'fact', importance: 3 }];
    expect(await st.runCase(fakeEngine(other, { status: 'supported', sources: [] }) as never, CASE, 0, { arm: 'x' })).toMatchObject({ abstained: true, abstainReason: 'no_mapped_fact_claim', matched: [] });
    const mapped: Claim[] = [{ id: 'c2', text: CASE.sentence, type: 'fact', importance: 3 }];
    expect(await st.runCase(fakeEngine(mapped, { status: 'unverified', notCheckable: true, sources: [] }) as never, CASE, 0, { arm: 'x' })).toMatchObject({ abstained: true, abstainReason: 'not_checkable' });
    expect(await st.runCase(fakeEngine(mapped, { status: 'contradicted', sources: [] }) as never, CASE, 0, { arm: 'x' })).toMatchObject({ abstained: false, abstainReason: null });
    expect(await st.runCase(fakeEngine(mapped, { status: 'supported' }) as never, { ...CASE, sentence: 'A sentence that is not there.' }, 0, { arm: 'x' }))
      .toMatchObject({ abstained: true, abstainReason: 'sentence_not_in_split', sentenceIndex: -1 });
  });

  it('records a failed extraction as a parse failure or an error reason, and judges nothing', async () => {
    const parse = Object.assign(new Error('bad'), { name: 'ExtractionError', reason: 'invalid_output' });
    const rate = Object.assign(new Error('429'), { name: 'ExtractionError', reason: 'rate_limited' });
    let judged = 0;
    const e1 = { ...fakeEngine(parse, {}), runVerification: async () => { judged += 1; return { verifications: {} }; } };
    expect(await st.runCase(e1 as never, CASE, 0, { arm: 'x' })).toMatchObject({ extraction: { ok: false, parseFailure: true, errorReason: 'invalid_output' }, abstained: true, abstainReason: 'extraction_failed' });
    expect(await st.runCase(fakeEngine(rate, {}) as never, CASE, 0, { arm: 'x' })).toMatchObject({ extraction: { ok: false, parseFailure: false, errorReason: 'rate_limited' } });
    expect(judged).toBe(0);
  });

  it('paces calls at least 60000/cpm ms apart', async () => {
    let t = 0;
    const waits: number[] = [];
    const pace = st.makePacer(15, { now: () => t, sleep: async (ms: number) => { waits.push(ms); t += ms; } });
    await pace(); t += 1000; await pace(); await pace();
    expect(waits).toEqual([3000, 4000]);
  });

  it('refuses to start without its keys, naming the variables and never printing a value', async () => {
    expect(st.missingKeys('gemini', 'parallel', { GEMINI_API_KEY: 'x' })).toEqual(['PARALLEL_API_KEY']);
    expect(st.missingKeys('gemini', 'google', { GEMINI_API_KEY: 'x' })).toEqual([]);
    expect(st.missingKeys('mock', 'parallel', {})).toEqual([]);
    const cases = path.join(dir, 'cases.jsonl');
    writeFileSync(cases, jsonl([CASE]));
    const savedG = process.env.GEMINI_API_KEY;
    const savedP = process.env.PARALLEL_API_KEY;
    process.env.GEMINI_API_KEY = 'secret-gemini-value-123';
    delete process.env.PARALLEL_API_KEY;
    const log: string[] = [];
    try {
      expect(await st.main(['--cases', cases, '--out', path.join(dir, 'never.jsonl')], (l: string) => log.push(l))).toBe(2);
    } finally {
      if (savedG === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = savedG;
      if (savedP !== undefined) process.env.PARALLEL_API_KEY = savedP;
    }
    expect(log.join('\n')).toContain('PARALLEL_API_KEY');
    expect(log.join('\n')).not.toContain('secret-gemini-value-123');
  });

  it('the study path itself: Gemini extraction, the context call, the Parallel search through the cache, the Gemini judge (fetch stubbed)', async () => {
    const cacheDir = mkdtempSync(path.join(tmpdir(), 'ctx-study-cache-'));
    const saved = { g: process.env.GEMINI_API_KEY, p: process.env.PARALLEL_API_KEY, c: process.env.FAULTLINE_RETRIEVAL_CACHE_DIR, m: process.env.FAULTLINE_PARALLEL_MODE };
    process.env.GEMINI_API_KEY = 'dummy-gemini';
    process.env.PARALLEL_API_KEY = 'dummy-parallel';
    process.env.FAULTLINE_RETRIEVAL_CACHE_DIR = cacheDir;
    delete process.env.FAULTLINE_PARALLEL_MODE;
    const extraction = JSON.stringify([
      { id: 'c1', text: 'The coastal councils cut their maintenance budgets.', type: 'fact', importance: 3 },
      // A context on the extraction reply is never kept: only the context call sets it.
      { id: 'c2', text: CASE.sentence, type: 'fact', importance: 4, context: { scope: 'coastal' } },
      { id: 'c3', text: 'Residents noticed more potholes.', type: 'fact', importance: 2 },
    ]);
    // The context call: subject is in the paragraph and kept; time is in the claim text (kept, not searched); scope is invented (dropped).
    const contextReply = JSON.stringify([{ id: 'c2', subject: 'The coastal councils', time: 'in 2025', scope: 'among inland towns' }]);
    const seen: Array<{ url: string; body: string }> = [];
    const realFetch = globalThis.fetch;
    const json = (payload: unknown) => new Response(JSON.stringify(payload), { status: 200, headers: { 'Content-Type': 'application/json' } });
    globalThis.fetch = (async (input: any, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : String(input?.url ?? input);
      const body = typeof init?.body === 'string' ? init.body : '';
      seen.push({ url, body });
      if (url.startsWith('https://api.parallel.ai/')) return json({ search_id: 's', results: [{ url: 'https://councils.example/budget', title: 'Budget', excerpts: ['Road repair spend fell 12% in 2025.'] }] });
      const text = body.includes('decompose') ? extraction
        : body.includes('You are given a text and claims') ? contextReply
          : '{"status":"supported","sourcesAddressClaim":true,"explanation":"ok"}';
      return json({ candidates: [{ content: { role: 'model', parts: [{ text }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 } });
    }) as typeof fetch;
    try {
      const engine = await st.loadStudyEngine(REPO_ROOT);
      const row: any = await st.runCase(engine, CASE, 0, { arm: 'c', provider: 'gemini', grounding: 'parallel' });
      expect(row.retriever).toBe('CachedParallelSearchRetriever');
      expect(row.extraction).toMatchObject({ ok: true, extractedCount: 3, claimsCount: 3, coverageRechecks: 0, fallbackModel: null });
      expect(row.matched).toHaveLength(1);
      expect(row.matched[0]).toMatchObject({
        id: 'c2', context: { subject: 'The coastal councils', time: 'in 2025' }, status: 'supported',
        sourceHosts: ['councils.example'], judgeModel: engine.judgeModel, judgeFallback: false, apiError: false,
      });
      expect(row.abstained).toBe(false);

      const parallel = seen.filter((r) => r.url.startsWith('https://api.parallel.ai/'));
      expect(parallel).toHaveLength(1);
      const search = JSON.parse(parallel[0].body);
      expect(search.objective).toContain('(context from the text it was taken from: The coastal councils)');
      expect(search.search_queries[search.search_queries.length - 1]).toBe('coastal councils');
      // One context call for the text, asking about every claim.
      const contextCalls = seen.filter((r) => r.body.includes('You are given a text and claims'));
      expect(contextCalls).toHaveLength(1);
      const asked = JSON.parse(contextCalls[0].body).contents[0].parts[0].text as string;
      expect(asked).toContain('"id":"c1"');
      expect(asked).toContain('"id":"c2"');
      expect(asked).toContain('"id":"c3"');
      const judge = seen.filter((r) => !r.url.startsWith('https://api.parallel.ai/') && !r.body.includes('decompose') && !r.body.includes('You are given a text and claims'));
      expect(judge).toHaveLength(1);
      const prompt = JSON.parse(judge[0].body).contents[0].parts[0].text as string;
      expect(prompt).toContain('CONTEXT RULE');
      expect(prompt).toContain('- Subject: The coastal councils');
      expect(prompt).toContain('- Time: in 2025');
      expect(prompt).not.toContain('among inland towns');

      // The one cache file is the context-keyed one, never the claim-text key.
      const { CachedParallelSearchRetriever } = await import('../providers/parallel_search_cache');
      const r = new CachedParallelSearchRetriever('k', { dir: cacheDir, mode: 'read' }, { mode: 'advanced' });
      const { readdirSync } = await import('node:fs');
      expect(readdirSync(cacheDir)).toEqual([path.basename(r.cacheFile(CASE.sentence, 'The coastal councils'))]);
    } finally {
      globalThis.fetch = realFetch;
      for (const [k, v] of [['GEMINI_API_KEY', saved.g], ['PARALLEL_API_KEY', saved.p], ['FAULTLINE_RETRIEVAL_CACHE_DIR', saved.c], ['FAULTLINE_PARALLEL_MODE', saved.m]] as const) {
        if (v === undefined) delete process.env[k]; else process.env[k] = v;
      }
      rmSync(cacheDir, { recursive: true, force: true });
    }
  });

  it('main(): runs the cases file end to end on the mock provider', async () => {
    const cases = path.join(dir, 'main-cases.jsonl');
    const out = path.join(dir, 'main-out.jsonl');
    writeFileSync(cases, jsonl([CASE]));
    const saved = process.env.GEMINI_API_KEY;
    process.env.GEMINI_API_KEY = 'unused-for-mock';
    try {
      expect(await st.main(['--cases', cases, '--out', out, '--provider', 'mock', '--grounding', 'google', '--runs', '1', '--cpm', '60', '--arm', 'm'], () => undefined)).toBe(0);
    } finally {
      if (saved === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = saved;
    }
    const rows = readRows(out);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ arm: 'm', caseId: 'T-01', run: 0, sentenceIndex: 1, abstained: false });
  });

  it('checks case rows and options', async () => {
    const bad = path.join(dir, 'bad.jsonl');
    writeFileSync(bad, jsonl([{ ...CASE, acceptable_verdicts: [] }]));
    expect(() => st.loadCases(bad)).toThrow(/acceptable_verdicts/);
    writeFileSync(bad, jsonl([CASE, CASE]));
    expect(() => st.loadCases(bad)).toThrow(/repeats/);
    expect(await st.main(['--cases', bad], () => undefined)).toBe(2);
    expect(await st.main(['--cases', bad, '--out', 'x', '--cpm', '0'], () => undefined)).toBe(2);
    expect(await st.main(['--cases', bad, '--out', 'x', '--provider', 'openai'], () => undefined)).toBe(2);
  });
});
