/**
 * consensus-cost.ts — measured, model-keyed cost composition for the v0.9.0
 * multi-model consensus fan-out.
 *
 * BLG-CLX9-20260703-005 — fixes the 3 defects in the legacy single-provider
 * telemetry (see costs.ts `computeScanCost` / `MANAGED_PROVIDER_RATES`):
 *
 *   1. text-length token ESTIMATE           → real provider-reported usage
 *      (per-leg `inputTokens`/`outputTokens`; the ALS usage sink feeds these
 *       from the adapters — see the Retriever/provider plumbing).
 *   2. one `effectiveProvider` per scan      → SUM across the 1 + K·(1+N)
 *      fan-out (extraction + K claims × (1 retrieval + N grounded voters)).
 *   3. claude leg priced at HAIKU            → priced at the REAL model the
 *      engine calls (claude-opus-4-8 = $5/$25, i.e. 6.25× the haiku output
 *      rate the old table assumed).
 *
 * SINGLE SOURCE OF RATES. This model-keyed table is the production sibling of
 * the measurement harness `scripts/consensus-cost/rates.ts` `LIVE_RATES`
 * (pinned 2026-07-03 from official pricing pages). The replay test
 * (`consensus-cost-replay.test.ts`) asserts this table agrees with that pinned
 * source for every shared model, so the two cannot silently re-diverge — the
 * exact "third parallel table" trap that produced defect 3.
 */

/** USD pricing for one model. Per-1M-token in/out; per-call for the web_search tool. */
export interface Rate {
  inputPerM: number;
  outputPerM: number;
  groundingPerCall: number;
  /**
   * Per search query instead of per grounded call, when set (Gemini 3: 14 USD per 1,000 queries).
   * A grounded leg is charged max(1, its searchQueries) queries, so an unreported count is never zero.
   * The 5,000 free queries a month are not netted out, so the ledger over-counts, never under.
   */
  groundingPerQuery?: number;
}

/**
 * Model-keyed rates. Keys are the REAL model IDs the v0.9.0 consensus engine
 * calls (NOT provider families — that conflation is what let defect 3 hide).
 * Values pinned 2026-07-03 (see rates.ts provenance citations, mirrored here):
 *   gemini-2.5-flash  $0.30/$2.50  + $0.035/grounded-prompt
 *   gpt-4o-mini       $0.15/$0.60 + $0.010/web_search call (the fee applies only to
 *                     isGrounding legs; the 8,000-token search block is in input_tokens,
 *                     measured 2026-10-14; developers.openai.com/api/docs/pricing)
 *   claude-opus-4-8   $5.00/$25.00 (LIVE Anthropic models page)
 *   gpt-4o            $2.50/$10.00 + $0.010/web_search call (legacy 4o)
 *   sonar-pro         $3.00/$15.00 + $0.006/request (Perplexity, low search context)
 *   sonar             $1.00/$1.00  + $0.005/request (Perplexity, low search context)
 * The two Perplexity rows: Perplexity bills tokens plus a per-request fee that
 * depends on search context size; every Sonar call is a grounding leg, so the
 * fee sits in groundingPerCall. Perplexity's own pricing page no longer lists
 * the Sonar models (checked 2026-10-28), so these are the last published Sonar
 * rates as carried by third-party pricing summaries. Re-pin them from an
 * invoice or the official page before relying on exact numbers.
 */
