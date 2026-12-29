import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { requireApiKey } from '../plugins/auth.js';
import { enforceProviderSpendCap } from '../plugins/provider-spend-cap.js';
import { scan } from '@nxtg/faultline/cli/scan.js';
import { scanInRequestMode } from '../lib/grounding.js';
import { scanWithSpend, withPlace } from '../lib/scan-spend.js';
import { scanPersonOf } from '../lib/person.js';
import { isExtractionError } from '@nxtg/faultline/providers/extraction-error.js';
import { isFactlessInput } from '../lib/extraction-failure.js';
import { getAnalyticsStore } from '../store/analytics.js';
import type { RiskLevel } from '../store/analytics.js';
import { fireWebhookEvent } from '../store/webhooks.js';
import { issueScanId } from '../lib/scan-access.js';
import { requestOwner } from '../lib/cache-caller.js';
import { getRateLimiter } from '../store/ratelimit.js';
import { getKeyStore } from '../store/keys.js';
import { meterScan } from '../lib/scan-quota.js';
import { admitMonthlyScans } from '../plugins/usage-cap.js';
import type { Tier } from '../store/ratelimit.js';
import { getCircuitBreaker } from '../store/circuit-breaker.js';
import type { Provider } from '../store/circuit-breaker.js';
import { commitClaimsAll, reserveClaims, type MaxClaims } from '../plugins/claim-meter.js';
import { ENGINE_VERIFY_CAP } from '../lib/claim-meter.js';

const BODY_SCHEMA = {
  type: 'object',
  required: ['texts'],
  properties: {
    texts: {
      type: 'array',
      minItems: 1,
      maxItems: 10,
      items: { type: 'string', minLength: 1, maxLength: 50000 },
    },
    provider: {
      type: 'string',
      enum: ['gemini', 'openai', 'claude', 'perplexity', 'mock'],
    },
  },
  additionalProperties: false,
} as const;

interface BatchScanBody {
  texts: string[];
  provider?: Provider;
}

function resolveTier(keyId: string): Tier {
  if (keyId === 'admin') return 'admin';
  const key = getKeyStore().validateById(keyId);
  if (key && key.permissions.includes('admin')) return 'admin';
  if (key && key.permissions.includes('pro')) return 'pro';
  return 'free';
}

async function scanWithProvider(
  keyId: string,
  text: string,
  preferred: Provider | undefined,
): Promise<Awaited<ReturnType<typeof scan>>> {
  const cb = getCircuitBreaker();
  const chain = cb.getScanRoute(preferred);
  if (chain.length === 0) throw new Error('All providers circuit-broken.');

  let lastError: unknown;
  for (const p of chain) {
    try {
      const result = await scanWithSpend({ text, provider: p, keyId, placed: true }, () => scanInRequestMode(text, p));
      cb.recordSuccess(p);
      return result;
    } catch (err) {
      // A factless input is the input's property, not the provider's: no breaker failure,
      // no other provider tried.
      if (isFactlessInput(err)) throw err;
      cb.recordFailure(p);
      lastError = err;
    }
  }
  // Keep an ExtractionError whole so its reason reaches the response.
  if (isExtractionError(lastError)) throw lastError;
  const message = lastError instanceof Error ? lastError.message : String(lastError ?? '');
  throw new Error(message || 'All providers failed.');
}

/** Every text in the batch may verify up to the engine's cap. */
const batchMaxClaims: MaxClaims = (request) => ((request.body as BatchScanBody | undefined)?.texts?.length ?? 1) * ENGINE_VERIFY_CAP;
/**
 * Monthly-cap admission for a batch: every text is a scan, so the whole batch is
 * refused with 402 when used + texts > cap. A batch is never part-served.
 * Admission is not reserved, so two requests admitted at the same time can both be
 * served past the cap; the reservation build fixes that.
 */
