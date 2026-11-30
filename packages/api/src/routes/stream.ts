import { API_DOI_CHECK, apiEvidenceOptions, apiIndependentEvidenceOptions } from '../lib/evidence.js';
import { withEngineCommit } from '../lib/scan-access.js';
import { groundingOption } from '../lib/grounding.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { requireApiKey } from '../plugins/auth.js';
import { rateLimitScan } from '../plugins/ratelimit.js';
import { filterClaimsForVerification, scan } from '@nxtg/faultline/cli/scan.js';
import type { PipelineConfig } from '@nxtg/faultline/cli/scan.js';
import { resolveTierFromRequest } from '../store/costs.js';
import { enforceMonthlyCap } from '../plugins/usage-cap.js';
import { enforceProviderSpendCap } from '../plugins/provider-spend-cap.js';
import { enforceConsensusEntitlement } from '../plugins/consensus-entitlement.js';
import { validateConsensusVoters, consensusHadNoVoters, consensusUnavailableBody, CONSENSUS_UNAVAILABLE_MESSAGE } from '../plugins/consensus-voters.js';
import { isConsensusUnavailableError } from '@nxtg/faultline/cli/verify-runner.js';
import { meterScan } from '../lib/scan-quota.js';
import { scanWithSpend } from '../lib/scan-spend.js';
import { resolveVerifyPolicy, withVerificationTier } from '../plugins/verify-cap.js';
import { isExtractionError } from '@nxtg/faultline/providers/extraction-error.js';
import { extractionFailedBody } from '../lib/extraction-failure.js';
import { randomUUID } from 'node:crypto';
import { commitStreamedClaim, newlyBilled, planVerifyCap, recordReplayResult, releaseClaims, replayAware, replayResume, reserveClaims } from '../plugins/claim-meter.js';
import { isClaimCapReachedAtCommit, isClaimLedgerUnavailable } from '../store/claim-meter.js';
import { billingFor } from '../lib/billing.js';
import { getReplayStore } from '../store/replay.js';
import { openScanReplay } from './scan.js';
import type { Claim, VerificationResult } from '@nxtg/faultline/types.js';

type ScanProvider = 'gemini' | 'openai' | 'claude' | 'perplexity' | 'mock';

const VALID_PROVIDERS = new Set<ScanProvider>(['gemini', 'openai', 'claude', 'perplexity', 'mock']);
const PROVIDER_ENUM = ['gemini', 'openai', 'claude', 'perplexity', 'mock'] as const;

const POST_STREAM_BODY_SCHEMA = {
  type: 'object',
  required: ['text'],
  properties: {
    text: { type: 'string', minLength: 1, maxLength: 50000 },
    provider: { type: 'string', enum: PROVIDER_ENUM },
    pipelineConfig: {
      type: 'object',
      properties: {
        extractionProvider:   { type: 'string', enum: PROVIDER_ENUM },
        verificationProvider: { type: 'string', enum: PROVIDER_ENUM },
        synthesisProvider:    { type: 'string', enum: PROVIDER_ENUM },
        // Grounded multi-model consensus (additive opt-in). When true, the
        // verify stage fans out to consensusProviders over shared sources and
        // claim_verified events carry the richer consensus verdict shape.
        // Enterprise only — enforceConsensusEntitlement refuses the rest.
        consensus:            { type: 'boolean' },
        consensusProviders:   { type: 'array', uniqueItems: true, items: { type: 'string', enum: PROVIDER_ENUM } },
      },
      additionalProperties: false,
    },
  },
  additionalProperties: false,
} as const;

interface StreamPostBody {
  text: string;
  provider?: ScanProvider;
  pipelineConfig?: PipelineConfig;
}

