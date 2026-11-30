import { groundingOption } from '../lib/grounding.js';
import { API_DOI_CHECK, apiEvidenceOptions, apiIndependentEvidenceOptions } from '../lib/evidence.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { extractForFullScan, verifyFullScan, type FullScanResult } from '@nxtg/faultline/cli/scan.js';
import { billableVerdictCount } from '@nxtg/faultline/lib/verdict-guard.js';
import { partitionForFullScan } from '@nxtg/faultline/cli/full-scan.js';
import type { UsageLeg } from '@nxtg/faultline/lib/usage-sink.js';
import { captureOutcome, searchedVerdictCount, withSearchLabel } from '../lib/scan-spend.js';
import { classifyKeyId, requireApiKey } from '../plugins/auth.js';
import { isExtractionError } from '@nxtg/faultline/providers/extraction-error.js';
import { sendExtractionFailed } from '../lib/extraction-failure.js';
import { rateLimitScan } from '../plugins/ratelimit.js';
import { enforceProviderSpendCap, resolveSpendCapTier } from '../plugins/provider-spend-cap.js';
import { admitMonthlyScans, enforceMonthlyCap } from '../plugins/usage-cap.js';
import { isServerKeyId, resolveEntitledTier } from '../plugins/consensus-entitlement.js';
import { recordProviderSpend } from '../store/provider-spend.js';
import type { Claim, VerificationResult } from '@nxtg/faultline/types.js';
import { committedClaim, jobRecordScanId, meterCheck, reserveClaimsFor } from '../lib/claim-meter.js';
import { getClaimMeter, isClaimMeterEnabled, type ClaimReservation } from '../store/claim-meter.js';
import { getUsageMeter } from '../store/usage.js';
import {
  getCostStore,
  emitScanCostEvent,
  appendScanCostLog,
  buildManagedCostEvent,
  type ManagedScanCostEvent,
} from '../store/costs.js';
import { withEngineCommit } from '../lib/scan-access.js';
import {
  getFullScanJobStore,
  describeJob,
  describeLedgerRow,
  recordedNothing,
  rowRecordedNothing,
  type ClaimProgress,
  type FullScanJob,
  type FullScanJobStore,
  type StartedJob,
} from '../store/full-scan-jobs.js';

/**
 * Full scan ("deep scan" in product copy): estimate, start, poll, stop.
 * GoPMO 1.18.11.3.12, contract docs/design/2026-10-13-full-scan-api.md §3.
 *
 * Nothing in a request body can set the scan mode, the verify cap, the
 * concurrency or the units: the schemas strip unknown fields, units come from the
 * estimate the server made, and the run uses FULL_SCAN_CONCURRENCY.
 */

/** Fact claims verified at the same time within one full-scan job (doc §7). */
export const FULL_SCAN_CONCURRENCY = 4;

const DEFAULT_ESTIMATES_PER_MIN = 10;
const PROVIDER_ENUM = ['gemini', 'openai', 'claude', 'perplexity', 'mock'] as const;
type ScanProvider = typeof PROVIDER_ENUM[number];

const USER_REF_HEADER = 'x-faultline-user-ref';
const USER_REF_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;
// fw's own rule (faultline-web lib/entitlements.ts requestIdFrom): a plain token only, so
// the id written to the ledger can never carry a URL or free text (codex F12-2).
const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;

const ESTIMATE_BODY = {
  type: 'object',
  required: ['text'],
  properties: {
    text: { type: 'string', minLength: 1, maxLength: 50000 },
    provider: { type: 'string', enum: PROVIDER_ENUM },
  },
  additionalProperties: false,
} as const;

const START_BODY = {
  type: 'object',
  required: ['estimateId'],
  properties: { estimateId: { type: 'string', minLength: 1, maxLength: 128 } },
  additionalProperties: false,
} as const;

const JOB_PARAMS = {
  type: 'object',
  required: ['jobId'],
  properties: { jobId: { type: 'string', minLength: 1, maxLength: 128 } },
} as const;