export async function enforceMonthlyCapForBatch(request: FastifyRequest<{ Body: BatchScanBody }>, reply: FastifyReply): Promise<void> {
  admitMonthlyScans(request, reply, request.body.texts.length);
}

export async function batchRoutes(fastify: FastifyInstance): Promise<void> {
  fastify.post<{ Body: BatchScanBody }>(
    '/scan/batch',
    {
      config: { access: 'key' },
      preHandler: [requireApiKey, enforceMonthlyCapForBatch, enforceProviderSpendCap, reserveClaims(batchMaxClaims)],
      schema: { tags: ['Scan'], summary: 'Batch scan multiple texts (1–10)', body: BODY_SCHEMA },
    },
    async (request, reply) => {
      const { texts, provider } = request.body;
      const keyId = request.keyId ?? 'unknown';
      const tier = resolveTier(keyId);
      const limiter = getRateLimiter();

      // Batch rate limit check: each text item counts as one scan.
      // Use getInfo() to read current remaining without side effects.
      const currentInfo = limiter.getInfo(keyId, tier);
      const { limit, remaining, resetEpoch } = currentInfo;

      if (remaining < texts.length) {
        // Not enough quota remaining for the whole batch
        reply
          .header('X-RateLimit-Limit', String(limit))
          .header('X-RateLimit-Remaining', '0')
          .header('X-RateLimit-Reset', String(resetEpoch))
          .status(429)
          .send({
            error: 'Rate limit exceeded.',
            limit,
            remaining: 0,
            resetEpoch,
          });
        return;
      }

      // Increment by texts.length
      for (let i = 0; i < texts.length; i++) {
        limiter.increment(keyId);
      }

      const afterInfo = limiter.getInfo(keyId, tier);
      reply
        .header('X-RateLimit-Limit', String(afterInfo.limit))
        .header('X-RateLimit-Remaining', String(afterInfo.remaining))
        .header('X-RateLimit-Reset', String(afterInfo.resetEpoch));

      // Process all texts concurrently with failover
      const settled = await withPlace(scanPersonOf(request), () => Promise.allSettled(
        texts.map((text) => scanWithProvider(keyId, text, provider as Provider | undefined)),
      ), texts.length);

      type ScanResult = Awaited<ReturnType<typeof scan>>;
      const results: Array<ScanResult | null> = [];
      const errors: Array<{ index: number; error: string; reason?: string }> = [];

      // Every delivered text is billed in one write before anything is sent: every
      // text's rows or none, and none means 503 ledger_unavailable (H9).
      const issued = new Map<number, ScanResult & { scanId: string }>();
      settled.forEach((outcome, i) => {
        if (outcome.status === 'fulfilled') issued.set(i, issueScanId(outcome.value, request.keyId));
      });
      commitClaimsAll(request, [...issued].map(([, result]) => ({ scanId: result.scanId, result, provider: provider ?? 'gemini' })));

      for (let i = 0; i < settled.length; i++) {
        const outcome = settled[i];
        const result = issued.get(i);
        if (outcome.status === 'fulfilled' && result) {
          results.push(result);
          getAnalyticsStore().record(keyId, result.overallRisk as RiskLevel);
          meterScan(keyId, result.verifications);
          fireWebhookEvent('scan.complete', result, requestOwner(request));
        } else if (outcome.status === 'rejected') {
          results.push(null);
          const message =
            outcome.reason instanceof Error
              ? outcome.reason.message
              : String(outcome.reason);
          // An extraction failure names itself; ExtractionError.message is customer-safe.
          errors.push(isExtractionError(outcome.reason)
            ? { index: i, error: message, reason: outcome.reason.reason }
            : { index: i, error: message });
          fireWebhookEvent('scan.failed', { index: i, error: message }, requestOwner(request));
        }
      }

      const succeeded = results.filter((r) => r !== null).length;
      const failed = errors.length;

      return reply.status(200).send({
        total: texts.length,
        succeeded,
        failed,
        results,
        errors,
      });
    },
  );
}
