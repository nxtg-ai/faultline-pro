
import { isWholeJson } from '../lib/whole-json';
import { GoogleGenAI } from "@google/genai";
import { CITATION_EXTRACTION_RULE, GEMINI_CITATION_SCHEMA } from '../lib/citation';
import type { Claim, Source, VerificationResult } from '../types';
import { sanitizeVerifyError } from './verify-error';
import { recordUsage } from '../lib/usage-sink';
import { ExtractionError, classifyApiError, isRateLimitError, parseExtractedClaims } from '../providers/extraction-error';
import { readVerdictReply, truncatedVerdict, unparseableVerdict, geminiVerdictSchema, SOURCES_ADDRESS_KEY, SOURCES_ADDRESS_RULE } from '../providers/verdict-reply';
import { geminiCeilingConfig } from '../providers/call-ceilings';
import { isGeminiTruncated, OutputTruncatedError } from '../providers/output-truncation';
import type { RetrievalOutcome } from '../providers/base_provider';
import { RetrievalError } from '../providers/retrieval-error';
import { abstainWithoutSource, notCheckableVerdict } from '../lib/verdict-guard';
import { GEMINI_OPEN_FIGURE_SCHEMA, openFigureAnswerOf, openFigurePrompt } from '../lib/open-figure';
import { GEMINI_CONTEXT_CALL_SCHEMA, GEMINI_SAME_SUBJECT_SCHEMA, GEMINI_ABOUT_SPEAKER_SCHEMA, GEMINI_CLAIM_QUESTION_SCHEMA, GEMINI_SECOND_OPINION_SCHEMA, contextCallPrompt, contextJudgeBlock, contextSearchTerms, ownLinkJudgeLine, sameSubjectAnswerOf, sameSubjectPrompt, aboutSpeakerOf, aboutSpeakerPrompt, claimQuestionOf, claimQuestionPrompt, secondOpinionOf, secondOpinionPrompt, type AboutSpeakerAnswer, type ClaimQuestion, type SameSubjectAnswer, type SecondOpinion } from '../lib/claim-context';

/**
 * The model used when FAULTLINE_GEMINI_MODEL is unset, and the one taken when
 * Google refuses it because it is gone. gemini-2.5-flash was the default until
 * 0.12.3: newer keys get a 404 for it, and its last day was 2026-12-01 (GoPMO
 * 1.18.11.35). The second name is Google's own pointer to its newest model of
 * the same size, so an installed copy keeps working after the first is retired.
 */
export const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';
export const NEXT_GEMINI_MODEL = 'gemini-flash-lite-latest';

/** Resolved Gemini model ID, overridable via FAULTLINE_GEMINI_MODEL env var. */
export const GEMINI_MODEL: string =
  (typeof process !== 'undefined' ? process.env?.FAULTLINE_GEMINI_MODEL : undefined) || DEFAULT_GEMINI_MODEL;

/**
 * The model claim extraction runs on: FAULTLINE_GEMINI_EXTRACTION_MODEL, else GEMINI_MODEL.
 * Every other Gemini call (the verdict judge, grounded retrieval, the critique) stays on
 * GEMINI_MODEL. Unset, extraction runs exactly as before. The judge model A/B
 * (docs/research/2026-11-14-judge-model-ab-results.md) measured extraction and the judge
 * separately, so the two can be set apart (GoPMO 1.18.11.7.127).
 */
export const GEMINI_EXTRACTION_MODEL: string =
  (typeof process !== 'undefined' ? process.env?.FAULTLINE_GEMINI_EXTRACTION_MODEL?.trim() : undefined) || GEMINI_MODEL;

/**
 * The model claim extraction falls back to, once, when Google still rate-limits
 * extraction after one retry: FAULTLINE_GEMINI_EXTRACTION_FALLBACK_MODEL, else
 * GEMINI_MODEL (the judge model, which the 2026-11-14 extraction check measured).
 * Null when it would be the extraction model itself; extraction then retries only.
 * A 429 on extraction used to fail the whole scan (GoPMO 1.18.11.1.68: fw saw
 * three signed-in Free scans fail in a three-minute Google-side 429 window).
 */
export const GEMINI_EXTRACTION_FALLBACK_MODEL: string | null = (() => {
  const raw = typeof process !== 'undefined' ? process.env?.FAULTLINE_GEMINI_EXTRACTION_FALLBACK_MODEL?.trim() : undefined;
  const model = raw || GEMINI_MODEL;
  return model && model !== GEMINI_EXTRACTION_MODEL ? model : null;
})();

/** Wait before the one extraction retry after a rate limit (ms). FAULTLINE_EXTRACTION_RETRY_MS overrides it (tests set 0). */
function extractionRetryDelayMs(): number {
  const raw = typeof process !== 'undefined' ? process.env?.FAULTLINE_EXTRACTION_RETRY_MS : undefined;
  const n = raw === undefined || raw.trim() === '' ? NaN : Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : 2000;
}

/** The quota Google names in a rate-limit error (quotaId and quotaValue only, never the key or the request). */
export function rateLimitQuotaOf(error: unknown): string {
  const text = String((error as { message?: unknown })?.message ?? error ?? '');
  const id = /"quotaId"\s*:\s*"([A-Za-z0-9_-]{1,120})"/.exec(text)?.[1];
  const value = /"quotaValue"\s*:\s*"(\d{1,12})"/.exec(text)?.[1];
  return id ? `quotaId=${id}${value ? ` quotaValue=${value}` : ''}` : 'quota not named';
}

const envSet = (name: string): boolean => typeof process !== 'undefined' && !!process.env?.[name]?.trim();
/** True when `model` is the built-in default and nobody named it, for a judge call or an extraction call. */
const isBuiltIn = (model: string, extraction: boolean): boolean => model === DEFAULT_GEMINI_MODEL
  && !envSet('FAULTLINE_GEMINI_MODEL')
  && !(extraction && envSet(GEMINI_EXTRACTION_MODEL === model ? 'FAULTLINE_GEMINI_EXTRACTION_MODEL' : 'FAULTLINE_GEMINI_EXTRACTION_FALLBACK_MODEL'));
/** Set once Google has refused the built-in default as gone; later calls go straight to NEXT_GEMINI_MODEL. */
let builtInModelGone = false;
const warnedGone = new Set<string>();

/** True when Google says the model does not exist (any more): a 404, never a rate limit, a bad key or an outage. */
export function isModelGoneError(error: unknown): boolean {
  if ((error as { status?: unknown } | null)?.status === 404) return true;
  return /"code"\s*:\s*404\b/.test(String((error as { message?: unknown } | null)?.message ?? ''));
}

