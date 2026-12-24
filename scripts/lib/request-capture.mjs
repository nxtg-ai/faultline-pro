/**
 * Request capture: build the exact outgoing search and judge requests for one
 * claim through the engine's own code, with a transport that sends nothing.
 *
 * Every engine call ends in `fetch` (Parallel by plain fetch, Gemini through
 * @google/genai, which calls fetch). While a capture runs, globalThis.fetch is
 * replaced by a recorder that answers with a canned reply and never opens a
 * connection, so the engine runs to completion, makes no paid call and spends
 * nothing.
 *
 * A request is serialised as `<METHOD> <url>\n<body as sent>`. The url carries
 * the Gemini model id; the body carries the prompt, response schema, generation
 * config, search query and search settings. Headers are left out: they hold the
 * key and the SDK's client string, neither of which is part of what is asked.
 * Any `key=` query parameter is removed from the url.
 *
 * The canned Parallel reply holds one usable result, so the judge call always
 * follows the search. With an empty reply the engine would stop before the judge
 * and both arms would compare equal on a request neither of them built.
 *
 * Used by scripts/request-identity.mjs and by the engine's byte-identity test.
 * It imports only modules that exist on main, so it runs against either checkout
 * (`engineRoot` names the checkout).
 */
import { createHash } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/** A placeholder key: never a real one, and nothing is sent with it. */
export const CAPTURE_KEY = 'capture-no-send-key';

/** The one search result every capture's search returns (synthetic). */
export const CANNED_PARALLEL_RESULT = Object.freeze({
  url: 'https://evidence.example/report',
  title: 'Synthetic evidence page',
  publish_date: '2026-01-01',
  excerpts: ['A synthetic excerpt used only for request capture.'],
});

const CANNED_JUDGE_TEXT = '{"status":"unverified","sourcesAddressClaim":true,"explanation":"capture only"}';

/** The url with any key query parameter removed. */
export function redactUrl(url) {
  try {
    const u = new URL(url);
    u.searchParams.delete('key');
    return u.toString();
  } catch {
    return String(url).replace(/([?&])key=[^&]*/g, '$1').replace(/[?&]$/, '');
  }
}

/** The serialised form a request hash is taken over. */
export function serialiseRequest(req) {
  return `${req.method} ${redactUrl(req.url)}\n${req.body ?? ''}`;
}

export function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** True for a Parallel search request. */
const isSearchUrl = (url) => /^https:\/\/api\.parallel\.ai\//.test(url);
/** True for a Gemini generateContent request. */
const isGeminiUrl = (url) => /generativelanguage\.googleapis\.com|:generateContent/.test(url);

function cannedResponse(url) {
  const payload = isSearchUrl(url)
    ? { search_id: 'capture', results: [CANNED_PARALLEL_RESULT] }
    : {
      candidates: [{ content: { role: 'model', parts: [{ text: CANNED_JUDGE_TEXT }] }, finishReason: 'STOP', groundingMetadata: { groundingChunks: [{ web: { uri: CANNED_PARALLEL_RESULT.url, title: CANNED_PARALLEL_RESULT.title } }] } }],
      usageMetadata: { promptTokenCount: 0, candidatesTokenCount: 0 },
    };
  return new Response(JSON.stringify(payload), { status: 200, headers: { 'Content-Type': 'application/json' } });
}

async function bodyText(input, init) {
  const raw = init?.body ?? undefined;
  if (typeof raw === 'string') return raw;
  if (raw instanceof Uint8Array) return new TextDecoder().decode(raw);
  if (raw === undefined && input && typeof input === 'object' && typeof input.text === 'function') {
    try { return await input.clone().text(); } catch { return ''; }
  }
  return raw === undefined || raw === null ? '' : String(raw);
}

/**
 * Load the engine modules a capture needs from one checkout.
 * @param {string} engineRoot the repository root of the checkout
 */
export async function loadEngine(engineRoot) {
  const mod = (rel) => import(pathToFileURL(path.join(engineRoot, 'packages', 'cli', rel)).href);
  const [runner, parallel, registry, scanModule] = await Promise.all([
    mod('cli/verify-runner.ts'),
    mod('providers/parallel_search_retriever.ts'),
    mod('providers/registry.ts'),
    mod('cli/scan.ts'),
  ]);
  return {
    root: path.resolve(engineRoot),
    retrieveThenVerify: runner.retrieveThenVerify,
    ParallelSearchRetriever: parallel.ParallelSearchRetriever,
    getProvider: registry.getProvider,
    scan: scanModule.scan,
  };
}

/** True for the claim extraction request (its prompt asks to "decompose" the text). */
const isExtractionBody = (body) => body.includes('decompose it into');

