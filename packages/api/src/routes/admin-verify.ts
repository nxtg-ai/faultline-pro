import type { FastifyInstance } from 'fastify';
import { requireAdmin } from '../plugins/auth.js';
import { rateLimitScan } from '../plugins/ratelimit.js';
import { enforceProviderSpendCap } from '../plugins/provider-spend-cap.js';
import {
  appendScanCostLog,
  buildManagedCostEvent,
  getCostStore,
  resolveTier,
} from '../store/costs.js';
import { recordProviderSpend } from '../store/provider-spend.js';
import { classifyKeyId } from '../plugins/auth.js';
import { summarizeScanUsage } from '../store/consensus-cost.js';
import { getProvider } from '@nxtg/faultline/providers/registry.js';
import { abstainWithoutSource, billingSummary, isBillableVerdict, isNotCheckable } from '@nxtg/faultline/lib/verdict-guard.js';
import type { LLMProvider } from '@nxtg/faultline/providers/base_provider.js';
import { DEFAULT_SCAN_PROVIDER, resolveApiKey } from '@nxtg/faultline/cli/provider-keys.js';
import { bindEngineProvenance, retrieveThenVerify, usesParallelGrounding } from '@nxtg/faultline/cli/verify-runner.js';
import type { UsageLeg } from '@nxtg/faultline/lib/usage-sink.js';
import type { Retriever } from '@nxtg/faultline/providers/base_provider.js';
import { PARALLEL_SEARCH_MODES } from '@nxtg/faultline/providers/parallel_search_retriever.js';
import { parallelRetrieverFromEnv } from '@nxtg/faultline/providers/parallel_search_cache.js';
import type { GroundingMode } from '@nxtg/faultline/cli/grounding.js';
import { captureOutcome, withSearchLabel, withPlace } from '../lib/scan-spend.js';
import { requestGrounding } from '../lib/grounding.js';
import { isGroundedGeminiLeg } from '../store/grounding-allowance.js';
import type { Claim, ClaimStatus, VerificationResult } from '@nxtg/faultline/types.js';

/**
 * POST /admin/verify-claims — the verify step alone, for the pre-registered
 * verdict-accuracy run (docs/research/2026-10-02-prereg-verdict-accuracy-g0-v1.md §6).
 *
 * `POST /scan` re-extracts its input and can split or reword a claim, so a
 * labelled claim cannot be scored through it. This route sends each claim, as
 * given, to the same `verificationProvider.verifyClaim` that `scan()` calls, with
 * the provider resolved the way a non-consensus scan resolves it.
 *
 * Gates and ledgers match a scan: admin key only, the per-minute burst limiter,
 * the fleet provider-spend cap; usage captured per claim and priced by
 * `buildManagedCostEvent` into the same cost store, scan-cost log and append-only
 * provider-spend ledger, tagged kind 'admin-verify' so per-scan percentiles leave it out. Grounded Gemini prompts reach the daily grounding
 * allowance through the process-wide usage observer, as every scan's do.
 *
 * ONE call per claim, no retry. Retries belong to the runner, which checks the
 * grounding allowance before each batch; retrying here would spend prompts the
 * runner's guard cannot see.
 *
 * Each result also carries `usage`: that claim's own token counts, grounding
 * calls and USD cost, priced by `summarizeScanUsage`, the same function
 * `buildManagedCostEvent` prices the batch with. Pricing is a sum over legs, so
 * the per-claim costs add up to the batch event's cost whenever the batch
 * captured any priced usage. When it captured none (mock, every call failed),
 * the batch event falls back to a text-length estimate while every claim here
 * reports `costUsd: 0` with `priced: false`.
 *
 * The response also carries `billing`, beside the per-claim results: how many
 * claims were billed, how many were not, and why each was not (billingSummary,
 * the same rule as `billable` below), so its claim ids and reasons are our own
 * labels too.
 *
 * Google grounding terms: the response carries our own status label, flags and
 * cost figures only. No explanation, source or other grounded text ever leaves
 * this route; `sourcesCount` is a count.
 *
 * Grounding (docs/grounding-providers.md): the optional body field `grounding`
 * ('google' | 'parallel') picks the arm, so the accuracy harness can run both
 * on the same claims; absent, the server's FAULTLINE_GROUNDING decides, as on
 * every hosted path. 'parallel' on gemini runs the engine's retrieve-then-judge
 * (retrieveThenVerify): one Parallel search, then one Gemini judge call with no
 * googleSearch tool. `parallelMode` picks Parallel's mode for that arm (default
 * FAULTLINE_PARALLEL_MODE, else advanced). The response names the arm that ran
 * (`grounding`), and each claim's usage counts its Google grounded calls apart
 * from every other search (`googleGroundingCalls`).
 *
 * Each result names `judgeModel`, the model that judged it: the provider's configured
 * model, or the Gemini rate-limit fallback model when that produced the verdict
 * (`judgeFallback`), so a judge-model comparison can check every row ran its arm's model. On a local
 * measurement API, FAULTLINE_RETRIEVAL_CACHE_DIR shares Parallel replies across runs
 * (providers/parallel_search_cache.ts); production never sets it, and it is ignored there.
 */