function warnGone(model: string, next: string | null): void {
  if (warnedGone.has(model)) return;
  warnedGone.add(model);
  // Straight to stderr: a line for the person at the terminal, with model names only.
  if (typeof process === 'undefined' || !process.stderr) return;
  process.stderr.write(next !== null
    ? `faultline: Google no longer offers ${model} to this key. Using ${next} instead. Set FAULTLINE_GEMINI_MODEL to choose a model.\n`
    : `faultline: Google does not offer the model ${model} to this key. Set FAULTLINE_GEMINI_MODEL (and FAULTLINE_GEMINI_EXTRACTION_MODEL, if you set it) to another model.\n`);
}

/**
 * Run one call on `model`. When that is the built-in default and Google refuses
 * it as gone, the call is repeated on NEXT_GEMINI_MODEL, and stderr says which
 * model runs. A model named in the environment is never replaced: the refusal is
 * thrown, and stderr says what to set. Returns the reply and the model that gave it.
 */
async function onModel<T>(model: string, call: (model: string) => Promise<T>, extraction = false): Promise<{ response: T; model: string }> {
  const builtIn = isBuiltIn(model, extraction);
  let current = builtIn && builtInModelGone ? NEXT_GEMINI_MODEL : model;
  for (;;) {
    try {
      return { response: await call(current), model: current };
    } catch (error) {
      if (!isModelGoneError(error)) throw error;
      const next = builtIn && current === DEFAULT_GEMINI_MODEL ? NEXT_GEMINI_MODEL : null;
      warnGone(current, next);
      if (next === null) throw error;
      builtInModelGone = true;
      current = next;
    }
  }
}

/**
 * One extraction call with rate-limit handling: on a rate limit, wait and retry
 * once on the extraction model, then run once on GEMINI_EXTRACTION_FALLBACK_MODEL.
 * Any other error, and a rate limit with nothing left to try, is thrown. Returns
 * the reply and the model that produced it, so usage is recorded on that model.
 */
async function callExtraction(
  ai: ReturnType<typeof getClient>,
  request: (model: string) => Parameters<ReturnType<typeof getClient>['models']['generateContent']>[0],
): Promise<{ response: any; model: string }> {
  const attempts: string[] = [GEMINI_EXTRACTION_MODEL, GEMINI_EXTRACTION_MODEL];
  if (GEMINI_EXTRACTION_FALLBACK_MODEL !== null) attempts.push(GEMINI_EXTRACTION_FALLBACK_MODEL);
  let lastError: unknown;
  for (let i = 0; i < attempts.length; i += 1) {
    const model = attempts[i];
    if (i === 1) await new Promise((resolve) => setTimeout(resolve, extractionRetryDelayMs()));
    try {
      return await onModel(model, (m) => ai.models.generateContent(request(m)), true);
    } catch (error) {
      lastError = error;
      if (!isRateLimitError(error)) throw error;
      console.warn(`claim extraction rate-limited on ${model} (attempt ${i + 1} of ${attempts.length}): ${rateLimitQuotaOf(error)}`);
    }
  }
  throw lastError;
}

/**
 * The model a verdict judge call is retried on, once, when Google rate-limits
 * the call on GEMINI_MODEL: FAULTLINE_GEMINI_FALLBACK_MODEL. Null when unset,
 * blank or the same as GEMINI_MODEL; the judge then runs exactly as before,
 * with no second call. The judge falls back (verifyClaim, and
 * verifyClaimGrounded when its caller asks), and so does verifyClaim's own search. Extraction has its own retry and
 * fallback (callExtraction, GEMINI_EXTRACTION_FALLBACK_MODEL); the separate source search and the
 * critique never fall back (GoPMO 1.18.11.7.127, 1.18.11.1.68).
 */
export const GEMINI_FALLBACK_MODEL: string | null = (() => {
  const raw = typeof process !== 'undefined' ? process.env?.FAULTLINE_GEMINI_FALLBACK_MODEL?.trim() : undefined;
  return raw && raw !== GEMINI_MODEL ? raw : null;
})();

/** One judge reply and the model that produced it. */
interface JudgeReply {
  response: any;
  /** The model the reply came from: GEMINI_MODEL, or GEMINI_FALLBACK_MODEL after a rate limit. */
  model: string;
  /** True when the primary was rate-limited and the fallback model answered. */
  fallback: boolean;
}

/**
 * Run one judge call on GEMINI_MODEL. When Google rejects it with a rate limit
 * (isRateLimitError, which excludes an empty account) and a fallback model is
 * set, run the same request once on GEMINI_FALLBACK_MODEL. Any other error,
 * and any error from the fallback call, is thrown to the caller, which reports
 * the claim as not checked. A rejected call returns no usage, so it records no
 * usage leg; the caller records the leg of the call that answered.
 */
async function callJudge(
  ai: ReturnType<typeof getClient>,
  request: (model: string) => Parameters<ReturnType<typeof getClient>['models']['generateContent']>[0],
  allowFallback: boolean,
): Promise<JudgeReply> {
  try {
    return { ...await onModel(GEMINI_MODEL, (m) => ai.models.generateContent(request(m))), fallback: false };
  } catch (error) {
    if (!allowFallback || GEMINI_FALLBACK_MODEL === null || !isRateLimitError(error)) throw error;
    const model = GEMINI_FALLBACK_MODEL;
    return { response: await ai.models.generateContent(request(model)), model, fallback: true };
  }
}

/**
 * BLG-005 defect-1: emit real Gemini SDK usage to the active scan's usage sink.
 * The SDK response carries usageMetadata (prompt, candidates, tool-use prompt and thoughts counts);
 * the engine previously discarded it. No-op outside a captureUsage() scope.
 * `isGrounding` = true only when this call used the googleSearch tool (bills the
 * per-grounded-prompt surcharge); false for extraction and shared-source verify.
 */
function recordGeminiUsage(response: any, isGrounding: boolean, callType: string, model: string = GEMINI_MODEL): void {
  const u = response?.usageMetadata ?? {};
  recordUsage({
    provider: 'gemini',
    model,
    callType,
    // Google bills tool-use prompt tokens as input and thinking tokens as output; neither is in
    // promptTokenCount or candidatesTokenCount. One grounded call on 2026-10-21 reported 25/79 there
    // and 122 tool-use + 120 thinking tokens beside them (GoPMO 1.18.11.7.18).
    inputTokens: count(u.promptTokenCount) + count(u.toolUsePromptTokenCount),
    outputTokens: count(u.candidatesTokenCount) + count(u.thoughtsTokenCount),
    isGrounding,
    // Gemini 3 bills Google Search grounding per query, so a grounded leg carries how many it ran.
    ...(isGrounding ? { searchQueries: searchQueryCount(response) } : {}),
  });
}

