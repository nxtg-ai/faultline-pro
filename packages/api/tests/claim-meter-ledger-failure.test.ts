// Validates: claim meter and usage-record contract (a verdict is never served without its usage row)
//
// H9: a usage-row write failure must not serve the billable verdict and drop its row.
// Every test runs the real engine and the real claim meter through Fastify inject; only
// the ledger append is swapped for one that fails, the way a full volume fails. The
// fixture provider answers as the engine's own 'gemini' instance (helpers/engine-stand-in.ts),
// so its sourced verdicts are billable.
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { Claim, VerificationResult } from '@nxtg/faultline/types.js';
import { ENGINE_PROVIDER, ONE_SOURCE, placeholderProviderKey } from './helpers/engine-stand-in.js';
import { buildServer } from '../src/server.js';
import { getKeyStore, resetKeyStore } from '../src/store/keys.js';
import { ClaimMeter, getClaimMeter, resetClaimMeter, setClaimMeterAppendForTests, setClaimMeterTruncateForTests, type UsageRecord } from '../src/store/claim-meter.js';
import { resetRateLimiter } from '../src/store/ratelimit.js';
import { getUsageMeter, resetUsageMeter } from '../src/store/usage.js';
import { getScanCache, resetCache } from '../src/store/cache.js';
import { cacheCaller } from '../src/lib/cache-caller.js';
import { resolveVerifyPolicy } from '../src/plugins/verify-cap.js';
import { resetProviderSpendLedger } from '../src/store/provider-spend.js';
import { resetCircuitBreaker } from '../src/store/circuit-breaker.js';
import { getScanQueue, resetScanQueue } from '../src/store/scan-queue.js';
import { getFullScanJobStore, resetFullScanJobStore } from '../src/store/full-scan-jobs.js';

vi.mock('../src/plugins/provider-entitlement.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/plugins/provider-entitlement.js')>()),
  enforceProviderEntitlement: async () => {},
  entitledProvider: (_request: unknown, named: string | undefined) => named,
}));

// Upload text passes straight through, as in claim-meter-route-table.test.ts.
vi.mock('@nxtg/faultline/cli/extract.js', () => ({
  extractTextFromBuffer: async (buffer: Buffer) => buffer.toString('utf8'),
}));

const control = { extractCalls: 0, verifyCalls: 0 };

vi.mock('@nxtg/faultline/providers/registry.js', async (importOriginal) => {
  const { engineStandInRegistry } = await import('./helpers/engine-stand-in.js');
  return engineStandInRegistry(await importOriginal(), () => ({
    name: 'Ledger fixture',
    modelId: 'fixture-v1',
    extractClaims: async (text: string): Promise<Claim[]> => {
      control.extractCalls += 1;
      return text.split(/[.!?]+/).map((s) => s.trim()).filter(Boolean)
        .map((s, i) => ({ id: `c${i + 1}`, text: s, type: 'fact' as const, importance: 5 }));
    },
    verifyClaim: async (claim: Claim): Promise<VerificationResult> => {
      control.verifyCalls += 1;
      return { claimId: claim.id, status: 'supported', explanation: 'ok', sources: ONE_SOURCE } as VerificationResult;
    },
    generateCritiqueAndPrompt: async () => ({ critique: '', improvedPrompt: '' }),
  }));
});

const SERVER_KEY = 'claim-ledger-failure-server-key-0123';
const ENV_KEYS = [
  'GEMINI_API_KEY', 'OPENAI_API_KEY', 'FAULTLINE_API_KEY', 'FAULTLINE_CLAIM_METER', 'FAULTLINE_CLAIM_METER_LEDGER', 'FAULTLINE_KEY_IDEMPOTENCY_LEDGER',
  'FAULTLINE_PROVIDER_SPEND_LEDGER', 'FAULTLINE_FULL_JOBS_LEDGER', 'FAULTLINE_GROUNDING_LEDGER',
];
let saved: Record<string, string | undefined>;
let dir: string;
let app: FastifyInstance;

beforeAll(() => { process.env.FAULTLINE_CUSTOMER_KEYS = 'on'; });
afterAll(() => { delete process.env.FAULTLINE_CUSTOMER_KEYS; });

// Nothing here is about another host's answer, and a slow network would fail the test.
beforeAll(() => { vi.stubGlobal('fetch', async () => { throw new TypeError('no network in this test'); }); });
afterAll(() => { vi.unstubAllGlobals(); });