interface EstimateBody {
  text: string;
  provider?: ScanProvider;
}

interface StartBody {
  estimateId: string;
}

interface JobParams {
  jobId: string;
}

// ── Identity ────────────────────────────────────────────────────────────────

const firstHeader = (value: string | string[] | undefined): string | undefined =>
  Array.isArray(value) ? value[0] : value;

/**
 * Who the request is for, inside its key. All web traffic arrives on
 * faultline-web's one server key, so fw names the user with x-faultline-user-ref
 * (an HMAC of the Clerk id). The header is trusted only from the server's own key,
 * by the same check as x-user-tier (isServerKeyId); from any other key, or when
 * malformed, it is ignored and the key counts as one user.
 */
export function resolveUserRef(request: FastifyRequest): string {
  const keyId = request.keyId ?? 'unknown';
  if (!isServerKeyId(keyId)) return keyId;
  const header = firstHeader(request.headers[USER_REF_HEADER]);
  return header !== undefined && USER_REF_PATTERN.test(header) ? header : keyId;
}

// ── Estimate limiter ────────────────────────────────────────────────────────

/** Estimates per (key, user-ref) per minute. `FAULTLINE_FULL_ESTIMATE_PER_MIN`, default 10. */
export function estimatesPerMinute(): number {
  const n = Number((process.env.FAULTLINE_FULL_ESTIMATE_PER_MIN ?? '').trim());
  return Number.isInteger(n) && n >= 1 ? n : DEFAULT_ESTIMATES_PER_MIN;
}

const ESTIMATE_WINDOW_MS = 60_000;
const ESTIMATE_LIMITER_SWEEP_SIZE = 10_000;
const estimateWindows = new Map<string, { start: number; count: number }>();

/** Clear the estimate limiter's windows (tests). */
export function resetFullScanEstimateLimiter(): void {
  estimateWindows.clear();
}

function sweepEstimateWindows(now: number): void {
  if (estimateWindows.size < ESTIMATE_LIMITER_SWEEP_SIZE) return;
  for (const [key, window] of estimateWindows) {
    if (now - window.start >= ESTIMATE_WINDOW_MS) estimateWindows.delete(key);
  }
}

/**
 * Prehandler: each estimate is a paid extraction call, and the server key's
 * per-key limit is shared by every web user, so estimates are limited per user too.
 * Must run AFTER requireApiKey.
 */
export async function limitFullScanEstimates(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const now = Date.now();
  sweepEstimateWindows(now);
  const key = `${request.keyId ?? 'unknown'}\u0000${resolveUserRef(request)}`;
  const current = estimateWindows.get(key);
  const window = current && now - current.start < ESTIMATE_WINDOW_MS ? current : { start: now, count: 0 };
  const limit = estimatesPerMinute();
  if (window.count >= limit) {
    const retryAfter = Math.max(1, Math.ceil((window.start + ESTIMATE_WINDOW_MS - now) / 1000));
    reply.header('Retry-After', String(retryAfter)).status(429).send({ error: 'estimate_rate_limited', limit });
    return;
  }
  window.count += 1;
  estimateWindows.set(key, window);
}

// ── Cost ────────────────────────────────────────────────────────────────────

interface FullScanCostInput {
  text: string;
  provider: string;
  /** Grounded verify calls made (0 for an estimate). */
  claimCount: number;
  tier: ManagedScanCostEvent['tier'];
  /** The key the step ran for: sets the spend row's key class (never written itself). */
  keyId: string;
  /** 'extraction' for an estimate: its claims are counted again by the job that verifies them. */
  stage?: 'extraction';
  latencyMs: number;
  /** Claims in this step and how many got a provider verdict (the cost log's per-claim counts). */
  claims: { extracted: number; verified: number };
}

