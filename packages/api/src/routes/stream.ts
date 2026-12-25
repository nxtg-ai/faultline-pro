import { API_DOI_CHECK, apiEvidenceOptions, apiIndependentEvidenceOptions } from '../lib/evidence.js';
import { withEngineCommit } from '../lib/scan-access.js';
import { groundingOption } from '../lib/grounding.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { requireApiKey } from '../plugins/auth.js';
import { rateLimitScan } from '../plugins/ratelimit.js';
import { scan } from '@nxtg/faultline/cli/scan.js';
import type { PipelineConfig } from '@nxtg/faultline/cli/scan.js';
import { resolveTierFromRequest } from '../store/costs.js';
import { enforceMonthlyCap } from '../plugins/usage-cap.js';
import { enforceProviderSpendCap } from '../plugins/provider-spend-cap.js';
import { enforceConsensusEntitlement } from '../plugins/consensus-entitlement.js';
import { validateConsensusVoters, consensusHadNoVoters, consensusUnavailableBody, CONSENSUS_UNAVAILABLE_MESSAGE } from '../plugins/consensus-voters.js';
import { isConsensusUnavailableError } from '@nxtg/faultline/cli/verify-runner.js';
import { meterScan } from '../lib/scan-quota.js';
import { scanWithSpend } from '../lib/scan-spend.js';
import { scanPersonOf } from '../lib/person.js';
import { resolveVerifyPolicy, withVerificationTier } from '../plugins/verify-cap.js';
import { isExtractionError } from '@nxtg/faultline/providers/extraction-error.js';
import { extractionFailedBody } from '../lib/extraction-failure.js';
import { randomUUID } from 'node:crypto';
import { commitStreamedClaim, planVerifyCap, releaseClaims, reserveClaims } from '../plugins/claim-meter.js';
import { isClaimLedgerUnavailable } from '../store/claim-meter.js';
import { billingSummary, claimOrderOf } from '@nxtg/faultline/lib/verdict-guard.js';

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

/**
 * The SSE response of a stream.
 *
 * SUCCESS HEADERS WAIT FOR THE FIRST BILLABLE COMMIT OUTCOME (M1). On a metered key (the
 * request holds a claim reservation) the 200, the event-stream headers and the hijack
 * happen only once the first billable verdict's usage row is written, or the scan ends;
 * events produced before that are held and sent right after the headers. If the usage row
 * fails first, nothing was published and the caller can answer a plain 503
 * {"error":"ledger_unavailable"} through the normal reply (CORS and security headers
 * included). On any other key the headers are written and the reply hijacked at once,
 * exactly as before (they reach the client with the first write).
 */
interface SseStream {
  /** Send an event, or hold it while the headers wait. */
  emit(data: Record<string, unknown>): void;
  /** Write the 200 and the SSE headers, hijack, and flush held events. Idempotent. */
  open(): void;
  /** True once the 200 was written. */
  isOpen(): boolean;
  /** Drop held events (nothing was sent). */
  drop(): void;
}