/**
 * Build the SSE response headers for a hijacked stream.
 *
 * BLG-fp-20260713-A (Wolf cert refute of ac99226): after reply.hijack() neither
 * reply.send() nor the onSend security-headers hook runs, so ANY header set via
 * reply.header() — most critically the CORS access-control-* headers that
 * @fastify/cors sets in its onRequest hook — never reaches the socket. Result:
 * every server-side probe (curl/inject) passes, but the browser EventSource on
 * faultline.nxtg.ai gets CORS-blocked and the prod web app breaks. We carry the
 * reply's already-accumulated headers (CORS) onto writeHead, re-apply the
 * security headers the onSend hook would have added, and let the SSE transport
 * headers win.
 */
function sseHeaders(reply: FastifyReply): Record<string, string> {
  const headers: Record<string, string> = {};
  // Carry headers already set on the reply (CORS from @fastify/cors's onRequest
  // hook lands here before the route handler runs).
  for (const [key, value] of Object.entries(reply.getHeaders())) {
    if (value == null) continue;
    headers[key] = Array.isArray(value) ? value.join(', ') : String(value);
  }
  // Security headers normally added by server.ts onSend hook (skipped after hijack).
  headers['X-Content-Type-Options'] = 'nosniff';
  headers['X-Frame-Options'] = 'DENY';
  headers['Referrer-Policy'] = 'strict-origin-when-cross-origin';
  headers['X-XSS-Protection'] = '0';
  headers['Content-Security-Policy'] = "default-src 'none'; frame-ancestors 'none'";
  // SSE transport headers win over anything carried above.
  headers['Content-Type'] = 'text/event-stream';
  headers['Cache-Control'] = 'no-cache';
  headers['Connection'] = 'keep-alive';
  headers['X-Accel-Buffering'] = 'no';
  return headers;
}

const GENERIC_STREAM_ERROR = 'Scan failed — the verification service hit an error. Please retry.';
/** The stream's error when a verdict's usage row cannot be written; the verdict is not sent. */
const LEDGER_UNAVAILABLE_STREAM_ERROR = 'The scan could not be recorded for billing, so its results were not sent. Please retry later.';
const EXTRACTION_STREAM_ERROR = 'Scan failed — claims could not be extracted from the text, so nothing was verified. Please retry.';
/** A retry cannot succeed against an empty provider account, so this text never asks for one. */
const OUT_OF_CREDITS_STREAM_ERROR =
  'Scan failed — the extraction provider account is out of credits, so nothing was verified. Retrying will not help until the provider account has credits again.';

/**
 * The client-safe SSE error event. An extraction failure also carries
 * `error: 'extraction_failed'` and its `reason`, the same fields as the 502 body
 * of POST /scan; never the raw provider error.
 */
function streamErrorEvent(err: unknown): Record<string, unknown> {
  if (isClaimLedgerUnavailable(err)) return { type: 'error', error: 'ledger_unavailable', code: 'ledger_unavailable', message: LEDGER_UNAVAILABLE_STREAM_ERROR };
  if (isClaimCapReachedAtCommit(err)) return { type: 'error', ...err.body, message: 'The claim cap cannot cover the claims this scan has not billed yet, so they were not sent.' };
  if (isConsensusUnavailableError(err)) return { type: 'error', error: 'consensus_unavailable', message: CONSENSUS_UNAVAILABLE_MESSAGE };
  if (isExtractionError(err)) {
    const message = err.reason === 'provider_out_of_credits' ? OUT_OF_CREDITS_STREAM_ERROR : EXTRACTION_STREAM_ERROR;
    return { type: 'error', message, ...extractionFailedBody(err) };
  }
  return { type: 'error', message: GENERIC_STREAM_ERROR };
}

interface StreamInput {
  text: string;
  provider: ScanProvider;
  pipelineConfig?: PipelineConfig;
  label: 'GET' | 'POST';
}