/**
 * Log one full-scan step (an estimate's extraction or a job's verify run) the way
 * POST /scan logs a scan: managed cost store, telemetry, scan-cost log, provider-spend
 * ledger. `kind: 'full-scan'` keeps /costs/percentiles comparable (scans only).
 */
function logFullScanCost(legs: UsageLeg[], input: FullScanCostInput): void {
  const { keyId, stage, ...cost } = input;
  const event = buildManagedCostEvent(legs, { ...cost, provider: withSearchLabel(cost.provider, legs), kind: 'full-scan' });
  getCostStore().recordManaged(event);
  emitScanCostEvent(event);
  appendScanCostLog(event);
  recordProviderSpend(event, classifyKeyId(keyId), { stage });
}

const isMissingProviderKey = (error: unknown): error is Error =>
  error instanceof Error && error.message.startsWith('No API key found for');

// ── Job runner ──────────────────────────────────────────────────────────────

/**
 * Run one job to a terminal status. It verifies the estimate's claims (never a
 * second extraction) at FULL_SCAN_CONCURRENCY, records each verdict as it lands,
 * then logs the cost and finishes the job:
 *
 * - `done`: every fact claim was attempted.
 * - `stopped`: the caller stopped it; claims never started are unserved (not_attempted).
 * - `failed`: the run threw outright (e.g. the provider has no key), so no result
 *   reached the caller: served 0, refund = charged. A per-claim provider error is
 *   NOT this; it is an unserved claim inside a `done` job.
 *
 * A metered job's key is checked again when the job starts, as every other
 * queued run checks it: a key disabled, expired or deleted while the job waited
 * fails the job with `key_revoked` before any provider call, and its
 * reservation is released (finish runs the settle hook, which commits nothing
 * for a failed job).
 */
async function runFullScanJob(store: FullScanJobStore, job: FullScanJob): Promise<void> {
  if (job.metered === true && ownerRevoked(job.keyId)) {
    job.refusedReason = 'key_revoked';
    store.finish(job, 'failed');
    return;
  }
  const startedAt = Date.now();
  const text = job.text;
  const { outcome, legs } = await captureOutcome<FullScanResult>(() => verifyFullScan(job.claims, {
    providerName: job.provider,
    text,
    concurrency: FULL_SCAN_CONCURRENCY,
    signal: job.controller.signal,
    evidence: apiEvidenceOptions(),
    doi: API_DOI_CHECK,
    independentEvidence: apiIndependentEvidenceOptions(),
    // Read when the job runs: the mode is passed to the engine, never set in process.env.
    ...groundingOption(),
    onClaim: (_claim, verdict, index) => store.recordVerdict(job, index, verdict),
  }));
  // A DOI-settled verdict made no model or search call (N-237): it is left out of
  // the grounding-call count, and with no searched verdict and no usage there is
  // no call to estimate tokens for, so the estimate gets no text. Matches scanWithSpend.
  const searched = searchedVerdictCount(job.verdicts);
  logFullScanCost(legs, {
    text: searched > 0 || legs.length > 0 ? text : '',
    provider: job.provider,
    claimCount: searched,
    tier: job.tier,
    keyId: job.keyId,
    latencyMs: Date.now() - startedAt,
    claims: { extracted: job.verdicts.length, verified: billableVerdictCount(job.verdicts) },
  });
  if (outcome.ok === false) {
    store.finish(job, 'failed');
    return;
  }
  // A full scan's result is stored here, not through issueScanId, so it is stamped here.
  // A job stopped by an unwritable usage record keeps no result: the result would carry
  // the verdicts that were never recorded. Its recorded verdicts stay in its progress.
  if (job.ledgerUnavailable === true) {
    store.finish(job, 'stopped');
    return;
  }
  store.finish(job, job.controller.signal.aborted ? 'stopped' : 'done', withEngineCommit(outcome.value));
}

// ── Claim meter ─────────────────────────────────────────────────────────────

/** True when the key may no longer reserve: disabled, expired or deleted (the meter's key_revoked). */
function ownerRevoked(keyId: string): boolean {
  const check = meterCheck(keyId);
  return check.kind === 'refused' && check.refusal.body.error === 'key_revoked';
}

