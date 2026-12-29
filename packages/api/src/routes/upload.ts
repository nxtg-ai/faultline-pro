import { entitledProvider } from '../plugins/provider-entitlement.js';
import type { FastifyInstance } from 'fastify';
import { requireApiKey } from '../plugins/auth.js';
import { enforceProviderSpendCap } from '../plugins/provider-spend-cap.js';
import { rateLimitScan } from '../plugins/ratelimit.js';
import { enforceMonthlyCap } from '../plugins/usage-cap.js';
import { recordDeliveredScan } from '../lib/scan-quota.js';
import { scanInRequestMode } from '../lib/grounding.js';
import { scanWithSpend, withPlace } from '../lib/scan-spend.js';
import { scanPersonOf } from '../lib/person.js';
import { places } from '../store/places.js';
import { isExtractionError } from '@nxtg/faultline/providers/extraction-error.js';
import { textOfFile } from '../lib/file-reader.js';
import { bodyOver, takeBody } from '../lib/request-body.js';
import { BusyError, UnusableFileError, isRefusedText, sendExtractionFailed } from '../lib/extraction-failure.js';
import { commitClaims, engineVerifyCap, reserveClaims } from '../plugins/claim-meter.js';
import { isClaimLedgerUnavailable } from '../store/claim-meter.js';
import { getAnalyticsStore } from '../store/analytics.js';
import type { RiskLevel } from '../store/analytics.js';
import { fireWebhookEvent } from '../store/webhooks.js';
import { issueScanId } from '../lib/scan-access.js';
import { requestOwner } from '../lib/cache-caller.js';

const SUPPORTED_MIMES = ['application/pdf', 'image/png', 'image/jpeg', 'image/webp'];

type Provider = 'gemini' | 'openai' | 'claude' | 'perplexity' | 'mock';

export async function uploadRoutes(fastify: FastifyInstance): Promise<void> {
  fastify.post(
    '/scan/upload',
    { config: { access: 'key' }, preHandler: [requireApiKey, rateLimitScan, enforceMonthlyCap, enforceProviderSpendCap, reserveClaims(engineVerifyCap())], schema: { tags: ['Scan'], summary: 'Upload PDF or image for OCR scan' } },
    async (request, reply) => {
      let buffer: Buffer | null = null;
      let mimetype = '';
      let truncated = false;
      let provider: Provider | undefined;

      try {
        const parts = request.parts();
        for await (const part of parts) {
          if (part.type === 'file') {
            if (part.fieldname === 'file') {
              const chunks: Buffer[] = [];
              for await (const chunk of part.file) {
                takeBody(request, (chunk as Buffer).length);
                chunks.push(chunk as Buffer);
              }
              buffer = Buffer.concat(chunks);
              mimetype = part.mimetype;
              truncated = part.file.truncated;
            } else {
              await part.toBuffer();
            }
          } else {
            if (part.fieldname === 'provider') {
              provider = entitledProvider(request, part.value as Provider) as Provider;
            }
          }
        }
      } catch (err) {
        if (isRefusedText(err)) return sendExtractionFailed(reply, err);
        const message = err instanceof Error ? err.message : String(err);
        return reply.status(500).send({ error: message });
      }

      if (buffer === null) {
        return reply.status(400).send({ error: 'No file field in multipart request.' });
      }

      if (truncated) {
        return reply.status(400).send({ error: 'File exceeds the 10MB limit.' });
      }

      if (!SUPPORTED_MIMES.includes(mimetype)) {
        return reply.status(400).send({
          error: `Unsupported file type: ${mimetype}. Supported: ${SUPPORTED_MIMES.join(', ')}`,
        });
      }

      const file = buffer;
      const person = scanPersonOf(request);
      // Both places at the start: a file that was read is not refused after it waited.
      return withPlace(person, async () => {
        const waiting = places.uploads.take(1, person);
        if (waiting === undefined) throw new BusyError();
        bodyOver(request);

        let text: string;
        try {
          text = await textOfFile(file, mimetype);
        } catch (extractErr) {
          if (isRefusedText(extractErr)) return sendExtractionFailed(reply, extractErr);
          const message = extractErr instanceof Error ? extractErr.message : String(extractErr);
          return reply.status(extractErr instanceof UnusableFileError ? 400 : 500).send({ error: message });
        } finally {
          waiting.free();
        }

        if (!text.trim()) {
          return reply.status(400).send({ error: 'Extracted text is empty.' });
        }

        try {
          const result = await scanWithSpend({ text, provider, keyId: request.keyId ?? 'unknown', placed: true }, () => scanInRequestMode(text, provider));
          getAnalyticsStore().record(request.keyId ?? 'unknown', result.overallRisk as RiskLevel);
          const delivered = issueScanId(result, request.keyId);
          commitClaims(request, delivered.scanId, result, provider ?? 'gemini');
          recordDeliveredScan(request, delivered.verifications);
          fireWebhookEvent('scan.complete', delivered, requestOwner(request));
          return reply.status(200).send(delivered);
        } catch (scanErr) {
          // No usage row, no result: the server answers 503 ledger_unavailable (store/claim-meter.ts).
          if (isClaimLedgerUnavailable(scanErr)) throw scanErr;
          if (isRefusedText(scanErr)) return sendExtractionFailed(reply, scanErr);
          const message = scanErr instanceof Error ? scanErr.message : String(scanErr);
          fireWebhookEvent('scan.failed', { error: message }, requestOwner(request));
          if (isExtractionError(scanErr)) return sendExtractionFailed(reply, scanErr);
          return reply.status(500).send({ error: message });
        }
      });
    },
  );
}