export const CONSENSUS_MODEL_RATES: Record<string, Rate> = {
  'gemini-2.5-flash': { inputPerM: 0.30, outputPerM: 2.50, groundingPerCall: 0.035 },
  // The Gemini 3.x models measured in the judge model A/B (GoPMO 1.18.11.7.127). Tokens at the list
  // prices read 2026-11-10. Google Search grounding is billed per search query on Gemini 3:
  // "5,000 free search requests per month (shared across all Gemini 3 and newer models), then $14 per
  // 1,000 requests" (https://aistudio.google.com/docs/pricing, read 2026-11-14). Production grounds
  // through Parallel and makes no googleSearch call; these rows price the google mode correctly anyway.
  // gemini-3.8-flash rises to 1.50 / 7.50 on 2027-01-01: re-pin this row before then. Pro-preview's
  // rate is for prompts up to 200k tokens.
  'gemini-3.5-flash-lite':  { inputPerM: 0.30, outputPerM: 2.50, groundingPerCall: 0, groundingPerQuery: 0.014 },
  'gemini-3.8-flash':       { inputPerM: 0.75, outputPerM: 3.75, groundingPerCall: 0, groundingPerQuery: 0.014 },
  'gemini-3.1-pro-preview': { inputPerM: 2.00, outputPerM: 12.00, groundingPerCall: 0, groundingPerQuery: 0.014 },
  // gemini-4-argon, the judge's rate-limit fallback until the switch to gemini-4-carbon (ruling Dx3
  // 15ff238e): list price from 2026-12-01, 4.00 / 20.00 (https://ai.google.dev/gemini-api/docs/pricing,
  // read 2026-11-14). Deprecated: from 2026-12-15 Google routes every gemini-4-argon request to
  // gemini-4-carbon at Carbon rates (https://ai.google.dev/gemini-api/docs/changelog, 2026-12-01 entry).
  // The row is kept so ledger rows written before the switch still price.
  'gemini-4-argon':         { inputPerM: 4.00, outputPerM: 20.00, groundingPerCall: 0, groundingPerQuery: 0.014 },
  // gemini-4-carbon, the judge's rate-limit fallback from the fly-ops switch (ruling Dx3 58672083, re-based
  // al:5dc8a0f50664ddec): 4.00 per 1M input and 20.00 per 1M output tokens (thinking included), 0.20 per
  // 1M cached input, which this table does not model (https://ai.google.dev/gemini-api/docs/changelog,
  // read 2026-12-03). Grounding per query as for the rest of Gemini 3 and newer.
  'gemini-4-carbon':        { inputPerM: 4.00, outputPerM: 20.00, groundingPerCall: 0, groundingPerQuery: 0.014 },
  'gpt-4o-mini':      { inputPerM: 0.15, outputPerM: 0.60, groundingPerCall: 0.010 },
  'claude-opus-4-8':  { inputPerM: 5.00, outputPerM: 25.00, groundingPerCall: 0 },
  'gpt-4o':           { inputPerM: 2.50, outputPerM: 10.00, groundingPerCall: 0.010 },
  'sonar-pro':        { inputPerM: 3.00, outputPerM: 15.00, groundingPerCall: 0.006 },
  'sonar':            { inputPerM: 1.00, outputPerM: 1.00, groundingPerCall: 0.005 },
  // Parallel Search API (the parallel grounding mode's retriever): one billed request per
  // search, no tokens. Advanced (the default mode) and Basic 5 USD per 1,000 requests, Fast
  // and Turbo 1 USD per 1,000 (https://parallel.ai/pricing, read 2026-11-05). Keyed by the
  // retriever's mode label (packages/cli/providers/parallel_search_retriever.ts).
  'parallel-search-advanced': { inputPerM: 0, outputPerM: 0, groundingPerCall: 0.005 },
  'parallel-search-basic':    { inputPerM: 0, outputPerM: 0, groundingPerCall: 0.005 },
  'parallel-search-fast':     { inputPerM: 0, outputPerM: 0, groundingPerCall: 0.001 },
  'parallel-search-turbo':    { inputPerM: 0, outputPerM: 0, groundingPerCall: 0.001 },
};

/**
 * Fallback model per call type, for legs whose real model could not be captured
 * off the wire (e.g. gemini carries the model in the URL path, not the body, so
 * a measured leg can arrive with model '?'). Mirrors the engine defaults in
 * rates.ts `ENGINE_DEFAULT_MODELS`. Resolving via call type is honest recovery
 * of a KNOWN engine default — never a silent guess that drops the leg's cost.
 */
export const CALLTYPE_DEFAULT_MODEL: Record<string, string> = {
  'extraction':             'gemini-3.5-flash-lite',
  'grounded-verify:openai': 'gpt-4o-mini',
  'grounded-verify:claude': 'claude-opus-4-8',
  'grounded-verify:gemini': 'gemini-3.5-flash-lite',
  'grounded-retrieve:gemini': 'gemini-3.5-flash-lite',
  'critique:gemini':        'gemini-3.5-flash-lite',
  'same-subject:gemini':    'gemini-3.5-flash-lite',
  'second-opinion:gemini':  'gemini-3.5-flash-lite',
  'about-speaker:gemini':   'gemini-3.5-flash-lite',
  'open-figure:gemini':     'gemini-3.5-flash-lite',
  'web_search':             'gpt-4o',
  // A Parallel leg always carries its mode label; this is the default mode, for a leg that lost it.
  'parallel-search':        'parallel-search-advanced',
};

/** One LLM/retrieval call in a scan's fan-out, with real provider-reported usage. */
export interface UsageLeg {
  /** Real model ID from the response, when known. */
  model?: string;
  /** Call type (extraction · grounded-verify:<provider> · web_search). */
  callType?: string;
  /** Provider family (openai · gemini · anthropic) — diagnostic only. */
  provider?: string;
  inputTokens: number;
  outputTokens: number;
  /** True for the web_search / grounded-retrieval tool call (bills per call). */
  isGrounding: boolean;
  /** Search queries the grounded call ran, when known (rates with groundingPerQuery bill on it). */
  searchQueries?: number;
}

/** The grounding fee for one leg at its rate: per query when the rate bills that way, else per call. */
export function groundingFee(leg: UsageLeg, rate: Rate): number {
  if (!leg.isGrounding) return 0;
  if (rate.groundingPerQuery !== undefined) {
    const queries = typeof leg.searchQueries === 'number' && Number.isFinite(leg.searchQueries) ? Math.floor(leg.searchQueries) : 0;
    return rate.groundingPerQuery * Math.max(1, queries);
  }
  return rate.groundingPerCall;
}