/** The number of search queries a grounded reply lists, 0 when it lists none. */
function searchQueryCount(response: any): number {
  const queries = response?.candidates?.[0]?.groundingMetadata?.webSearchQueries;
  return Array.isArray(queries) ? queries.length : 0;
}

const count = (n: unknown): number => (typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : 0);

// Helper to sanitize JSON strings by finding the first { or [ and last } or ]
const cleanJson = (text: string): string => {
  if (!text) return '';
  if (isWholeJson(text)) return text;

  // First try to extract from markdown code blocks
  const match = text.match(/```json\s*([\s\S]*?)\s*```/);
  if (match && match[1]) {
    return match[1].trim();
  }

  // If no code blocks, look for the first '{' or '[' and the last '}' or ']'
  const firstBrace = text.indexOf('{');
  const firstBracket = text.indexOf('[');

  let start = -1;
  let end = -1;

  // Determine if it's likely an object or array
  if (firstBrace !== -1 && (firstBracket === -1 || firstBrace < firstBracket)) {
      start = firstBrace;
      end = text.lastIndexOf('}');
  } else if (firstBracket !== -1) {
      start = firstBracket;
      end = text.lastIndexOf(']');
  }

  if (start !== -1 && end !== -1 && end > start) {
      return text.substring(start, end + 1);
  }

  // Fallback: return trimmed text and hope for the best
  return text.replace(/```json\n?|```/g, '').trim();
};

const getClient = (apiKey: string) => {
  if (typeof GoogleGenAI === 'undefined') {
    throw new Error("GoogleGenAI SDK failed to load.");
  }
  return new GoogleGenAI({ apiKey });
};

export const extractClaims = async (text: string, apiKey: string, image?: { data: string, mimeType: string }): Promise<Claim[]> => {
  if ((!text && !image) || !apiKey) return [];

  const prompt = `
    Analyze the following ${image ? 'image and text' : 'text'} and decompose it into "structural elements" (atomic claims).
    Focus on extracting assertions that bear the weight of the argument.
    ${image ? 'If the image contains text or data, treat that as the primary source of structural elements.' : ''}

    CRITICAL RULE: Each sentence that contains an independently verifiable assertion must be extracted as its own separate claim. Do not merge claims from different sentences. If the text contains N distinct factual sentences, return at least N claims.

    ${CITATION_EXTRACTION_RULE}

    ${text ? `Text: "${text}"` : ''}

    Return a JSON array where each object has:
    - id: a unique string ID (e.g., "c1")
    - text: the specific claim as a standalone sentence
    - type: one of "fact" (verifiable), "opinion" (subjective), "interpretation" (inference)
    - importance: integer 1-5 (5 being critical to the argument's integrity)
    - citation: only for a cited work, the citation object described in the CITATIONS RULE
  `;

  const parts: any[] = [{ text: prompt }];
  if (image) {
    parts.unshift({ inlineData: { mimeType: image.mimeType, data: image.data } });
  }

  // A reply to a short text that fills the whole output limit is a model repeating itself, not a long
  // list of claims (2 of about 40 on texts under 2,000 characters, 2026-12-24): asked once more.
  const response = await askForClaims(apiKey, parts, text.length <= RUNAWAY_TEXT_CHARS ? 2 : 1);
  // An empty reply (a blocked or cut-off response) is a failed extraction, not "no claims".
  if (!response.text?.trim()) throw new ExtractionError('invalid_output', new Error('empty extraction reply'));
  return parseExtractedClaims(cleanJson(response.text));
};

/** Up to this many characters, a text cannot need the extraction output limit (32,768 visible tokens). */
const RUNAWAY_TEXT_CHARS = 20_000;

/** The extraction call, made again while the reply is cut off at its limit and `attempts` are left. Every call's usage is recorded. */
async function askForClaims(apiKey: string, parts: any[], attempts: number): Promise<any> {
  let response: any;
  let answeredBy: string = GEMINI_EXTRACTION_MODEL;
  try {
    const ai = getClient(apiKey);
    ({ response, model: answeredBy } = await callExtraction(ai, (m) => ({
      model: m,
      contents: { parts },
      config: {
        ...geminiCeilingConfig('extract'),
        responseMimeType: "application/json",
        responseSchema: {
          type: 'ARRAY',
          items: {
            type: 'OBJECT',
            properties: {
              id: { type: 'STRING' },
              text: { type: 'STRING' },
              type: { type: 'STRING' },
              importance: { type: 'INTEGER' },
              citation: GEMINI_CITATION_SCHEMA,
            },
            required: ["id", "text", "type", "importance"]
          }
        }
      }
    })));
  } catch (error) {
    throw ExtractionError.fromProviderError(error);
  }

  recordGeminiUsage(response, false, 'extraction', answeredBy);
  // Checked before the empty-reply test: a reply cut at its ceiling is a truncated
  // extraction, never fewer claims and never "unreadable" (GoPMO 1.18.11.7.18).
  if (!isGeminiTruncated(response)) return response;
  if (attempts > 1) return askForClaims(apiKey, parts, attempts - 1);
  throw new ExtractionError('output_truncated', new OutputTruncatedError('gemini', 'extract'));
}

/**
 * The context call: one small request for a text and the claims taken from it
 * (cli/scan.ts addClaimContext). Separate
 * from extractClaims, whose request it never changes. Same model, retry and
 * fallback as extraction, usage recorded as extraction. Resolves to the parsed
 * reply (untrusted: the scan checks every field against the text); throws
 * on a failed call, a truncated reply or an unreadable one, and the scan then
 * gives those claims no context.
 */
export const extractClaimContext = async (
  text: string,
  claims: ReadonlyArray<{ id: string; text: string }>,
  apiKey: string,
): Promise<unknown> => {
  if (!apiKey || !text || claims.length === 0) return [];
  const ai = getClient(apiKey);
  const { response, model } = await callExtraction(ai, (m) => ({
    model: m,
    contents: { parts: [{ text: contextCallPrompt(text, claims) }] },
    config: {
      ...geminiCeilingConfig('extract'),
      responseMimeType: 'application/json',
      responseSchema: GEMINI_CONTEXT_CALL_SCHEMA,
    },
  }));
  recordGeminiUsage(response, false, 'extraction', model);
  if (isGeminiTruncated(response)) throw new OutputTruncatedError('gemini', 'extract');
  if (!response.text?.trim()) return [];
  return JSON.parse(cleanJson(response.text));
};

/**
 * How a claim's search is asked for. The second wording runs only when the first came back
 * without a source. `about` is what the claim's text lacks of its context ('' when it lacks
 * nothing, and the requests are then as without it).
 */
