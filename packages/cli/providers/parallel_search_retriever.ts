import { withoutLinks } from '../lib/claim-context';
import type { Source } from '../types';
import type { RetrievalOutcome, StatusRetriever } from './base_provider';
import { recordUsage } from '../lib/usage-sink';
import { RetrievalError } from './retrieval-error';
import { outOfCreditsTag, readErrorBody } from './out-of-credits';
import { CALL_CEILINGS } from './call-ceilings';
import { contentWords } from '../lib/claim-context';

/**
 * ParallelSearchRetriever: sources for a claim from Parallel's Search API.
 *
 * It is the retrieval half of the `parallel` grounding mode (cli/grounding.ts):
 * this finds the sources, then Gemini judges the claim against them with no
 * search tool of its own. Parallel's terms allow that use, provided one query's
 * output is never given to another customer (docs/grounding-providers.md).
 *
 * Wire shape (POST https://api.parallel.ai/v1/search, header x-api-key; the
 * v1 Search API reference on docs.parallel.ai, read 2026-11-05):
 *   request   { objective, search_queries: [string], mode,
 *               max_chars_total, advanced_settings: { max_results,
 *               excerpt_settings: { max_chars_per_result } } }
 *   response  { search_id, results: [{ url, title, publish_date, excerpts: [string] }], warnings, usage }
 * The request schema refuses unlisted fields, so nothing else is sent.
 * advanced_settings.source_policy and fetch_policy are left unset: no domain
 * is preferred or excluded, and Parallel's default page cache applies.
 *
 * Mode: FAULTLINE_PARALLEL_MODE, default `advanced` (Parallel's own default and
 * its highest-quality mode, about 3 s). Priced per request in the API's rate
 * table: advanced and basic 5 USD per 1,000, fast and turbo 1 USD per 1,000
 * (parallel.ai/pricing, 2026-11-05).
 */

/** The endpoint. Fixed: never derived from input. */
export const PARALLEL_SEARCH_URL = 'https://api.parallel.ai/v1/search';

/** The modes the v1 Search API takes. */
export const PARALLEL_SEARCH_MODES = ['advanced', 'basic', 'fast', 'turbo'] as const;
export type ParallelSearchMode = (typeof PARALLEL_SEARCH_MODES)[number];

/** The default mode: Parallel's own default. */
export const DEFAULT_PARALLEL_MODE: ParallelSearchMode = 'advanced';

/** A listed mode, else the default. Case and surrounding space ignored. */
export function parseParallelMode(value: unknown): ParallelSearchMode {
  const v = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return (PARALLEL_SEARCH_MODES as readonly string[]).includes(v) ? (v as ParallelSearchMode) : DEFAULT_PARALLEL_MODE;
}

/** The label usage and provenance record for a mode, e.g. 'parallel-search-advanced'. It keys the rate table. */
export function parallelSearchModel(mode: ParallelSearchMode): string {
  return `parallel-search-${mode}`;
}

/**
 * The call ceiling, from the one table (providers/call-ceilings.ts). A search
 * reply has no output tokens, so the bound is on how many results one request
 * may return and how much excerpt text reaches the judge's prompt.
 */
export const PARALLEL_SEARCH_CEILING = CALL_CEILINGS.parallelSearch.retrieve;

/** Deadline for one search request. advanced runs about 3 s. */
export const PARALLEL_SEARCH_TIMEOUT_MS = 20_000;

/** At most this many keyword queries, each at most this many words (the reference asks for 3 to 6). */
const MAX_QUERIES = 2;
const QUERY_WORDS = 6;

const STOPWORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'but', 'of', 'to', 'in', 'on', 'at', 'by', 'for', 'with', 'from', 'as', 'into',
  'is', 'are', 'was', 'were', 'be', 'been', 'being', 'has', 'have', 'had', 'do', 'does', 'did', 'that', 'this',
  'these', 'those', 'it', 'its', 'which', 'who', 'whom', 'than', 'then', 'there', 'their', 'they', 'he', 'she',
  'his', 'her', 'will', 'would', 'can', 'could', 'should', 'may', 'might', 'about', 'over', 'also', 'not',
]);