/**
 * Run one streamed scan: GET and POST /scan/stream differ only in how they read
 * the request.
 *
 * TRUE SSE: each event is written to the socket as it is produced. Previously
 * every event was pushed to an array and flushed in ONE .send() at scan end, and
 * the client saw a ~27s freeze then all events at once (UAT + fw streaming-truth
 * probe, 2026-07-13). scan()'s onClaimVerified fires per claim; hijack() hands us
 * the response lifecycle and X-Accel-Buffering:no defeats Fly/proxy buffering so
 * each write flushes. sseHeaders() carries the CORS + security headers hijack
 * would otherwise drop (BLG-fp-20260713-A).
 *
 * BILLING (docs/billing-event.md). Each verdict's usage row is written before its
 * event: a verdict whose row cannot be written is never sent, and the stream ends
 * with ledger_unavailable (H9). Billing never depends on delivery: a verdict
 * recorded after the client left is billed. A repeat of the same request within 7
 * days (a reconnect, a retry) re-sends every recorded verdict first, unbilled, and
 * verifies only the claims that have none; a fully recorded request calls no
 * provider at all.
 */
async function streamScan(request: FastifyRequest, reply: FastifyReply, input: StreamInput): Promise<void> {
  const { text, provider, pipelineConfig, label } = input;
  // SUCCESS HEADERS WAIT FOR THE FIRST BILLABLE COMMIT (M1). For a metered key the 200 and
  // the SSE headers are sent, and the reply hijacked, only once the first billable verdict's
  // usage row is written (or something already billed is re-sent, or the scan ends). Events
  // before that are held. If the usage record fails first, nothing was published, and the
  // answer is a plain 503 {"error":"ledger_unavailable"} with the usual headers (CORS included).
  let opened = false;
  const held: string[] = [];
  const open = (): void => {
    if (opened) return;
    reply.raw.writeHead(200, sseHeaders(reply));
    reply.hijack();
    opened = true;
    for (const frame of held) reply.raw.write(frame);
    held.length = 0;
  };
  const emit = (data: Record<string, unknown>): void => {
    const frame = `data: ${JSON.stringify(data)}\n\n`;
    if (opened) reply.raw.write(frame);
    else held.push(frame);
  };
  if (request.claimReservation === undefined) open();

  let startEmitted = false;
  const start = (claimCount: number): void => {
    if (startEmitted) return;
    emit({ type: 'start', claimCount, provider });
    startEmitted = true;
  };
  const sendVerdict = (claim: Claim, verdict: VerificationResult, index: number): void => {
    emit({ type: 'claim_verified', index, claim: claim as unknown as Record<string, unknown>, verdict: verdict as unknown as Record<string, unknown> });
  };
  const keyId = request.keyId ?? 'unknown';
  const startTime = Date.now();
  // Server-side only: the cap comes from the entitled plan, never the request.
  const verifyPolicy = resolveVerifyPolicy(keyId, request.headers['x-user-tier']);
  const entry = request.replay;
  // The stream issues no scanId: its rows go under its record's scan id, or a scan id of their own.
  const meterScanId = entry?.scanId ?? randomUUID();
  // Set when a verdict's usage row could not be written: nothing more is sent.
  let ledgerFailed = false;

  try {
    // A repeat: the verdicts already recorded, in the positions a first run sends them.
    if (entry?.claims) {
      const picked = filterClaimsForVerification(entry.claims, verifyPolicy.cap);
      const recorded = picked.flatMap((claim, index) => {
        const verdict = entry.verifications[claim.id];
        return verdict ? [{ claim, verdict, index }] : [];
      });
      if (recorded.length > 0) {
        // Already billed: nothing new to record before these are sent.
        open();
        start(picked.length);
      }
      for (const r of recorded) sendVerdict(r.claim, r.verdict, r.index);
    }

    // Spend is recorded inside scanWithSpend, also when the scan throws after a provider call.
    const spend = { text, provider, pipelineConfig, keyId, startTime, tier: resolveTierFromRequest(keyId, request.headers['x-user-tier']) };
    const result = entry?.result ?? await scanWithSpend(spend, () => scan(
      text,
      provider,
      /* minConfidence */ undefined,
      /* ruleNames */ undefined,
      /* onProgress */ undefined,
      (claim, verdict, index, total) => {
        if (ledgerFailed) return;
        // Billed before it is sent: a verdict whose usage row cannot be written is never
        // sent, and the throw ends the scan with a ledger_unavailable error event (H9).
        let billable = false;
        try {
          billable = commitStreamedClaim(request, meterScanId, claim.id, verdict, provider, claim.text);
        } catch (err) {
          ledgerFailed = true;
          throw err;
        }
        if (billable) open();
        if (entry) getReplayStore().recordVerdict(entry, claim.id, verdict);
        start(total);
        sendVerdict(claim, verdict, index);
      },
      pipelineConfig,
      {
        verifyCap: verifyPolicy.cap, evidence: apiEvidenceOptions(), doi: API_DOI_CHECK, independentEvidence: apiIndependentEvidenceOptions(), ...groundingOption(),
        ...replayResume(request),
        ...(entry ? { onClaimsExtracted: (claims: Claim[]) => getReplayStore().recordClaims(entry, claims) } : {}),
      },
    )) as Awaited<ReturnType<typeof scan>>;

    const claimCount = Array.isArray(result.claims) ? result.claims.length : 0;
    // Every commit succeeded: the outcome is known.
    open();
    // Fallback: emit start if no claims were verified (0-claim edge case)
    start(claimCount);

    // A consensus run where no voter took part checked nothing: report failure
    // (with the shared reason, as POST /scan does) and count no scan. The spend
    // above is real and stays in the ledger.
    if (pipelineConfig?.consensus === true && consensusHadNoVoters(result)) {
      emit({ type: 'error', ...consensusUnavailableBody(result) });
      return;
    }

    if (!entry?.result) recordReplayResult(request, result);
    emit(withEngineCommit({
      type: 'complete',
      overallRisk: result.overallRisk,
      claimCount,
      verification: withVerificationTier(result, verifyPolicy.tier).verification,
      billing: billingFor(result, request.replayBilled),
      ...(entry?.result ? { replayed: true } : {}),
      ...(result.evidenceCoverage ? { evidenceCoverage: result.evidenceCoverage } : {}),
    }));

    // Counted toward the monthly quota only when the result bills a verdict now.
    meterScan(keyId, newlyBilled(request, result.verifications));
  } catch (err) {
    // BLG-fp-20260713-A: never leak the raw provider/engine error to the
    // client: log it for ops, emit a generic client-safe message.
    console.error(`/scan/stream ${label} failed for key ${keyId}:`, err);
    if (!opened && isClaimLedgerUnavailable(err)) {
      // Nothing was published: a plain 503, never a 200 that carries the failure.
      releaseClaims(request);
      held.length = 0;
      await reply.status(503).send({ error: 'ledger_unavailable' });
      return;
    }
    open();
    start(0);
    emit(streamErrorEvent(err));
  } finally {
    // A hijacked reply: release here rather than rely on the server's onResponse hook.
    releaseClaims(request);
    if (opened) reply.raw.end();
  }
}