/**
 * The estimate's fact claims that can be billed: every fact claim except a coverage
 * re-check (Claim.coverageRecheck), whose verdict isBillableVerdict always refuses.
 * Falls back to the estimate's fact count when its claims were already released.
 */
export function billableFactClaims(estimate: { factClaims: number; claims?: Claim[] }): number {
  if (!Array.isArray(estimate.claims)) return estimate.factClaims;
  return estimate.claims.filter((c) => c.type === 'fact' && c.coverageRecheck !== true).length;
}

/**
 * Write one landed verdict's usage row, before the job stores it (recordVerdict's
 * hook), so no poll, stop or result shows a billable verdict that has no row.
 * Throws ClaimLedgerUnavailableError when the row cannot be written.
 */
function commitJobVerdict(reservation: ClaimReservation, job: FullScanJob, index: number, verdict: VerificationResult): void {
  const claim = committedClaim(job.factIds[index] ?? verdict.claimId, verdict, job.provider);
  if (claim) reservation.commit(jobRecordScanId(job.jobId), [claim]);
}

/**
 * Voids for verdicts their owner can never see. Called when the owner is
 * answered `resultAvailable: false` for a job reloaded after a restart (the
 * verdicts were lost with the process) or `job_lost`. Every usage row the owner
 * committed for the job is cancelled, once (a void identifier already recorded
 * is skipped), except a claim a poll or stop returned to the owner (`served`,
 * the job's served marks): a served claim is never voided. `'all'` is a ledger
 * row written before served marks whose result was served: nothing is voided.
 * A failed job commits nothing, so it has nothing to void. With the meter off
 * nothing is appended to the usage record, voids included.
 */
function voidUnseenResult(jobId: string, keyId: string, served: ReadonlySet<string> | 'all'): void {
  if (served === 'all' || !isClaimMeterEnabled()) return;
  getClaimMeter().voidScan(keyId, jobRecordScanId(jobId), new Date(), served);
}

// ── Routes ──────────────────────────────────────────────────────────────────

const accepted = (job: StartedJob) => ({ jobId: job.jobId, units: job.units, factClaims: job.factClaims });

/** undefined = header absent; null = present but not a usable key. */
function readIdempotencyKey(request: FastifyRequest): string | null | undefined {
  const raw = firstHeader(request.headers['idempotency-key']);
  if (raw === undefined || raw === '') return undefined;
  return IDEMPOTENCY_KEY_PATTERN.test(raw) ? raw : null;
}

/**
 * Monthly-cap admission for POST /scan/full. A new job is one scan, checked before
 * it is queued; the handler counts it when it admits the job. An idempotent replay
 * of a job that exists runs nothing, so it is neither checked nor counted; a missing
 * or malformed Idempotency-Key is left to the handler's 400.
 */
export async function enforceMonthlyCapForNewJob(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const idempotencyKey = readIdempotencyKey(request);
  if (typeof idempotencyKey !== 'string') return;
  if (getFullScanJobStore().jobForIdempotencyKey(request.keyId ?? 'unknown', idempotencyKey)) return;
  admitMonthlyScans(request, reply, 1);
}

