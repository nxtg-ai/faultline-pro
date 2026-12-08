// Validates: coverage re-checks are never billed but bounded (ruling Dx3 979a827f on Option A)
//
// A coverage re-check (a sentence no claim holds in full, checked again as written)
// is never billed. It is bounded twice:
//   a. per scan: it counts at admission (the full-scan quote, the claim-cap
//      reservation, the monthly scan check) as if billable, and is released unbilled;
//   b. per key across scans: a metered key's free re-checks in a UTC month never
//      exceed its monthly claim cap; past it a re-check is not verified and is shown
//      with the reason `recheck_limit_reached`. The count is in the claim-meter
//      ledger, so a restart keeps it.
//   c. an extraction with no fact claim, on a text that has a sentence to check,
//      is a failed extraction (502 extraction_failed, reason no_fact_claims).
//
// Every test runs the real engine through Fastify inject with a fixture provider
// answering as the engine's own 'gemini' instance (helpers/engine-stand-in.ts).
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import * as fc from 'fast-check';
import type { Claim, VerificationResult } from '@nxtg/faultline/types.js';
import { ENGINE_PROVIDER, ONE_SOURCE, placeholderProviderKey } from './helpers/engine-stand-in.js';
import { buildServer } from '../src/server.js';
import { getKeyStore, resetKeyStore } from '../src/store/keys.js';
import { getClaimMeter, resetClaimMeter, setClaimMeterAppendForTests } from '../src/store/claim-meter.js';
import { currentMonth } from '../src/store/provider-spend.js';
import { resetRateLimiter } from '../src/store/ratelimit.js';
import { resetUsageMeter } from '../src/store/usage.js';
import { resetCache } from '../src/store/cache.js';
import { resetProviderSpendLedger } from '../src/store/provider-spend.js';
import { getCircuitBreaker, resetCircuitBreaker } from '../src/store/circuit-breaker.js';
import { getFullScanJobStore, resetFullScanJobStore } from '../src/store/full-scan-jobs.js';
import { resetFullScanEstimateLimiter } from '../src/routes/full-scan.js';
import { getScanQueue, resetScanQueue } from '../src/store/scan-queue.js';

vi.mock('../src/plugins/provider-entitlement.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/plugins/provider-entitlement.js')>()),
  enforceProviderEntitlement: async () => {},
  entitledProvider: (_request: unknown, named: string | undefined) => named,
}));

type Mode = 'every' | 'firstOnly' | 'opinionsOnly' | 'rewriteHours';

const control = {
  mode: 'every' as Mode,
  extractCalls: 0,
  verifyCalls: 0,
  /** Verify calls for a claim the engine added (a coverage re-check; its id starts with "s"). */
  recheckCalls: 0,
};

vi.mock('@nxtg/faultline/providers/registry.js', async (importOriginal) => {
  const { engineStandInRegistry } = await import('./helpers/engine-stand-in.js');
  return engineStandInRegistry(await importOriginal(), () => ({
    name: 'Recheck fixture',
    modelId: 'fixture-v1',
    extractClaims: async (text: string): Promise<Claim[]> => {
      control.extractCalls += 1;
      const parts = text.split(/[.!?]+/).map((s) => s.trim()).filter(Boolean);
      const claim = (s: string, i: number, type: Claim['type'] = 'fact'): Claim => ({ id: `c${i + 1}`, text: s, type, importance: 5 });
      if (control.mode === 'firstOnly') return parts.slice(0, 1).map((s, i) => claim(s, i));
      if (control.mode === 'opinionsOnly') return parts.map((s, i) => claim(s, i, 'opinion'));
      if (control.mode === 'rewriteHours') return parts.map((s, i) => claim(s.replace(/hours/g, 'days'), i));
      return parts.map((s, i) => claim(s, i));
    },
    verifyClaim: async (claim: Claim): Promise<VerificationResult> => {
      control.verifyCalls += 1;
      if (claim.id.startsWith('s')) control.recheckCalls += 1;
      return { claimId: claim.id, status: 'supported', explanation: 'ok', sources: ONE_SOURCE } as VerificationResult;
    },
    generateCritiqueAndPrompt: async () => ({ critique: '', improvedPrompt: '' }),
  }));
});

