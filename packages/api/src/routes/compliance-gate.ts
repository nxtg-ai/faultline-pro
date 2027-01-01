import type { FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import { assertValidScanResult } from '@nxtg/faultline/lib/verdict-guard.js';
import { requireApiKey, scanHistoryKeyScope } from '../plugins/auth.js';
import { enforceProviderSpendCap } from '../plugins/provider-spend-cap.js';
import { rateLimitScan } from '../plugins/ratelimit.js';
import { enforceMonthlyCap } from '../plugins/usage-cap.js';
import { meterScan } from '../lib/scan-quota.js';
import { esc } from '../lib/html.js';
import { scan } from '@nxtg/faultline/cli/scan.js';
import { scanInRequestMode } from '../lib/grounding.js';
import { commitClaims, engineVerifyCap, reserveClaims } from '../plugins/claim-meter.js';
import { scanWithSpend } from '../lib/scan-spend.js';
import { scanPersonOf } from '../lib/person.js';
import { getScanStore } from '../store/scans.js';
import { ownedScan } from '../lib/scan-access.js';
import { getComplianceHistoryStore } from '../store/compliance-history.js';
import { fireWebhookEvent } from '../store/webhooks.js';
import { requestOwner } from '../lib/cache-caller.js';
import { isGroundedScanResult } from '../store/cache.js';
import {
  buildEuComplianceReport,
  evaluateComplianceGate,
  diffComplianceReports,
  renderComplianceBadgeSvg,
  type EuAiActComplianceReport,
  type CiGateResult,
} from '@nxtg/faultline/cli/compliance-report.js';
import { REPORT_LIMITS, nothingFound, printedArticles, type PrintedArticle } from '@nxtg/faultline/cli/compliance-words.js';

// ── Request/Response Schemas ─────────────────────────────────────────────────

const POST_BODY_SCHEMA = {
  type: 'object',
  required: ['text'],
  properties: {
    text: { type: 'string', minLength: 1, maxLength: 50_000 },
    provider: { type: 'string', enum: ['gemini', 'openai', 'claude', 'perplexity', 'mock'] },
    projectName: { type: 'string', maxLength: 200 },
    threshold: { type: 'number', minimum: 0, maximum: 100 },
    strict: { type: 'boolean' },
  },
  additionalProperties: false,
} as const;

interface ComplianceGateBody {
  text: string;
  provider?: 'gemini' | 'openai' | 'claude' | 'perplexity' | 'mock';
  projectName?: string;
  threshold?: number;
  strict?: boolean;
}

interface ComplianceGateResponse {
  gate: CiGateResult;
  report: EuAiActComplianceReport;
  scanId: string;
}

// ── HTML Dashboard Builder ────────────────────────────────────────────────────

interface DashboardEntry {
  projectName: string;
  scanId: string;
  pass: boolean;
  overallRisk: string;
  timestamp: string;
}

/**
 * The page shows what each text shows and whether a stop rule of the gate was met.
 * No score, no pass rate: a text cannot give them (GoPMO 1.18.11.51).
 */
function buildComplianceDashboardHtml(
  history: DashboardEntry[],
  total: number,
  articles: PrintedArticle[],
): string {
  const riskColor = (r: string) => {
    const map: Record<string, string> = { low: '#22c55e', medium: '#eab308', high: '#f97316', critical: '#ef4444' };
    return map[r.toLowerCase()] ?? '#9ca3af';
  };
  const readingColor = { 'not assessed': '#9ca3af', 'evidence found': '#60a5fa', 'partial evidence': '#eab308', gap: '#ef4444' };
  const stop = (pass: boolean) => (pass ? 'none met' : 'met');
  const latest = history[0];

  const rows = history.map((e) => `<tr>
      <td>${esc(e.projectName)}</td>
      <td style="color:${e.pass ? '#9ca3af' : '#f97316'}">${stop(e.pass)}</td>
      <td style="color:${riskColor(e.overallRisk)}">${esc(e.overallRisk)}</td>
      <td style="color:#9ca3af">${new Date(e.timestamp).toISOString().replace('T', ' ').slice(0, 19)}</td>
    </tr>`).join('\n');

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="refresh" content="30">
  <title>EU AI Act word check, Faultline</title>
  <style>
    * { margin: 0; padding: 0; box-sizing: border-box; }
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: #0f172a; color: #e2e8f0; padding: 24px; }
    h1 { font-size: 24px; margin-bottom: 4px; }
    h2 { font-size: 18px; margin: 32px 0 12px; color: #f8fafc; }
    .note { color: #cbd5e1; margin-bottom: 24px; }
    .cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 16px; }
    .card { background: #1e293b; border-radius: 12px; padding: 20px; }
    .card-label { font-size: 13px; color: #94a3b8; margin-bottom: 8px; }
    .card-value { font-size: 24px; font-weight: 700; }
    .card-sub { font-size: 13px; color: #94a3b8; margin-top: 4px; }
    table { width: 100%; border-collapse: collapse; background: #1e293b; border-radius: 12px; overflow: hidden; }
    th { padding: 12px 8px; text-align: left; background: #334155; color: #cbd5e1; font-size: 13px; }
    td { padding: 8px; border-bottom: 1px solid #333; vertical-align: top; }
    .empty { text-align: center; padding: 40px; color: #94a3b8; }
  </style>
</head>
<body>
  <h1>EU AI Act word check</h1>
  <p class="note">${REPORT_LIMITS}</p>

  <div class="cards">
    <div class="card">
      <div class="card-label">Latest text</div>
      <div class="card-value">${latest ? esc(latest.projectName) : '—'}</div>
      <div class="card-sub">${latest ? `overall risk of the text: ${esc(latest.overallRisk)}` : 'No text checked yet'}</div>
    </div>
    <div class="card">
      <div class="card-label">Stop rules of the gate</div>
      <div class="card-value">${latest ? stop(latest.pass) : '—'}</div>
      <div class="card-sub">for the latest text</div>
    </div>
    <div class="card">
      <div class="card-label">Texts checked</div>
      <div class="card-value">${total}</div>
    </div>
  </div>

  ${articles.length > 0 ? `
  <h2>Articles (latest text)</h2>
  <table>
    <thead><tr><th>Article</th><th>What the text shows</th><th>Found in the text</th></tr></thead>
    <tbody>${articles.map((a) => `<tr>
      <td>${esc(a.name)}</td>
      <td style="color:${readingColor[a.reading]}">${a.reading}</td>
      <td>${a.hints.length > 0 ? esc(a.hints.join('; ')) : nothingFound(a.number)}</td>
    </tr>`).join('')}</tbody>
  </table>` : ''}

  <h2>Recent texts</h2>
  ${history.length > 0 ? `<table>
    <thead><tr><th>Project</th><th>Stop rules</th><th>Risk of the text</th><th>Checked</th></tr></thead>
    <tbody>${rows}</tbody>
  </table>` : '<div class="empty">No text checked yet. POST /scan/compliance-gate checks one.</div>'}
</body>
</html>`;
}

// ── CSV Helper ───────────────────────────────────────────────────────────────

/** Escape a value for CSV — wrap in quotes if it contains comma, quote, or newline */
function csvEscape(value: string): string {
  if (/[",\n\r]/.test(value)) {
    return '"' + value.replace(/"/g, '""') + '"';
  }
  return value;
}

// ── Route Registration ──────────────────────────────────────────────────────

export async function complianceGateRoutes(fastify: FastifyInstance): Promise<void> {
  // POST /scan/compliance-gate — scan text and evaluate EU AI Act compliance
  fastify.post<{ Body: ComplianceGateBody }>(
    '/scan/compliance-gate',
    {
      config: { access: 'owner' },
      preHandler: [requireApiKey, rateLimitScan, enforceMonthlyCap, enforceProviderSpendCap, reserveClaims(engineVerifyCap())],
      schema: {
        tags: ['Compliance'],
        summary: 'Scan a text and sort what was found by EU AI Act article',
        description:
          'It assesses no AI system. 200: no stop rule of the gate is met. 422: one is met. ' +
          'Read `reading` and `hints` of each article; `status` and `complianceScore` are old and will be removed in 0.14.0.',
        body: POST_BODY_SCHEMA,
      },
    },
    async (request, reply) => {
      const { text, provider, projectName, threshold, strict } = request.body;
      const keyId = request.keyId ?? 'unknown';

      const result = await scanWithSpend({ text, provider, keyId, person: scanPersonOf(request) }, () => scanInRequestMode(text, provider));
      // Billed before the scan is stored: a row that cannot be written throws, and the
      // server answers 503 ledger_unavailable with nothing stored or served (H9).
      // A verdict outside the allowlist is refused (502) before anything is billed, as the store would.
      assertValidScanResult(result);
      const scanId = randomUUID();
      commitClaims(request, scanId, result, provider ?? 'gemini');
      const stored = getScanStore().record(keyId, text, result as unknown as Record<string, unknown>, scanId);
      const report = buildEuComplianceReport(result, { projectName });
      const gate = evaluateComplianceGate(report, { threshold, strict });

      // Record to compliance history for trend tracking
      getComplianceHistoryStore().record({
        projectName: report.projectName,
        scanId: stored.id,
        complianceScore: report.complianceScore,
        pass: gate.pass,
        overallRisk: report.overallRisk,
        nonCompliantCount: gate.nonCompliantCount,
        totalArticles: gate.totalArticles,
        threshold: gate.threshold,
        keyId,
      });

      // Fire webhook alert on compliance gate failure
      if (!gate.pass) {
        const failedArticles = gate.articles
          .filter(a => a.status !== 'compliant' && a.status !== 'not-applicable')
          .map(a => a.article);
        // A gate run on Gemini-grounded verdicts sends only that it failed:
        // score, risk and articles are derived from the grounded results.
        fireWebhookEvent('compliance.gate_failed', isGroundedScanResult(result as unknown as Record<string, unknown>)
          ? { scanId: stored.id, projectName: report.projectName, status: 'failed', grounded: true }
          : {
              scanId: stored.id,
              projectName: report.projectName,
              complianceScore: report.complianceScore,
              overallRisk: report.overallRisk,
              nonCompliantCount: gate.nonCompliantCount,
              failedArticles,
            }, requestOwner(request));
      }

      const response: ComplianceGateResponse = { gate, report, scanId: stored.id };
      // Counted once, like /scan, when the scan it serves holds a billable verdict. A
      // failed gate (422) still served the scan, so it counts the same way.
      meterScan(keyId, result.verifications);
      return reply.status(gate.pass ? 200 : 422).send(response);
    },
  );

  // GET /scan/:id/compliance — evaluate compliance for an existing scan
  fastify.get<{ Params: { id: string }; Querystring: { projectName?: string; threshold?: string; strict?: string } }>(
    '/scan/:id/compliance',
    {
      config: { access: 'owner' },
      preHandler: [requireApiKey],
      schema: {
        tags: ['Compliance'],
        summary: 'EU AI Act word check of a stored scan',
        params: {
          type: 'object',
          properties: { id: { type: 'string' } },
          required: ['id'],
        },
        querystring: {
          type: 'object',
          properties: {
            projectName: { type: 'string', maxLength: 200 },
            threshold: { type: 'string' },
            strict: { type: 'string' },
          },
        },
      },
    },
    async (request, reply) => {
      const stored = ownedScan(request.params.id, request.keyId);
      if (!stored) {
        return reply.status(404).send({ error: 'Scan not found.' });
      }

      const result = stored.result as unknown as Parameters<typeof buildEuComplianceReport>[0];
      const report = buildEuComplianceReport(result, { projectName: request.query.projectName });
      const threshold = request.query.threshold ? parseInt(request.query.threshold, 10) : undefined;
      const strict = request.query.strict === 'true';
      const gate = evaluateComplianceGate(report, { threshold, strict });

      return reply.status(gate.pass ? 200 : 422).send({ gate, report, scanId: stored.id });
    },
  );

  // POST /scan/compliance-diff — compare compliance of two scan IDs
  fastify.post<{ Body: { beforeId: string; afterId: string; projectName?: string } }>(
    '/scan/compliance-diff',
    {
      config: { access: 'owner' },
      preHandler: [requireApiKey],
      schema: {
        tags: ['Compliance'],
        summary: 'Compare two scans by EU AI Act article',
        body: {
          type: 'object',
          required: ['beforeId', 'afterId'],
          properties: {
            beforeId: { type: 'string' },
            afterId: { type: 'string' },
            projectName: { type: 'string', maxLength: 200 },
          },
          additionalProperties: false,
        },
      },
    },
    async (request, reply) => {
      const { beforeId, afterId, projectName } = request.body;
      const beforeScan = ownedScan(beforeId, request.keyId);
      if (!beforeScan) return reply.status(404).send({ error: `Scan not found: ${beforeId}` });
      const afterScan = ownedScan(afterId, request.keyId);
      if (!afterScan) return reply.status(404).send({ error: `Scan not found: ${afterId}` });

      const beforeResult = beforeScan.result as unknown as Parameters<typeof buildEuComplianceReport>[0];
      const afterResult = afterScan.result as unknown as Parameters<typeof buildEuComplianceReport>[0];
      const beforeReport = buildEuComplianceReport(beforeResult, { projectName });
      const afterReport = buildEuComplianceReport(afterResult, { projectName });
      const diff = diffComplianceReports(beforeReport, afterReport);

      return reply.send(diff);
    },
  );

  // GET /scan/:id/compliance/badge — SVG compliance badge for embedding in READMEs
  fastify.get<{ Params: { id: string }; Querystring: { label?: string; projectName?: string } }>(
    '/scan/:id/compliance/badge',
    {
      config: { access: 'owner' },
      preHandler: [requireApiKey],
      schema: {
        tags: ['Compliance'],
        summary: 'A small image: "not assessed" or "see report"',
        params: {
          type: 'object',
          properties: { id: { type: 'string' } },
          required: ['id'],
        },
        querystring: {
          type: 'object',
          properties: {
            label: { type: 'string', maxLength: 50 },
            projectName: { type: 'string', maxLength: 200 },
          },
        },
      },
    },
    async (request, reply) => {
      const stored = ownedScan(request.params.id, request.keyId);
      if (!stored) {
        return reply.status(404).send({ error: 'Scan not found.' });
      }

      const result = stored.result as unknown as Parameters<typeof buildEuComplianceReport>[0];
      const report = buildEuComplianceReport(result, { projectName: request.query.projectName });
      const gate = evaluateComplianceGate(report);
      const svg = renderComplianceBadgeSvg(report.complianceScore, gate.pass, {
        label: request.query.label,
      });

      return reply
        .header('Content-Type', 'image/svg+xml')
        .header('Cache-Control', 'no-cache, no-store, must-revalidate')
        .send(svg);
    },
  );

  // GET /compliance/history — query compliance history with optional filters
  fastify.get<{ Querystring: { projectName?: string; limit?: string; since?: string } }>(
    '/compliance/history',
    {
      config: { access: 'owner' },
      preHandler: [requireApiKey],
      schema: {
        tags: ['Compliance'],
        summary: 'History of the EU AI Act word checks',
        querystring: {
          type: 'object',
          properties: {
            projectName: { type: 'string', maxLength: 200 },
            limit: { type: 'string' },
            since: { type: 'string' },
          },
        },
      },
    },
    async (request, reply) => {
      const limit = request.query.limit ? parseInt(request.query.limit, 10) : undefined;
      const entries = getComplianceHistoryStore().query({
        projectName: request.query.projectName,
        keyId: scanHistoryKeyScope(request),
        limit,
        since: request.query.since,
      });
      return reply.send({ entries, count: entries.length });
    },
  );

  // GET /compliance/trend — compliance score trend for a project
  fastify.get<{ Querystring: { projectName: string } }>(
    '/compliance/trend',
    {
      config: { access: 'owner' },
      preHandler: [requireApiKey],
      schema: {
        tags: ['Compliance'],
        summary: 'Direction of the old score for a project',
        querystring: {
          type: 'object',
          required: ['projectName'],
          properties: {
            projectName: { type: 'string', maxLength: 200 },
          },
        },
      },
    },
    async (request, reply) => {
      const trend = getComplianceHistoryStore().trend(request.query.projectName, scanHistoryKeyScope(request));
      return reply.send(trend);
    },
  );

  // GET /compliance/export — export compliance history as CSV or JSON for audit trail
  fastify.get<{ Querystring: { format?: string; projectName?: string; since?: string } }>(
    '/compliance/export',
    {
      config: { access: 'owner' },
      preHandler: [requireApiKey],
      schema: {
        tags: ['Compliance'],
        summary: 'Export the history of the word checks (CSV or JSON)',
        querystring: {
          type: 'object',
          properties: {
            format: { type: 'string', enum: ['csv', 'json'], default: 'json' },
            projectName: { type: 'string', maxLength: 200 },
            since: { type: 'string' },
          },
        },
      },
    },
    async (request, reply) => {
      const entries = getComplianceHistoryStore().query({
        projectName: request.query.projectName,
        keyId: scanHistoryKeyScope(request),
        since: request.query.since,
        limit: 5000,  // Export up to full store capacity
      });

      if (request.query.format === 'csv') {
        const header = 'id,projectName,scanId,complianceScore,pass,overallRisk,nonCompliantCount,totalArticles,threshold,recordedAt';
        const rows = entries.map(e =>
          [e.id, csvEscape(e.projectName), e.scanId, e.complianceScore, e.pass, e.overallRisk, e.nonCompliantCount, e.totalArticles, e.threshold, e.recordedAt].join(',')
        );
        const csv = [header, ...rows].join('\n');
        return reply
          .header('Content-Type', 'text/csv; charset=utf-8')
          .header('Content-Disposition', `attachment; filename=compliance-history-${new Date().toISOString().slice(0, 10)}.csv`)
          .send(csv);
      }

      // Default: JSON
      return reply
        .header('Content-Disposition', `attachment; filename=compliance-history-${new Date().toISOString().slice(0, 10)}.json`)
        .send({ entries, count: entries.length, exportedAt: new Date().toISOString() });
    },
  );

  // GET /compliance/dashboard — HTML compliance overview
  fastify.get(
    '/compliance/dashboard',
    {
      config: { access: 'owner' },
      preHandler: [requireApiKey],
      schema: {
        tags: ['Compliance'],
        summary: 'EU AI Act word check of recent texts (HTML)',
      },
    },
    async (request, reply) => {
      const store = getComplianceHistoryStore();
      const scope = scanHistoryKeyScope(request);
      const history = store.query({ limit: 20, keyId: scope });
      const latest = history.length > 0 ? history[history.length - 1] : null;
      const total = store.query({ keyId: scope }).length;

      // Newest first.
      const recent = [...history].reverse().map((e) => ({
        projectName: e.projectName,
        scanId: e.scanId,
        pass: e.pass,
        overallRisk: e.overallRisk,
        timestamp: e.recordedAt,
      }));

      // The articles of the latest text, while its scan is still kept.
      let articles: PrintedArticle[] = [];
      const scan = latest ? ownedScan(latest.scanId, request.keyId) : undefined;
      if (latest && scan) {
        const result = scan.result as unknown as Parameters<typeof buildEuComplianceReport>[0];
        articles = printedArticles(buildEuComplianceReport(result, { projectName: latest.projectName }).articleEvidence);
      }

      const html = buildComplianceDashboardHtml(recent, total, articles);
      return reply.header('Content-Type', 'text/html; charset=utf-8').send(html);
    },
  );
}