const SEARCH_REQUESTS: ReadonlyArray<(claim: string, about: string) => string> = [
  (claim, about) => `Search the web for evidence relevant to this claim. Return what you found: one line for each source, with its site and what it says about the claim, in a full sentence with its exact figures, dates and names.\n\nClaim: "${claim}"${about ? `\nThe claim is about, copied from the text it was taken from: ${about}` : ''}`,
  (claim, about) => `Use Google Search now. Search query: ${about ? `${about} ` : ''}${claim}\n\nReturn what the results say: one line for each source, with its site and what it says about the claim, in a full sentence with its exact figures, dates and names.`,
];

/** The model Google says answered, or the one that was asked when the reply does not say. */
function servedModelOf(response: any, asked: string): string {
  return typeof response?.modelVersion === 'string' && response.modelVersion.length > 0 ? response.modelVersion : asked;
}

/**
 * The pages a grounded reply lists, each once, those most of its findings rest on
 * first (groundingSupports), since only the first few are shown. A chunk without a
 * web uri is not a source the reader can open.
 */
function groundedSourcesOf(response: any): Array<{ title: string; uri: string }> {
  const metadata = response?.candidates?.[0]?.groundingMetadata;
  const chunks = metadata?.groundingChunks;
  if (!Array.isArray(chunks)) return [];
  const uses = chunks.map(() => 0);
  for (const support of Array.isArray(metadata.groundingSupports) ? metadata.groundingSupports : []) {
    for (const i of Array.isArray(support?.groundingChunkIndices) ? support.groundingChunkIndices : []) if (uses[i] !== undefined) uses[i]!++;
  }
  const sources = chunks
    .map((chunk: any, i: number) => ({ chunk, uses: uses[i]! }))
    .sort((a, b) => b.uses - a.uses)
    .map((c) => c.chunk)
    .filter((chunk: any) => typeof chunk?.web?.uri === 'string' && chunk.web.uri.length > 0)
    .map((chunk: any) => ({ title: chunk.web.title || 'Source', uri: chunk.web.uri as string }));
  return sources.filter((v, i, a) => a.findIndex((t) => t.uri === v.uri) === i);
}

/**
 * What a claim says when Google refused its search with a 429. A key on Google's free tier
 * always gets that for a request with web search (2026-12-24), so "try again shortly" alone
 * would send such a user round in circles.
 */
export const SEARCH_REFUSED_EXPLANATION =
  "Google refused the web search for this claim, so it was not checked. Web search is not part of Google's free tier: turn on billing for the key. If billing is on, a limit was reached: a limit per minute clears shortly, Google's daily limit on searches at midnight Pacific time.";

/** The search of verifyClaim was refused with a rate or quota limit. */
class SearchRefusedError extends Error {}

/**
 * The search half of verifyClaim: Google Search through the judge model, asked
 * only to report what it finds. Asked to search and judge in one request, the
 * Gemini 3 models often sent no page back, which gives no source and so no
 * verdict (GoPMO 1.18.11.36). `reply` is the last one; `sources` is empty when a
 * search ran and found none. A reply Google blocked or stopped, or one that lists
 * pages and says nothing about them, is no answer: the second wording is tried, and
 * when no request finished, this throws RetrievalError and the claim is not checked.
 */
async function searchForClaim(claim: Claim, ai: ReturnType<typeof getClient>, seen: { searched: boolean }): Promise<{ reply: any; model: string; fallback: boolean; sources: Array<{ title: string; uri: string }>; truncated: boolean }> {
  let last: { reply: any; model: string; fallback: boolean } = { reply: undefined, model: GEMINI_MODEL, fallback: false };
  let finished = false;
  let failure = '';
  const about = contextSearchTerms(claim);
  for (const ask of SEARCH_REQUESTS) {
    const answered = await callJudge(ai, (model) => ({
      model,
      contents: ask(claim.text, about),
      config: { ...geminiCeilingConfig('verify'), tools: [{ googleSearch: {} }] },
    }), true).catch((error: unknown) => { if (!isRateLimitError(error)) throw error;
      process.stderr.write(`Google refused the web search of a claim: ${rateLimitQuotaOf(error)}\n`);
      throw new SearchRefusedError();
    });
    const reply = answered.response;
    last = { reply, model: servedModelOf(reply, answered.model), fallback: answered.fallback };
    recordGeminiUsage(reply, true, 'grounded-retrieve:gemini', answered.model);
    if (groundedSourcesOf(reply).length > 0 || searchQueryCount(reply) > 0) seen.searched = true;
    if (isGeminiTruncated(reply)) return { ...last, sources: [], truncated: true };
    const blocked = retrievalBlockedReason(reply);
    const sources = groundedSourcesOf(reply);
    if (blocked || (sources.length > 0 && !reply.text?.trim())) {
      failure = blocked ?? 'returned pages and no findings';
      continue;
    }
    if (sources.length > 0) return { ...last, sources, truncated: false };
    finished = true;
  }
  if (!finished) throw new RetrievalError('provider_error', new Error(`Gemini search ${failure}`));
  return { ...last, sources: [], truncated: false };
}

/**
 * Verify one claim with Google alone: search first (searchForClaim), then judge
 * the claim against what the search reported, in a second request that has no
 * search tool. No source found: no judge call, and the claim is reported as
 * unverified (abstainWithoutSource).
 */
export const verifyClaim = async (claim: Claim, apiKey: string): Promise<VerificationResult> => {
  const seen = { searched: false };
  const result = await searchThenJudge(claim, apiKey, seen);
  return seen.searched ? { ...result, searched: true } : result;
};

