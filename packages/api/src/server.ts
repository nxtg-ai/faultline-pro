import Fastify from 'fastify';
import type { FastifyRequest, FastifyReply } from 'fastify';
import mercurius from 'mercurius';
import type {} from 'mercurius';

declare module 'mercurius' {
  interface MercuriusContext {
    keyId: string;
    spendCapTier: ManagedScanCostEvent['tier'];
    mayChooseProvider: boolean;
  }
}
import type { ManagedScanCostEvent } from './store/costs.js';
import { resolveSpendCapTier } from './plugins/provider-spend-cap.js';
import { schema as gqlSchema } from './graphql/schema.js';
import { resolvers as gqlResolvers } from './graphql/resolvers.js';
import { parseLang } from '@nxtg/faultline/lib/i18n.js';
import type { Lang } from '@nxtg/faultline/lib/i18n.js';
import cors from '@fastify/cors';
import multipart from '@fastify/multipart';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import { healthRoutes } from './routes/health.js';
import { scanRoutes } from './routes/scan.js';
import { fullScanRoutes } from './routes/full-scan.js';
import { reportRoutes } from './routes/report.js';
import { uploadRoutes } from './routes/upload.js';
import { keysRoutes } from './routes/keys.js';
import { usageRoutes } from './routes/usage.js';
import { usageRecordsRoutes } from './routes/usage-records.js';
import { costSummaryRoutes } from './routes/cost-summary.js';
import { installGroundingCounter } from './store/grounding-allowance.js';
import { installJudgeModelCounter } from './store/judge-model-count.js';
import { installDoiCheck } from './lib/evidence.js';
import { dashboardRoutes } from './routes/dashboard.js';
import { webhookRoutes } from './routes/webhooks.js';
import { batchRoutes } from './routes/batch.js';
import { metricsRoutes } from './routes/metrics.js';
import { cacheRoutes } from './routes/cache.js';
import { jobRoutes } from './routes/jobs.js';
import { compareRoutes } from './routes/compare.js';
import { diffRoutes } from './routes/diff.js';
import { providerRoutes } from './routes/providers.js';
import { templateRoutes } from './routes/templates.js';
import { deepRoutes } from './routes/deep.js';
import { graphRoutes } from './routes/graph.js';
import { claimsRoutes } from './routes/claims.js';
import { euReportRoutes } from './routes/eu-report.js';
import { complianceRoutes } from './routes/compliance.js';
import { complianceCalendarRoutes } from './routes/compliance-calendar.js';
import { tenantsRoutes } from './routes/tenants.js';
import { costsRoutes } from './routes/costs.js';
import { scansRoutes } from './routes/scans.js';
import { bulkRoutes } from './routes/bulk.js';
import { exportRoutes } from './routes/export.js';
import { gdprExportRoutes } from './routes/gdpr-export.js';
import { changelogRoutes } from './routes/changelog.js';
import { pluginMarketplaceRoutes } from './routes/plugins.js';
import { telemetryRoutes } from './routes/telemetry.js';
import { rateLimitRoutes } from './routes/rate-limits.js';
import { enforceProviderEntitlement, tierMayChooseProvider } from './plugins/provider-entitlement.js';
import { notificationRoutes } from './routes/notifications.js';
import { queueRoutes } from './routes/queue.js';
import { rulesRoutes } from './routes/rules.js';
import { pdfReportRoutes } from './routes/pdf-report.js';
import { scheduleRoutes } from './routes/schedules.js';
import { orgRoutes } from './routes/orgs.js';
import { cacheWarmupRoutes } from './routes/cache-warmup.js';
import { analyticsRoutes } from './routes/analytics.js';
import { playgroundRoutes } from './routes/playground.js';
import { missionControlRoutes } from './routes/mission-control.js';
import { auditLogRoutes } from './routes/audit-log.js';
import { complianceGateRoutes } from './routes/compliance-gate.js';
import { streamRoutes } from './routes/stream.js';
import { npmMetricsRoutes } from './routes/npm-metrics.js';
import { riskRegisterRoutes } from './routes/risk-register.js';
import { approvalsRoutes } from './routes/approvals.js';
import { weakestRoutes } from './routes/weakest.js';
import { critiqueRoutes } from './routes/critique.js';
import { adminVerifyRoutes } from './routes/admin-verify.js';
import { mcpRoutes } from './routes/mcp.js';
import { discoveryRoutes } from './routes/discovery.js';
import { sendWeeklySummaries } from './store/notifications.js';
import { getKeyExpiryNotifier } from './store/key-expiry-notifier.js';
import { getKeyRotationNotifier } from './store/key-rotation-notifier.js';
import { getKeyStore } from './store/keys.js';
import { getScanQueue, resetScanQueue } from './store/scan-queue.js';
import { getScheduleRunner, resetScheduleRunner } from './store/schedules.js';
import { getJobScheduler, resetJobScheduler } from './store/jobs.js';
import { getNpmMetricsStore, resetNpmMetricsStore } from './store/npm-metrics.js';
import { getAuditLogger, hashInput } from './store/audit.js';
import { getUsageMeter } from './store/usage.js';
import { deliveredBillableVerdicts } from './lib/scan-quota.js';
import { stopFullScanJobPruning } from './store/full-scan-jobs.js';
import { FAULTLINE_API_VERSION } from './version.js';
import type { Readable } from 'node:stream';
import { afterSend, atEnd, endRequest, watchConnection, watchHandler } from './lib/request-end.js';
import { bodyRead, countedBody, dropRest } from './lib/request-body.js';
import { isExtractionError } from '@nxtg/faultline/providers/extraction-error.js';
import { sendExtractionFailed } from './lib/extraction-failure.js';
import { applyRouteAccess } from './lib/route-access.js';
import { releaseClaims } from './plugins/claim-meter.js';
import { isClaimLedgerUnavailable } from './store/claim-meter.js';
import { refuseMeasurementOutsideAllowlist, warnIfMeasurementKeyCollides } from './plugins/auth.js';