function sendLookup(reply: FastifyReply, jobId: string, keyId: string, stop: boolean): FastifyReply {
  const store = getFullScanJobStore();
  const found = store.lookup(jobId, keyId);
  if (found.kind === 'error') {
    if (found.error === 'job_lost') voidUnseenResult(jobId, keyId, store.servedClaimIds(jobId, keyId));
    return reply.status(found.statusCode).send({ error: found.error });
  }
  if (found.kind === 'row') {
    const view = describeLedgerRow(found.row);
    voidUnseenResult(jobId, keyId, found.row.resultServedAt !== undefined ? 'all' : store.servedClaimIds(jobId, keyId));
    if (rowRecordedNothing(found.row)) return reply.status(503).send({ error: 'ledger_unavailable', job: view });
    return reply.status(200).send(view);
  }
  if (stop) store.stop(found.job);
  const view = describeJob(found.job);
  // No verdict could be recorded (the first usage row failed): nothing to serve.
  if (recordedNothing(found.job)) return reply.status(503).send({ error: 'ledger_unavailable', job: view });
  // The committed verdicts in this answer are recorded as served before it is sent, so a
  // restart never voids them. A mark that cannot be written fails closed: no verdict is returned.
  const served = view.progress.filter((p) => p.status === 'served').map((p) => p.claimId);
  if (served.length > 0 && !store.markClaimsServed(found.job, served)) {
    return reply.status(503).send({ error: 'ledger_unavailable' });
  }
  return reply.status(200).send(view);
}