/** The body of verifyClaim. `seen.searched` turns true once a reply shows that Google searched: a page or a query. */
const searchThenJudge = async (claim: Claim, apiKey: string, seen: { searched: boolean }): Promise<VerificationResult> => {
  if (!apiKey) throw new Error("API Key required");

  try {
    const ai = getClient(apiKey);
    const search = await searchForClaim(claim, ai, seen);
    // A search cut at its ceiling is not a search that found nothing.
    if (search.truncated) return truncatedVerdict(claim.id);
    const retrievedAt = new Date().toISOString();
    if (search.sources.length === 0) {
      return abstainWithoutSource({
        claimId: claim.id, status: 'supported', explanation: '', sources: [],
        ...searchSuggestionsOf(search.reply?.candidates?.[0]?.groundingMetadata),
        provenance: { provider: 'gemini', model: search.model, verifiedAt: retrievedAt, retriever: 'gemini-grounding', retrievedAt, ...(search.fallback ? { judgeFallback: true } : {}) },
      });
    }

    const prompt = `
    You are a structural engineer for information integrity.
    Stress-test this claim using ONLY the search findings below. Do not use your own knowledge.

    Claim: "${claim.text}"${contextJudgeBlock(claim, '    ')}${ownLinkJudgeLine(claim, '    ')}

    Search findings:
    ${String(search.reply.text ?? '').trim()}

    Determine if the claim holds up ("supported"), fails ("contradicted"), or is inconclusive ("mixed").

    CALIBRATION RULE — apply before returning status:
    Use "mixed" when ANY of these conditions hold:
    - Different meta-analyses or major studies reach opposite conclusions
    - The effect is dose-dependent (harmful above a threshold, neutral or beneficial below it)
    - A major regulatory or scientific body (IARC, WHO, FDA, EFSA) classifies the agent as "possibly" or "probably" harmful (e.g. Group 2A/2B, Category 2) — not definitively
    - The claim is true in some populations, conditions, or dose ranges but not others
    - Scientific consensus is actively contested in peer-reviewed literature or has shifted in the last decade
    Use "contradicted" ONLY when the preponderance of robust, consistent evidence clearly refutes the claim with no meaningful body of contrary peer-reviewed evidence.
    When in doubt between "contradicted" and "mixed", always choose "mixed".
    ROUNDING RULE: a figure in the claim that the finding's figure rounds to agrees with it (8,849 and 8,848.86).

    ${SOURCES_ADDRESS_RULE}

    Return strictly a JSON object. No markdown, no preamble.
    { "status": "supported" | "contradicted" | "mixed" | "unverified", "${SOURCES_ADDRESS_KEY}": true | false, "explanation": "Concise engineering assessment (max 2 sentences)." }
  `;
    // A rate limit on GEMINI_MODEL is retried once on GEMINI_FALLBACK_MODEL (callJudge).
    const { response, model, fallback } = await callJudge(ai, (judgeModel) => ({
      model: judgeModel,
      contents: prompt,
      // No search tool here, so Gemini can be held to one JSON object (as in verifyClaimGrounded).
      config: { ...geminiCeilingConfig('verifyGrounded'), responseMimeType: 'application/json', responseSchema: geminiVerdictSchema(true) },
    }), true);

    // Priced at the rates of the model that answered, the fallback included.
    recordGeminiUsage(response, false, 'grounded-verify:gemini', model);
    // A reply cut at its ceiling is not a verdict, even if the part that arrived parses.
    if (isGeminiTruncated(response)) return truncatedVerdict(claim.id);
    const returnedAt = new Date().toISOString();
    const servedModel = servedModelOf(response, model);
    const verdict = readVerdictReply(cleanJson(response.text || ''));
    if (!verdict) {
      // Length only: the reply can quote the submitted claim, and stdout is kept
      // as operational logs on the hosted API (faultline-web privacy page, PR 61).
      console.warn(`Failed to parse JSON from verification response (${response.text?.length ?? 0} chars)`);
      // Not a verdict: no status, no sources, no provenance (al:5b18840b0116047a item c).
      return unparseableVerdict(claim.id);
    }

    // A definite verdict with no source the reader can open is reported as
    // unverified (abstainWithoutSource); absence of evidence is not a verdict.
    // A reply saying the sources do not address the claim makes it not
    // checkable, whatever its status (notCheckableVerdict, applied there).
    return abstainWithoutSource({
      claimId: claim.id,
      status: verdict.status,
      explanation: verdict.explanation,
      sources: search.sources.slice(0, 3),
      ...searchSuggestionsOf(search.reply.candidates?.[0]?.groundingMetadata),
      provenance: {
        provider: 'gemini', model: servedModel, verifiedAt: returnedAt, retriever: 'gemini-grounding', retrievedAt,
        ...(fallback ? { judgeFallback: true } : {}),
      },
      ...(verdict.sourcesAddressClaim === false ? { notCheckable: true } : {}),
    });

  } catch (error) {
    if (error instanceof SearchRefusedError) return { claimId: claim.id, status: 'unverified', explanation: SEARCH_REFUSED_EXPLANATION, sources: [], apiError: true, apiErrorReason: 'rate_limited' };
    if (error instanceof RetrievalError) return { claimId: claim.id, status: 'unverified', explanation: error.message, sources: [], apiError: true, apiErrorReason: error.reason };
    console.error(`Error verifying claim ${claim.id}:`, error);
    return {
      claimId: claim.id,
      status: 'unverified',
      explanation: sanitizeVerifyError(error),
      sources: [],
      // The verification did NOT run (provider/API error — quota 429, model 503,
      // network). 'unverified' here means "never checked", not "checked, no
      // support found". apiError lets every consumer tell the two apart instead
      // of silently reporting a confident-but-false 'unverified' verdict.
      apiError: true,
      // An empty account keeps its reason, so the CLI does not ask for a re-run that cannot succeed.
      ...(classifyApiError(error) === 'provider_out_of_credits' ? { apiErrorReason: 'provider_out_of_credits' as const } : {}),
    };
  }
};

/**
 * The Search Suggestions of one grounded response, unaltered, or {} when the
 * response carries none. Google's grounding terms require the suggestion chip
 * (`searchEntryPoint.renderedContent`, HTML and CSS) to be displayed as given
 * wherever the grounded result is shown, so nothing here trims or rewrites it.
 * fw renders it next to the verdict (fw al:da4e96a09515f831, GoPMO 1.18.11.3).
 */
export const searchSuggestionsOf = (
  metadata: unknown,
): { searchEntryPoint?: { renderedContent: string }; webSearchQueries?: string[] } => {
  if (!metadata || typeof metadata !== 'object') return {};
  const m = metadata as { searchEntryPoint?: { renderedContent?: unknown }; webSearchQueries?: unknown };
  const out: { searchEntryPoint?: { renderedContent: string }; webSearchQueries?: string[] } = {};
  const rendered = m.searchEntryPoint?.renderedContent;
  if (typeof rendered === 'string' && rendered.length > 0) out.searchEntryPoint = { renderedContent: rendered };
  if (Array.isArray(m.webSearchQueries)) {
    const queries = m.webSearchQueries.filter((q): q is string => typeof q === 'string');
    if (queries.length > 0) out.webSearchQueries = queries;
  }
  return out;
};

/**
 * Why a Gemini source-search reply did not finish normally, or null when it did.
 * Used by the consensus source search only; the default verify path keeps its
 * own handling. A missing finishReason is read as a normal finish.
 */
export const retrievalBlockedReason = (response: unknown): string | null => {
  const r = response as { promptFeedback?: { blockReason?: unknown }; candidates?: Array<{ finishReason?: unknown }> } | null;
  if (r?.promptFeedback?.blockReason) return 'prompt blocked';
  if (!Array.isArray(r?.candidates) || r.candidates.length === 0) return 'returned no candidate';
  const finish = r.candidates[0]?.finishReason;
  if (finish !== undefined && finish !== 'STOP' && finish !== 'MAX_TOKENS') return `stopped early (${String(finish)})`;
  return null;
};

