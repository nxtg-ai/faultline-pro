/**
 * E2E Smoke Test — Full API Surface
 *
 * Validates: N-13 (Cloud Platform), N-15 (Revenue Infrastructure — API keys/usage),
 *            N-19 (Webhook System), N-39 (Production API Hardening),
 *            N-51 (Bulk Document Import), N-65 (PDF Report Generator)
 *
 * Exercises the complete enterprise API flow in sequence:
 * create key → scan → batch → upload → report → usage → audit →
 * webhook registration + dispatch → rate limit enforcement → teardown
 *
 * One shared server instance. State (keyId, webhookId) flows between tests.
 */
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { buildServer } from '../src/server.js';
import { resetKeyStore } from '../src/store/keys.js';
import { resetRateLimiter, setCustomLimit } from '../src/store/ratelimit.js';
import { resetAuditLogger, getAuditLogger } from '../src/store/audit.js';
import { resetUsageMeter } from '../src/store/usage.js';
import { resetAnalytics } from '../src/store/analytics.js';
import { resetWebhookStore } from '../src/store/webhooks.js';
import { resetCache, getScanCache } from '../src/store/cache.js';
import { resetTemplateStore } from '../src/store/templates.js';
import { resetProviderRegistry } from '../src/store/providers.js';
import { resetCircuitBreaker } from '../src/store/circuit-breaker.js';
import type { FastifyInstance } from 'fastify';

// These flows exercise customer (non-admin) keys, which the issuing routes
// refuse unless FAULTLINE_CUSTOMER_KEYS=on (customer keys closed until tenancy
// is fixed; the gate itself is tested in key-issuance-gate.test.ts).
beforeAll(() => { process.env.FAULTLINE_CUSTOMER_KEYS = 'on'; });
afterAll(() => { delete process.env.FAULTLINE_CUSTOMER_KEYS; });


// ─── Mocks ─────────────────────────────────────────────────────────────────
// MOCK JUSTIFIED: @nxtg/faultline/cli/scan.js calls external LLM providers.
// This file smoke-tests the full API surface (key CRUD, batch, upload, PDF,
// webhooks, rate-limiting) not the scan engine. Scan pipeline is covered
// unmocked in real-integration.test.ts (CRUCIBLE integration oracle).

vi.mock('@nxtg/faultline/cli/scan.js', () => ({
  scan: vi.fn().mockResolvedValue({
    input: 'AI generated the universe in 2023.',
    provider: 'mock',
    claims: [{ id: 'c1', text: 'AI generated the universe in 2023.', type: 'fact', importance: 4 }],
    verifications: {
      // The verdict a consensus scan gives, carrying the consensus engine's
      // retriever, so a scan with it is billable and counts toward usage (S8).
      c1: {
        claimId: 'c1', status: 'supported', explanation: 'Confirmed.', sources: [{ title: 'Source A', uri: 'https://example.com' }],
        provenance: { provider: 'consensus', model: 'openai:gpt-4o-mini+claude:claude-test', verifiedAt: '2026-10-01T00:00:00.000Z', retriever: 'openai-web-search', retrievedAt: '2026-10-01T00:00:00.000Z' },
      },
    },
    overallRisk: 'low',
    complianceReport: { riskTier: 'minimal', findings: [], claimMappings: [], euRiskSummary: { totalClaims: 1, highestTier: 'minimal', unacceptable: 0, high: 0, limited: 0, minimal: 1 } },
    ruleFindings: [],
  }),
}));

vi.mock('@nxtg/faultline/cli/extract.js', () => ({
  extractTextFromBuffer: vi.fn().mockResolvedValue('AI generated the universe in 2023.'),
}));

// ─── Multipart helper (reused from upload.test.ts pattern) ─────────────────

const BOUNDARY = 'E2EBoundary99';

function buildMultipart(
  boundary: string,
  file: { fieldname: string; filename: string; mimetype: string; data: Buffer },
): Buffer {
  const crlf = '\r\n';
  return Buffer.concat([
    Buffer.from(`--${boundary}${crlf}Content-Disposition: form-data; name="${file.fieldname}"; filename="${file.filename}"${crlf}Content-Type: ${file.mimetype}${crlf}${crlf}`),
    file.data,
    Buffer.from(`${crlf}--${boundary}--${crlf}`),
  ]);
}

function fakePdfPayload() {
  return buildMultipart(BOUNDARY, {
    fieldname: 'file',
    filename: 'smoke.pdf',
    mimetype: 'application/pdf',
    data: Buffer.from('%PDF-1.4 smoke test content'),
  });
}

// ─── Shared state ──────────────────────────────────────────────────────────

