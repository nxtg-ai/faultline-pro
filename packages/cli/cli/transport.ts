/**
 * Scan transport — hosted API or local engine, one interface.
 *
 * The guard subcommand and the MCP server both need to run a scan, and both
 * need to work in two situations:
 *
 *   HOSTED — `FAULTLINE_API_KEY` is set. The scan runs on our API, which holds
 *            server-side provider keys. The caller needs no provider key of
 *            their own. This is the paid path.
 *
 *   LOCAL  — no API key. The scan runs in-process against the caller's own
 *            provider key (`GEMINI_API_KEY` and friends). This is the free
 *            path, and it is what the published CLI has always done.
 *
 * Resolution is by credential, not by flag, so the common case needs no
 * configuration: set an API key and you are hosted, set a provider key and you
 * are local. Set neither and nothing is checked: the CLI says so and refuses to
 * invent verdicts (see noProviderKeyOutput in index.ts). Synthetic results come
 * only from an explicit `--provider mock`, and they are labelled SYNTHETIC.
 */

import { scan, type ScanResult } from './scan.js';
import { scanLocal } from './local-scan.js';
import { callWithKey, hideKeys } from '../lib/hide-key.js';
import { withNotice } from './practice.js';
import { DEFAULT_VERIFY_CAP } from './verify-cap.js';

/** Hosted API used when FAULTLINE_API_URL is not set explicitly. */
export const DEFAULT_API_URL = 'https://faultline-api.fly.dev';

export type TransportMode = 'hosted' | 'local';

export interface Transport {
  mode: TransportMode;
  /** Base URL, hosted mode only. */
  apiUrl?: string;
  /** Present in hosted mode. Never logged. */
  apiKey?: string;
}

/**
 * Decide how to run the scan.
 *
 * An explicit `apiUrl` (from --api-url) forces hosted mode, because a caller
 * naming a server means to use it; a missing key in that case is an error the
 * caller should see rather than a silent fallback to a different engine.
 */
export function resolveTransport(
  env: NodeJS.ProcessEnv = process.env,
  explicitApiUrl?: string,
): Transport {
  const apiKey = env.FAULTLINE_API_KEY;
  const apiUrl = explicitApiUrl || env.FAULTLINE_API_URL;

  if (apiKey || explicitApiUrl) {
    return { mode: 'hosted', apiUrl: apiUrl || DEFAULT_API_URL, apiKey };
  }
  return { mode: 'local' };
}

/** Thrown when the hosted API refuses or fails a scan. */
export class HostedScanError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'HostedScanError';
  }
}

function explainStatus(status: number, body: string): string {
  switch (status) {
    case 401:
      return `the API rejected the key (401): ${body}. Check FAULTLINE_API_KEY. Nothing was verified. This is NOT a verdict on your claims.`;
    case 402:
      return `the key has no quota left for this scan (402): ${body}. Nothing was verified. This is NOT a verdict on your claims.`;
    case 403:
      return `the key lacks permission for this operation (403): ${body}. Nothing was verified. This is NOT a verdict on your claims.`;
    case 429:
      return `rate limit or monthly cap reached (429): ${body}. Nothing was verified. This is NOT a verdict on your claims.`;
    case 422:
      return /"reason"\s*:\s*"no_fact_claims"/.test(body)
        ? `no factual claim was found in the text (422): ${body}. Nothing was verified. This is NOT a verdict on your claims.`
        : `the API could not process the request (422): ${body}. Nothing was verified. This is NOT a verdict on your claims.`;
    case 502:
      return /"reason"\s*:\s*"provider_out_of_credits"/.test(body)
        ? `the API could not extract claims from the text (502): ${body}. Nothing was verified. The provider account is out of credits; retrying will not help until it has credits again.`
        : `the API could not extract claims from the text (502): ${body}. Nothing was verified.`;
    case 503:
      return `the API is not ready to scan (503): ${body}`;
    default:
      return `the API returned ${status}: ${body}`;
  }
}

/** Options of one scan, on either transport. */
export interface RunScanOptions {
  /**
   * Verify at most this many claims. Hosted: sent as POST /scan `maxClaims` (at most
   * HOSTED_MAX_CLAIMS, the schema's maximum), which the API clamps to the plan's cap,
   * so it verifies, records and bills no more.
   * Local: the engine's verify cap, never above its default.
   */
  maxClaims?: number;
}

/** A usable claim limit: a whole number of at least 1, else none. */
function claimLimit(options: RunScanOptions): number | undefined {
  const n = options.maxClaims;
  return typeof n === 'number' && Number.isFinite(n) && n >= 1 ? Math.floor(n) : undefined;
}

/**
 * The largest `maxClaims` POST /scan accepts (its body schema's maximum). A larger
 * limit would be refused with 400, so the hosted transport sends this instead: the
 * API clamps it to the plan's cap anyway, so the scan is the same plan-limited scan.
 */
export const HOSTED_MAX_CLAIMS = 1000;

/** The `maxClaims` the hosted transport sends: the usable limit, never above POST /scan's maximum. */
export function hostedClaimLimit(options: RunScanOptions): number | undefined {
  const limit = claimLimit(options);
  return limit === undefined ? undefined : Math.min(limit, HOSTED_MAX_CLAIMS);
}