/**
 * The one grounded source-search call, capped at the retrieve ceiling
 * (providers/call-ceilings.ts). retrieveSources and retrieveSourcesWithStatus
 * both make it, so the two cannot drift apart on prompt, model or ceiling.
 */
const callSourceSearch = (claimText: string, apiKey: string) => {
  const prompt = `Search the web for evidence relevant to this claim. Return a one-sentence summary of what you found.\n\nClaim: "${claimText}"`;
  return onModel(GEMINI_MODEL, (model) => getClient(apiKey).models.generateContent({
    model,
    contents: prompt,
    config: { ...geminiCeilingConfig('retrieve'), tools: [{ googleSearch: {} }] },
  }));
};

/**
 * Retrieve grounding sources for a claim using gemini's native googleSearch
 * tool — the same grounding mechanism `verifyClaim` uses, but exposed as a
 * pure retrieval primitive for the consensus engine's Retriever seam.
 *
 * Returns up to 3 de-duplicated sources, or [] when the search ran and found
 * none. A search that could not run (no key, an API error, a blocked prompt, no
 * candidate, a stop other than STOP, a reply cut off at its ceiling) throws
 * RetrievalError with the classified reason, so the
 * consensus engine reports the claim as not checked instead of judging it
 * against an empty source list.
 */
export const retrieveSources = async (claimText: string, apiKey: string): Promise<Array<{ title: string; uri: string }>> => {
  if (!apiKey) throw new RetrievalError('provider_error', new Error('no Gemini API key for the source search'));
  if (!claimText) return [];

  try {
    const { response, model } = await callSourceSearch(claimText, apiKey);

    recordGeminiUsage(response, true, 'grounded-retrieve:gemini', model);
    // A blocked prompt, no candidate, or a stop for any reason other than a normal
    // finish is a failed retrieval, not a search that found nothing.
    const blocked = retrievalBlockedReason(response);
    if (blocked) throw new RetrievalError('provider_error', new Error(`Gemini source search ${blocked}`));
    // A cut-off retrieval is a failed retrieval, classified in the catch below.
    if (isGeminiTruncated(response)) throw new OutputTruncatedError('gemini', 'retrieve');
    const sources: Array<{ title: string; uri: string }> = [];
    const chunks = response.candidates?.[0]?.groundingMetadata?.groundingChunks;
    if (chunks) {
      chunks.forEach((chunk: any) => {
        // A chunk without a web uri is not a source the reader can open.
        if (typeof chunk.web?.uri === 'string' && chunk.web.uri.length > 0) {
          sources.push({ title: chunk.web.title || 'Source', uri: chunk.web.uri });
        }
      });
    }
    const uniqueSources = sources.filter((v, i, a) => a.findIndex(t => t.uri === v.uri) === i);
    return uniqueSources.slice(0, 3);
  } catch (error) {
    const failure = RetrievalError.fromError(error);
    // The reason only: the raw error can carry the provider payload.
    console.error(`Source search failed: ${failure.reason}`);
    throw failure;
  }
};