/**
 * Keyword queries for a claim: its content words (stopwords dropped,
 * punctuation stripped) in order, in groups of up to six, at most two groups.
 * A claim with no content word gets its own text, cut to six words.
 */
const WORD_START = /^[\p{L}\p{N}$£€]$/u;
const WORD_END = /^[\p{L}\p{N}%$.,-]$/u;

/** One word with leading and trailing punctuation removed, in one linear pass over its characters. */
function trimWord(word: string): string {
  const chars = Array.from(word);
  let start = 0;
  let end = chars.length;
  while (start < end && !WORD_START.test(chars[start])) start += 1;
  while (end > start && !WORD_END.test(chars[end - 1])) end -= 1;
  while (end > start && (chars[end - 1] === '.' || chars[end - 1] === ',')) end -= 1;
  return chars.slice(start, end).join('');
}

export function keywordQueries(claimText: string): string[] {
  const words = readableOf(claimText)
    .split(/\s+/)
    .map(trimWord)
    .filter((w) => w.length > 0);
  const content = words.filter((w) => !STOPWORDS.has(w.toLowerCase()));
  const pool = content.length > 0 ? content : words;
  const queries: string[] = [];
  for (let i = 0; i < pool.length && queries.length < MAX_QUERIES; i += QUERY_WORDS) {
    queries.push(pool.slice(i, i + QUERY_WORDS).join(' '));
  }
  return queries.length > 0 ? queries : [claimText.trim().slice(0, 200)];
}

/**
 * The claim as searched: each link read as its text, bare addresses left out. An address among
 * the search words brings nothing back, and a claim that cites its own source read "not
 * checked" for it (2026-12-24, 7 of 7 such searches). Only an address: searched as it stands.
 */