const SERVER_KEY = 'recheck-bound-server-key-0123456789';
const ENV_KEYS = [
  'GEMINI_API_KEY', 'OPENAI_API_KEY', 'FAULTLINE_API_KEY', 'FAULTLINE_CLAIM_METER', 'FAULTLINE_CLAIM_METER_LEDGER', 'FAULTLINE_KEY_IDEMPOTENCY_LEDGER',
  'FAULTLINE_PROVIDER_SPEND_LEDGER', 'FAULTLINE_FULL_JOBS_LEDGER', 'FAULTLINE_GROUNDING_LEDGER',
];
let saved: Record<string, string | undefined>;
let dir: string;
let app: FastifyInstance;

beforeAll(() => { process.env.FAULTLINE_CUSTOMER_KEYS = 'on'; });
afterAll(() => { delete process.env.FAULTLINE_CUSTOMER_KEYS; });

function resetStores(): void {
  resetClaimMeter();
  resetRateLimiter();
  resetUsageMeter();
  resetCache();
  resetProviderSpendLedger();
  resetCircuitBreaker();
  resetFullScanJobStore();
  resetFullScanEstimateLimiter();
}

beforeEach(async () => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  dir = mkdtempSync(join(tmpdir(), 'fl-recheck-bound-'));
  process.env.FAULTLINE_API_KEY = SERVER_KEY;
  process.env.FAULTLINE_CLAIM_METER = '1';
  process.env.GEMINI_API_KEY = placeholderProviderKey();
  process.env.FAULTLINE_CLAIM_METER_LEDGER = join(dir, 'claim-meter.jsonl');
  process.env.FAULTLINE_KEY_IDEMPOTENCY_LEDGER = join(dir, 'key-idempotency.jsonl');
  process.env.FAULTLINE_PROVIDER_SPEND_LEDGER = join(dir, 'provider-spend.jsonl');
  process.env.FAULTLINE_FULL_JOBS_LEDGER = join(dir, 'full-scan-jobs.jsonl');
  process.env.FAULTLINE_GROUNDING_LEDGER = join(dir, 'grounding.jsonl');
  Object.assign(control, { mode: 'every', extractCalls: 0, verifyCalls: 0, recheckCalls: 0 });
  resetKeyStore();
  resetStores();
  app = buildServer();
  await app.ready();
});

afterEach(async () => {
  await app.close();
  resetFullScanJobStore();
  resetScanQueue();
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  resetClaimMeter();
  resetKeyStore();
  rmSync(dir, { recursive: true, force: true });
});

let textSeq = 0;
/** `n` sentences, unique per call so no scan is a cache hit. */
const sentences = (n: number): string => {
  textSeq += 1;
  return Array.from({ length: n }, (_, i) => `Report ${textSeq} sentence ${i + 1} states a checkable fact.`).join(' ');
};
/** `n` sentences whose extraction (mode rewriteHours) changes "hours" to "days": each is re-checked. */
const hoursSentences = (n: number): string => {
  textSeq += 1;
  return Array.from({ length: n }, (_, i) => `Report ${textSeq} refund ${i + 1} is paid within ${i + 2} hours.`).join(' ');
};

const customer = (claimCap: number) => getKeyStore().create('customer', ['scan'], undefined, { claimCap, metered: true });
const unmetered = () => getKeyStore().create('plain', ['scan'], undefined, { claimCap: 0 });

function post(url: string, key: string, payload: object, headers: Record<string, string> = {}) {
  return app.inject({ method: 'POST', url, headers: { 'x-api-key': key, 'content-type': 'application/json', ...headers }, payload });
}

const usage = (keyId: string) => ({ used: getClaimMeter().usageFor(keyId).used, reserved: getClaimMeter().reservedFor(keyId) });

