// Validates: N-196 (EU AI Act Compliance HTML Dashboard — GET /compliance/dashboard)
// Validates: N-197 (Per-article status breakdown and score sparkline)
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { buildServer } from '../src/server.js';
import { getComplianceHistoryStore, resetComplianceHistoryStore } from '../src/store/compliance-history.js';
import { resetScanStore } from '../src/store/scans.js';
import type { FastifyInstance } from 'fastify';

const AUTH = { 'x-api-key': 'test-secret' };

describe('GET /compliance/dashboard', () => {
  let server: FastifyInstance;

  beforeEach(async () => {
    process.env.FAULTLINE_API_KEY = 'test-secret';
    resetComplianceHistoryStore();
    resetScanStore();
    server = buildServer();
    await server.ready();
  });

  afterEach(async () => {
    await server.close();
    delete process.env.FAULTLINE_API_KEY;
  });

  it('CD1: returns 200 with text/html', async () => {
    const res = await server.inject({
      method: 'GET',
      url: '/compliance/dashboard',
      headers: AUTH,
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/html');
  });

  it('CD2: says what the page is and is not', async () => {
    const res = await server.inject({
      method: 'GET',
      url: '/compliance/dashboard',
      headers: AUTH,
    });
    expect(res.body).toContain('<h1>EU AI Act word check</h1>');
    expect(res.body).toContain('It does not assess an AI system.');
  });

  it('CD3: gives no countdown, no score, no pass', async () => {
    const res = await server.inject({
      method: 'GET',
      url: '/compliance/dashboard',
      headers: AUTH,
    });
    expect(res.body).not.toMatch(/enforcement|days|score|pass|compliant/i);
  });

  it('CD4: shows empty state when no history', async () => {
    const res = await server.inject({
      method: 'GET',
      url: '/compliance/dashboard',
      headers: AUTH,
    });
    expect(res.body).toContain('No text checked yet');
  });

  it('CD5: shows history entries after recording', async () => {
    getComplianceHistoryStore().record({
      projectName: 'test-project',
      scanId: 'scan-1',
      complianceScore: 85,
      pass: true,
      overallRisk: 'Low',
      nonCompliantCount: 0,
      totalArticles: 8,
      threshold: 70,
    });

    const res = await server.inject({
      method: 'GET',
      url: '/compliance/dashboard',
      headers: AUTH,
    });
    expect(res.body).toContain('test-project');
    expect(res.body).toContain('none met');
    expect(res.body).not.toMatch(/85|PASS/);
  });

  it('CD6: says that a stop rule was met', async () => {
    getComplianceHistoryStore().record({
      projectName: 'failing-project',
      scanId: 'scan-2',
      complianceScore: 30,
      pass: false,
      overallRisk: 'High',
      nonCompliantCount: 3,
      totalArticles: 8,
      threshold: 70,
    });

    const res = await server.inject({
      method: 'GET',
      url: '/compliance/dashboard',
      headers: AUTH,
    });
    expect(res.body).toContain('>met<');
    expect(res.body).toContain('High');
    expect(res.body).not.toContain('FAIL');
  });

  it('CD7: counts the texts, newest first', async () => {
    getComplianceHistoryStore().record({
      projectName: 'p1', scanId: 's1', complianceScore: 90, pass: true,
      overallRisk: 'Low', nonCompliantCount: 0, totalArticles: 8, threshold: 70,
    });
    getComplianceHistoryStore().record({
      projectName: 'p2', scanId: 's2', complianceScore: 20, pass: false,
      overallRisk: 'Critical', nonCompliantCount: 5, totalArticles: 8, threshold: 70,
    });

    const res = await server.inject({
      method: 'GET',
      url: '/compliance/dashboard',
      headers: AUTH,
    });
    expect(res.body).toMatch(/Texts checked<\/div>\s*<div class="card-value">2</);
    expect(res.body.indexOf('<td>p2</td>')).toBeLessThan(res.body.indexOf('<td>p1</td>'));
    expect(res.body).not.toContain('50%');
  });

  it('CD8: returns 401 without API key', async () => {
    const res = await server.inject({ method: 'GET', url: '/compliance/dashboard' });
    expect(res.statusCode).toBe(401);
  });

  it('CD9: auto-refreshes every 30 seconds', async () => {
    const res = await server.inject({
      method: 'GET',
      url: '/compliance/dashboard',
      headers: AUTH,
    });
    expect(res.body).toContain('content="30"');
  });

  it('CD10: XSS-safe project names', async () => {
    getComplianceHistoryStore().record({
      projectName: '<script>alert(1)</script>',
      scanId: 'scan-xss',
      complianceScore: 50,
      pass: false,
      overallRisk: 'Medium',
      nonCompliantCount: 2,
      totalArticles: 8,
      threshold: 70,
    });

    const res = await server.inject({
      method: 'GET',
      url: '/compliance/dashboard',
      headers: AUTH,
    });
    expect(res.body).not.toContain('<script>alert(1)</script>');
    expect(res.body).toContain('&lt;script&gt;');
  });

  it('CD11: shows the articles of the latest text', async () => {
    // First create a scan via the compliance gate
    const scanRes = await server.inject({
      method: 'POST', url: '/scan/compliance-gate',
      headers: { 'x-api-key': 'test-secret', 'content-type': 'application/json' },
      payload: JSON.stringify({ text: 'The Earth is round.', provider: 'mock', projectName: 'grid-test' }),
    });
    expect(scanRes.statusCode).toBeLessThan(500);

    const res = await server.inject({
      method: 'GET', url: '/compliance/dashboard',
      headers: { 'x-api-key': 'test-secret' },
    });
    expect(res.body).toContain('Articles (latest text)');
    expect(res.body).toMatch(/Article 12, Record-keeping<\/td>\s*<td[^>]*>not assessed</);
  });

  it('CD13: no article grid when no scan data', async () => {
    const res = await server.inject({
      method: 'GET', url: '/compliance/dashboard',
      headers: { 'x-api-key': 'test-secret' },
    });
    expect(res.body).not.toContain('Articles (latest text)');
  });
});