const MAX_FILE_SIZE = 10_485_760; // 10MB

/**
 * Build and configure a Fastify server instance.
 * Exported as a factory so tests can create isolated instances with inject().
 */
export function buildServer() {
  // N-230: count every Gemini grounded prompt this process sends (idempotent).
  installGroundingCounter();
  // GoPMO 1.18.11.7.127: count which Gemini model judged each claim (idempotent).
  installJudgeModelCounter();
  installDoiCheck();

  const fastify = Fastify({
    logger: false,
    // To receive a whole request: 10 MB on a slow line takes minutes.
    requestTimeout: 300_000,
  });

  // Every route declares its access, and the key check runs in onRequest,
  // before schema validation (lib/route-access.ts). Added before any plugin
  // registers so it sees every route, the plugins' own included.
  fastify.addHook('onRoute', applyRouteAccess);
  fastify.addHook('onRoute', (route) => watchHandler(route, bodyRead));

  // What a request holds is given back when it is over, also when the caller has left
  // (lib/request-end.ts): room for its body, and any claims it reserved and did not commit.
  fastify.addHook('onRequest', async (request, reply) => {
    watchConnection(request, reply);
    atEnd(request, () => releaseClaims(request));
  });

  // Below Enterprise a caller-named provider becomes Gemini before any route
  // reads it (plugins/provider-entitlement.ts; emma-soul ruling d41fa0c1).
  // A root preHandler runs after the onRequest key check and before every
  // route's own preHandlers, the plugins' routes included.
  fastify.addHook('preHandler', enforceProviderEntitlement);

  // The measurement key may call only MEASUREMENT_ROUTES. This runs first on
  // every route, public ones and unmatched URLs included.
  fastify.addHook('onRequest', refuseMeasurementOutsideAllowlist);
  warnIfMeasurementKeyCollides();

  fastify.register(cors, {
    origin: (origin, cb) => {
      // Allow no-origin requests (server-to-server, curl) only outside production
      if (!origin) return cb(null, process.env.NODE_ENV !== 'production');
      const allowed = /^https:\/\/([\w-]+\.)?nxtg\.ai$/.test(origin) || /^https?:\/\/localhost(:\d+)?$/.test(origin);
      cb(allowed ? null : new Error('CORS: origin not allowed'), allowed);
    },
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'x-api-key', 'Authorization', 'Accept-Language'],
    credentials: true,
  });

  fastify.register(multipart, { limits: { fileSize: MAX_FILE_SIZE }, throwFileSizeLimit: false });

  // Security headers — applied to all responses
  // The only onSend hook: a guard that answers and returns nothing counts on the answer being
  // out by the time it returns, and each further asynchronous hook here would delay it.
  fastify.addHook('onSend', async (request, reply, payload) => {
    afterSend(request);
    // Fastify ends the connection after a refused body, often before the sender has read why. The rest is read instead (dropRest).
    if (reply.statusCode === 503 && reply.getHeader('connection') === 'close') reply.removeHeader('connection');
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('X-Frame-Options', 'DENY');
    reply.header('Referrer-Policy', 'strict-origin-when-cross-origin');
    reply.header('X-XSS-Protection', '0');
    // CSP for API responses only — HTML dashboards need inline styles/scripts
    const ct = reply.getHeader('content-type') as string | undefined;
    if (!ct || (!ct.includes('text/html') && !ct.includes('image/svg'))) {
      reply.header('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
    }
    return payload;
  });

  fastify.register(swagger, {
    openapi: {
      info: {
        title: 'Faultline API',
        description: 'FM-agnostic AI claim verification platform',
        version: FAULTLINE_API_VERSION,
      },
      servers: [{ url: 'https://faultline-api.fly.dev' }, { url: 'http://localhost:3000' }],
      components: {
        securitySchemes: {
          apiKey: { type: 'apiKey', in: 'header', name: 'x-api-key' },
        },
      },
      tags: [
        { name: 'Scan', description: 'Submit text for claim extraction and verification' },
        { name: 'Claims', description: 'Browse, search, and explain verified claims' },
        { name: 'Compliance', description: 'EU AI Act, industry templates, regulatory calendar' },
        { name: 'Jobs', description: 'Scheduled scans and bulk document processing' },
        { name: 'Analytics', description: 'Usage metrics, costs, and dashboard' },
        { name: 'Keys', description: 'API key and tenant management' },
        { name: 'Webhooks', description: 'Event subscriptions and delivery' },
        { name: 'Cache', description: 'Scan result cache management' },
        { name: 'Monitoring', description: 'Health, metrics, and provider status' },
        { name: 'Providers', description: 'Provider registry and health monitoring' },
        { name: 'Templates', description: 'Reusable scan configuration templates' },
        { name: 'Reports', description: 'Compliance report generation' },
      ],
    },
  });
  fastify.register(swaggerUi, { routePrefix: '/docs', uiConfig: { docExpansion: 'list' } });
  fastify.register(healthRoutes);
  fastify.register(scanRoutes);
  fastify.register(fullScanRoutes);
  fastify.register(reportRoutes);
  fastify.register(uploadRoutes);
  fastify.register(keysRoutes);
  fastify.register(usageRoutes);
  fastify.register(usageRecordsRoutes);
  fastify.register(costSummaryRoutes);
  fastify.register(dashboardRoutes);
  fastify.register(webhookRoutes);
  fastify.register(batchRoutes);
  fastify.register(metricsRoutes);
  fastify.register(cacheRoutes);
  fastify.register(jobRoutes);
  fastify.register(compareRoutes);
  fastify.register(diffRoutes);
  fastify.register(providerRoutes);
  // Node 20 ESM: access binding before register to avoid live-binding TDZ
  if (typeof templateRoutes !== 'function') throw new Error('templateRoutes not loaded');
  fastify.register(templateRoutes);
  fastify.register(deepRoutes);
  fastify.register(graphRoutes);
  fastify.register(claimsRoutes);
  fastify.register(euReportRoutes);
  fastify.register(complianceRoutes);
  fastify.register(complianceCalendarRoutes);
  fastify.register(complianceGateRoutes);
  fastify.register(tenantsRoutes);
  fastify.register(costsRoutes);
  fastify.register(scansRoutes);
  fastify.register(bulkRoutes);
  fastify.register(exportRoutes);
  fastify.register(gdprExportRoutes);
  fastify.register(changelogRoutes);
  fastify.register(pluginMarketplaceRoutes);
  fastify.register(telemetryRoutes);
  fastify.register(rateLimitRoutes);
  fastify.register(notificationRoutes);
  fastify.register(queueRoutes);
  fastify.register(rulesRoutes);
  fastify.register(pdfReportRoutes);
  fastify.register(scheduleRoutes);
  fastify.register(orgRoutes);
  fastify.register(cacheWarmupRoutes);
  fastify.register(analyticsRoutes);
  fastify.register(playgroundRoutes);
  fastify.register(missionControlRoutes);
  fastify.register(auditLogRoutes);
  fastify.register(streamRoutes);
  fastify.register(npmMetricsRoutes);
  fastify.register(riskRegisterRoutes);
  fastify.register(approvalsRoutes);
  fastify.register(weakestRoutes);
  fastify.register(critiqueRoutes);
  fastify.register(adminVerifyRoutes);
  // Hosted MCP: the verify_claims tool, every scan through POST /scan above.
  fastify.register(mcpRoutes);
  fastify.register(discoveryRoutes);

  // GraphQL is OFF unless FAULTLINE_GRAPHQL=on (emma-soul al:95753eecd4a6025b,
  // CRITICAL). Its key check had fired only on an exact POST /graphql, so a
  // query string or a GET reached every resolver with no key, createKey
  // included. Production keeps it off until this scoped fix passes two reviews.
  if (process.env.FAULTLINE_GRAPHQL === 'on') {
    // Every request that reaches the GraphQL route needs a key, whatever its
    // method or query string. The route pattern is matched, not the raw URL.
    fastify.addHook('preHandler', async (request: FastifyRequest, reply: FastifyReply) => {
      const route = request.routeOptions?.url;
      const path = request.url.split('?')[0].replace(/\/+$/, '');
      if (route === '/graphql' || path.toLowerCase() === '/graphql') {
        const { requireApiKey } = await import('./plugins/auth.js');
        await requireApiKey(request, reply);
      }
    });

    fastify.register(mercurius, {
      schema: gqlSchema,
      resolvers: gqlResolvers,
      graphiql: false,
      context: (request: FastifyRequest) => {
        const keyId = request.keyId ?? 'anonymous';
        // The spend-gate tier, read here because the resolvers see no request.
        const spendCapTier = resolveSpendCapTier(request.keyId, request.headers['x-user-tier']);
        const mayChooseProvider = tierMayChooseProvider(keyId, request.headers['x-user-tier']);
        return { keyId, spendCapTier, mayChooseProvider };
      },
    });
  }

  fastify.addHook('onReady', async () => {
    getJobScheduler().start();
    getScanQueue().start();
    getScheduleRunner().start();
    // Poll npm download metrics every hour (best-effort, no-op if network unavailable)
    // Skip during tests to avoid fetch mock contamination
    if (process.env.NODE_ENV !== 'test') {
      getNpmMetricsStore().startPolling(3_600_000);
    }

    // Weekly summary notification — fires every Sunday 09:00 UTC
    setInterval(() => {
      // Clean expired grace-period keys every minute
      getKeyStore().cleanExpiredRotations();
      // Dispatch key.expiring_soon notifications (7d and 1d thresholds)
      getKeyExpiryNotifier().check();
      // Dispatch key.rotation_due notifications (90d and 180d thresholds)
      getKeyRotationNotifier().check();

      const now = new Date();
      if (now.getUTCDay() === 0 && now.getUTCHours() === 9 && now.getUTCMinutes() === 0) {
        void sendWeeklySummaries();
      }
    }, 60_000);
  });

  fastify.addHook('onClose', async () => {
    getKeyStore().flush();
    getJobScheduler().stop();
    resetJobScheduler();
    getScanQueue().stop();
    resetScanQueue();
    getScheduleRunner().stop();
    resetScheduleRunner();
    getNpmMetricsStore().stopPolling();
    resetNpmMetricsStore();
    stopFullScanJobPruning();
  });

  fastify.addHook('onRequest', async (request: FastifyRequest) => {
    (request as FastifyRequest & { _startMs: number })._startMs = Date.now();
    (request as FastifyRequest & { lang: Lang }).lang = parseLang(request.headers['accept-language'] as string | undefined);
  });

  // Room for the body as it arrives (lib/request-body.ts). Runs after the key check: the body
  // of a request without a key is not read.
  fastify.addHook('preParsing', async (request, _reply, payload) => countedBody(request, payload as Readable) as typeof payload);

  fastify.addHook('onResponse', async (request: FastifyRequest, reply: FastifyReply) => {
    endRequest(request);
    dropRest(request);
    const startMs = (request as FastifyRequest & { _startMs?: number })._startMs ?? Date.now();
    const latencyMs = Date.now() - startMs;
    const keyId = request.keyId ?? 'unknown';
    const endpoint = request.url;
    const method = request.method;
    const statusCode = reply.statusCode;

    // Matched on the route pattern, not the raw URL: '/scan?x=1' is still POST /scan
    // and must count toward quota and be audited with its input hash.
    const route = request.routeOptions?.url;
    const isScanPost =
      method === 'POST' && (route === '/scan' || route === '/scan/upload');

    let inputHash: string | undefined;
    if (isScanPost && typeof (request.body as Record<string, unknown>)?.text === 'string') {
      inputHash = hashInput((request.body as Record<string, unknown>).text as string);
    }

    getAuditLogger().log({ timestamp: new Date().toISOString(), keyId, endpoint, method, statusCode, latencyMs, inputHash });

    // Only a scan whose delivered result holds a billable verdict counts; the
    // handler records that count (lib/scan-quota.ts).
    if (isScanPost && statusCode === 200 && deliveredBillableVerdicts(request) > 0) {
      getUsageMeter().increment(keyId);
    }
  });

  fastify.setErrorHandler((error: { statusCode?: number; code?: string; message?: string }, _request, reply) => {
    // A verdict whose usage row could not be written is never served (store/claim-meter.ts, H9).
    if (isClaimLedgerUnavailable(error)) return reply.status(503).send({ error: 'ledger_unavailable' });
    if (isExtractionError(error)) return sendExtractionFailed(reply, error);
    const statusCode = error.statusCode ?? 500;
    const code = error.code ?? (statusCode === 404 ? 'NOT_FOUND' : statusCode === 400 ? 'VALIDATION_ERROR' : 'INTERNAL_ERROR');
    // For 5xx errors, suppress internal details to prevent information leakage
    const safeMessage = statusCode >= 500
      ? 'An unexpected error occurred.'
      : (error.message ?? 'An unexpected error occurred.');
    reply.status(statusCode).send({
      error: safeMessage,
      code,
    });
  });

  return fastify;
}