/** Run a scan through the hosted API. */
export async function hostedScan(
  text: string,
  provider: string | undefined,
  transport: Transport,
  fetchImpl: typeof fetch = fetch,
  options: RunScanOptions = {},
): Promise<ScanResult> {
  if (!transport.apiKey) {
    throw new HostedScanError(
      'hosted mode requires FAULTLINE_API_KEY. Set it, or unset FAULTLINE_API_URL to run ' +
        'locally against your own provider key.',
    );
  }

  const url = `${transport.apiUrl!.replace(/\/+$/, '')}/scan`;
  const maxClaims = hostedClaimLimit(options);
  let res: Response;
  try {
    res = await callWithKey(url, transport.apiKey, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text, ...(provider ? { provider } : {}), ...(maxClaims !== undefined ? { maxClaims } : {}) }),
    }, fetchImpl);
  } catch (err) {
    throw new HostedScanError(
      `could not reach ${url} — ${err instanceof Error ? err.message : String(err)}. ` +
        'Nothing was verified.',
    );
  }

  if (!res.ok) {
    const raw = await res.text().catch(() => '');
    // A server that echoes the request (a proxy, a custom FAULTLINE_API_URL)
    // must not put the caller's key into the error text.
    const body = hideKeys(raw, transport.apiKey);
    throw new HostedScanError(explainStatus(res.status, body.slice(0, 300)), res.status);
  }

  const json = (await res.json()) as ScanResult;
  if (
    !json || !Array.isArray(json.claims)
    || typeof json.verifications !== 'object' || json.verifications === null || Array.isArray(json.verifications)
  ) {
    throw new HostedScanError('the API returned an unrecognised response shape.');
  }
  return json;
}

/**
 * Run a scan on whichever transport is configured.
 *
 * `scanFn` is injectable for tests; production uses the real engine.
 */
export async function runScan(
  text: string,
  provider: string | undefined,
  transport: Transport,
  deps: { scanFn?: typeof scan; fetchImpl?: typeof fetch } = {},
  options: RunScanOptions = {},
): Promise<ScanResult> {
  if (transport.mode === 'hosted') {
    return withNotice(await hostedScan(text, provider, transport, deps.fetchImpl ?? fetch, options));
  }
  // Local: the user's own FAULTLINE_GROUNDING applies (scanLocal); unset, it is exactly scan().
  const limit = claimLimit(options);
  const run = deps.scanFn ?? scanLocal;
  if (limit === undefined) return run(text, provider);
  return run(text, provider, undefined, undefined, undefined, undefined, undefined, { verifyCap: Math.min(DEFAULT_VERIFY_CAP, limit) });
}

/** Retrievers that only look something up: a DOI register is no web search, and a Gemini verdict may have been given without one. */
const NOT_A_SEARCH: ReadonlySet<string> = new Set(['gemini-grounding', 'doi-resolver']);

/**
 * Whether a web search came back for `result`: the engine says so for one of its claims
 * (`searched`), or a claim names a retriever that always searches, or, on a reply from an
 * older hosted API, the pages or queries of a search. Google can search and
 * not say so (24 test calls on 2026-12-24: right answers, a search reported once), so
 * false means there is nothing to look up, not that nobody searched.
 */
export function searchRan(result: Pick<ScanResult, 'verifications' | 'provider'>): boolean {
  // Perplexity searches on every call, so any claim it checked had a search.
  const always = /^perplexity/i.test(result.provider ?? '');
  return Object.values(result.verifications ?? {}).some((v) => {
    if (!v || typeof v !== 'object') return false;
    if (always && v.apiError !== true) return true;
    if (v.searched === true) return true;
    const retriever = v.provenance?.retriever;
    if (retriever === 'doi-resolver') return false;
    if (typeof retriever === 'string' && retriever !== '' && !NOT_A_SEARCH.has(retriever)) return true;
    return (Array.isArray(v.sources) && v.sources.some((s) => typeof s?.uri === 'string' && s.uri !== ''))
      || (Array.isArray(v.webSearchQueries) && v.webSearchQueries.length > 0);
  });
}

/**
 * Whether verification on this configuration can retrieve live sources. For what a
 * finished scan did, ask searchRan.
 *
 * Two providers do. Gemini calls a search tool during verify
 * (services/geminiService.ts, `googleSearch`). Perplexity searches the web on
 * every call and returns the pages it used as `citations`, which
 * providers/perplexity_provider.ts hands on as the verdict's sources. OpenAI and
 * Claude judge from the model's own knowledge here and return verdicts with no
 * evidence behind them — a distinction invisible in the verdict itself, so it
 * has to be reported alongside.
 *
 * With no provider named, both transports default to gemini (the API route
 * applies `provider ?? 'gemini'` server-side), so the default is grounded.
 */
export function isGrounded(provider?: string): boolean {
  const p = (provider ?? '').trim().toLowerCase();
  if (!p) return true;
  return p.includes('gemini') || p.includes('perplexity');
}
