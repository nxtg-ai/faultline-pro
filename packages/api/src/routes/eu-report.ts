import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { requireApiKey } from '../plugins/auth.js';
import { enforceMonthlyCap } from '../plugins/usage-cap.js';
import { meterScan } from '../lib/scan-quota.js';
import { enforceProviderSpendCap } from '../plugins/provider-spend-cap.js';
import { scanInRequestMode } from '../lib/grounding.js';
import { scanWithSpend } from '../lib/scan-spend.js';
import { scanPersonOf } from '../lib/person.js';
import { isExtractionError } from '@nxtg/faultline/providers/extraction-error.js';
import { sendExtractionFailed } from '../lib/extraction-failure.js';
import type { ScanResult } from '@nxtg/faultline/cli/scan.js';
import { buildEuComplianceReport, renderComplianceReportPdf } from '@nxtg/faultline/cli/compliance-report.js';
import { commitClaims, engineVerifyCap, reserveClaims } from '../plugins/claim-meter.js';
import { isClaimLedgerUnavailable } from '../store/claim-meter.js';

/**
 * The PDF is the one of `faultline compliance-report --format pdf`, with the claims behind it
 * (GoPMO 1.18.11.51). It says what was found in the text and assesses no AI system.
 */
function buildEuPdf(result: ScanResult, projectName: string | undefined): Promise<Buffer> {
  const claims = result.claims.map((c) => ({ text: c.text, verdict: result.verifications[c.id]?.status ?? 'not checked' }));
  return renderComplianceReportPdf(buildEuComplianceReport(result, { projectName }), claims);
}

// ── Route ────────────────────────────────────────────────────────────────────

const BODY_SCHEMA = {
  type: 'object',
  required: ['text'],
  properties: {
    text: { type: 'string', minLength: 1, maxLength: 50000 },
    provider: {
      type: 'string',
      enum: ['gemini', 'openai', 'claude', 'perplexity', 'mock'],
    },
    projectName: { type: 'string', maxLength: 200 },
  },
  additionalProperties: false,
} as const;

interface EuReportBody {
  text: string;
  provider?: 'gemini' | 'openai' | 'claude' | 'perplexity' | 'mock';
  projectName?: string;
}

export async function euReportRoutes(fastify: FastifyInstance): Promise<void> {
  fastify.post<{ Body: EuReportBody }>(
    '/scan/eu-report',
    {
      config: { access: 'key' },
      preHandler: [requireApiKey, enforceMonthlyCap, enforceProviderSpendCap, reserveClaims(engineVerifyCap())],
      schema: { tags: ['Compliance'], summary: 'EU AI Act word check of one text, as PDF', body: BODY_SCHEMA },
    },
    async (request, reply) => {
      const { text, provider, projectName } = request.body;
      const scanDate = new Date().toISOString().split('T')[0];
      try {
        const result = await scanWithSpend({ text, provider, keyId: request.keyId ?? 'unknown', person: scanPersonOf(request) }, () => scanInRequestMode(text, provider));
        const pdf = await buildEuPdf(result, projectName);
        commitClaims(request, randomUUID(), result, provider ?? 'gemini');
        // Counted once, like /scan, when the report it serves holds a billable verdict.
        meterScan(request.keyId ?? 'unknown', result.verifications);
        return reply
          .status(200)
          .header('Content-Type', 'application/pdf')
          .header('Content-Disposition', `attachment; filename="eu-ai-act-report-${scanDate}.pdf"`)
          .send(pdf);
      } catch (err) {
        if (isExtractionError(err)) return sendExtractionFailed(reply, err);
        // No usage row, no result: the server answers 503 ledger_unavailable (store/claim-meter.ts).
        if (isClaimLedgerUnavailable(err)) throw err;
        const message = err instanceof Error ? err.message : String(err);
        return reply.status(500).send({ error: message });
      }
    },
  );
}