export interface ModelCostBreakdown {
  costUsd: number;
  calls: number;
  inputTokens: number;
  outputTokens: number;
}

export interface ScanCostComposition {
  /** Total measured USD for the scan = sum over every fan-out leg. */
  costUsd: number;
  /** Number of priced legs (the 1 + K·(1+N) fan-out size). */
  callCount: number;
  /** Legs whose model resolved to no known rate (priced 0, surfaced not hidden). */
  unratedCalls: number;
  /** Per-real-model cost/usage breakdown. */
  byModel: Record<string, ModelCostBreakdown>;
}

/**
 * Resolve a leg's real model: the captured model if it has a rate, else the
 * known engine default for its call type. Returns null only when neither
 * resolves (genuinely unknown — surfaced as `unratedCalls`, never zeroed away).
 */
export function resolveLegModel(leg: UsageLeg): string | null {
  if (leg.model && CONSENSUS_MODEL_RATES[leg.model]) return leg.model;
  if (leg.callType) {
    const byType = CALLTYPE_DEFAULT_MODEL[leg.callType];
    if (byType && CONSENSUS_MODEL_RATES[byType]) return byType;
  }
  if (leg.model && CALLTYPE_DEFAULT_MODEL[leg.model]) return CALLTYPE_DEFAULT_MODEL[leg.model];
  return null;
}

/** Price one leg at its real model's rate. Unknown model → 0 (caller counts it). */
export function priceLeg(leg: UsageLeg): number {
  const model = resolveLegModel(leg);
  if (!model) return 0;
  const rate = CONSENSUS_MODEL_RATES[model];
  return (
    (leg.inputTokens / 1_000_000) * rate.inputPerM +
    (leg.outputTokens / 1_000_000) * rate.outputPerM +
    groundingFee(leg, rate)
  );
}

/**
 * Compose the measured cost of ONE scan from its fan-out legs.
 * Defect-2 fix: this SUMS every leg (extraction + retrievals + all N voters),
 * where the legacy path priced a single `effectiveProvider`.
 * Defect-3 fix: each leg prices at its real model via `CONSENSUS_MODEL_RATES`.
 */
export function composeConsensusCost(legs: UsageLeg[]): ScanCostComposition {
  const byModel: Record<string, ModelCostBreakdown> = {};
  let costUsd = 0;
  let unratedCalls = 0;

  for (const leg of legs) {
    const model = resolveLegModel(leg);
    const legCost = priceLeg(leg);
    costUsd += legCost;
    if (!model) {
      unratedCalls += 1;
      continue;
    }
    const b = byModel[model] ?? { costUsd: 0, calls: 0, inputTokens: 0, outputTokens: 0 };
    b.costUsd += legCost;
    b.calls += 1;
    b.inputTokens += leg.inputTokens;
    b.outputTokens += leg.outputTokens;
    byModel[model] = b;
  }

  return { costUsd, callCount: legs.length, unratedCalls, byModel };
}

export interface ScanUsageSummary {
  /** Measured total USD for the scan (composed over the fan-out). */
  costUsd: number;
  /** Summed real input/output tokens across every leg. */
  inputTokens: number;
  outputTokens: number;
  /** Count of grounding (web_search) legs. */
  groundingCalls: number;
  /** Highest-cost real model in the fan-out — a single-value label for the
   *  (single-model-shaped) ManagedScanCostEvent, replacing the wrong provider
   *  family default. Null when there were no priced legs. */
  primaryModel: string | null;
  /** Fan-out size (1 + K·(1+N)). */
  callCount: number;
  unratedCalls: number;
}

/**
 * Summarize a scan's captured usage legs into the fields the managed-cost event
 * carries. Used by the API routes (BLG-005 phase 2) to replace the text-length
 * estimate with real measured numbers. When `legs` is empty (mock/offline/cache
 * or an all-error scan that captured nothing) the caller keeps the legacy
 * estimate rather than silently emitting $0.
 */
export function summarizeScanUsage(legs: UsageLeg[]): ScanUsageSummary {
  const comp = composeConsensusCost(legs);
  let primaryModel: string | null = null;
  let max = -1;
  for (const [model, b] of Object.entries(comp.byModel)) {
    if (b.costUsd > max) { max = b.costUsd; primaryModel = model; }
  }
  return {
    costUsd: comp.costUsd,
    inputTokens: legs.reduce((s, l) => s + l.inputTokens, 0),
    outputTokens: legs.reduce((s, l) => s + l.outputTokens, 0),
    groundingCalls: legs.filter((l) => l.isGrounding).length,
    primaryModel,
    callCount: comp.callCount,
    unratedCalls: comp.unratedCalls,
  };
}