function readableOf(claimText: string): string {
  const readable = withoutLinks(claimText).replace(/[[(<]\s*$/, '').trim();
  return /[\p{L}\p{N}]/u.test(readable) ? readable : claimText;
}

/**
 * The objective: the claim, and what would confirm or refute it. With context
 * terms (the claim's context fields its text lacks, lib/claim-context.ts), they
 * follow the quoted claim; without them the objective is exactly as before.
 */
export function searchObjective(claimText: string, contextTerms = ''): string {
  const context = contextTerms.trim() === '' ? '' : ` (context from the text it was taken from: ${contextTerms.trim()})`;
  return `Check this claim: "${readableOf(claimText)}"${context}. Find authoritative, primary sources that state whether it is true or false: `
    + 'evidence that confirms it, and evidence that refutes or contradicts it, including the dates and figures involved.';
}

/**
 * The keyword queries for a claim and its context terms: the claim's own
 * queries (keywordQueries), then one query of the context terms' keywords, so
 * the terms reach the search even when the claim's own queries are full. With
 * no context terms, exactly keywordQueries(claimText).
 */
export function searchQueries(claimText: string, contextTerms = ''): string[] {
  const queries = keywordQueries(claimText);
  if (contextTerms.trim() === '') return queries;
  const extra = keywordQueries(contextTerms)[0];
  return extra && !queries.includes(extra) ? [...queries, extra] : queries;
}

interface ParallelResult {
  url?: unknown;
  title?: unknown;
  publish_date?: unknown;
  excerpts?: unknown;
}

interface ParallelPayload {
  search_id?: unknown;
  results?: unknown;
}

export class ParallelSearchRetriever implements StatusRetriever {
  readonly name = 'parallel-search';
  readonly mode: ParallelSearchMode;
  /** The mode label recorded in provenance and usage. */
  readonly model: string;
  private readonly apiKey: string;
  private readonly timeoutMs: number;

  /** `opts.mode` overrides FAULTLINE_PARALLEL_MODE; an unknown value is the default. */
  constructor(apiKey: string, opts: { mode?: string; timeoutMs?: number } = {}) {
    this.apiKey = apiKey;
    this.mode = parseParallelMode(opts.mode ?? process.env.FAULTLINE_PARALLEL_MODE);
    this.model = parallelSearchModel(this.mode);
    this.timeoutMs = opts.timeoutMs ?? PARALLEL_SEARCH_TIMEOUT_MS;
  }

  /**
   * The sources found. Every failure throws RetrievalError with a classified
   * reason, so the claim reads as not checked: no key, a non-200 answer, a
   * timeout, an unreadable payload, and a search that returned no usable result.
   * Nothing here falls back to another search.
   */
  async retrieve(claimText: string, contextTerms?: string): Promise<Source[]> {
    return this.search(claimText, () => this.callAPI(claimText, contextTerms));
  }

  /** The same search for a question and its own queries. The excerpts are picked for the question. */
  async lookUp(question: string, queries: string[]): Promise<Source[]> {
    const body = { ...this.requestBody(question), objective: `${question} Find the primary source that states it, for exactly this subject and time.`, search_queries: queries };
    return this.search(question, () => this.post(body));
  }

  private async search(claimText: string, call: () => Promise<ParallelPayload>): Promise<Source[]> {
    if (!this.apiKey) throw new RetrievalError('provider_error', new Error('no Parallel API key for the source search'));
    try {
      const payload = await call();
      const sources = parseParallelResults(payload, PARALLEL_SEARCH_CEILING.maxResults, claimText);
      if (sources.length === 0) throw new RetrievalError('provider_error', new Error('Parallel search returned no usable result'));
      return sources;
    } catch (err) {
      const failure = RetrievalError.fromError(err);
      if (process.env.FAULTLINE_DEBUG) {
        // The reason only: the raw error can carry the provider payload.
        process.stderr.write(`[parallel-search] retrieve failed: ${failure.reason}\n`);
      }
      throw failure;
    }
  }

  /**
   * The same search, with how it ended (see RetrievalStatus). Never throws.
   * Details are fixed phrases: no error text, claim text or key is carried.
   * A 200 whose results hold no source a reader can open is zero here, where
   * retrieve() rejects it; a body that is not JSON, has no results list, or
   * holds any malformed result entry, is parse_error.
   */
  async retrieveWithStatus(claimText: string): Promise<RetrievalOutcome> {
    if (!this.apiKey) return { status: 'provider_error', sources: [], detail: 'missing api key' };
    let payload: unknown;
    try {
      payload = await this.callAPI(claimText);
    } catch (err) {
      const outcome = classifyParallelError(err);
      if (process.env.FAULTLINE_DEBUG) process.stderr.write(`[parallel-search] retrieve failed: ${outcome.status} (${outcome.detail})\n`);
      return outcome;
    }
    if (typeof payload !== 'object' || payload === null || Array.isArray(payload) || !Array.isArray((payload as ParallelPayload).results)) {
      return { status: 'parse_error', sources: [], detail: 'unexpected shape' };
    }
    // Checked before parseParallelResults, which drops a malformed entry: one
    // malformed entry makes the whole reply parse_error, even next to valid ones.
    if (!((payload as ParallelPayload).results as unknown[]).every(isWellFormedResult)) {
      return { status: 'parse_error', sources: [], detail: 'unexpected shape' };
    }
    const sources = parseParallelResults(payload as ParallelPayload);
    return sources.length > 0 ? { status: 'hits', sources } : { status: 'zero', sources: [] };
  }

  /**
   * The request body for one claim. Exported shape for tests; only fields the
   * reference lists. `contextTerms` adds the claim's context terms to the
   * objective and the queries; without it the body is exactly as before.
   */
  requestBody(claimText: string, contextTerms?: string): Record<string, unknown> {
    return {
      objective: searchObjective(claimText, contextTerms),
      search_queries: searchQueries(claimText, contextTerms),
      mode: this.mode,
      max_chars_total: PARALLEL_SEARCH_CEILING.maxCharsTotal,
      advanced_settings: {
        max_results: PARALLEL_SEARCH_CEILING.maxResults,
        excerpt_settings: { max_chars_per_result: PARALLEL_SEARCH_CEILING.maxCharsPerResult },
      },
    };
  }

  /** One POST, aborted at the deadline. A request that answered 200 is recorded as one billed search. */
  async callAPI(claimText: string, contextTerms?: string): Promise<ParallelPayload> {
    return this.post(this.requestBody(claimText, contextTerms));
  }

  private async post(body: Record<string, unknown>): Promise<ParallelPayload> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new DOMException('Parallel search timed out', 'TimeoutError')), this.timeoutMs);
    try {
      const response = await fetch(PARALLEL_SEARCH_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': this.apiKey },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!response.ok) {
        const tag = outOfCreditsTag(response.status, await readErrorBody(response));
        throw new Error(`Parallel Search API error: ${response.status} ${response.statusText}${tag}`);
      }
      // A 200 is a billed request, whatever its body holds.
      recordUsage({ provider: 'parallel', model: this.model, callType: 'parallel-search', inputTokens: 0, outputTokens: 0, isGrounding: true });
      return (await response.json()) as ParallelPayload;
    } finally {
      clearTimeout(timer);
    }
  }
}