export async function fullScanRoutes(fastify: FastifyInstance): Promise<void> {
  fastify.post<{ Body: EstimateBody }>(
    '/scan/full/estimate',
    {
      config: { access: 'key' },
      preHandler: [requireApiKey, rateLimitScan, limitFullScanEstimates, enforceMonthlyCap, enforceProviderSpendCap],
      schema: { tags: ['Scan'], summary: 'Price a full scan: extract claims, count fact claims and units', body: ESTIMATE_BODY },
    },
    async (request, reply) => {
      const { text } = request.body;
      const provider = request.body.provider ?? 'gemini';
      const keyId = request.keyId ?? 'unknown';
      const startedAt = Date.now();
      const { outcome, legs } = await captureOutcome(() => extractForFullScan(text, provider));
      logFullScanCost(legs, {
        text,
        provider,
        claimCount: 0,
        tier: resolveEntitledTier(keyId, request.headers['x-user-tier']),
        keyId,
        stage: 'extraction',
        latencyMs: Date.now() - startedAt,
        claims: { extracted: outcome.ok ? outcome.value.claims.length : 0, verified: 0 },
      });
      if (outcome.ok === false) {
        if (isMissingProviderKey(outcome.error)) {
          const missing = outcome.error.message.match(/"([^"]+)"/)?.[1] ?? 'unknown';
          return reply.status(503).send({ error: 'provider_not_configured', provider: missing });
        }
        // Never echo a raw provider error (it can carry quota blobs and model ids).
        if (isExtractionError(outcome.error)) return sendExtractionFailed(reply, outcome.error);
        return reply.status(502).send({ error: 'extraction_failed' });
      }
      const estimate = getFullScanJobStore().createEstimate({
        keyId,
        userRef: resolveUserRef(request),
        provider,
        claims: outcome.value.claims,
        text,
        factClaims: outcome.value.factClaims,
        notCheckable: outcome.value.notCheckable,
        units: outcome.value.units,
      });
      return reply.status(200).send({
        estimateId: estimate.estimateId,
        factClaims: estimate.factClaims,
        notCheckable: estimate.notCheckable,
        units: estimate.units,
        expiresAt: new Date(estimate.expiresAt).toISOString(),
        // The fact claims being priced, so fw shows the user what they pay to check and
        // keeps the text for the unchecked list even after a restart drops the result.
        // Extraction of the user's own input, no grounded output.
        claims: partitionForFullScan(outcome.value.claims).facts.map((c) => ({ claimId: c.id, text: c.text })),
      });
    },
  );

  fastify.post<{ Body: StartBody }>(
    '/scan/full',
    {
      config: { access: 'owner' },
      preHandler: [requireApiKey, rateLimitScan, enforceMonthlyCapForNewJob, enforceProviderSpendCap],
      schema: { tags: ['Scan'], summary: 'Start a full scan from an estimate (Idempotency-Key required)', body: START_BODY },
    },
    async (request, reply) => {
      const keyId = request.keyId ?? 'unknown';
      const idempotencyKey = readIdempotencyKey(request);
      if (idempotencyKey === undefined) return reply.status(400).send({ error: 'idempotency_key_required' });
      if (idempotencyKey === null) return reply.status(400).send({ error: 'idempotency_key_invalid' });

      // No await from here to enqueue: the checks and the job creation are one
      // synchronous step, so two concurrent starts cannot both pass a check.
      const store = getFullScanJobStore();
      const { estimateId } = request.body;
      const replayed = store.jobForIdempotencyKey(keyId, idempotencyKey);
      if (replayed) {
        return replayed.estimateId === estimateId
          ? reply.status(202).send(accepted(replayed))
          : reply.status(409).send({ error: 'idempotency_conflict' });
      }

      const userRef = resolveUserRef(request);
      const estimate = store.getEstimate(estimateId);
      // Another key's (or another user's) estimate answers like an unknown one.
      if (!estimate || estimate.keyId !== keyId || estimate.userRef !== userRef) {
        return reply.status(410).send({ error: 'estimate_expired' });
      }
      if (estimate.startedBy) return reply.status(409).send({ error: 'estimate_used' });
      if (store.activeJobFor(keyId, userRef)) return reply.status(409).send({ error: 'job_running' });
      // A job whose terminal row cannot reach the disk would read as job_lost after a
      // restart and be refunded in full although served: refuse it before any spend.
      if (!store.ledgerWritable()) return reply.status(503).send({ error: 'ledger_unavailable' });
      // The monthly-cap check again, in this synchronous step, so the check and the
      // count below cannot be split by another start (the prehandler refuses earlier).
      // A job quoted at zero units (every fact claim a coverage re-check, which is never
      // billed) uses no scan of the monthly quota; any other job is counted as before.
      const quoted = estimate.units > 0;
      if (quoted && !admitMonthlyScans(request, reply, 1)) return reply;
      // The claim meter reserves the estimate's billable fact claims (an estimate reserves
      // nothing). A coverage re-check is never billed, so it reserves nothing either.
      const metered = reserveClaimsFor(request.keyId, billableFactClaims(estimate));
      if (metered.ok === false) return reply.status(metered.statusCode).send(metered.body);

      const job = store.startJob(estimate, {
        idempotencyKey,
        tier: resolveEntitledTier(keyId, request.headers['x-user-tier']),
        spendCapTier: resolveSpendCapTier(request.keyId, request.headers['x-user-tier']),
      });
      const reservation = metered.reservation;
      if (reservation) {
        job.metered = true;
        job.onVerdict = (running, index, verdict) => commitJobVerdict(reservation, running, index, verdict);
        // Every verdict was committed as it landed; what is still held is released.
        job.onTerminal = () => reservation.release();
      }
      // Counted here, once per job, when it is admitted, whatever its outcome: the
      // server.ts onResponse hook counts only /scan and /scan/upload. Settling only
      // served work needs the allowance reserved at admission, which is not built yet.
      if (quoted) getUsageMeter().increment(keyId);
      store.enqueue(job, (queued) => runFullScanJob(store, queued));
      return reply.status(202).send(accepted({ jobId: job.jobId, estimateId, units: job.charged, factClaims: job.factClaims }));
    },
  );

  fastify.get<{ Params: JobParams }>(
    '/scan/full/:jobId',
    {
      config: { access: 'owner' },
      preHandler: requireApiKey,
      schema: { tags: ['Scan'], summary: 'Poll a full scan: status, per-claim progress, units', params: JOB_PARAMS },
    },
    async (request, reply) => sendLookup(reply, request.params.jobId, request.keyId ?? 'unknown', false),
  );

  fastify.post<{ Params: JobParams }>(
    '/scan/full/:jobId/stop',
    {
      config: { access: 'owner' },
      preHandler: requireApiKey,
      schema: { tags: ['Scan'], summary: 'Stop a full scan; claims never started are unserved', params: JOB_PARAMS },
    },
    async (request, reply) => sendLookup(reply, request.params.jobId, request.keyId ?? 'unknown', true),
  );
}