let server: FastifyInstance;
let scanKeyId: string;
let scanKeySecret: string;
let webhookId: string;

const ADMIN = 'admin-secret';
const JSON_HDR = { 'content-type': 'application/json' };

function adminHeaders() {
  return { 'x-api-key': ADMIN, ...JSON_HDR, 'x-faultline-user-ref': 'user_testref1' };
}

function scanHeaders() {
  return { 'x-api-key': scanKeySecret, ...JSON_HDR };
}

// ─── Setup / teardown ─────────────────────────────────────────────────────

beforeAll(async () => {
  process.env.FAULTLINE_API_KEY = ADMIN;
  resetKeyStore();
  resetRateLimiter();
  resetAuditLogger();
  resetUsageMeter();
  resetAnalytics();
  resetWebhookStore();
  resetCache();
  resetTemplateStore();
  resetProviderRegistry();
  resetCircuitBreaker();
  server = buildServer();
  await server.ready();
});

afterAll(async () => {
  vi.unstubAllGlobals();
  await server.close();
  delete process.env.FAULTLINE_API_KEY;
});

// ─── Flow ──────────────────────────────────────────────────────────────────

describe('E2E smoke — full API surface', () => {

  it('S1. GET /health → 200', async () => {
    const res = await server.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
  });

  it('S2. POST /keys → 201, captures scan-only key', async () => {
    const res = await server.inject({
      method: 'POST', url: '/keys',
      headers: adminHeaders(),
      body: JSON.stringify({ name: 'smoke-key', permissions: ['scan'] }),
    });
    expect(res.statusCode).toBe(201);
    const body = JSON.parse(res.body);
    expect(body.id).toBeDefined();
    expect(body.key).toMatch(/^[0-9a-f]{64}$/);
    scanKeyId = body.id;
    scanKeySecret = body.key;
  });

  it('S3. GET /keys → 200, list includes new key (Gate 2)', async () => {
    const res = await server.inject({ method: 'GET', url: '/keys', headers: adminHeaders() });
    expect(res.statusCode).toBe(200);
    const list = JSON.parse(res.body);
    expect(list.length).toBeGreaterThan(0);
    expect(list.some((k: { id: string }) => k.id === scanKeyId)).toBe(true);
  });

  it('S4. POST /scan with scan-only key → 200', async () => {
    const res = await server.inject({
      method: 'POST', url: '/scan',
      headers: scanHeaders(),
      body: JSON.stringify({ text: 'AI generated the universe in 2023.', provider: 'mock' }),
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.overallRisk).toBeDefined();
    expect(body.claims.length).toBeGreaterThan(0); // Gate 2
  });

  it('S5. POST /scan/batch with 2 texts → 200, total=2, succeeded=2', async () => {
    const res = await server.inject({
      method: 'POST', url: '/scan/batch',
      headers: scanHeaders(),
      body: JSON.stringify({ texts: ['Claim one.', 'Claim two.'], provider: 'mock' }),
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.total).toBe(2);
    expect(body.succeeded).toBe(2);
    expect(body.failed).toBe(0);
    expect(body.results.length).toBe(2); // Gate 2
    expect(typeof body.results[0].overallRisk).toBe('string');
  });

  it('S6. POST /scan/upload with mock PDF → 200', async () => {
    const res = await server.inject({
      method: 'POST', url: '/scan/upload',
      headers: {
        'x-api-key': scanKeySecret,
        'content-type': `multipart/form-data; boundary=${BOUNDARY}`,
      },
      payload: fakePdfPayload(),
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(typeof body.overallRisk).toBe('string');
  });

  it('S7. POST /scan/report → 200, content-type application/pdf', async () => {
    const res = await server.inject({
      method: 'POST', url: '/scan/report',
      headers: scanHeaders(),
      body: JSON.stringify({ text: 'AI generated the universe in 2023.', provider: 'mock' }),
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('application/pdf');
    expect(res.rawPayload.length).toBeGreaterThan(100); // Gate 2: actual PDF bytes
  });

  it('S8. GET /usage → 200, count > 0 after scans (Gate 2)', async () => {
    const res = await server.inject({
      method: 'GET', url: '/usage',
      headers: scanHeaders(),
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.keyId).toBe(scanKeyId);
    const today = new Date().toISOString().split('T')[0];
    expect(body.usage[today]).toBeGreaterThan(0);
  });

  it('S9. GET /dashboard → 200, scans.today > 0 (Gate 2)', async () => {
    const res = await server.inject({ method: 'GET', url: '/dashboard', headers: adminHeaders() });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.scans.today).toBeGreaterThan(0);
    expect(typeof body.riskDistribution).toBe('object');
  });

  it('S10. Audit log has entries from prior scans (Gate 2)', () => {
    const entries = getAuditLogger().getEntries();
    expect(entries.length).toBeGreaterThan(0);
    const scanEntry = entries.find(e => e.endpoint === '/scan');
    expect(scanEntry).toBeDefined();
    expect(scanEntry!.statusCode).toBe(200);
    expect(scanEntry!.latencyMs).toBeGreaterThanOrEqual(0);
  });

  it('S11. POST /webhooks → 201, captures webhookId', async () => {
    const res = await server.inject({
      method: 'POST', url: '/webhooks',
      headers: adminHeaders(),
      body: JSON.stringify({ url: 'https://ci.example.com/hook', events: ['scan.complete'], secret: 'smoke-secret' }),
    });
    expect(res.statusCode).toBe(201);
    const body = JSON.parse(res.body);
    expect(body.id).toBeDefined();
    webhookId = body.id;
  });

  it('S12. GET /webhooks → 200, list includes registered webhook (Gate 2)', async () => {
    const res = await server.inject({ method: 'GET', url: '/webhooks', headers: adminHeaders() });
    expect(res.statusCode).toBe(200);
    const list = JSON.parse(res.body);
    expect(list.length).toBeGreaterThan(0);
    expect(list.some((w: { id: string }) => w.id === webhookId)).toBe(true);
    expect(list[0].secret).toBeUndefined(); // secret stripped from list
  });

  it('S13. POST /scan fires webhook → fetch called with correct event', async () => {
    const mockFetch = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal('fetch', mockFetch);

    // A scan by another key is not the webhook owner's: nothing is sent.
    await server.inject({
      method: 'POST', url: '/scan',
      headers: scanHeaders(),
      body: JSON.stringify({ text: 'Webhook trigger scan, other key.', provider: 'mock' }),
    });
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(mockFetch).not.toHaveBeenCalled();

    // The owner's scan (the key and user that registered it) is delivered.
    await server.inject({
      method: 'POST', url: '/scan',
      headers: adminHeaders(),
      body: JSON.stringify({ text: 'Webhook trigger scan.', provider: 'mock' }),
    });

    // Give fire-and-forget dispatch time to complete.
    // dispatchWebhook calls _sleep(0) = setTimeout(0) before fetch; setImmediate
    // fires before setTimeout, so we must wait past the setTimeout queue.
    await vi.waitFor(() => expect(mockFetch).toHaveBeenCalled(), { timeout: 4_000 });
    await new Promise(resolve => setTimeout(resolve, 20)); // a second delivery would show here

    expect(mockFetch).toHaveBeenCalledOnce();
    const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://ci.example.com/hook');
    const payload = JSON.parse(init.body as string);
    expect(payload.event).toBe('scan.complete');
    expect(init.headers).toHaveProperty('X-Faultline-Signature');
    vi.unstubAllGlobals();
  });

  it('S14. DELETE /webhooks/:id → 204', async () => {
    const res = await server.inject({
      method: 'DELETE',
      url: `/webhooks/${webhookId}`,
      headers: { 'x-api-key': ADMIN },
    });
    expect(res.statusCode).toBe(204);
  });

  it('S15. Rate limit: 429 when quota exhausted', async () => {
    setCustomLimit(scanKeyId, 0);
    const res = await server.inject({
      method: 'POST', url: '/scan',
      headers: scanHeaders(),
      body: JSON.stringify({ text: 'Over limit.', provider: 'mock' }),
    });
    expect(res.statusCode).toBe(429);
    expect(res.headers['x-ratelimit-remaining']).toBe('0');
  });

  it('S16. DELETE /keys/:id → 204', async () => {
    const res = await server.inject({
      method: 'DELETE',
      url: `/keys/${scanKeyId}`,
      headers: { 'x-api-key': ADMIN },
    });
    expect(res.statusCode).toBe(204);
  });

  it('S17. Deleted key → 401 on subsequent scan', async () => {
    const res = await server.inject({
      method: 'POST', url: '/scan',
      headers: scanHeaders(),
      body: JSON.stringify({ text: 'Should fail.', provider: 'mock' }),
    });
    expect(res.statusCode).toBe(401);
  });

  it('S18. Admin key still works after deleting child key', async () => {
    const res = await server.inject({
      method: 'GET', url: '/keys',
      headers: adminHeaders(),
    });
    expect(res.statusCode).toBe(200);
  });

  // ── D-133: Extended E2E — Templates + Cache + Metrics + Providers ──────────

  let templateId: string;

  it('S19. POST /templates → 201, captures templateId', async () => {
    const res = await server.inject({
      method: 'POST', url: '/templates',
      headers: adminHeaders(),
      body: JSON.stringify({ name: 'e2e-compliance', provider: 'mock', failOn: 'high', description: 'E2E compliance template' }),
    });
    expect(res.statusCode).toBe(201);
    const body = JSON.parse(res.body);
    expect(body.id).toBeDefined();
    expect(body.name).toBe('e2e-compliance');
    templateId = body.id;
  });

  it('S20. GET /templates → 200, list includes created template (Gate 2)', async () => {
    const res = await server.inject({ method: 'GET', url: '/templates', headers: adminHeaders() });
    expect(res.statusCode).toBe(200);
    const list = JSON.parse(res.body);
    expect(list.length).toBeGreaterThan(0); // Gate 2
    expect(list.some((t: { id: string }) => t.id === templateId)).toBe(true);
  });

  it('S21. POST /scan/template/:id → 200, returns scan result (Gate 2)', async () => {
    // Re-create a fresh scan key for this step
    const keyRes = await server.inject({
      method: 'POST', url: '/keys',
      headers: adminHeaders(),
      body: JSON.stringify({ name: 'template-scan-key', permissions: ['scan'] }),
    });
    const { key } = JSON.parse(keyRes.body);
    // A template is used only by the key that created it (rule 2, M1).
    const own = await server.inject({
      method: 'POST', url: '/templates',
      headers: { 'x-api-key': key, ...JSON_HDR },
      body: JSON.stringify({ name: 'e2e-scan-key-template', provider: 'mock', failOn: 'high' }),
    });
    expect(own.statusCode).toBe(201);
    const ownTemplateId = JSON.parse(own.body).id;
    const foreign = await server.inject({
      method: 'POST', url: `/scan/template/${templateId}`,
      headers: { 'x-api-key': key, ...JSON_HDR },
      body: JSON.stringify({ text: 'AI generated the universe in 2023.' }),
    });
    expect(foreign.statusCode).toBe(404);

    const res = await server.inject({
      method: 'POST', url: `/scan/template/${ownTemplateId}`,
      headers: { 'x-api-key': key, ...JSON_HDR },
      body: JSON.stringify({ text: 'AI generated the universe in 2023.' }),
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.overallRisk).toBeDefined();
    expect(body.claims.length).toBeGreaterThan(0); // Gate 2
  });

  it('S22. GET /cache/stats → 200, has cache entries (Gate 2)', async () => {
    // Warm the cache with a direct scan
    await server.inject({
      method: 'POST', url: '/scan',
      headers: adminHeaders(),
      body: JSON.stringify({ text: 'Cache warming claim.', provider: 'mock' }),
    });
    // Hit again to generate a HIT
    const hit = await server.inject({
      method: 'POST', url: '/scan',
      headers: adminHeaders(),
      body: JSON.stringify({ text: 'Cache warming claim.', provider: 'mock' }),
    });
    expect(hit.headers['x-cache']).toBe('HIT');

    const res = await server.inject({ method: 'GET', url: '/cache/stats', headers: adminHeaders() });
    expect(res.statusCode).toBe(200);
    const stats = JSON.parse(res.body);
    expect(stats.hits).toBeGreaterThan(0); // Gate 2
    expect(stats.size).toBeGreaterThan(0); // Gate 2
  });

  it('S23. GET /metrics → 200, Prometheus text with scan metrics', async () => {
    const res = await server.inject({ method: 'GET', url: '/metrics', headers: adminHeaders() });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/plain');
    expect(res.body).toContain('faultline_scans_total');
    expect(res.body).toContain('faultline_active_keys');
  });

  it('S24. GET /providers/health → 200, lists built-in providers (Gate 2)', async () => {
    const res = await server.inject({ method: 'GET', url: '/providers/health', headers: adminHeaders() });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.providers.length).toBeGreaterThan(0); // Gate 2
    const names = body.providers.map((p: { name: string }) => p.name);
    expect(names).toContain('gemini');
    expect(names).toContain('mock');
  });

  it('S25. DELETE /templates/:id → 204', async () => {
    const res = await server.inject({
      method: 'DELETE',
      url: `/templates/${templateId}`,
      headers: { 'x-api-key': ADMIN },
    });
    expect(res.statusCode).toBe(204);
  });

  it('S26. POST /scan/template/:id after delete → 404', async () => {
    const res = await server.inject({
      method: 'POST', url: `/scan/template/${templateId}`,
      headers: adminHeaders(),
      body: JSON.stringify({ text: 'Should fail.' }),
    });
    expect(res.statusCode).toBe(404);
  });
});
