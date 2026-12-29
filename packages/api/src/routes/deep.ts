import type { FastifyInstance, FastifyRequest } from 'fastify';
import { randomUUID } from 'node:crypto';
import { isExtractionError } from '@nxtg/faultline/providers/extraction-error.js';
import { requireApiKey } from '../plugins/auth.js';
import { enforceProviderSpendCap } from '../plugins/provider-spend-cap.js';
import { rateLimitScan } from '../plugins/ratelimit.js';
import { enforceMonthlyCap } from '../plugins/usage-cap.js';
import { meterScan } from '../lib/scan-quota.js';
import { scanInRequestMode } from '../lib/grounding.js';
import { scanWithSpend } from '../lib/scan-spend.js';
import { scanPersonOf } from '../lib/person.js';
import { getAnalyticsStore } from '../store/analytics.js';
import type { RiskLevel } from '../store/analytics.js';
import { fireWebhookEvent } from '../store/webhooks.js';
import { issueScanId } from '../lib/scan-access.js';
import { withBilling } from '../lib/billing.js';
import { getCircuitBreaker } from '../store/circuit-breaker.js';
import { isFactlessInput, sendExtractionFailed } from '../lib/extraction-failure.js';
import type { Provider } from '../store/circuit-breaker.js';
import { getScanCache } from '../store/cache.js';
import { cacheCaller, requestOwner } from '../lib/cache-caller.js';
import { buildEvidenceLinks } from '../lib/url-validator.js';
import { commitClaims, engineVerifyCap, reserveClaims } from '../plugins/claim-meter.js';
import { cacheHitOr, type CacheLookup } from '../lib/cache-billing.js';
import { isClaimLedgerUnavailable } from '../store/claim-meter.js';

const BODY_SCHEMA = {
  type: 'object',
  required: ['text'],
  properties: {
    text: { type: 'string', minLength: 1, maxLength: 50000 },
    provider: {
      type: 'string',
      enum: ['gemini', 'openai', 'claude', 'perplexity', 'mock'],
    },
  },
  additionalProperties: false,
} as const;

interface DeepScanBody {
  text: string;
  provider?: Provider;
}

/** POST /scan/deep's cache lookup (provider key `deep:<provider>`, the engine's own cap). */
function deepCacheLookup(request: FastifyRequest): CacheLookup | null {
  const body = (request.body ?? {}) as Partial<DeepScanBody>;
  if (typeof body.text !== 'string') return null;
  const provider = body.provider ?? 'gemini';
  return { text: body.text, cacheProvider: `deep:${provider}`, billingProvider: provider };
}

export async function deepRoutes(fastify: FastifyInstance): Promise<void> {
  fastify.post<{ Body: DeepScanBody }>(
    '/scan/deep',
    {
      config: { access: 'key' },
      // Admission is not reserved: two requests admitted at the same time can both be served; the reservation build fixes that.
      preHandler: [requireApiKey, rateLimitScan, enforceMonthlyCap, enforceProviderSpendCap, reserveClaims(cacheHitOr(deepCacheLookup, engineVerifyCap()))],
      schema: { tags: ['Scan'], summary: 'Deep scan with URL evidence validation and scoring', body: BODY_SCHEMA },
    },
    async (request, reply) => {
      const { text, provider } = request.body;
      const keyId = request.keyId ?? 'unknown';
      const effectiveProvider = provider ?? 'gemini';

      // Check cache first
      const caller = cacheCaller(request);
      // The lookup made when the reservation was sized (lib/cache-billing.ts): one lookup per request.
      const hit = request.scanCacheHit !== undefined ? request.scanCacheHit : (caller === null ? null : getScanCache().get(caller, text, `deep:${effectiveProvider}`));
      if (hit) {
        const cached: Record<string, unknown> = { ...hit.result, cache: { hit: true, checkedAt: hit.checkedAt, billedScanId: hit.billedScanId } };
        reply.header('X-Cache', 'HIT');
        getAnalyticsStore().record(keyId, (cached as { overallRisk: string }).overallRisk as RiskLevel);
        const delivered = issueScanId(cached, request.keyId);
        // Not billed again: committed under the scan id the entry is billed under
        // (see POST /scan's cache hit).
        commitClaims(request, hit.billedScanId, cached, effectiveProvider);
        // Counted like a /scan cache hit: once, when what it serves holds a billable verdict.
        meterScan(keyId, cached.verifications);
        fireWebhookEvent('scan.complete', delivered, requestOwner(request));
        return reply.status(200).send(withBilling(delivered));
      }
      reply.header('X-Cache', 'MISS');

      const cb = getCircuitBreaker();
      const chain = cb.getScanRoute(provider);

      if (chain.length === 0) {
        fireWebhookEvent('scan.failed', { error: 'All providers circuit-broken.' }, requestOwner(request));
        return reply.status(503).send({ error: 'The scan provider is currently unavailable.' });
      }

      let lastError: unknown;
      for (const p of chain) {
        try {
          const result = await scanWithSpend({ text, provider: p, keyId, person: scanPersonOf(request) }, () => scanInRequestMode(text, p));
          cb.recordSuccess(p);

          // Build evidence links from source URLs in verifications
          const claims = Array.isArray(result.claims) ? result.claims as Array<{ id: string; text: string }> : [];
          const verifications = (result.verifications ?? {}) as Record<string, { sources?: Array<{ title: string; uri: string }> }>;
          const evidenceLinks = await buildEvidenceLinks(claims, verifications);

          const enriched = { ...result, evidenceLinks };

          // Billed before anything can serve it (the cache, the reply). A row that cannot be
          // written throws: nothing is cached or sent (H9).
          const scanId = `scan-${randomUUID()}`;
          commitClaims(request, scanId, result, p);
          // The entry keeps this scan id, so a cache hit bills under it (not again).
          if (caller !== null) getScanCache().set(caller, text, `deep:${effectiveProvider}`, enriched as unknown as Record<string, unknown>, undefined, scanId);
          getAnalyticsStore().record(keyId, result.overallRisk as RiskLevel);
          const delivered = issueScanId(enriched, request.keyId, scanId);
          meterScan(keyId, result.verifications);
          fireWebhookEvent('scan.complete', delivered, requestOwner(request));

          return reply.status(200).send(withBilling(delivered));
        } catch (err) {
          // Not a provider failure: no failover. No usage row, no result (503 ledger_unavailable).
          if (isClaimLedgerUnavailable(err)) throw err;
          // A factless input is the input's property, not the provider's: answered once
          // (422 no_fact_claims), no breaker failure, no other provider tried.
          if (isFactlessInput(err)) return sendExtractionFailed(reply, err);
          cb.recordFailure(p);
          lastError = err;
        }
      }

      const message = lastError instanceof Error ? lastError.message : String(lastError);
      fireWebhookEvent('scan.failed', { error: message }, requestOwner(request));
      if (isExtractionError(lastError)) return sendExtractionFailed(reply, lastError);
      return reply.status(500).send({ error: message });
    },
  );
}