export const MAX_VERIFY_CLAIMS = 25;
export const MAX_VERIFY_CLAIM_CHARS = 2000;
/** Upper bound on claims in flight at once (prereg §6: concurrency 4). */
export const VERIFY_CLAIMS_CONCURRENCY = 4;

export const PROVIDER_ENUM = ['gemini', 'openai', 'claude', 'perplexity', 'mock'] as const;
type VerifyProviderName = (typeof PROVIDER_ENUM)[number];

const BODY_SCHEMA = {
  type: 'object',
  required: ['claims'],
  properties: {
    claims: {
      type: 'array',
      minItems: 1,
      maxItems: MAX_VERIFY_CLAIMS,
      items: {
        type: 'object',
        required: ['id', 'text'],
        properties: {
          id: { type: 'string', minLength: 1, maxLength: 128 },
          text: { type: 'string', minLength: 1, maxLength: MAX_VERIFY_CLAIM_CHARS },
        },
        additionalProperties: false,
      },
    },
    provider: { type: 'string', enum: PROVIDER_ENUM },
    grounding: { type: 'string', enum: ['google', 'parallel'] },
    parallelMode: { type: 'string', enum: PARALLEL_SEARCH_MODES },
  },
  additionalProperties: false,
} as const;

/**
 * The serializer drops any field not listed here, so even if a provider result
 * grew a grounded field it could not reach the wire through this route.
 */
const RESPONSE_SCHEMA = {
  200: {
    type: 'object',
    properties: {
      provider: { type: 'string' },
      grounding: { type: 'string' },
      results: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            status: { type: 'string' },
            apiError: { type: 'boolean' },
            parseFallback: { type: 'boolean' },
            noSourceAbstain: { type: 'boolean' },
            notCheckable: { type: 'boolean' },
            apiErrorReason: { type: ['string', 'null'] },
            model: { type: ['string', 'null'] },
            judgeModel: { type: ['string', 'null'] },
            judgeFallback: { type: 'boolean' },
            sourcesCount: { type: 'number' },
            usage: {
              type: 'object',
              properties: {
                inputTokens: { type: 'number' },
                outputTokens: { type: 'number' },
                groundingCalls: { type: 'number' },
                googleGroundingCalls: { type: 'number' },
                costUsd: { type: 'number' },
                priced: { type: 'boolean' },
              },
              additionalProperties: false,
            },
          },
          additionalProperties: false,
        },
      },
      billing: {
        type: 'object',
        properties: {
          billedClaims: { type: 'number' },
          unbilledClaims: { type: 'number' },
          unbilled: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                claimId: { type: 'string' },
                reason: { type: 'string' },
              },
              additionalProperties: false,
            },
          },
        },
        additionalProperties: false,
      },
    },
    additionalProperties: false,
  },
} as const;

interface VerifyClaimInput {
  id: string;
  text: string;
}

interface VerifyClaimsBody {
  claims: VerifyClaimInput[];
  provider?: VerifyProviderName;
  grounding?: GroundingMode;
  parallelMode?: (typeof PARALLEL_SEARCH_MODES)[number];
}

/** What the route returns per claim. Nothing grounded: no explanation, no sources. */
export interface VerifyClaimOutcome {
  id: string;
  status: ClaimStatus;
  apiError: boolean;
  parseFallback: boolean;
  /** A supported, contradicted or mixed verdict with no source, reported as 'unverified' (VerificationResult.noSourceAbstain). */
  noSourceAbstain: boolean;
  /** The judge said the sources do not address the claim; reported 'unverified', adds no risk (VerificationResult.notCheckable). */
  notCheckable: boolean;
  /** Why an unchecked claim went unchecked (a label such as output_truncated); null on a verdict. */
  apiErrorReason: string | null;
  model: string | null;
  /**
   * The model that judged this claim: the provider's configured model (its modelId), or
   * the Gemini rate-limit fallback model when that produced the verdict. Null when the
   * call produced no verdict.
   */
  judgeModel: string | null;
  /** True when the Gemini judge was rate-limited and the fallback model produced the verdict. */
  judgeFallback: boolean;
  /** How many sources the verdict carries (a count; no source leaves this route). */
  sourcesCount: number;
  /** This claim's own captured usage and cost. Cost figures only. */
  usage?: ClaimUsage;
}