/** A result entry is an object whose url is a string; title and excerpts, when present, are a string and a list. */
export function isWellFormedResult(r: unknown): boolean {
  if (typeof r !== 'object' || r === null || Array.isArray(r)) return false;
  const e = r as ParallelResult;
  if (typeof e.url !== 'string') return false;
  if (e.title !== undefined && e.title !== null && typeof e.title !== 'string') return false;
  return e.excerpts === undefined || e.excerpts === null || Array.isArray(e.excerpts);
}

/** The status for a search that threw. The detail is a fixed phrase, never the error message. */
function classifyParallelError(err: unknown): RetrievalOutcome {
  const name = typeof err === 'object' && err !== null ? (err as { name?: unknown }).name : undefined;
  if (name === 'TimeoutError' || name === 'AbortError') return { status: 'timeout', sources: [], detail: 'deadline reached' };
  if (err instanceof SyntaxError) return { status: 'parse_error', sources: [], detail: 'bad json' };
  const http = err instanceof Error ? /^Parallel Search API error: (\d{3}) /.exec(err.message) : null;
  if (http) return { status: 'provider_error', sources: [], detail: `http ${http[1]}` };
  if (err instanceof TypeError) return { status: 'provider_error', sources: [], detail: 'network error' };
  return { status: 'provider_error', sources: [], detail: 'request failed' };
}

/**
 * Map Parallel results to sources: title, uri, publishDate, the excerpts as
 * returned, and the excerpts joined as the snippet the grounded judge reads.
 * A result without an http(s) url is not a source the reader can open and is
 * dropped; duplicates by url are dropped.
 *
 * The snippet is at most maxCharsPerResult characters. Parallel can return a
 * longer excerpt than asked for; then, when `claimText` is given, the snippet is
 * the claim's sentences of it (claimAwareSnippet), otherwise its head. Under the
 * cap, or with no claim text, the snippet is the joined excerpts or their head,
 * as before. `excerpts` is always the full list as returned.
 */