/** Candidate stops that mean the model or Google's filters withheld the answer. */
const GEMINI_POLICY_STOPS = new Set(['SAFETY', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII', 'RECITATION', 'IMAGE_SAFETY']);

const GEMINI_PARSE_ERROR: RetrievalOutcome = { status: 'parse_error', sources: [], detail: 'unexpected shape' };

/**
 * The same search, with how it ended. Never throws. A missing key, an upstream
 * error, a cut-off reply, a safety stop or a reply that is not a candidate
 * list never reads as zero: zero is a completed reply with no grounding chunks.
 * Details are fixed phrases; no error text, claim text or key is carried or logged.
 */
export const retrieveSourcesWithStatus = async (claimText: string, apiKey: string): Promise<RetrievalOutcome> => {
  if (!apiKey) return { status: 'provider_error', sources: [], detail: 'missing api key' };
  if (!claimText) return { status: 'provider_error', sources: [], detail: 'no claim text' };

  let response: unknown;
  let model: string;
  try {
    ({ response, model } = await callSourceSearch(claimText, apiKey));
  } catch (error) {
    return logRetrieveFailure(classifyGeminiRetrieveError(error));
  }

  recordGeminiUsage(response, true, 'grounded-retrieve:gemini', model);
  const outcome = classifyGeminiRetrieval(response);
  return outcome.status === 'hits' || outcome.status === 'zero' ? outcome : logRetrieveFailure(outcome);
};

function classifyGeminiRetrieveError(error: unknown): RetrievalOutcome {
  const e = (typeof error === 'object' && error !== null ? error : {}) as { name?: unknown; status?: unknown };
  if (e.name === 'TimeoutError' || e.name === 'AbortError') return { status: 'timeout', sources: [], detail: 'deadline reached' };
  if (typeof e.status === 'number' && Number.isInteger(e.status)) return { status: 'provider_error', sources: [], detail: `http ${e.status}` };
  return { status: 'provider_error', sources: [], detail: 'request failed' };
}

/** Read a 2xx generateContent reply. Failures are read before any grounding chunk is. */
function classifyGeminiRetrieval(response: unknown): RetrievalOutcome {
  if (typeof response !== 'object' || response === null || Array.isArray(response)) return GEMINI_PARSE_ERROR;
  const r = response as { candidates?: unknown; promptFeedback?: { blockReason?: unknown } | null };
  if (r.promptFeedback && typeof r.promptFeedback === 'object' && r.promptFeedback.blockReason) {
    return { status: 'policy_block', sources: [], detail: 'prompt blocked' };
  }
  if (!Array.isArray(r.candidates)) return GEMINI_PARSE_ERROR;
  const candidate = r.candidates[0] as { finishReason?: unknown; groundingMetadata?: { groundingChunks?: unknown } | null } | undefined | null;
  if (r.candidates.length === 0) return { status: 'provider_error', sources: [], detail: 'no candidate' };
  if (typeof candidate !== 'object' || candidate === null) return GEMINI_PARSE_ERROR;
  // A cut-off retrieval is a failed retrieval.
  if (isGeminiTruncated(response)) return { status: 'provider_error', sources: [], detail: 'output truncated' };
  const finish = candidate.finishReason;
  if (typeof finish === 'string' && GEMINI_POLICY_STOPS.has(finish)) return { status: 'policy_block', sources: [], detail: 'safety stop' };
  if (finish !== undefined && finish !== 'STOP') return { status: 'provider_error', sources: [], detail: 'candidate not finished' };

  const metadata: unknown = candidate.groundingMetadata;
  // No metadata on a normal finish is a search that found nothing; metadata
  // that is not an object is unreadable, never zero.
  if (metadata === undefined || metadata === null) return { status: 'zero', sources: [] };
  if (typeof metadata !== 'object' || Array.isArray(metadata)) return GEMINI_PARSE_ERROR;
  const chunks = (metadata as { groundingChunks?: unknown }).groundingChunks;
  if (chunks === undefined || chunks === null) return { status: 'zero', sources: [] };
  if (!Array.isArray(chunks)) return GEMINI_PARSE_ERROR;
  const sources: Array<{ title: string; uri: string }> = [];
  for (const chunk of chunks) {
    if (typeof chunk !== 'object' || chunk === null || Array.isArray(chunk)) return GEMINI_PARSE_ERROR;
    const web = (chunk as { web?: { title?: unknown; uri?: unknown } }).web;
    if (!web) continue;
    if (typeof web.uri !== 'string') return GEMINI_PARSE_ERROR;
    // A chunk without a web uri is not a source the reader can open.
    if (web.uri.length === 0) continue;
    sources.push({ title: typeof web.title === 'string' && web.title ? web.title : 'Source', uri: web.uri });
  }
  const uniqueSources = sources.filter((v, i, a) => a.findIndex(t => t.uri === v.uri) === i).slice(0, 3);
  return uniqueSources.length > 0 ? { status: 'hits', sources: uniqueSources } : { status: 'zero', sources: [] };
}

/** With FAULTLINE_DEBUG set: the status and its fixed detail only, never the error or the reply. */
function logRetrieveFailure(outcome: RetrievalOutcome): RetrievalOutcome {
  if (typeof process !== 'undefined' && process.env?.FAULTLINE_DEBUG) {
    process.stderr.write(`[gemini-grounding] retrieve failed: ${outcome.status} (${outcome.detail})\n`);
  }
  return outcome;
}

/**
 * One source line of the shared-source prompt: `[n] title — uri`, plus the
 * source's excerpt text on the next line when `withExcerpts` is set and the
 * source has one (the parallel grounding mode; the judge cannot open links).
 */
export const groundedSourceLine = (
  s: { title: string; uri: string; snippet?: string },
  i: number,
  withExcerpts: boolean,
): string => {
  const line = `[${i + 1}] ${s.title} — ${s.uri}`;
  const excerpt = withExcerpts && typeof s.snippet === 'string' ? s.snippet.trim() : '';
  return excerpt ? `${line}\n    Excerpt: ${excerpt}` : line;
};

/** How a consensus vote reads the shared sources: from them alone. */
const ONLY_SOURCES_RULE = `Stress-test this claim using ONLY the retrieved sources below. Do not perform
    your own search; judge against the shared evidence set.`;

/**
 * How the Parallel mode's judge reads them: with what the model knows. Told to judge from the
 * excerpts alone, it took another company's figure for this one's (GoPMO 1.18.11.38: 5 true
 * statements of six reports called false in the first build that did so, 0 with this rule).
 */
const KNOWING_JUDGE_RULE = `Stress-test this claim with the retrieved sources below and with what you know
    yourself. Do not perform your own search. "contradicted" only when a source about
    the very same subject and time gives another fact and you do not know the claim to
    be right. Where the sources and your own knowledge disagree, say "mixed".`;

/**
 * Verify a claim AGAINST a shared, pre-retrieved set of sources.
 * Unlike `verifyClaim` (which runs its own googleSearch), this judges using
 * ONLY the supplied sources, so it can participate in a consensus fan-out where
 * every provider reasons over identical evidence.
 */
export const verifyClaimGrounded = async (
  claim: Claim,
  sources: Array<{ title: string; uri: string; snippet?: string }>,
  apiKey: string,
  opts: { withExcerpts?: boolean; sourcesRule?: boolean; rateLimitFallback?: boolean; claimContext?: boolean; ownLinkRule?: boolean } = {},
): Promise<VerificationResult> => {
  if (!apiKey) throw new Error('API Key required');

  // The sources rule is asked for and read only when the caller sets it (the
  // parallel grounding mode), so the consensus prompt is unchanged.
  const sourcesRule = opts.sourcesRule === true;
  const sourceBlock = sources.length > 0
    ? sources.map((s, i) => groundedSourceLine(s, i, opts.withExcerpts === true)).join('\n')
    : '(no sources retrieved)';

  const prompt = `
    You are a structural engineer for information integrity.
    ${sourcesRule ? KNOWING_JUDGE_RULE : ONLY_SOURCES_RULE}

    Claim: "${claim.text}"${opts.claimContext === true ? contextJudgeBlock(claim, '    ') : ''}${opts.ownLinkRule === true ? ownLinkJudgeLine(claim, '    ') : ''}

    Retrieved sources:
    ${sourceBlock}

    Determine if the claim holds up ("supported"), fails ("contradicted"), or is
    inconclusive ("mixed"). If the sources are empty or insufficient, judge from
    your own knowledge and lean "mixed" when uncertain.
${sourcesRule ? `
    ${SOURCES_ADDRESS_RULE}
` : ''}
    Return strictly a JSON object. No markdown, no preamble.
    { "status": "supported" | "contradicted" | "mixed" | "unverified", ${sourcesRule ? `"${SOURCES_ADDRESS_KEY}": true | false, ` : ''}"explanation": "Concise assessment (max 2 sentences)." }
  `;

  try {
    const ai = getClient(apiKey);
    // The rate-limit fallback runs only when the caller asks (the parallel
    // grounding mode); a consensus vote is unchanged.
    const { response, model, fallback } = await callJudge(ai, (judgeModel) => ({
      model: judgeModel,
      contents: prompt,
      // JSON mode: this call has no search tool, so Gemini can be held to valid
      // JSON. Without it the judge sometimes quoted a source inside the
      // explanation without escaping the quotes, and the reply could not be read
      // (1 in 40 in a local reproduction, 2026-11-06). The schema holds the reply
      // to one object: in JSON mode alone about 3 in 100 came back wrapped in an array.
      config: {
        ...geminiCeilingConfig('verifyGrounded'),
        responseMimeType: 'application/json',
        responseSchema: geminiVerdictSchema(sourcesRule),
      },
    }), opts.rateLimitFallback === true);

    // Priced at the rates of the model that answered, the fallback included.
    recordGeminiUsage(response, false, 'grounded-verify:gemini', model);
    // A cut-off vote is a failed vote with its own reason, not a verdict.
    if (isGeminiTruncated(response)) return { ...truncatedVerdict(claim.id), sources };
    const verdict = readVerdictReply(cleanJson(response.text || ''));
    // An unreadable reply is a failed vote, not a 'mixed' one (al:5b18840b0116047a item c).
    if (!verdict) return { ...unparseableVerdict(claim.id), sources };

    const result: VerificationResult = {
      claimId: claim.id,
      status: verdict.status,
      explanation: verdict.explanation,
      sources,
      // Only a verdict from another model than GEMINI_MODEL names it here, so the parallel mode does
      // not attribute it to GEMINI_MODEL (retrieveThenVerify keeps this model).
      // A primary verdict is left as before: the caller names the configured model.
      ...(fallback || model !== GEMINI_MODEL
        ? { provenance: { provider: 'gemini', model, verifiedAt: new Date().toISOString(), ...(fallback ? { judgeFallback: true } : {}) } }
        : {}),
    };
    // The judge said these sources are not about the claim: not checkable, no sources kept.
    return sourcesRule && verdict.sourcesAddressClaim === false ? notCheckableVerdict(result) : result;
  } catch (error) {
    // Grounded verify never ran (quota 429 / model 503 / network). Sanitize —
    // never leak the raw provider payload into a customer report — and flag
    // apiError so consensus fusion + caches treat it as "not checked".
    console.error(`Error verifying claim ${claim.id} (grounded gemini):`, error);
    return {
      claimId: claim.id,
      status: 'unverified',
      explanation: sanitizeVerifyError(error),
      sources,
      apiError: true,
      // An empty account keeps its reason, so the CLI does not ask for a re-run that cannot succeed.
      ...(classifyApiError(error) === 'provider_out_of_credits' ? { apiErrorReason: 'provider_out_of_credits' as const } : {}),
    };
  }
};

/**
 * One short question to the judge about its own verdict: the judge's model, ceiling and
 * rate-limit fallback, held to `schema`. Resolves to the answer `read` finds; throws when
 * the call failed, was cut off or gave none.
 */
async function askJudge<A>(apiKey: string, prompt: string, schema: unknown, callType: string, read: (reply: unknown) => A | undefined): Promise<A> {
  if (!apiKey) throw new Error('API Key required');
  const { response, model } = await callJudge(getClient(apiKey), (judgeModel) => ({
    model: judgeModel,
    contents: prompt,
    config: { ...geminiCeilingConfig('verifyGrounded'), responseMimeType: 'application/json', responseSchema: schema as any },
  }), true);
  recordGeminiUsage(response, false, callType, model);
  if (isGeminiTruncated(response)) throw new OutputTruncatedError('gemini', 'verifyGrounded');
  const answer = read(JSON.parse(cleanJson(response.text || '')));
  if (answer === undefined) throw new Error(`The ${callType} question gave no answer`);
  return answer;
}

/** Asked about a claim the judge has just called contradicted: is the evidence about the same subject and time (lib/claim-context.ts sameSubjectPrompt)? */
export const askSameSubject = (claim: Claim, explanation: string, sources: Array<{ title: string; uri: string; snippet?: string }>, apiKey: string): Promise<SameSubjectAnswer> =>
  askJudge(apiKey, sameSubjectPrompt(claim, explanation, sources), GEMINI_SAME_SUBJECT_SCHEMA, 'same-subject:gemini', sameSubjectAnswerOf);

/** Asked about a contradicted first-person claim no source ties to its speaker: is the wrong part about the speaker (lib/claim-context.ts aboutSpeakerPrompt)? */
export const askAboutSpeaker = (claim: Claim, explanation: string, apiKey: string): Promise<AboutSpeakerAnswer> =>
  askJudge(apiKey, aboutSpeakerPrompt(claim, explanation), GEMINI_ABOUT_SPEAKER_SCHEMA, 'about-speaker:gemini', aboutSpeakerOf);

/** A second opinion on a claim the judge has just called contradicted, from the findings of its own search and what the model knows (lib/claim-context.ts secondOpinionPrompt). */
export const askSecondOpinion = (claim: Claim, sources: Source[], apiKey: string): Promise<SecondOpinion> =>
  askJudge(apiKey, secondOpinionPrompt(claim, sources), GEMINI_SECOND_OPINION_SCHEMA, 'second-opinion:gemini', (reply) => secondOpinionOf(reply, sources));

/** The question behind a claim and the searches for it, from the extraction model (lib/claim-context.ts claimQuestionPrompt). */
export const askClaimQuestion = async (claim: Claim, apiKey: string): Promise<ClaimQuestion> => {
  if (!apiKey) throw new Error('API Key required');
  const { response, model } = await callExtraction(getClient(apiKey), (m) => ({
    model: m,
    contents: claimQuestionPrompt(claim),
    config: { ...geminiCeilingConfig('verifyGrounded'), responseMimeType: 'application/json', responseSchema: GEMINI_CLAIM_QUESTION_SCHEMA as any },
  }));
  recordGeminiUsage(response, false, 'extraction', model);
  if (isGeminiTruncated(response)) throw new OutputTruncatedError('gemini', 'verifyGrounded');
  const question = claimQuestionOf(JSON.parse(cleanJson(response.text || '')));
  if (!question) throw new Error('No question came back for the second search');
  return question;
};

/** Asked about a supported claim with a far-off open figure: is it a fair way to put it (lib/open-figure.ts openFigurePrompt)? */
export const askOpenFigure = (claim: Claim, explanation: string, apiKey: string): Promise<'yes' | 'no'> =>
  askJudge(apiKey, openFigurePrompt(claim.text, explanation), GEMINI_OPEN_FIGURE_SCHEMA, 'open-figure:gemini', openFigureAnswerOf);

export const generateCritiqueAndPrompt = async (originalText: string, failedClaims: Claim[], apiKey: string): Promise<{ critique: string; improvedPrompt: string }> => {
  if (!apiKey) return { critique: "Auth Error", improvedPrompt: "Missing API Key" };

  const prompt = `
    I have performed a structural integrity test on a text and found these fractures (contradicted or mixed claims):
    ${failedClaims.map(c => `- ${c.text}`).join('\n')}

    Original Text context: "${originalText.substring(0, 500)}..."

    1. Write a brief "Structural Integrity Assessment" (max 50 words) describing how stable or dangerous this information is. Use seismic/engineering metaphors.
    2. Suggest a "Reinforcement Prompt" the user could use to rebuild this answer with a stronger foundation.

    Return JSON: { "critique": string, "improvedPrompt": string }
  `;

  try {
    const ai = getClient(apiKey);
    const { response, model } = await onModel(GEMINI_MODEL, (m) => ai.models.generateContent({
      model: m,
      contents: prompt,
      config: { ...geminiCeilingConfig('critique'), responseMimeType: "application/json" }
    }));
    recordGeminiUsage(response, false, 'critique:gemini', model);
    // A cut-off critique takes the fallback below, like any failed critique.
    if (isGeminiTruncated(response)) throw new OutputTruncatedError('gemini', 'critique');
    const cleanedText = cleanJson(response.text || '{}');
    return JSON.parse(cleanedText);
  } catch (error) {
    return { critique: "Analysis incomplete.", improvedPrompt: "Verify facts before trusting AI outputs." };
  }
};