/**
 * N-134/N-135 — Server-Sent Events scan streaming with progressive per-claim delivery.
 * GET /scan/stream?text=...&provider=mock
 *
 * Uses scan()'s onClaimVerified callback (N-135) to emit claim_verified events
 * as each claim is verified, rather than buffering until scan completes.
 *
 * Event sequence:
 *   data: {"type":"start","claimCount":N,"provider":"mock"}        ← on first claim verified
 *   data: {"type":"claim_verified","index":0,"claim":{...},"verdict":{...}}  × N
 *   data: {"type":"complete","overallRisk":"low|medium|high|critical","claimCount":N,"verification":{tier,cap,eligibleClaims,verifiedClaims,uncheckedClaims,uncheckedClaimIds},"billing":{billedClaims,unbilledClaims,unbilled},"evidenceCoverage":{...}}
 *   (evidenceCoverage only when the independent search ran; same value as POST /scan)
 *   data: {"type":"error","message":"..."}  (on failure only; plus "error":"extraction_failed","reason" when extraction failed)
 *   data: {"type":"error","error":"ledger_unavailable","code":"ledger_unavailable","message":"..."}  (a usage row failed after the stream began; it ends the stream)
 *   A usage row that fails before any event was sent answers a plain 503 {"error":"ledger_unavailable"} instead (M1).
 */