export function parseParallelResults(payload: ParallelPayload, maxResults = PARALLEL_SEARCH_CEILING.maxResults, claimText?: string): Source[] {
  const results = Array.isArray(payload?.results) ? (payload.results as ParallelResult[]) : [];
  const sources: Source[] = [];
  const seen = new Set<string>();
  for (const r of results) {
    const uri = typeof r?.url === 'string' ? r.url.trim() : '';
    if (!/^https?:\/\//i.test(uri) || seen.has(uri)) continue;
    seen.add(uri);
    const title = typeof r.title === 'string' && r.title.trim().length > 0 ? r.title.trim() : uri;
    const excerpts = Array.isArray(r.excerpts)
      ? r.excerpts.filter((e): e is string => typeof e === 'string' && e.trim().length > 0).map((e) => e.trim())
      : [];
    const joined = excerpts.join(' … ');
    const selected = joined.length > PARALLEL_SEARCH_CEILING.maxCharsPerResult && typeof claimText === 'string'
      ? claimAwareSnippet(excerpts, claimText, PARALLEL_SEARCH_CEILING.maxCharsPerResult)
      : null;
    const snippet = selected ?? (joined.length > PARALLEL_SEARCH_CEILING.maxCharsPerResult
      ? `${joined.slice(0, PARALLEL_SEARCH_CEILING.maxCharsPerResult - 1)}…`
      : joined);
    const publishDate = typeof r.publish_date === 'string' && r.publish_date.trim().length > 0 ? r.publish_date.trim() : undefined;
    sources.push({
      title,
      uri,
      ...(snippet ? { snippet, excerpts } : {}),
      ...(publishDate ? { publishDate } : {}),
    });
    if (sources.length >= maxResults) break;
  }
  return sources;
}

/**
 * Unit words, never topic words: "94 percent" or "88 percentage points" is a
 * figure, not a topic. Listed as contentWords gives them (a trailing "s" taken
 * off a word longer than 3 characters) and as written.
 */
const UNIT_WORDS: ReadonlySet<string> = new Set([
  'percent', 'percentage', 'percentages', 'pct', 'per', 'cent', 'point', 'points', 'pp', 'ppt', 'bps', 'basis', 'basi',
]);

/** One sentence of an excerpt: which excerpt, and where it starts and ends in it. */
interface ExcerptSentence { excerpt: number; start: number; end: number }

/**
 * The sentences of each excerpt, in page order: split after . ! or ?, and any
 * closing quotes or brackets right after it (” ’ " ' ) ]), followed by whitespace.
 */
function excerptSentences(excerpts: string[]): ExcerptSentence[] {
  const out: ExcerptSentence[] = [];
  excerpts.forEach((text, excerpt) => {
    const boundary = /(?<=[.!?][”’"')\]]*)\s+/g;
    let start = 0;
    for (let m = boundary.exec(text); m !== null; m = boundary.exec(text)) {
      if (m.index > start) out.push({ excerpt, start, end: m.index });
      start = m.index + m[0].length;
    }
    if (start < text.length) out.push({ excerpt, start, end: text.length });
  });
  return out;
}

/**
 * The chosen sentences as text, in page order: a run of consecutive sentences of
 * one excerpt is its own text from the excerpt; runs are joined by ' … '.
 */
function renderSentences(excerpts: string[], sentences: ExcerptSentence[], chosen: Set<number>): string {
  const runs: string[] = [];
  let runStart = -1;
  const order = [...chosen].sort((a, b) => a - b);
  order.forEach((i, k) => {
    if (runStart < 0) runStart = i;
    const next = order[k + 1];
    if (next === i + 1 && sentences[next].excerpt === sentences[i].excerpt) return;
    const first = sentences[runStart];
    runs.push(excerpts[first.excerpt].slice(first.start, sentences[i].end));
    runStart = -1;
  });
  return runs.join(' … ');
}

/**
 * The figures in `text`, each whole: digits with thousands separators and a
 * decimal part kept together, a bare decimal read with its zero (".4" -> "0.4"),
 * and a following "%" or "percent" kept as "%" ("0.4%", "2.7%", "94 percent" ->
 * "94%", "1,200" -> "1200", "2025"). A range joined by a hyphen or an en or em
 * dash gives both ends, the unit after it applying to both ("5–10%" -> "5%",
 * "10%"). A number glued to a letter ("G05") is not a figure. Signs, "2025Q1"
 * and "1,2345" are read as they come (at worst they change a sentence's order).
 */
const NUMBER = String.raw`(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?|\.\d+`;
const FIGURE = new RegExp(String.raw`(?<![\p{L}\p{N}.,])(${NUMBER})(?:\s*[-–—]\s*(${NUMBER}))?(\s*%|\s+percent\b)?`, 'giu');
function normaliseFigure(n: string, unit: string): string {
  const plain = n.replace(/,/g, '');
  return `${plain.startsWith('.') ? `0${plain}` : plain}${unit}`;
}
export function figuresOf(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.matchAll(FIGURE)) {
    const unit = m[3] ? '%' : '';
    out.add(normaliseFigure(m[1], unit));
    if (m[2]) out.add(normaliseFigure(m[2], unit));
  }
  return out;
}

/**
 * The snippet of an excerpt longer than `cap`, chosen for the claim (emma-soul
 * al:59d70d414731d231): Parallel can return far more excerpt text than asked
 * for, and the judge reads only the snippet, so a head cut can drop the one
 * passage about the claim.
 *
 * - Each sentence is scored by the claim's topic words it holds: the claim's
 *   content words (lib/claim-context.ts contentWords) without numbers. A
 *   sentence that only shares a number ("94% uptime") scores 0 and is never
 *   chosen for its score.
 * - First, the best contradiction candidate (a scoring sentence holding a
 *   figure that is not one of the claim's, at most `cap` long; most topic words,
 *   then the shorter, then the earlier one) is reserved, so a page with one always shows the judge
 *   one (ruling al:77e2c5bf39aa2afb). If the result somehow holds none, null.
 * - Then, for each of the claim's figures in claim order that no chosen
 *   sentence holds yet, the best scoring sentence holding it (most topic
 *   words, then shorter, then earlier), so every figure of a joined claim
 *   reaches the judge.
 * - Only sentences scoring 1 or more are taken, in this order, each while it
 *   fits (one that does not fit is skipped), and a sentence whose text
 *   (trimmed, whitespace collapsed, lowercased) is already taken is never
 *   taken again:
 *   1. two lists interleaved, each sentence alone: the best sentence holding a
 *      claim figure (whole figures, see figuresOf; by the number of distinct
 *      claim figures held, then score, then the earlier one), then the best
 *      scoring sentence holding only other figures (by score, then the earlier
 *      one), then the next of each, and so on: a different figure on the same
 *      topic is what the judge needs to see a contradiction, and support
 *      cannot crowd it out;
 *   2. the neighbours (the sentence before, then after, in the same excerpt) of
 *      the sentences of 1, in that order;
 *   3. the figure-free scoring sentences, by score, then the earlier one, each
 *      with its neighbours, or alone when the group does not fit.
 * - A topic sentence is never dropped for holding a different figure from the
 *   claim's: figures only order the sentences.
 * - Budget left is filled with sentences from the head, in order, up to the
 *   first that does not fit.
 * - The result is in page order, runs joined by ' … ', at most `cap` characters.
 *
 * Null (the caller keeps the head cut) when the claim has no topic word, no
 * sentence scores, or no scoring sentence fits.
 */
export function claimAwareSnippet(excerpts: string[], claimText: string, cap: number): string | null {
  const topic = new Set([...contentWords(claimText)].filter((w) => !/^\d+$/.test(w) && !UNIT_WORDS.has(w)));
  if (topic.size === 0) return null;
  const claimFigures = figuresOf(claimText);
  const sentences = excerptSentences(excerpts);
  const byScore = (a: { i: number; score: number }, b: { i: number; score: number }) => b.score - a.score || a.i - b.i;
  const scored = sentences.map((s, i) => {
    const text = excerpts[s.excerpt].slice(s.start, s.end);
    let score = 0;
    for (const w of contentWords(text)) if (topic.has(w)) score += 1;
    const found = figuresOf(text);
    const held = new Set([...found].filter((f) => claimFigures.has(f)));
    const otherFigure = [...found].some((f) => !claimFigures.has(f));
    return { i, score, figures: held.size, held, anyFigure: found.size > 0, otherFigure, length: text.trim().length };
  }).filter((s) => s.score > 0);
  // Contradiction candidates (ruling al:77e2c5bf39aa2afb): a topic sentence
  // holding a figure that is not one of the claim's, no longer than the cap.
  // Ranked most topic words, then shorter, then earlier.
  const byScoreShort = (a: { i: number; score: number; length: number }, b: { i: number; score: number; length: number }) =>
    b.score - a.score || a.length - b.length || a.i - b.i;
  const candidates = scored.filter((s) => s.otherFigure && s.length <= cap).sort(byScoreShort);
  const tier1 = scored.filter((s) => s.figures > 0).sort((a, b) => b.figures - a.figures || byScore(a, b));
  const otherFigures = scored.filter((s) => s.figures === 0 && s.anyFigure).sort(byScore);
  const figureFree = scored.filter((s) => !s.anyFigure).sort(byScore);

  const chosen = new Set<number>();
  /** Chosen sentences' text, normalised: the same sentence repeated on a page is taken once. */
  const chosenTexts = new Set<string>();
  const norm = (i: number): string =>
    excerpts[sentences[i].excerpt].slice(sentences[i].start, sentences[i].end).trim().replace(/\s+/g, ' ').toLowerCase();
  const fresh = (i: number): boolean => !chosen.has(i) && !chosenTexts.has(norm(i));
  const fits = (extra: number[]): boolean => {
    const trial = new Set([...chosen, ...extra]);
    return renderSentences(excerpts, sentences, trial).length <= cap;
  };
  const take = (extra: number[]): void => { for (const i of extra) { chosen.add(i); chosenTexts.add(norm(i)); } };
  /** The sentence before and after `i` in its excerpt. */
  const neighbours = (i: number): number[] =>
    [i - 1, i + 1].filter((j) => j >= 0 && j < sentences.length && sentences[j].excerpt === sentences[i].excerpt);
  // The two figure lists interleaved: a claim-figure sentence, then a sentence
  // with a different figure, and so on, so support never crowds out a contradiction.
  const figured: Array<{ i: number }> = [];
  for (let k = 0; k < Math.max(tier1.length, otherFigures.length); k++) {
    if (k < tier1.length) figured.push(tier1[k]);
    if (k < otherFigures.length) figured.push(otherFigures[k]);
  }
  // The cherry-pick guard as an invariant (ruling al:77e2c5bf39aa2afb): before
  // any other pick, the best contradiction candidate that fits alone is reserved.
  for (const { i } of candidates) {
    if (fits([i])) { take([i]); break; }
  }
  // Figure coverage: each of the claim's figures, in claim order, that no
  // chosen sentence holds yet gets its best sentence (most topic words, then
  // shorter, then earlier), so a joined claim shows the judge every figure.
  for (const figure of claimFigures) {
    if (scored.some((s) => chosen.has(s.i) && s.held.has(figure))) continue;
    for (const { i } of scored.filter((s) => s.held.has(figure)).sort(byScoreShort)) {
      if (fresh(i) && fits([i])) { take([i]); break; }
    }
  }
  for (const { i } of figured) if (fresh(i) && fits([i])) take([i]);
  for (const { i } of figured) {
    if (!chosen.has(i)) continue;
    for (const j of neighbours(i)) if (fresh(j) && fits([j])) take([j]);
  }
  for (const { i } of figureFree) {
    // A sentence already taken as a neighbour still gets its own neighbours.
    const group: number[] = [];
    const texts = new Set<string>();
    for (const j of [i, ...neighbours(i)].sort((a, b) => a - b)) {
      if (fresh(j) && !texts.has(norm(j))) { group.push(j); texts.add(norm(j)); }
    }
    if (group.length > 0 && fits(group)) take(group);
    else if (fresh(i) && fits([i])) take([i]);
  }
  if (chosen.size === 0) return null;
  for (let i = 0; i < sentences.length; i++) {
    if (!fresh(i)) continue;
    if (!fits([i])) break;
    take([i]);
  }
  // Belt for the same ruling: a page holding a contradiction candidate never
  // gets a snippet without one; the caller's head cut stands instead.
  if (candidates.length > 0 && !candidates.some((c) => chosen.has(c.i))) return null;
  return renderSentences(excerpts, sentences, chosen);
}