/** One claim's usage, priced with the batch ledger's pricing code. */
export interface ClaimUsage {
  inputTokens: number;
  outputTokens: number;
  /** Every search leg: Google grounded prompts, OpenAI web_search and Parallel searches alike. */
  groundingCalls: number;
  /** Gemini calls that carried the googleSearch tool only (the grounding allowance's count). */
  googleGroundingCalls: number;
  costUsd: number;
  /** False when the claim captured no priced usage (mock, a failed call); costUsd is then 0. */
  priced: boolean;
}

interface ClaimRun {
  outcome: VerifyClaimOutcome;
  legs: UsageLeg[];
  /** isBillableVerdict on the full verdict; the outcome drops the sources it needs. */
  billable: boolean;
  /** The full verdict, kept for billingSummary only; never sent (it holds sources). */
  verdict: Partial<VerificationResult>;
}

/** The model of the last request the engine logged for this call (a verify may search first, then judge), else the provider's configured model. */
function modelOf(legs: UsageLeg[], provider: LLMProvider): string | null {
  const logged = legs.filter((leg) => typeof leg.model === 'string' && leg.model !== '').at(-1)?.model;
  return logged ?? provider.modelId ?? null;
}

/**
 * The model that judged a verdict: the fallback model the provenance names when the
 * Gemini judge fell back on a rate limit, else the provider's configured model.
 */
function judgeModelOf(result: VerificationResult, provider: LLMProvider): string | null {
  const own = result.provenance;
  if (own?.judgeFallback === true && typeof own.model === 'string' && own.model.length > 0) return own.model;
  return provider.modelId ?? null;
}

/**
 * Verify one claim with one provider call. A thrown error is reported as
 * `apiError` (the call did not produce a verdict), never as a verdict. The
 * claim is billable only on the engine's rule (isBillableVerdict), with its
 * provenance bound by the engine, never taken from the provider.
 */
async function verifyOne(provider: LLMProvider, providerName: string, input: VerifyClaimInput, retriever: Retriever | null): Promise<ClaimRun> {
  const claim: Claim = { id: input.id, text: input.text, type: 'fact', importance: 3 };
  // The legs are kept when the call throws: a call that failed after reaching the
  // provider still spent, and the batch's spend row must count it.
  const { outcome, legs } = await captureOutcome(() => (retriever
    ? retrieveThenVerify(claim, provider, providerName, retriever)
    : provider.verifyClaim(claim)));
  if (outcome.ok === false) {
    return {
      legs,
      billable: false,
      verdict: { claimId: input.id, status: 'unverified', apiError: true, apiErrorReason: 'provider_error', sources: [] },
      outcome: { id: input.id, status: 'unverified', apiError: true, parseFallback: false, noSourceAbstain: false, notCheckable: false, apiErrorReason: 'provider_error', model: null, judgeModel: null, judgeFallback: false, sourcesCount: 0 },
    };
  }
  // Provenance is bound here with the runner's rule: the retriever comes from
  // the engine's table, only for the built-in instance this route resolved, and any
  // retriever the provider set on itself is dropped. A definite verdict with no
  // source is reported as unverified, as on every other verify path
  // (abstainWithoutSource); otherwise status and sources are left as returned.
  // The parallel arm's provenance is bound by retrieveThenVerify (retriever 'parallel-search'),
  // never by the engine table, which would name gemini-grounding.
  const bound = retriever ? outcome.value : bindEngineProvenance(outcome.value, providerName, provider, new Date().toISOString());
  const result = abstainWithoutSource(bound);
  return {
    legs,
    billable: isBillableVerdict(result),
    verdict: { ...result, claimId: input.id },
    outcome: {
      id: input.id,
      status: result.status,
      apiError: result.apiError === true,
      parseFallback: result.parseFallback === true,
      noSourceAbstain: result.noSourceAbstain === true,
      notCheckable: isNotCheckable(result),
      apiErrorReason: result.apiError === true ? (result.apiErrorReason ?? 'provider_error') : null,
      // A failed call produced no verdict and no engine model record.
      model: result.apiError === true ? null : modelOf(legs, provider),
      judgeModel: result.apiError === true ? null : judgeModelOf(result, provider),
      judgeFallback: result.apiError !== true && result.provenance?.judgeFallback === true,
      sourcesCount: Array.isArray(result.sources) ? result.sources.length : 0,
    },
  };
}