function sseStream(request: FastifyRequest, reply: FastifyReply): SseStream {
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
  const stream: SseStream = {
    emit: (data) => {
      const frame = `data: ${JSON.stringify(data)}\n\n`;
      if (opened) reply.raw.write(frame);
      else held.push(frame);
    },
    open,
    isOpen: () => opened,
    drop: () => {
      held.length = 0;
    },
  };
  if (request.claimReservation === undefined) open();
  return stream;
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
  if (isConsensusUnavailableError(err)) return { type: 'error', error: 'consensus_unavailable', message: CONSENSUS_UNAVAILABLE_MESSAGE };
  if (isExtractionError(err)) {
    const message = err.reason === 'provider_out_of_credits' ? OUT_OF_CREDITS_STREAM_ERROR : EXTRACTION_STREAM_ERROR;
    return { type: 'error', message, ...extractionFailedBody(err) };
  }
  return { type: 'error', message: GENERIC_STREAM_ERROR };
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
 *   On a metered key, a usage row that fails before anything was sent answers a plain 503 {"error":"ledger_unavailable"} instead (M1).
 */
export async function streamRoutes(fastify: FastifyInstance): Promise<void> {
  fastify.get<{ Querystring: { text?: string; provider?: string } }>(
    '/scan/stream',
    {
      config: { access: 'key' },
      preHandler: [requireApiKey, rateLimitScan, enforceMonthlyCap, enforceProviderSpendCap, reserveClaims(planVerifyCap)],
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

      // TRUE SSE — write each event to the socket as produced (see POST handler
      // note). hijack() + X-Accel-Buffering:no defeat Fastify + proxy buffering.
      // sseHeaders() carries the CORS + security headers hijack would otherwise
      // drop (BLG-fp-20260713-A). On a metered key the headers wait for the first
      // billable commit outcome (sseStream, M1).
      const stream = sseStream(request, reply);
      const emit = stream.emit;

      let startEmitted = false;
      const keyId = (request as unknown as { keyId?: string }).keyId ?? 'unknown';
      const startTime = Date.now();
      // Server-side only: the cap comes from the entitled plan, never the request.
      const verifyPolicy = resolveVerifyPolicy(keyId, request.headers['x-user-tier']);
      // The stream issues no scanId, so its claim-meter rows get their own.
      const meterScanId = randomUUID();
      // Set when a verdict's usage row could not be written: nothing more is sent.
      let ledgerFailed = false;

      try {
        // Spend is recorded inside scanWithSpend, also when the scan throws after a provider call.
        const spend = { text, provider: effectiveProvider, keyId, startTime, person: scanPersonOf(request), tier: resolveTierFromRequest(keyId, request.headers['x-user-tier']) };
        const result = await scanWithSpend(spend, () => scan(
          text,
          effectiveProvider,
          undefined,
          undefined,
          undefined,
          (claim, verdict, index, total) => {
            if (ledgerFailed) return;
            // Billed before it is sent: a verdict whose usage row cannot be written is never
            // sent, and the throw ends the scan with a ledger_unavailable error event (H9).
            let billable = false;
            try {
              billable = commitStreamedClaim(request, meterScanId, claim.id, verdict, effectiveProvider);
            } catch (err) {
              ledgerFailed = true;
              throw err;
            }
            // The first billable verdict's row is written: the outcome is known (M1).
            if (billable) stream.open();
            // Emit start on first claim — claimCount known from total param
            if (!startEmitted) {
              emit({ type: 'start', claimCount: total, provider: effectiveProvider });
              startEmitted = true;
            }
            emit({
              type: 'claim_verified',
              index,
              claim: claim as unknown as Record<string, unknown>,
              verdict: verdict as unknown as Record<string, unknown>,
            });
          },
          /* pipelineConfig */ undefined,
          { verifyCap: verifyPolicy.cap, evidence: apiEvidenceOptions(), doi: API_DOI_CHECK, independentEvidence: apiIndependentEvidenceOptions(), ...groundingOption() },
        ));

        const claimCount = Array.isArray(result.claims) ? result.claims.length : 0;
        // Every commit succeeded: the outcome is known.
        stream.open();

        // Fallback: emit start if no claims were verified (0-claim edge case)
        if (!startEmitted) {
          emit({ type: 'start', claimCount, provider: effectiveProvider });
        }

        emit(withEngineCommit({
          type: 'complete',
          overallRisk: result.overallRisk,
          claimCount,
          verification: withVerificationTier(result, verifyPolicy.tier).verification,
          billing: billingSummary(result.verifications, claimOrderOf(result)),
          ...(result.evidenceCoverage ? { evidenceCoverage: result.evidenceCoverage } : {}),
        }));

        // Counted toward the monthly quota only when the result holds a billable verdict.
        meterScan(keyId, result.verifications);
      } catch (err) {
        // BLG-fp-20260713-A: log raw for ops, emit a generic client-safe message.
        console.error('/scan/stream GET failed for key %s:', keyId, err);
        if (!stream.isOpen() && isClaimLedgerUnavailable(err)) {
          // Nothing was published: a plain 503, never a 200 that carries the failure (M1).
          stream.drop();
          releaseClaims(request);
          return reply.status(503).send({ error: 'ledger_unavailable' });
        }
        stream.open();
        if (!startEmitted) {
          emit({ type: 'start', claimCount: 0, provider: effectiveProvider });
        }
        emit(streamErrorEvent(err));
      } finally {
        // A hijacked reply: release here rather than rely on the server's onResponse hook.
        releaseClaims(request);
        if (stream.isOpen()) reply.raw.end();
      }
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
   *   data: {"type":"error","error":"ledger_unavailable","code":"ledger_unavailable","message":"..."}  (a usage row failed after the stream began; it ends the stream)
   *   On a metered key, a usage row that fails before anything was sent answers a plain 503 {"error":"ledger_unavailable"} instead (M1).
   */
  fastify.post<{ Body: StreamPostBody }>(
    '/scan/stream',
    {
      config: { access: 'key' },
      preHandler: [requireApiKey, enforceConsensusEntitlement, validateConsensusVoters, rateLimitScan, enforceMonthlyCap, enforceProviderSpendCap, reserveClaims(planVerifyCap)],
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

      // TRUE SSE: write each event to the socket as it is produced. Previously
      // every event was pushed to an array and flushed in ONE .send() at scan
      // end — the client saw a ~27s freeze then all events at once (Asif eyes-on
      // UAT + fw streaming-truth probe, 2026-07-13). scan()'s onClaimVerified
      // already fires per claim; hijack() hands us the response lifecycle and
      // X-Accel-Buffering:no defeats Fly/proxy buffering so each write flushes.
      // sseHeaders() carries the CORS + security headers hijack would otherwise
      // drop (BLG-fp-20260713-A — Wolf cert refute). On a metered key the headers
      // wait for the first billable commit outcome (sseStream, M1).
      const stream = sseStream(request, reply);
      const emit = stream.emit;

      let startEmitted = false;
      const keyId = (request as unknown as { keyId?: string }).keyId ?? 'unknown';
      const startTime = Date.now();
      // Server-side only: the cap comes from the entitled plan, never the request.
      const verifyPolicy = resolveVerifyPolicy(keyId, request.headers['x-user-tier']);
      // The stream issues no scanId, so its claim-meter rows get their own.
      const meterScanId = randomUUID();
      // Set when a verdict's usage row could not be written: nothing more is sent.
      let ledgerFailed = false;

      try {
        // Spend is recorded inside scanWithSpend, also when the scan throws after a provider call.
        const spend = { text, provider: effectiveProvider, pipelineConfig, keyId, startTime, person: scanPersonOf(request), tier: resolveTierFromRequest(keyId, request.headers['x-user-tier']) };
        const result = await scanWithSpend(spend, () => scan(
          text,
          effectiveProvider,
          /* minConfidence */ undefined,
          /* ruleNames */ undefined,
          /* onProgress */ undefined,
          (claim, verdict, index, total) => {
            if (ledgerFailed) return;
            // Billed before it is sent (see GET /scan/stream).
            let billable = false;
            try {
              billable = commitStreamedClaim(request, meterScanId, claim.id, verdict, effectiveProvider);
            } catch (err) {
              ledgerFailed = true;
              throw err;
            }
            // The first billable verdict's row is written: the outcome is known (M1).
            if (billable) stream.open();
            if (!startEmitted) {
              emit({ type: 'start', claimCount: total, provider: effectiveProvider });
              startEmitted = true;
            }
            emit({
              type: 'claim_verified',
              index,
              claim: claim as unknown as Record<string, unknown>,
              verdict: verdict as unknown as Record<string, unknown>,
            });
          },
          pipelineConfig,
          { verifyCap: verifyPolicy.cap, evidence: apiEvidenceOptions(), doi: API_DOI_CHECK, independentEvidence: apiIndependentEvidenceOptions(), ...groundingOption() },
        ));

        const claimCount = Array.isArray(result.claims) ? result.claims.length : 0;
        // Every commit succeeded: the outcome is known.
        stream.open();

        if (!startEmitted) {
          emit({ type: 'start', claimCount, provider: effectiveProvider });
        }

        // A consensus run where no voter took part checked nothing: report failure
        // (with the shared reason, as POST /scan does) and count no scan. The spend
        // above is real and stays in the ledger.
        if (pipelineConfig?.consensus === true && consensusHadNoVoters(result)) {
          emit({ type: 'error', ...consensusUnavailableBody(result) });
          return;
        }

        emit(withEngineCommit({
          type: 'complete',
          overallRisk: result.overallRisk,
          claimCount,
          verification: withVerificationTier(result, verifyPolicy.tier).verification,
          billing: billingSummary(result.verifications, claimOrderOf(result)),
          ...(result.evidenceCoverage ? { evidenceCoverage: result.evidenceCoverage } : {}),
        }));

        // Counted toward the monthly quota only when the result holds a billable verdict.
        meterScan(keyId, result.verifications);
      } catch (err) {
        // BLG-fp-20260713-A: never leak the raw provider/engine error to the
        // client — log it for ops, emit a generic client-safe message.
        console.error('/scan/stream POST failed for key %s:', keyId, err);
        if (!stream.isOpen() && isClaimLedgerUnavailable(err)) {
          // Nothing was published: a plain 503, never a 200 that carries the failure (M1).
          stream.drop();
          releaseClaims(request);
          return reply.status(503).send({ error: 'ledger_unavailable' });
        }
        stream.open();
        if (!startEmitted) {
          emit({ type: 'start', claimCount: 0, provider: effectiveProvider });
        }
        emit(streamErrorEvent(err));
      } finally {
        // A hijacked reply: release here rather than rely on the server's onResponse hook.
        releaseClaims(request);
        if (stream.isOpen()) reply.raw.end();
      }
    },
  );
}