export async function streamRoutes(fastify: FastifyInstance): Promise<void> {
  fastify.get<{ Querystring: { text?: string; provider?: string } }>(
    '/scan/stream',
    {
      config: { access: 'key' },
      preHandler: [requireApiKey, rateLimitScan, openScanReplay, enforceMonthlyCap, enforceProviderSpendCap, reserveClaims(replayAware(planVerifyCap))],
      schema: {
        tags: ['Scan'],
        summary: 'Stream scan results via Server-Sent Events (progressive per-claim delivery)',
        description: 'Runs a scan and streams progress events (start → claim_verified × N → complete) in SSE format. claim_verified events are emitted progressively as each claim is verified.',
        querystring: {
          type: 'object',
          properties: {
            text:     { type: 'string', minLength: 1, maxLength: 50000, description: 'Text to scan' },
            provider: { type: 'string', enum: ['gemini', 'openai', 'claude', 'perplexity', 'mock'], description: 'Provider (default: gemini — the grounded, web-sourced default)' },
          },
        },
        security: [{ apiKey: [] }],
      },
    },
    async (request, reply) => {
      const { text, provider } = request.query;

      if (!text) {
        return reply.status(400).send({ error: 'Missing required query param: text' });
      }

      const effectiveProvider: ScanProvider = VALID_PROVIDERS.has(provider as ScanProvider)
        ? (provider as ScanProvider)
        : 'gemini';

      await streamScan(request, reply, { text, provider: effectiveProvider, label: 'GET' });
    },
  );

  /**
   * FR-1 — POST /scan/stream
   *
   * Same SSE event sequence as GET /scan/stream but accepts a JSON body,
   * removing the ~2KB querystring ceiling. Also supports FR-3 pipelineConfig.
   *
   * Event sequence:
   *   data: {"type":"start","claimCount":N,"provider":"..."}
   *   data: {"type":"claim_verified","index":N,"claim":{...},"verdict":{...}}  × N
   *   data: {"type":"complete","overallRisk":"low|medium|high|critical","claimCount":N,"verification":{...},"billing":{...},"evidenceCoverage":{...}}
   *   data: {"type":"error","message":"..."}  (on failure only; plus "error":"extraction_failed","reason" when extraction failed)
   *   (ledger_unavailable as on GET: an error event with code ledger_unavailable, or a plain 503 before any event)
   */
  fastify.post<{ Body: StreamPostBody }>(
    '/scan/stream',
    {
      config: { access: 'key' },
      preHandler: [requireApiKey, enforceConsensusEntitlement, validateConsensusVoters, rateLimitScan, openScanReplay, enforceMonthlyCap, enforceProviderSpendCap, reserveClaims(replayAware(planVerifyCap))],
      schema: {
        tags: ['Scan'],
        summary: 'Stream scan results via SSE (POST — no URL length ceiling)',
        description: 'Identical SSE event sequence to GET /scan/stream but accepts a JSON body, removing the ~2KB querystring ceiling. Supports pipelineConfig for per-stage provider routing (FR-3).',
        body: POST_STREAM_BODY_SCHEMA,
        security: [{ apiKey: [] }],
      },
    },
    async (request, reply) => {
      const { text, provider, pipelineConfig } = request.body;

      const effectiveProvider: ScanProvider = VALID_PROVIDERS.has(provider as ScanProvider)
        ? (provider as ScanProvider)
        : 'gemini';

      await streamScan(request, reply, { text, provider: effectiveProvider, pipelineConfig, label: 'POST' });
    },
  );
}