beforeEach(async () => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  dir = mkdtempSync(join(tmpdir(), 'fl-claim-ledger-failure-'));
  process.env.FAULTLINE_API_KEY = SERVER_KEY;
  process.env.FAULTLINE_CLAIM_METER = '1';
  process.env.GEMINI_API_KEY = placeholderProviderKey();
  process.env.FAULTLINE_CLAIM_METER_LEDGER = join(dir, 'claim-meter.jsonl');
  process.env.FAULTLINE_KEY_IDEMPOTENCY_LEDGER = join(dir, 'key-idempotency.jsonl');
  process.env.FAULTLINE_PROVIDER_SPEND_LEDGER = join(dir, 'provider-spend.jsonl');
  process.env.FAULTLINE_FULL_JOBS_LEDGER = join(dir, 'full-scan-jobs.jsonl');
  process.env.FAULTLINE_GROUNDING_LEDGER = join(dir, 'grounding.jsonl');
  Object.assign(control, { extractCalls: 0, verifyCalls: 0 });
  resetClaimMeter();
  resetKeyStore();
  resetRateLimiter();
  resetUsageMeter();
  resetCache();
  resetProviderSpendLedger();
  resetCircuitBreaker();
  app = buildServer();
  await app.ready();
});

afterEach(async () => {
  setClaimMeterAppendForTests(null);
  setClaimMeterTruncateForTests(null);
  await app.close();
  resetScanQueue();
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  resetClaimMeter();
  resetKeyStore();
  rmSync(dir, { recursive: true, force: true });
});

const sentences = (n: number): string => Array.from({ length: n }, (_, i) => `Sentence ${i + 1} states a checkable fact.`).join(' ');

const customer = (claimCap = 100) => getKeyStore().create('customer', ['scan'], undefined, { claimCap, metered: true });

function post(url: string, key: string, payload: object) {
  return app.inject({ method: 'POST', url, headers: { 'x-api-key': key, 'content-type': 'application/json' }, payload });
}

const ledgerPath = () => process.env.FAULTLINE_CLAIM_METER_LEDGER as string;
const ledgerText = (): string => (existsSync(ledgerPath()) ? readFileSync(ledgerPath(), 'utf8') : '');
function ledgerRows(): UsageRecord[] {
  return ledgerText().split('\n').filter((l) => l.trim() !== '')
    .map((l) => JSON.parse(l) as Record<string, unknown>)
    .filter((l) => l.kind === 'usage' || l.kind === 'void') as unknown as UsageRecord[];
}

async function feed(): Promise<UsageRecord[]> {
  const res = await app.inject({ method: 'GET', url: '/admin/usage-records?limit=1000', headers: { 'x-api-key': SERVER_KEY } });
  expect(res.statusCode).toBe(200);
  return res.json().records as UsageRecord[];
}

const usage = (keyId: string) => ({ used: getClaimMeter().usageFor(keyId).used, reserved: getClaimMeter().reservedFor(keyId) });