/**
 * Capture every request a whole scan of `text` sends (scan() with the gemini
 * provider), with a transport that sends nothing. The extraction request is
 * answered with `extractionReply` (the claims, as the model's JSON text), any
 * other Gemini request with `contextReply` when its prompt is the context call
 * ("You are given a text and claims"), the Parallel search with the canned result,
 * and the judge with the canned verdict. Placeholder keys are set for the run
 * only. Returns the serialised requests, split by kind and each list sorted (the
 * claims are verified concurrently, so the order they are sent in is not fixed).
 *
 * @returns {{ extraction: string[], context: string[], search: string[], judge: string[] }}
 */
export async function captureScanRequests(engine, text, extractionReply, { grounding = 'parallel', contextReply = '[]' } = {}) {
  if (captureRunning) throw new Error('one capture at a time: the fetch recorder is process-wide');
  captureRunning = true;
  const captured = [];
  const realFetch = globalThis.fetch;
  const savedEnv = { GEMINI_API_KEY: process.env.GEMINI_API_KEY, PARALLEL_API_KEY: process.env.PARALLEL_API_KEY };
  process.env.GEMINI_API_KEY = CAPTURE_KEY;
  process.env.PARALLEL_API_KEY = CAPTURE_KEY;
  globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : (input?.url ?? String(input));
    const method = String(init?.method ?? input?.method ?? 'GET').toUpperCase();
    const body = await bodyText(input, init);
    captured.push({ url, method, body });
    if (isGeminiUrl(url) && isExtractionBody(body)) return geminiTextResponse(extractionReply);
    if (isGeminiUrl(url) && body.includes('You are given a text and claims')) return geminiTextResponse(contextReply);
    return cannedResponse(url);
  };
  try {
    await engine.scan(text, 'gemini', undefined, undefined, undefined, undefined, undefined, { grounding });
  } finally {
    globalThis.fetch = realFetch;
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    captureRunning = false;
  }
  const out = { extraction: [], context: [], search: [], judge: [] };
  for (const r of captured) {
    const serialised = serialiseRequest(r);
    if (isSearchUrl(r.url)) out.search.push(serialised);
    else if (!isGeminiUrl(r.url)) throw new Error('capture saw a request to an unexpected host');
    else if (isExtractionBody(r.body)) out.extraction.push(serialised);
    else if (r.body.includes('You are given a text and claims')) out.context.push(serialised);
    else out.judge.push(serialised);
  }
  for (const list of Object.values(out)) list.sort();
  return out;
}

/** A Gemini reply whose text is `text`. */
function geminiTextResponse(text) {
  const payload = { candidates: [{ content: { role: 'model', parts: [{ text }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 0, candidatesTokenCount: 0 } };
  return new Response(JSON.stringify(payload), { status: 200, headers: { 'Content-Type': 'application/json' } });
}

let captureRunning = false;

/**
 * Capture the requests the engine builds for one claim.
 * grounding 'parallel' (default): one Parallel search, then one Gemini judge with
 * no search tool (retrieveThenVerify). grounding 'google': one Gemini call with
 * the googleSearch tool, which searches and judges at once, so the search
 * request is that same call and `search` is null.
 *
 * @returns {{ search: string|null, judge: string|null, searchSha: string|null, judgeSha: string|null, requests: number }}
 */
export async function captureClaimRequests(engine, claim, { grounding = 'parallel', parallelMode = 'advanced' } = {}) {
  if (captureRunning) throw new Error('one capture at a time: the fetch recorder is process-wide');
  captureRunning = true;
  const captured = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : (input?.url ?? String(input));
    const method = String(init?.method ?? input?.method ?? 'GET').toUpperCase();
    captured.push({ url, method, body: await bodyText(input, init) });
    return cannedResponse(url);
  };
  try {
    const provider = engine.getProvider(CAPTURE_KEY, 'gemini');
    if (grounding === 'parallel') {
      const retriever = new engine.ParallelSearchRetriever(CAPTURE_KEY, { mode: parallelMode });
      await engine.retrieveThenVerify(claim, provider, 'gemini', retriever);
    } else if (grounding === 'google') {
      await provider.verifyClaim(claim);
    } else {
      throw new Error(`unknown grounding ${grounding}`);
    }
  } finally {
    globalThis.fetch = realFetch;
    captureRunning = false;
  }
  const searches = captured.filter((r) => isSearchUrl(r.url));
  const judges = captured.filter((r) => isGeminiUrl(r.url));
  if (searches.length + judges.length !== captured.length) throw new Error('capture saw a request to an unexpected host');
  if (searches.length > 1 || judges.length > 1) throw new Error('capture saw more than one search or judge request for one claim');
  const search = searches[0] ? serialiseRequest(searches[0]) : null;
  const judge = judges[0] ? serialiseRequest(judges[0]) : null;
  return {
    search,
    judge,
    searchSha: search === null ? null : sha256(search),
    judgeSha: judge === null ? null : sha256(judge),
    requests: captured.length,
  };
}