/** Run `worker` over `items` with at most `limit` in flight; results keep input order. */
async function mapWithConcurrency<T, R>(items: T[], limit: number, worker: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const slot = async (): Promise<void> => {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await worker(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, slot));
  return results;
}

/** Price the batch's captured usage and write it to the ledgers a scan writes. */
function recordBatchSpend(runs: ClaimRun[], claims: VerifyClaimInput[], providerName: string, keyId: string, startMs: number): void {
  const legs = runs.flatMap((run) => run.legs);
  const costEvent = buildManagedCostEvent(legs, {
    text: claims.map((claim) => claim.text).join('\n'),
    provider: withSearchLabel(providerName, legs),
    claimCount: runs.filter((run) => !run.outcome.apiError).length,
    claims: { extracted: claims.length, verified: runs.filter((run) => run.billable).length },
    tier: resolveTier(keyId),
    latencyMs: Date.now() - startMs,
    // A benchmark batch, not a scan: kept out of per-scan percentiles, still counted as spend below.
    kind: 'admin-verify',
  });
  getCostStore().recordManaged(costEvent);
  // Not sent to the telemetry Worker: its /api/scan-costs/stats is per-scan and cannot tell a batch from a scan.
  appendScanCostLog(costEvent);
  recordProviderSpend(costEvent, classifyKeyId(keyId));
}

/** Price one claim's captured legs, the same way the batch event prices all of them. */
export function claimUsage(legs: UsageLeg[]): ClaimUsage {
  const usage = summarizeScanUsage(legs);
  // The same gate as the batch event's hasRealUsage: priced means real composed cost.
  const priced = usage.costUsd > 0;
  return {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    groundingCalls: usage.groundingCalls,
    googleGroundingCalls: legs.filter(isGroundedGeminiLeg).length,
    costUsd: priced ? usage.costUsd : 0,
    priced,
  };
}

function hasDuplicateIds(claims: VerifyClaimInput[]): boolean {
  return new Set(claims.map((claim) => claim.id)).size !== claims.length;
}

export async function adminVerifyRoutes(fastify: FastifyInstance): Promise<void> {
  fastify.post<{ Body: VerifyClaimsBody }>(
    '/admin/verify-claims',
    {
      config: { access: 'admin' },
      preHandler: [requireAdmin, rateLimitScan, enforceProviderSpendCap],
      schema: {
        tags: ['Admin'],
        summary: 'Verify up to 25 claims as given (admin only; status labels only)',
        body: BODY_SCHEMA,
        response: RESPONSE_SCHEMA,
      },
    },
    async (request, reply) => {
      const { claims } = request.body;
      if (hasDuplicateIds(claims)) {
        return reply.status(400).send({ error: 'duplicate_claim_id' });
      }

      const providerName = request.body.provider ?? DEFAULT_SCAN_PROVIDER;
      let provider: LLMProvider;
      try {
        provider = getProvider(resolveApiKey(providerName), providerName);
      } catch {
        return reply.status(503).send({ error: 'provider_not_configured', provider: providerName });
      }

      // The arm: the body's field, else the server's mode, decided once for the batch.
      const requested: GroundingMode = request.body.grounding ?? requestGrounding();
      const parallel = usesParallelGrounding(providerName, undefined, { grounding: requested });
      const retriever = parallel
        // A local measurement run may set a retrieval cache (parallel_search_cache.ts); production never does.
        ? parallelRetrieverFromEnv((process.env.PARALLEL_API_KEY ?? '').trim(), { mode: request.body.parallelMode })
        : null;

      const startMs = Date.now();
      const runs = await withPlace(undefined, () => mapWithConcurrency(claims, VERIFY_CLAIMS_CONCURRENCY, (claim) => verifyOne(provider, providerName, claim, retriever)));
      recordBatchSpend(runs, claims, providerName, request.keyId ?? 'unknown', startMs);

      return reply.status(200).send({
        provider: providerName,
        // The arm that ran: 'parallel' only where the engine applies it (a gemini verify).
        grounding: parallel ? 'parallel' : 'google',
        results: runs.map((run) => ({ ...run.outcome, usage: claimUsage(run.legs) })),
        billing: billingSummary(runs.map((run) => run.verdict)),
      });
    },
  );
}