/** Every append fails, as on a full volume. */
const diskFull = () => setClaimMeterAppendForTests(() => { throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' }); });

const BOUNDARY = 'LedgerFailureBoundary0001';
function uploadBody(text: string): Buffer {
  const crlf = '\r\n';
  return Buffer.concat([
    Buffer.from(`--${BOUNDARY}${crlf}Content-Disposition: form-data; name="provider"${crlf}${crlf}${ENGINE_PROVIDER}${crlf}`),
    Buffer.from(`--${BOUNDARY}${crlf}Content-Disposition: form-data; name="file"; filename="probe.pdf"${crlf}Content-Type: application/pdf${crlf}${crlf}`),
    Buffer.from(text), Buffer.from(crlf),
    Buffer.from(`--${BOUNDARY}--${crlf}`),
  ]);
}

async function until(check: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out waiting for ${label}`);
}

describe('H9: a verdict whose usage row cannot be written is not served', () => {
  it('POST /scan answers 503 ledger_unavailable, serves no verdict, holds nothing and counts nothing', async () => {
    const key = customer();
    diskFull();
    const res = await post('/scan', key.key, { text: sentences(2), provider: ENGINE_PROVIDER });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ error: 'ledger_unavailable' });
    expect(res.body).not.toContain('"verifications"');
    // No phantom debit: nothing counts against the cap without a durable row, and the hold is released.
    expect(usage(key.id)).toEqual({ used: 0, reserved: 0 });
    expect(ledgerRows()).toEqual([]);
    expect(getClaimMeter().getWriteFailures()).toBeGreaterThan(0);
    // The failed provider is not failed over to another one: one extraction, one verify per claim.
    expect(control.extractCalls).toBe(1);
    expect(control.verifyCalls).toBe(2);
  });

  it('admin GET /usage still counts the failed write in ledgerWriteFailures', async () => {
    const key = customer();
    diskFull();
    expect((await post('/scan', key.key, { text: sentences(1), provider: ENGINE_PROVIDER })).statusCode).toBe(503);
    const res = await app.inject({ method: 'GET', url: '/usage', headers: { 'x-api-key': SERVER_KEY } });
    expect(res.statusCode).toBe(200);
    expect(JSON.stringify(res.json())).toMatch(/"ledgerWriteFailures":[1-9]/);
    expect(getClaimMeter().totals().ledgerWriteFailures).toBe(1);
  });

  it('while the ledger stays unwritable, the next metered request is refused before any provider call', async () => {
    const key = customer();
    diskFull();
    expect((await post('/scan', key.key, { text: sentences(1), provider: ENGINE_PROVIDER })).statusCode).toBe(503);
    Object.assign(control, { extractCalls: 0, verifyCalls: 0 });
    const res = await post('/scan', key.key, { text: sentences(1), provider: ENGINE_PROVIDER });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ error: 'ledger_unavailable' });
    expect(control.extractCalls).toBe(0);
    expect(control.verifyCalls).toBe(0);
    expect(usage(key.id)).toEqual({ used: 0, reserved: 0 });
  });

  it('a recovered disk: the next scan is served and billed exactly once, with contiguous seq, in the file and the feed', async () => {
    const key = customer();
    diskFull();
    expect((await post('/scan', key.key, { text: sentences(2), provider: ENGINE_PROVIDER })).statusCode).toBe(503);
    expect((await post('/scan', key.key, { text: sentences(2), provider: ENGINE_PROVIDER })).statusCode).toBe(503);
    setClaimMeterAppendForTests(null);

    const ok = await post('/scan', key.key, { text: sentences(3), provider: ENGINE_PROVIDER });
    expect(ok.statusCode).toBe(200);
    const scanId = (ok.json().scanId as string).replace(/^scan-/, '');
    const rows = ledgerRows();
    expect(rows.map((r) => r.seq)).toEqual([1, 2, 3]);
    expect(rows.every((r) => r.scanId === scanId && r.kind === 'usage')).toBe(true);
    expect((await feed()).map((r) => r.identifier)).toEqual(rows.map((r) => r.identifier));
    expect(usage(key.id)).toEqual({ used: 3, reserved: 0 });

    // A restart reads the same three rows: nothing lost, nothing counted twice.
    const rebuilt = new ClaimMeter();
    expect(rebuilt.usageFor(key.id).used).toBe(3);
    expect(rebuilt.page(0, 100).records.map((r) => r.identifier)).toEqual(rows.map((r) => r.identifier));
  });

  it('a restart after the failure neither bills nor debits the refused scan', async () => {
    const key = customer(8);
    diskFull();
    expect((await post('/scan', key.key, { text: sentences(2), provider: ENGINE_PROVIDER })).statusCode).toBe(503);
    setClaimMeterAppendForTests(null);
    resetClaimMeter();
    expect(usage(key.id)).toEqual({ used: 0, reserved: 0 });
    // The whole cap is still there: an 8-claim reservation fits.
    expect((await post('/scan', key.key, { text: sentences(1), provider: ENGINE_PROVIDER })).statusCode).toBe(200);
    expect(ledgerRows().length).toBe(1);
  });

  it('a write that lands part of a scan\'s rows is cut back: no row of the refused scan stays in the file', async () => {
    const key = customer();
    expect((await post('/scan', key.key, { text: sentences(1), provider: ENGINE_PROVIDER })).statusCode).toBe(200);
    const before = ledgerText();
    // Half the bytes reach the file, then the volume fills.
    setClaimMeterAppendForTests((path, data) => {
      appendFileSync(path, data.slice(0, Math.floor(data.length / 2) + 1));
      throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
    });
    expect((await post('/scan', key.key, { text: sentences(3), provider: ENGINE_PROVIDER })).statusCode).toBe(503);
    expect(ledgerText()).toBe(before);
    expect(new ClaimMeter().usageFor(key.id).used).toBe(1);
  });

  it('the cache-hit path of POST /scan is refused too, and serves once the disk recovers', async () => {
    process.env.OPENAI_API_KEY = placeholderProviderKey();
    const key = customer();
    const text = sentences(2);
    // The cache refuses grounded Gemini results, so plant a billable cached result the way
    // claim-meter-routes.test.ts does: a verdict that keeps an engine retriever.
    const miss = await post('/scan', key.key, { text, provider: 'openai' });
    expect(miss.statusCode).toBe(200);
    const { scanId: _issued, ...stored } = miss.json() as { verifications: Record<string, Record<string, unknown>> } & Record<string, unknown>;
    expect(Object.keys(stored.verifications).length).toBe(2);
    const verifications = Object.fromEntries(Object.entries(stored.verifications).map(([id, v]) =>
      [id, { ...v, provenance: { provider: 'consensus', model: 'm', verifiedAt: '2026-10-01T00:00:00.000Z', retriever: 'openai-web-search' } }]));
    const caller = cacheCaller({ keyId: key.id, headers: {} } as never) as string;
    expect(getScanCache().set(caller, text, 'openai', { ...stored, verifications } as never, resolveVerifyPolicy(key.id, undefined).cap)).toBe(true);

    diskFull();
    const hit = await post('/scan', key.key, { text, provider: 'openai' });
    expect(hit.headers['x-cache']).toBe('HIT');
    expect(hit.statusCode).toBe(503);
    expect(ledgerRows()).toEqual([]);
    setClaimMeterAppendForTests(null);
    const again = await post('/scan', key.key, { text, provider: 'openai' });
    expect([again.statusCode, again.headers['x-cache']]).toEqual([200, 'HIT']);
    expect(ledgerRows().length).toBe(2);
    expect(usage(key.id)).toEqual({ used: 2, reserved: 0 });
  });
});

describe('H9 on every route that commits claims', () => {
  it('/scan/template/:id, /scan/batch, /scan/diff, /scan/deep and /scan/compliance-gate answer 503 and bill nothing', async () => {
    const key = customer(1_000);
    const tpl = await post('/templates', key.key, { name: 'tpl', provider: ENGINE_PROVIDER });
    expect(tpl.statusCode).toBe(201);
    const calls: Array<[string, object]> = [
      [`/scan/template/${tpl.json().id}`, { text: sentences(2), provider: ENGINE_PROVIDER }],
      ['/scan/batch', { texts: [sentences(1), sentences(2)], provider: ENGINE_PROVIDER }],
      ['/scan/diff', { before: sentences(1), after: sentences(2), provider: ENGINE_PROVIDER }],
      ['/scan/deep', { text: sentences(2), provider: ENGINE_PROVIDER }],
      ['/scan/compliance-gate', { text: sentences(2), provider: ENGINE_PROVIDER }],
    ];
    for (const [url, payload] of calls) {
      resetClaimMeter(); // a fresh process each time: admission open, so the failure is at commit
      diskFull();
      const res = await post(url, key.key, payload);
      expect({ url, status: res.statusCode, body: res.json() }).toEqual({ url, status: 503, body: { error: 'ledger_unavailable' } });
      expect(usage(key.id)).toEqual({ used: 0, reserved: 0 });
    }
    expect(ledgerRows()).toEqual([]);
  });

  it('/scan with pipelineConfig, /scan/upload, /scan/compliance/:template, /scan/report and /scan/eu-report answer 503, not 500', async () => {
    const key = customer(1_000);
    const calls: Array<[string, () => ReturnType<typeof post>]> = [
      ['/scan pipelineConfig', () => post('/scan', key.key, { text: sentences(2), provider: ENGINE_PROVIDER, pipelineConfig: { verificationProvider: ENGINE_PROVIDER } })],
      ['/scan/upload', () => app.inject({ method: 'POST', url: '/scan/upload', headers: { 'x-api-key': key.key, 'content-type': `multipart/form-data; boundary=${BOUNDARY}` }, payload: uploadBody(sentences(2)) })],
      ['/scan/compliance/healthcare', () => post('/scan/compliance/healthcare', key.key, { text: sentences(2), provider: ENGINE_PROVIDER })],
      ['/scan/report', () => post('/scan/report', key.key, { text: sentences(2), provider: ENGINE_PROVIDER })],
      ['/scan/eu-report', () => post('/scan/eu-report', key.key, { text: sentences(2), provider: ENGINE_PROVIDER })],
    ];
    for (const [name, send] of calls) {
      resetClaimMeter();
      diskFull();
      Object.assign(control, { extractCalls: 0, verifyCalls: 0 });
      const res = await send();
      expect({ name, status: res.statusCode, body: res.json() }).toEqual({ name, status: 503, body: { error: 'ledger_unavailable' } });
      expect(control.verifyCalls).toBeGreaterThan(0); // it ran, and the failure was at its commit
      expect(usage(key.id)).toEqual({ used: 0, reserved: 0 });
    }
    expect(ledgerRows()).toEqual([]);
  });

  // M2: /scan/template/:id counted a monthly scan (meterScan) before its usage rows were
  // written, so a 503 ledger_unavailable still used a slot. Every route that counts the
  // monthly scan itself counts it only after its rows are written.
  it('a scan refused with 503 ledger_unavailable uses no monthly scan slot, on every route that counts its own scan', async () => {
    const key = customer(1_000);
    const tpl = await post('/templates', key.key, { name: 'tpl', provider: ENGINE_PROVIDER });
    expect(tpl.statusCode).toBe(201);
    const calls: Array<[string, object]> = [
      [`/scan/template/${tpl.json().id}`, { text: sentences(2), provider: ENGINE_PROVIDER }],
      ['/scan/batch', { texts: [sentences(1), sentences(2)], provider: ENGINE_PROVIDER }],
      ['/scan/diff', { before: sentences(1), after: sentences(2), provider: ENGINE_PROVIDER }],
      ['/scan/deep', { text: sentences(2), provider: ENGINE_PROVIDER }],
      ['/scan/compliance-gate', { text: sentences(2), provider: ENGINE_PROVIDER }],
      ['/scan/compliance/healthcare', { text: sentences(2), provider: ENGINE_PROVIDER }],
      ['/scan/report', { text: sentences(2), provider: ENGINE_PROVIDER }],
      ['/scan/eu-report', { text: sentences(2), provider: ENGINE_PROVIDER }],
    ];
    for (const [url, payload] of calls) {
      resetClaimMeter();
      diskFull();
      Object.assign(control, { extractCalls: 0, verifyCalls: 0 });
      const res = await post(url, key.key, payload);
      expect({ url, status: res.statusCode }).toEqual({ url, status: 503 });
      expect(control.verifyCalls).toBeGreaterThan(0); // it ran, and the failure was at its commit
      expect({ url, monthly: getUsageMeter().getMonthlyCount(key.id) }).toEqual({ url, monthly: 0 });
    }
    const streams: Array<[string, () => ReturnType<typeof post>]> = [
      ['POST /scan/stream', () => post('/scan/stream', key.key, { text: sentences(2), provider: ENGINE_PROVIDER })],
      ['GET /scan/stream', () => app.inject({ method: 'GET', url: `/scan/stream?provider=${ENGINE_PROVIDER}&text=${encodeURIComponent(sentences(2))}`, headers: { 'x-api-key': key.key } })],
    ];
    for (const [name, send] of streams) {
      resetClaimMeter();
      diskFull();
      Object.assign(control, { extractCalls: 0, verifyCalls: 0 });
      const res = await send();
      expect({ name, status: res.statusCode }).toEqual({ name, status: 503 });
      expect(control.verifyCalls).toBeGreaterThan(0);
      expect({ name, monthly: getUsageMeter().getMonthlyCount(key.id) }).toEqual({ name, monthly: 0 });
    }
    // The control: with the disk back, the same template scan is counted once.
    setClaimMeterAppendForTests(null);
    resetClaimMeter();
    expect((await post(`/scan/template/${tpl.json().id}`, key.key, { text: sentences(2), provider: ENGINE_PROVIDER })).statusCode).toBe(200);
    expect(getUsageMeter().getMonthlyCount(key.id)).toBe(1);
  });

  it('the cache-hit path of /scan/deep is refused too', async () => {
    process.env.OPENAI_API_KEY = placeholderProviderKey();
    const key = customer();
    const text = sentences(2);
    const miss = await post('/scan', key.key, { text, provider: 'openai' });
    expect(miss.statusCode).toBe(200);
    const { scanId: _issued, ...stored } = miss.json() as { verifications: Record<string, Record<string, unknown>> } & Record<string, unknown>;
    const verifications = Object.fromEntries(Object.entries(stored.verifications).map(([id, v]) =>
      [id, { ...v, provenance: { provider: 'consensus', model: 'm', verifiedAt: '2026-10-01T00:00:00.000Z', retriever: 'openai-web-search' } }]));
    const caller = cacheCaller({ keyId: key.id, headers: {} } as never) as string;
    expect(getScanCache().set(caller, text, 'deep:openai', { ...stored, verifications } as never)).toBe(true);
    diskFull();
    Object.assign(control, { extractCalls: 0, verifyCalls: 0 });
    const hit = await post('/scan/deep', key.key, { text, provider: 'openai' });
    expect([hit.statusCode, hit.json()]).toEqual([503, { error: 'ledger_unavailable' }]);
    expect(control.verifyCalls).toBe(0); // served from the cache, and refused at its commit
    expect(ledgerRows()).toEqual([]);
    expect(usage(key.id)).toEqual({ used: 0, reserved: 0 });
  });

  it('a batch whose write fails after the first text\'s rows landed bills neither text (all or nothing)', async () => {
    const key = customer(1_000);
    // The write lands the first row, then the volume fills.
    setClaimMeterAppendForTests((path, data) => {
      const firstRowEnd = data.indexOf('"kind":"usage"');
      appendFileSync(path, data.slice(0, data.indexOf('\n', firstRowEnd) + 1));
      throw new Error('no space left on device');
    });
    const res = await post('/scan/batch', key.key, { texts: [sentences(1), sentences(2)], provider: ENGINE_PROVIDER });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ error: 'ledger_unavailable' });
    expect(ledgerText()).toBe('');
    expect(usage(key.id)).toEqual({ used: 0, reserved: 0 });
  });

  // H9 (b): the batch's append landed its rows and failed, and the cut-back failed too.
  // The refused rows stayed unmarked, the next commit reused their seq, and a restart
  // kept the refused rows and dropped the delivered ones.
  // Changed for the N1 residual: the append lands every byte but its commit marker's
  // newline. An append that lands in full is a commit now (served, see below), so the
  // refused case is a frame that landed all its rows but not a complete marker.
  it('a batch refused after its rows landed, with a failed cut-back, is never billed: later scans wait for the repair and survive a restart', async () => {
    const key = customer(1_000);
    setClaimMeterAppendForTests((path, data) => {
      appendFileSync(path, data.slice(0, -1));
      throw new Error('EIO after write');
    });
    setClaimMeterTruncateForTests(() => { throw new Error('EIO on truncate'); });
    const refused = await post('/scan/batch', key.key, { texts: [sentences(1), sentences(2)], provider: ENGINE_PROVIDER });
    expect([refused.statusCode, refused.json()]).toEqual([503, { error: 'ledger_unavailable' }]);
    expect(usage(key.id)).toEqual({ used: 0, reserved: 0 });

    // While the ledger cannot be repaired, new metered work is refused before any provider call.
    setClaimMeterAppendForTests(() => { throw new Error('EIO'); });
    Object.assign(control, { extractCalls: 0, verifyCalls: 0 });
    const fenced = await post('/scan', key.key, { text: sentences(1), provider: ENGINE_PROVIDER });
    expect([fenced.statusCode, fenced.json()]).toEqual([503, { error: 'ledger_unavailable' }]);
    expect(control.extractCalls).toBe(0);

    // The disk recovers: the repair marks the refused batch, and the next scan bills from the next seq.
    setClaimMeterAppendForTests(null);
    const ok = await post('/scan', key.key, { text: sentences(2), provider: ENGINE_PROVIDER });
    expect(ok.statusCode).toBe(200);
    const scanId = (ok.json().scanId as string).replace(/^scan-/, '');
    expect((await feed()).map((r) => [r.seq, r.scanId])).toEqual([[1, scanId], [2, scanId]]);

    // A restart reads exactly the delivered rows.
    const rebuilt = new ClaimMeter();
    expect(rebuilt.page(0, 100).records.map((r) => [r.seq, r.scanId])).toEqual([[1, scanId], [2, scanId]]);
    expect(rebuilt.usageFor(key.id).used).toBe(2);
  });

  // Residual of N1 (fault model: one failed append, then a restart). The append landed its
  // whole frame, commit marker and newline included, and then reported an error; the
  // cut-back failed. The request was answered 503, and a restart read the complete frame
  // and counted the refused request. A frame that is on disk in full is a commit.
  it('an append that lands its whole frame and then reports an error is a commit: served, and counted once after a restart', async () => {
    const key = customer(1_000);
    setClaimMeterAppendForTests((path, data) => {
      appendFileSync(path, data);
      setClaimMeterAppendForTests(null); // the one failed write
      throw new Error('EIO reported after the write landed');
    });
    setClaimMeterTruncateForTests(() => { throw new Error('EIO on truncate'); });
    const res = await post('/scan', key.key, { text: sentences(2), provider: ENGINE_PROVIDER });
    expect(res.statusCode).toBe(200);
    expect(Object.keys(res.json().verifications)).toHaveLength(2);
    const scanId = (res.json().scanId as string).replace(/^scan-/, '');
    expect(usage(key.id)).toEqual({ used: 2, reserved: 0 });
    expect(ledgerText()).not.toContain('"kind":"abort"');

    // A restart: a fresh meter reading the same file counts the served scan once.
    resetClaimMeter();
    expect(usage(key.id)).toEqual({ used: 2, reserved: 0 });
    expect((await feed()).map((r) => [r.seq, r.scanId])).toEqual([[1, scanId], [2, scanId]]);
    const next = await post('/scan', key.key, { text: sentences(1), provider: ENGINE_PROVIDER });
    expect(next.statusCode).toBe(200);
    expect(ledgerRows().map((r) => r.seq)).toEqual([1, 2, 3]);
    expect(new ClaimMeter().usageFor(key.id).used).toBe(3);
  });

  it('an append that lands only part of its frame, with a failed cut-back, is marked aborted at once: refused, and never counted after a restart', async () => {
    const key = customer(1_000);
    expect((await post('/scan', key.key, { text: sentences(1), provider: ENGINE_PROVIDER })).statusCode).toBe(200);
    // Everything but the commit marker's newline lands: the marker is not complete.
    setClaimMeterAppendForTests((path, data) => {
      appendFileSync(path, data.slice(0, -1));
      setClaimMeterAppendForTests(null); // the one failed write
      throw new Error('EIO part-way');
    });
    setClaimMeterTruncateForTests(() => { throw new Error('EIO on truncate'); });
    const refused = await post('/scan', key.key, { text: sentences(2), provider: ENGINE_PROVIDER });
    expect([refused.statusCode, refused.json()]).toEqual([503, { error: 'ledger_unavailable' }]);
    expect(usage(key.id)).toEqual({ used: 1, reserved: 0 });
    // Marked aborted before any later request or restart.
    expect(ledgerText()).toMatch(/"rows":2\}#\n\{"kind":"abort","frame":"[^"]+"\}\n$/);

    // A restart (the truncate still fails) counts only the first scan.
    resetClaimMeter();
    expect(usage(key.id)).toEqual({ used: 1, reserved: 0 });
    const ok = await post('/scan', key.key, { text: sentences(1), provider: ENGINE_PROVIDER });
    expect(ok.statusCode).toBe(200);
    expect((await feed()).map((r) => r.seq)).toEqual([1, 2]);
    expect(new ClaimMeter().usageFor(key.id).used).toBe(2);
  });

  it('GET and POST /scan/stream send no claim_verified event for a verdict they could not bill, and end with ledger_unavailable', async () => {
    const key = customer();
    for (const send of [
      () => post('/scan/stream', key.key, { text: sentences(2), provider: ENGINE_PROVIDER }),
      () => app.inject({ method: 'GET', url: `/scan/stream?provider=${ENGINE_PROVIDER}&text=${encodeURIComponent(sentences(2))}`, headers: { 'x-api-key': key.key } }),
    ]) {
      resetClaimMeter(); // admission open, so the failure is at the first verdict's commit
      diskFull();
      const res = await send();
      // Nothing was sent before the failure, so a plain 503 (M1, stream-ledger-headers.test.ts).
      expect([res.statusCode, res.json()]).toEqual([503, { error: 'ledger_unavailable' }]);
      expect(res.body).not.toContain('"type":"claim_verified"');
      expect(res.body).not.toContain('"type":"complete"');
      expect(res.body).toContain('"error":"ledger_unavailable"');
      expect(usage(key.id)).toEqual({ used: 0, reserved: 0 });
    }
    expect(ledgerRows()).toEqual([]);
  });

  // H9 (a): a full scan committed its claims only when the job ended, so its verdicts reached
  // the owner through progress, stop and the result even when that commit failed.
  it('a full scan writes each claim\'s row before any poll, stop or result shows it; an unwritable row stops the job', async () => {
    const key = customer(1_000);
    const est = await post('/scan/full/estimate', key.key, { text: sentences(3), provider: ENGINE_PROVIDER });
    expect(est.statusCode).toBe(200);
    // The first frame (claim 1's row) lands; every later append fails.
    let frames = 0;
    setClaimMeterAppendForTests((path, data) => {
      frames += 1;
      if (frames > 1) throw new Error('no space left on device');
      appendFileSync(path, data);
    });
    const start = await app.inject({
      method: 'POST', url: '/scan/full', payload: { estimateId: est.json().estimateId },
      headers: { 'x-api-key': key.key, 'content-type': 'application/json', 'idempotency-key': 'idem-h9a-full-scan-0001' },
    });
    expect(start.statusCode).toBe(202);
    const jobId = start.json().jobId as string;
    const bodies: string[] = [];
    let view: Record<string, unknown> = {};
    for (let i = 0; i < 400; i++) {
      const poll = await app.inject({ method: 'GET', url: `/scan/full/${jobId}`, headers: { 'x-api-key': key.key } });
      bodies.push(poll.body);
      view = poll.json();
      if (view.status !== 'queued' && view.status !== 'running') break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const stop = await app.inject({ method: 'POST', url: `/scan/full/${jobId}/stop`, headers: { 'x-api-key': key.key } });
    bodies.push(stop.body);
    expect(view.status).toBe('stopped');
    expect(view.result).toBeUndefined();
    const progress = view.progress as Array<{ claimId: string; status: string; reason?: string; verdict?: unknown }>;
    expect(progress.map((p) => [p.claimId, p.status, p.reason ?? null])).toEqual([
      ['c1', 'served', null], ['c2', 'unserved', 'ledger_unavailable'], ['c3', 'unserved', 'ledger_unavailable'],
    ]);
    // Only claim 1's verdict was ever shown, on every poll and on stop.
    for (const body of bodies) {
      const shown = (JSON.parse(body).progress as Array<{ claimId: string; verdict?: unknown }>).filter((p) => p.verdict !== undefined).map((p) => p.claimId);
      expect(shown.every((id) => id === 'c1')).toBe(true);
    }
    expect(ledgerRows().map((r) => r.claimId)).toEqual(['c1']);
    expect(usage(key.id)).toEqual({ used: 1, reserved: 0 });
    // M1: claim 1's verdict is still served, but the job has no result.
    expect(view.resultAvailable).toBe(false);
    expect(stop.statusCode).toBe(200);
    expect(stop.json().resultAvailable).toBe(false);
  });

  // M1: a full scan whose FIRST claim append fails recorded no verdict, so it has nothing
  // to serve. Its poll and stop answered 200, status stopped, resultAvailable true.
  it('a full scan whose first claim row cannot be written answers poll and stop with 503 ledger_unavailable, resultAvailable false', async () => {
    const key = customer(1_000);
    const est = await post('/scan/full/estimate', key.key, { text: sentences(3), provider: ENGINE_PROVIDER });
    expect(est.statusCode).toBe(200);
    // Admission writes no usage row, so the job starts; its first claim's row is the first write.
    diskFull();
    const start = await app.inject({
      method: 'POST', url: '/scan/full', payload: { estimateId: est.json().estimateId },
      headers: { 'x-api-key': key.key, 'content-type': 'application/json', 'idempotency-key': 'idem-m1-first-append-01' },
    });
    expect(start.statusCode).toBe(202);
    const jobId = start.json().jobId as string;
    await until(() => {
      const found = getFullScanJobStore().lookup(jobId, key.id);
      return found.kind === 'job' && found.job.status === 'stopped';
    }, 'the job to stop');
    const poll = await app.inject({ method: 'GET', url: `/scan/full/${jobId}`, headers: { 'x-api-key': key.key } });
    const stop = await app.inject({ method: 'POST', url: `/scan/full/${jobId}/stop`, headers: { 'x-api-key': key.key } });
    for (const res of [poll, stop]) {
      expect(res.statusCode).toBe(503);
      const body = res.json();
      expect(body.error).toBe('ledger_unavailable');
      expect(body.job).toMatchObject({ jobId, status: 'stopped', resultAvailable: false, checked: 0 });
      expect(body.job.result).toBeUndefined();
      expect((body.job.progress as Array<{ status: string; reason?: string; verdict?: unknown }>).map((p) => [p.status, p.reason, p.verdict]))
        .toEqual([['unserved', 'ledger_unavailable', undefined], ['unserved', 'ledger_unavailable', undefined], ['unserved', 'ledger_unavailable', undefined]]);
    }
    expect(ledgerRows()).toEqual([]);
    expect(usage(key.id)).toEqual({ used: 0, reserved: 0 });
    // After a restart the job's terminal row answers the same way.
    setClaimMeterAppendForTests(null);
    resetFullScanJobStore();
    resetClaimMeter();
    const after = await app.inject({ method: 'GET', url: `/scan/full/${jobId}`, headers: { 'x-api-key': key.key } });
    expect(after.statusCode).toBe(503);
    expect(after.json()).toMatchObject({ error: 'ledger_unavailable', job: { jobId, status: 'stopped', resultAvailable: false, checked: 0 } });
  });

  it('a queued scan whose rows cannot be written fails and stores no result', async () => {
    const key = customer();
    const enq = await post('/queue/scans', key.key, { text: sentences(2), provider: ENGINE_PROVIDER });
    expect(enq.statusCode).toBeLessThan(300);
    diskFull();
    getScanQueue().tick();
    await until(() => getScanQueue().list(key.id).every((i) => i.status === 'failed' || i.status === 'completed'), 'the queue item');
    const [item] = getScanQueue().list(key.id);
    expect(item).toMatchObject({ status: 'failed', error: 'ledger_unavailable' });
    expect(item.result).toBeUndefined();
    expect(usage(key.id)).toEqual({ used: 0, reserved: 0 });
  });
});