async function until(check: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 600; i++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out waiting for ${label}`);
}

type Json = Record<string, any>;

/** The engine-added claims of a /scan result, with their verdict's status and reason. */
function rechecks(body: Json): Array<{ id: string; status: string; reason: unknown }> {
  return (body.claims as Json[]).filter((c) => c.coverageRecheck === true)
    .map((c) => ({ id: c.id, status: body.verifications[c.id]?.status, reason: body.verifications[c.id]?.recheckNotChecked }));
}

async function finishedJob(owner: { id: string; key: string }, jobId: string): Promise<Json> {
  const keyId = owner.id;
  await until(() => {
    const found = getFullScanJobStore().lookup(jobId, keyId);
    return found.kind === 'job' && ['done', 'stopped', 'failed'].includes((found as { job: { status: string } }).job.status);
  }, 'the job to finish');
  await until(() => getClaimMeter().reservedFor(keyId) === 0, 'the job to release');
  const res = await app.inject({ method: 'GET', url: `/scan/full/${jobId}`, headers: { 'x-api-key': owner.key } });
  return res.json();
}

// ── a. per scan: a re-check counts at admission as if billable ──────────────

describe('a. a full scan counts its re-checks at admission and releases them unbilled', () => {
  it('the quote counts every fact claim, re-checks included', async () => {
    control.mode = 'rewriteHours';
    const key = customer(100);
    const res = await post('/scan/full/estimate', key.key, { text: hoursSentences(9), provider: ENGINE_PROVIDER });
    expect(res.statusCode).toBe(200);
    // 9 extracted claims (each changed "hours" to "days") + 9 re-checks.
    expect(res.json()).toMatchObject({ factClaims: 18, units: 3 });
  });

  it('a key whose cap covers the extracted claims but not the re-checks is refused, 402, before any verify', async () => {
    control.mode = 'rewriteHours';
    const key = customer(12);
    const est = (await post('/scan/full/estimate', key.key, { text: hoursSentences(9), provider: ENGINE_PROVIDER })).json();
    const start = await post('/scan/full', key.key, { estimateId: est.estimateId }, { 'idempotency-key': 'idem-recheck-cap-01' });
    expect(start.statusCode).toBe(402);
    expect(start.json()).toMatchObject({ error: 'claim_cap_reached', cap: 12, used: 0, remaining: 12 });
    expect(control.verifyCalls).toBe(0);
    expect(usage(key.id)).toEqual({ used: 0, reserved: 0 });
  });

  it('the job holds re-checks while it runs, bills only the extracted claims and refunds the re-check units', async () => {
    control.mode = 'rewriteHours';
    const key = customer(100);
    const est = (await post('/scan/full/estimate', key.key, { text: hoursSentences(9), provider: ENGINE_PROVIDER })).json();
    const start = await post('/scan/full', key.key, { estimateId: est.estimateId }, { 'idempotency-key': 'idem-recheck-settle-01' });
    expect(start.statusCode).toBe(202);
    const job = await finishedJob(key, start.json().jobId);
    expect(job.units).toEqual({ charged: 3, served: 2, refund: 1 });
    expect(control.recheckCalls).toBe(9);
    expect(usage(key.id)).toEqual({ used: 9, reserved: 0 });
  });
});

describe('a. a quick scan already holds its whole verify cap, re-checks included', () => {
  it('POST /scan reserves 8 while it runs and commits only the extracted claim', async () => {
    control.mode = 'firstOnly';
    const key = customer(8);
    const res = await post('/scan', key.key, { text: sentences(6), provider: ENGINE_PROVIDER });
    expect(res.statusCode).toBe(200);
    expect(control.recheckCalls).toBe(5);
    expect(res.json().billing).toMatchObject({ billedClaims: 1, unbilledClaims: 5 });
    expect(usage(key.id)).toEqual({ used: 1, reserved: 0 });
  });
});

// ── b. per key across scans ─────────────────────────────────────────────────

describe('b. a metered key gets at most its claim cap of free re-checks a month', () => {
  it('POST /scan: six small scans ask for 30 re-checks; 20 (the cap) are verified, the rest shown not checked', async () => {
    control.mode = 'firstOnly';
    const key = customer(20);
    const bodies: Json[] = [];
    for (let i = 0; i < 6; i++) {
      const res = await post('/scan', key.key, { text: sentences(6), provider: ENGINE_PROVIDER });
      expect(res.statusCode).toBe(200);
      bodies.push(res.json());
    }
    expect(control.recheckCalls).toBe(20);
    // Scans 1-4 verify their 5 re-checks; scans 5 and 6 verify none.
    expect(bodies.map((b) => rechecks(b).filter((r) => r.status === 'supported').length)).toEqual([5, 5, 5, 5, 0, 0]);
    for (const body of bodies.slice(4)) {
      expect(rechecks(body).map((r) => [r.status, r.reason])).toEqual(Array(5).fill(['skipped', 'recheck_limit_reached']));
      expect(body.billing.unbilled.map((u: Json) => u.reason)).toEqual(Array(5).fill('recheck_limit_reached'));
      expect(body.billing.billedClaims).toBe(1);
      expect(body.degraded).toBe(false);
      expect(body.overallRisk).toBe(bodies[0].overallRisk);
    }
    expect(usage(key.id)).toEqual({ used: 6, reserved: 0 });
  });

  it('the count survives a restart (it is read back from the claim-meter ledger)', async () => {
    control.mode = 'firstOnly';
    const key = customer(10);
    for (let i = 0; i < 2; i++) expect((await post('/scan', key.key, { text: sentences(6), provider: ENGINE_PROVIDER })).statusCode).toBe(200);
    expect(control.recheckCalls).toBe(10);
    resetClaimMeter();
    const res = await post('/scan', key.key, { text: sentences(6), provider: ENGINE_PROVIDER });
    expect(res.statusCode).toBe(200);
    expect(control.recheckCalls).toBe(10);
    expect(rechecks(res.json()).map((r) => r.reason)).toEqual(Array(5).fill('recheck_limit_reached'));
  });

  it('POST /scan/stream is bounded by the same count', async () => {
    control.mode = 'firstOnly';
    const key = customer(20);
    for (let i = 0; i < 2; i++) await post('/scan', key.key, { text: sentences(6), provider: ENGINE_PROVIDER });
    expect(control.recheckCalls).toBe(10);
    const res = await post('/scan/stream', key.key, { text: sentences(6), provider: ENGINE_PROVIDER });
    expect(res.statusCode).toBe(200);
    const res2 = await post('/scan/stream', key.key, { text: sentences(6), provider: ENGINE_PROVIDER });
    expect(res2.statusCode).toBe(200);
    // 10 + 5 + 5 = 20, the cap: the next stream verifies no re-check.
    const res3 = await post('/scan/stream', key.key, { text: sentences(6), provider: ENGINE_PROVIDER });
    expect(res3.statusCode).toBe(200);
    expect(control.recheckCalls).toBe(20);
    expect(res3.body).toContain('recheck_limit_reached');
  });

  it('a full scan is bounded by the same count; a refused re-check is unserved with the reason', async () => {
    const key = customer(12);
    control.mode = 'firstOnly';
    for (let i = 0; i < 2; i++) await post('/scan', key.key, { text: sentences(6), provider: ENGINE_PROVIDER });
    expect(control.recheckCalls).toBe(10);
    control.mode = 'rewriteHours';
    const est = (await post('/scan/full/estimate', key.key, { text: hoursSentences(3), provider: ENGINE_PROVIDER })).json();
    expect(est.factClaims).toBe(6);
    const start = await post('/scan/full', key.key, { estimateId: est.estimateId }, { 'idempotency-key': 'idem-recheck-full-01' });
    expect(start.statusCode).toBe(202);
    const job = await finishedJob(key, start.json().jobId);
    expect(control.recheckCalls).toBe(12);
    expect(job.unserved.filter((u: Json) => u.reason === 'recheck_limit_reached')).toHaveLength(1);
  });

  it('a queued (background) scan is bounded by the same count', async () => {
    control.mode = 'firstOnly';
    const key = customer(12);
    for (let i = 0; i < 2; i++) await post('/scan', key.key, { text: sentences(6), provider: ENGINE_PROVIDER });
    expect(control.recheckCalls).toBe(10);
    expect((await post('/queue/scans', key.key, { text: sentences(6), provider: ENGINE_PROVIDER })).statusCode).toBeLessThan(300);
    getScanQueue().tick();
    await until(() => getScanQueue().list(key.id).every((i) => i.status === 'failed' || i.status === 'completed'), 'the queued scan');
    expect(control.recheckCalls).toBe(12);
  });

  it('an unmetered key has no such bound: its re-checks are verified as before (it is billed nothing either way)', async () => {
    control.mode = 'firstOnly';
    const key = unmetered();
    for (let i = 0; i < 6; i++) expect((await post('/scan', key.key, { text: sentences(6), provider: ENGINE_PROVIDER })).statusCode).toBe(200);
    expect(control.recheckCalls).toBe(30);
  });
});

describe('b. the re-check count lives in the claim-meter ledger and is never a usage row', () => {
  const lines = (): Json[] => readFileSync(process.env.FAULTLINE_CLAIM_METER_LEDGER as string, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

  it('each re-check is one recheck line; the usage-record pages, totals and seq hold only the billed claim', async () => {
    control.mode = 'firstOnly';
    const key = customer(20);
    expect((await post('/scan', key.key, { text: sentences(6), provider: ENGINE_PROVIDER })).statusCode).toBe(200);
    const rechecksOnDisk = lines().filter((l) => l.kind === 'recheck');
    expect(rechecksOnDisk).toHaveLength(5);
    expect(rechecksOnDisk.every((l) => l.keyId === key.id && l.period === currentMonth() && l.seq === undefined)).toBe(true);
    const page = getClaimMeter().page(0, 100);
    expect(page.records.map((r) => [r.seq, r.kind, r.claimId])).toEqual([[1, 'usage', 'c1']]);
    expect(getClaimMeter().rechecksUsedFor(key.id)).toBe(5);
    resetClaimMeter();
    expect(getClaimMeter().rechecksUsedFor(key.id)).toBe(5);
    expect(getClaimMeter().page(0, 100).records).toHaveLength(1);
    expect(getClaimMeter().usageFor(key.id).used).toBe(1);
  });

  it('a re-check whose line cannot be written is not run and not counted', () => {
    setClaimMeterAppendForTests(() => { throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' }); });
    try {
      expect(getClaimMeter().takeRecheck('key-x', 10)).toBe('recheck_not_recorded');
      expect(getClaimMeter().rechecksUsedFor('key-x')).toBe(0);
    } finally {
      setClaimMeterAppendForTests(null);
    }
  });

  it('a partial re-check line left at the tail is cut back at boot and never counted', () => {
    expect(getClaimMeter().takeRecheck('key-y', 10)).toBe(true);
    appendFileSync(process.env.FAULTLINE_CLAIM_METER_LEDGER as string, `{"kind":"recheck","ts":"2026-12-08T00:00:00.000Z","period":"${currentMonth()}","keyId":"key-y"`);
    resetClaimMeter();
    expect(getClaimMeter().rechecksUsedFor('key-y')).toBe(1);
    expect(getClaimMeter().takeRecheck('key-y', 10)).toBe(true);
    resetClaimMeter();
    expect(getClaimMeter().rechecksUsedFor('key-y')).toBe(2);
    expect(lines().filter((l) => l.kind === 'recheck')).toHaveLength(2);
  });

  it('the bound is per UTC month: a new month starts at 0', () => {
    const may = new Date('2026-05-31T23:59:00Z');
    const june = new Date('2026-06-01T00:00:00Z');
    expect(getClaimMeter().takeRecheck('key-z', 1, may)).toBe(true);
    expect(getClaimMeter().takeRecheck('key-z', 1, may)).toBe('recheck_limit_reached');
    expect(getClaimMeter().takeRecheck('key-z', 1, june)).toBe(true);
  });
});

// ── c. no fact claim is a failed extraction ─────────────────────────────────

describe('c. an extraction with no fact claim is a failed extraction, not a scan of free re-checks', () => {
  it('POST /scan answers 422 extraction_failed no_fact_claims and verifies nothing', async () => {
    control.mode = 'opinionsOnly';
    const key = customer(100);
    const res = await post('/scan', key.key, { text: sentences(4), provider: ENGINE_PROVIDER });
    expect(res.statusCode).toBe(422);
    expect(res.json()).toEqual({ error: 'extraction_failed', reason: 'no_fact_claims' });
    expect(control.verifyCalls).toBe(0);
    expect(usage(key.id)).toEqual({ used: 0, reserved: 0 });
  });

  it('POST /scan/full/estimate answers 422 extraction_failed no_fact_claims', async () => {
    control.mode = 'opinionsOnly';
    const key = customer(100);
    const res = await post('/scan/full/estimate', key.key, { text: sentences(4), provider: ENGINE_PROVIDER });
    expect(res.statusCode).toBe(422);
    expect(res.json()).toEqual({ error: 'extraction_failed', reason: 'no_fact_claims' });
  });
});

describe('c. a factless input is a property of the input, not of the provider', () => {
  // 422, not 502: the provider answered; the input states no fact to check, so no
  // other provider is tried, no breaker failure is recorded, and a retry will not help.
  const body = { error: 'extraction_failed', reason: 'no_fact_claims' };

  it('POST /scan answers 422 once: no second provider is tried and no breaker failure is recorded', async () => {
    control.mode = 'opinionsOnly';
    const key = customer(100);
    const res = await post('/scan', key.key, { text: sentences(3) });
    expect([control.extractCalls, getCircuitBreaker().getStatus().gemini.consecutiveFailures]).toEqual([1, 0]);
    expect(res.statusCode).toBe(422);
    expect(res.json()).toEqual(body);
    expect(control.verifyCalls).toBe(0);
    expect(getCircuitBreaker().getStatus().gemini).toMatchObject({ down: false, consecutiveFailures: 0 });
  });

  it('five factless inputs in a row leave the provider up; the next factual scan runs on it', async () => {
    control.mode = 'opinionsOnly';
    const key = customer(100);
    const statuses: number[] = [];
    for (let i = 0; i < 5; i++) statuses.push((await post('/scan', key.key, { text: sentences(2) })).statusCode);
    expect(getCircuitBreaker().getStatus().gemini).toMatchObject({ down: false, consecutiveFailures: 0 });
    expect(control.extractCalls).toBe(5);
    expect(statuses).toEqual([422, 422, 422, 422, 422]);
    control.mode = 'every';
    const ok = await post('/scan', key.key, { text: sentences(2) });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().provider).toBe('Recheck fixture');
    expect(getCircuitBreaker().getStatus().gemini.down).toBe(false);
  });

  it('POST /scan/batch reports the text as no_fact_claims after one extraction, breaker untouched', async () => {
    control.mode = 'opinionsOnly';
    const key = customer(100);
    const res = await post('/scan/batch', key.key, { texts: [sentences(2)] });
    expect(res.statusCode).toBe(200);
    expect(JSON.stringify(res.json())).toContain('no_fact_claims');
    expect(control.extractCalls).toBe(1);
    expect(getCircuitBreaker().getStatus().gemini.consecutiveFailures).toBe(0);
  });

  it('POST /scan/deep answers 422 once, breaker untouched', async () => {
    control.mode = 'opinionsOnly';
    const key = customer(100);
    const res = await post('/scan/deep', key.key, { text: sentences(2) });
    expect([control.extractCalls, getCircuitBreaker().getStatus().gemini.consecutiveFailures]).toEqual([1, 0]);
    expect(res.statusCode).toBe(422);
    expect(res.json()).toEqual(body);
  });

  it('POST /scan/full/estimate answers 422 with the same body', async () => {
    control.mode = 'opinionsOnly';
    const key = customer(100);
    const res = await post('/scan/full/estimate', key.key, { text: sentences(3), provider: ENGINE_PROVIDER });
    expect(res.statusCode).toBe(422);
    expect(res.json()).toEqual(body);
  });

  it('POST /scan/stream sends the same reason in its error event', async () => {
    control.mode = 'opinionsOnly';
    const key = customer(100);
    const res = await post('/scan/stream', key.key, { text: sentences(2), provider: ENGINE_PROVIDER });
    expect(res.body).toContain('"reason":"no_fact_claims"');
    expect(control.verifyCalls).toBe(0);
  });
});

// ── property: one key, many small scans in a row ────────────────────────────

describe('property: on one key, sequential scans never get more free re-checks than the bound', () => {
  it('total re-checks verified = min(re-checks asked by admitted scans, claim cap), across a restart', async () => {
    await fc.assert(fc.asyncProperty(
      fc.integer({ min: 8, max: 30 }),
      fc.array(fc.integer({ min: 1, max: 6 }), { minLength: 1, maxLength: 8 }),
      fc.nat({ max: 8 }),
      async (cap, scans, restartAt) => {
        control.mode = 'firstOnly';
        control.recheckCalls = 0;
        resetRateLimiter();
        const key = customer(cap);
        let asked = 0;
        for (const [i, n] of scans.entries()) {
          if (i === restartAt) resetClaimMeter();
          const res = await post('/scan', key.key, { text: sentences(n), provider: ENGINE_PROVIDER });
          if (res.statusCode === 402) continue;
          expect(res.statusCode).toBe(200);
          asked += n - 1;
        }
        expect(control.recheckCalls).toBeLessThanOrEqual(cap);
        expect(control.recheckCalls).toBe(Math.min(asked, cap));
      },
    ), { numRuns: 25 });
  }, 120_000);
});
