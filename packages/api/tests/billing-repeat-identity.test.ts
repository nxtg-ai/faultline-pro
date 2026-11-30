// Validates: the billing event (docs/billing-event.md), rule 3, on what makes a claim "the same
// claim": a repeat is matched on the claim's text, never on the id an extraction gave it, and a
// repeat on a route that does not serve a record is re-verified free once per claim per key.
//
// Real engine, real claim meter and real routes through Fastify inject. The fixture extractor
// numbers claims c1, c2, ... in the order it returns them; `control.lead` puts sentences in front
// on the next extraction, so the same fact comes back under a different id, as a provider's
// re-extraction can.
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { Claim, VerificationResult } from '@nxtg/faultline/types.js';
import { ENGINE_PROVIDER, ONE_SOURCE, placeholderProviderKey } from './helpers/engine-stand-in.js';
import { buildServer } from '../src/server.js';
import { getKeyStore, resetKeyStore } from '../src/store/keys.js';
import { getClaimMeter, resetClaimMeter, setClaimMeterAppendForTests } from '../src/store/claim-meter.js';
import { resetRateLimiter } from '../src/store/ratelimit.js';
import { resetUsageMeter } from '../src/store/usage.js';
import { resetCache } from '../src/store/cache.js';
import { resetProviderSpendLedger } from '../src/store/provider-spend.js';
import { resetCircuitBreaker } from '../src/store/circuit-breaker.js';
import { getReplayStore, replayRecordsPath, resetReplayStore, setReplayAppendForTests } from '../src/store/replay.js';
import { resetFullScanJobStore } from '../src/store/full-scan-jobs.js';
import { resetFullScanEstimateLimiter } from '../src/routes/full-scan.js';

const control = {
  extractCalls: 0,
  verified: [] as string[],
  /** Sentences the next extractions return first, before the text's own. */
  lead: [] as string[],
  /** Runs as each claim is verified (a test moves the clock here). */
  onVerify: null as null | (() => void),
  /** A claim text whose verify never returns. */
  hold: null as null | string,
};

vi.mock('@nxtg/faultline/providers/registry.js', async (importOriginal) => {
  const { engineStandInRegistry } = await import('./helpers/engine-stand-in.js');
  return engineStandInRegistry(await importOriginal(), () => ({
    name: 'Identity fixture',
    modelId: 'fixture-v1',
    extractClaims: async (text: string): Promise<Claim[]> => {
      control.extractCalls += 1;
      const sentences = [...control.lead, ...text.split(/[.!?]+/).map((s) => s.trim()).filter(Boolean)];
      return sentences.map((s, i) => ({ id: `c${i + 1}`, text: s, type: 'fact' as const, importance: 5 }));
    },
    verifyClaim: async (claim: Claim): Promise<VerificationResult> => {
      control.onVerify?.();
      // A held claim never returns: its job is still running when the test restarts the process.
      if (control.hold === claim.text) await new Promise<void>(() => {});
      control.verified.push(claim.text);
      return { claimId: claim.id, status: 'supported', explanation: `checked ${claim.text}`, sources: ONE_SOURCE } as VerificationResult;
    },
    generateCritiqueAndPrompt: async () => ({ critique: '', improvedPrompt: '' }),
  }));
});

const SERVER_KEY = 'billing-identity-server-key-0123456789';
const ENV_KEYS = ['GEMINI_API_KEY', 'FAULTLINE_API_KEY', 'FAULTLINE_CLAIM_METER', 'FAULTLINE_CLAIM_METER_LEDGER',
  'FAULTLINE_PROVIDER_SPEND_LEDGER', 'FAULTLINE_GROUNDING_LEDGER', 'FAULTLINE_KEY_IDEMPOTENCY_LEDGER', 'FAULTLINE_FULL_JOBS_LEDGER'];
let saved: Record<string, string | undefined>;
let dir: string;
let app: FastifyInstance;

beforeAll(() => { process.env.FAULTLINE_CUSTOMER_KEYS = 'on'; });
afterAll(() => { delete process.env.FAULTLINE_CUSTOMER_KEYS; });

function resetStores(): void {
  resetClaimMeter();
  resetReplayStore();
  resetFullScanJobStore();
}

beforeEach(async () => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  dir = mkdtempSync(join(tmpdir(), 'fl-billing-identity-'));
  process.env.FAULTLINE_API_KEY = SERVER_KEY;
  process.env.FAULTLINE_CLAIM_METER = '1';
  process.env.GEMINI_API_KEY = placeholderProviderKey();
  process.env.FAULTLINE_CLAIM_METER_LEDGER = join(dir, 'claim-meter.jsonl');
  process.env.FAULTLINE_PROVIDER_SPEND_LEDGER = join(dir, 'provider-spend.jsonl');
  process.env.FAULTLINE_GROUNDING_LEDGER = join(dir, 'grounding.jsonl');
  process.env.FAULTLINE_KEY_IDEMPOTENCY_LEDGER = join(dir, 'key-idempotency.jsonl');
  process.env.FAULTLINE_FULL_JOBS_LEDGER = join(dir, 'full-scan-jobs.jsonl');
  Object.assign(control, { extractCalls: 0, verified: [], lead: [], onVerify: null, hold: null });
  resetStores();
  resetKeyStore();
  resetRateLimiter();
  resetUsageMeter();
  resetCache();
  resetProviderSpendLedger();
  resetCircuitBreaker();
  resetFullScanEstimateLimiter();
  app = buildServer();
  await app.ready();
});

afterEach(async () => {
  vi.useRealTimers();
  await app.close();
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  resetStores();
  resetKeyStore();
  rmSync(dir, { recursive: true, force: true });
});

const THREE = 'Alpha holds true. Bravo holds true. Charlie holds true.';
const customer = (claimCap = 100) => getKeyStore().create('customer', ['scan'], undefined, { claimCap, metered: true });
const headers = (key: string) => ({ 'x-api-key': key, 'content-type': 'application/json' });

const postScan = (key: string, text: string = THREE) =>
  app.inject({ method: 'POST', url: '/scan', headers: headers(key), payload: { text, provider: ENGINE_PROVIDER } });
const deep = (key: string, text: string = THREE) =>
  app.inject({ method: 'POST', url: '/scan/deep', headers: headers(key), payload: { text, provider: ENGINE_PROVIDER } });

const ledgerPath = () => process.env.FAULTLINE_CLAIM_METER_LEDGER as string;
const ledgerLines = (): Array<Record<string, unknown>> => (existsSync(ledgerPath()) ? readFileSync(ledgerPath(), 'utf8') : '')
  .split('\n').filter((l) => l.startsWith('{')).map((l) => JSON.parse(l) as Record<string, unknown>);
const usageRows = (keyId: string) => ledgerLines().filter((l) => l.kind === 'usage' && l.keyId === keyId);
const used = (keyId: string) => getClaimMeter().usageFor(keyId).used;
type Billing = { billedClaims: number; unbilled: Array<{ claimId: string; reason: string }> };
const alreadyBilled = (billing: Billing) => billing.unbilled.filter((u) => u.reason === 'already_billed').map((u) => u.claimId).sort();

async function fullScan(key: string, text: string, idempotencyKey: string): Promise<Record<string, any>> {
  const est = await app.inject({ method: 'POST', url: '/scan/full/estimate', headers: headers(key), payload: { text, provider: ENGINE_PROVIDER } });
  expect(est.statusCode).toBe(200);
  const start = await app.inject({
    method: 'POST', url: '/scan/full', headers: { ...headers(key), 'idempotency-key': idempotencyKey }, payload: { estimateId: est.json().estimateId },
  });
  expect(start.statusCode).toBe(202);
  const jobId = start.json().jobId as string;
  for (let i = 0; i < 400; i++) {
    const poll = await app.inject({ method: 'GET', url: `/scan/full/${jobId}`, headers: { 'x-api-key': key } });
    const view = poll.json();
    if (view.status !== 'queued' && view.status !== 'running') return view;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('the full scan did not finish');
}

describe('a repeat is matched on the claim, not on the id its extraction gave it (N3)', () => {
  it('deep: a re-extraction that shifts the ids bills the new fact once and none of the facts already billed', async () => {
    const key = customer();
    const first = await deep(key.key);
    expect(first.statusCode).toBe(200);
    expect(usageRows(key.id).length).toBe(3);
    // The same text, re-extracted with a new fact first: Alpha, Bravo, Charlie are now c2, c3, c4.
    control.lead = ['Delta is a new fact'];
    const again = await deep(key.key);
    expect(again.statusCode).toBe(200);
    expect(again.json().billing.billedClaims).toBe(1);
    expect(alreadyBilled(again.json().billing)).toEqual(['c2', 'c3', 'c4']);
    expect(usageRows(key.id).length).toBe(4);
    expect(used(key.id)).toBe(4);
    // The new fact's row survives a restart; its identifier is its own.
    const identifiers = usageRows(key.id).map((r) => r.identifier);
    expect(new Set(identifiers).size).toBe(4);
    resetStores();
    expect(used(key.id)).toBe(4);
  });

  it('POST /scan whose record was dropped: the re-extracted repeat bills only the new fact, under the scan it was billed under', async () => {
    const key = customer();
    const first = await postScan(key.key);
    expect(first.json().billing.billedClaims).toBe(3);
    // The record is gone (evicted or purged); the usage record still names the scan id.
    rmSync(replayRecordsPath(), { force: true });
    resetStores();
    control.lead = ['Delta is a new fact'];
    const again = await postScan(key.key);
    expect(again.statusCode).toBe(200);
    expect(again.json().scanId).toBe(first.json().scanId);
    expect(again.json().billing.billedClaims).toBe(1);
    expect(alreadyBilled(again.json().billing)).toEqual(['c2', 'c3', 'c4']);
    expect(usageRows(key.id).length).toBe(4);
    resetStores();
    expect(used(key.id)).toBe(4);
    // A third: served from the complete record, and its billing says every claim was billed before.
    const third = await postScan(key.key);
    expect(third.headers['x-replay']).toBe('HIT');
    expect(third.json().billing.billedClaims).toBe(0);
    expect(alreadyBilled(third.json().billing)).toEqual(['c1', 'c2', 'c3', 'c4']);
    expect(usageRows(key.id).length).toBe(4);
  });

  it('full scan: a re-estimate that shifts the ids bills the new fact once and none of the facts already billed', async () => {
    const key = customer();
    const first = await fullScan(key.key, THREE, 'idem-identity-full-0001');
    expect(first.status).toBe('done');
    expect(usageRows(key.id).length).toBe(3);
    control.lead = ['Delta is a new fact'];
    const again = await fullScan(key.key, THREE, 'idem-identity-full-0002');
    expect(again.status).toBe('done');
    expect(usageRows(key.id).length).toBe(4);
    // The one new row is the new fact's (c1 in the second job), not Charlie's again (c4).
    expect(usageRows(key.id)[3].claimId).toBe('c1');
    expect(used(key.id)).toBe(4);
    resetStores();
    expect(used(key.id)).toBe(4);
  });

  it('rows carry a hash of the claim, never its text, and the feed does not serve it', async () => {
    const key = customer();
    await deep(key.key);
    const rows = usageRows(key.id);
    expect(rows.every((r) => typeof r.claimKey === 'string' && /^[0-9a-f]{32}$/.test(r.claimKey as string))).toBe(true);
    expect(readFileSync(ledgerPath(), 'utf8')).not.toContain('Alpha');
    const feed = await app.inject({ method: 'GET', url: '/admin/usage-records?limit=10', headers: { 'x-api-key': SERVER_KEY } });
    expect(Object.keys(feed.json().records[0])).not.toContain('claimKey');
  });
});

describe('the 7 days start when the billable verdict is recorded, not when the work started (N6)', () => {
  const T0 = Date.parse('2026-06-01T10:00:00Z');
  const HOUR = 3_600_000;
  const DAY = 24 * HOUR;

  it('POST /scan: a record whose first row landed an hour after the scan opened is served for 7 days from that row', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(T0);
    const key = customer();
    // The verdicts are recorded an hour after the request opened its record.
    control.onVerify = () => vi.setSystemTime(T0 + HOUR);
    const first = await postScan(key.key);
    expect(first.json().billing.billedClaims).toBe(3);
    control.onVerify = null;
    expect(usageRows(key.id).every((r) => r.ts === new Date(T0 + HOUR).toISOString())).toBe(true);
    // 7 days after the request opened, but inside 7 days of its rows: still its record, with or without a restart.
    vi.setSystemTime(T0 + 7 * DAY + 30 * 60_000);
    for (const restart of [false, true]) {
      if (restart) resetStores();
      Object.assign(control, { extractCalls: 0, verified: [] });
      const again = await postScan(key.key);
      expect(again.headers['x-replay']).toBe('HIT');
      expect(control.extractCalls).toBe(0);
      expect(again.json().scanId).toBe(first.json().scanId);
    }
    // 7 days after the rows, the record and the billing window close together.
    vi.setSystemTime(T0 + HOUR + 7 * DAY);
    Object.assign(control, { extractCalls: 0, verified: [] });
    const after = await postScan(key.key);
    expect(after.headers['x-replay']).toBeUndefined();
    expect(after.json().billing.billedClaims).toBe(3);
  });

  it('full scan: a job whose first verdict was recorded an hour after it started answers for 7 days from that verdict', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(T0);
    const key = customer();
    control.onVerify = () => vi.setSystemTime(T0 + HOUR);
    const done = await fullScan(key.key, THREE, 'idem-window-full-0001');
    control.onVerify = null;
    expect(done.status).toBe('done');
    const jobId = done.jobId as string;
    vi.setSystemTime(T0 + 7 * DAY + 30 * 60_000);
    for (const restart of [false, true]) {
      if (restart) resetStores();
      const poll = await app.inject({ method: 'GET', url: `/scan/full/${jobId}`, headers: { 'x-api-key': key.key } });
      expect(poll.statusCode).toBe(200);
      expect(poll.json().status).toBe('done');
      expect(poll.json().result).toBeDefined();
    }
    vi.setSystemTime(T0 + HOUR + 7 * DAY);
    const expired = await app.inject({ method: 'GET', url: `/scan/full/${jobId}`, headers: { 'x-api-key': key.key } });
    expect(expired.statusCode).toBe(410);
  });
});

describe('on a route that re-verifies, a repeat is free once per claim per key within 7 days (N2)', () => {
  it('three identical deep scans bill rows on the first and the third, none on the second', async () => {
    const key = customer();
    const remaining: number[] = [];
    const billedNow: number[] = [];
    for (let i = 0; i < 3; i++) {
      const res = await deep(key.key);
      expect(res.statusCode).toBe(200);
      remaining.push(Number(res.headers['x-ratelimit-remaining']));
      billedNow.push(res.json().billing.billedClaims);
    }
    expect(billedNow).toEqual([3, 0, 3]);
    expect(usageRows(key.id).length).toBe(6);
    expect(used(key.id)).toBe(6);
    // The free re-verification ran the provider and took a rate-limit token like any other request.
    expect(control.verified.length).toBe(9);
    expect(remaining[1]).toBe(remaining[0] - 1);
    expect(remaining[2]).toBe(remaining[1] - 1);
    // A fourth is billed too, and the free pass is remembered across a restart.
    resetStores();
    expect((await deep(key.key)).json().billing.billedClaims).toBe(3);
    expect(usageRows(key.id).length).toBe(9);
    // Every row has its own identifier, and every row survives a restart.
    expect(new Set(usageRows(key.id).map((r) => r.identifier)).size).toBe(9);
    resetStores();
    expect(used(key.id)).toBe(9);
  });

  it('the free pass is per claim: a claim first billed on a repeat gets its own free re-verification', async () => {
    const key = customer();
    expect((await deep(key.key)).json().billing.billedClaims).toBe(3);
    control.lead = ['Delta is a new fact'];
    // Second: Alpha, Bravo, Charlie free; Delta new, billed.
    expect((await deep(key.key)).json().billing.billedClaims).toBe(1);
    // Third: Alpha, Bravo, Charlie billed again; Delta's first repeat is free.
    const third = await deep(key.key);
    expect(third.json().billing.billedClaims).toBe(3);
    expect(alreadyBilled(third.json().billing)).toEqual(['c1']);
    expect(usageRows(key.id).length).toBe(7);
  });

  it('POST /scan, served from its record, stays free on every repeat', async () => {
    const key = customer();
    for (let i = 0; i < 3; i++) await postScan(key.key);
    expect(usageRows(key.id).length).toBe(3);
  });

  it('another key\'s repeat is that key\'s first request', async () => {
    const a = customer();
    const b = customer();
    await deep(a.key);
    await deep(a.key);
    expect((await deep(b.key)).json().billing.billedClaims).toBe(3);
    expect((await deep(b.key)).json().billing.billedClaims).toBe(0);
  });
});

describe('a complete record is served before the gates that guard new work (N5)', () => {
  const stream = (key: string) => app.inject({ method: 'POST', url: '/scan/stream', headers: headers(key), payload: { text: THREE, provider: ENGINE_PROVIDER } });
  const events = (body: string) => body.split('\n\n').filter((f) => f.startsWith('data: ')).map((f) => JSON.parse(f.slice(6)) as Record<string, any>);

  it('while the usage record cannot be written: the repeat is served from its record, and new work is still refused 503', async () => {
    const key = customer();
    expect((await postScan(key.key)).statusCode).toBe(200);
    setClaimMeterAppendForTests(() => { throw new Error('no space left on device'); });
    try {
      // New work fails to record: 503, and admission closes.
      expect((await postScan(key.key, 'A new checkable fact.')).statusCode).toBe(503);
      Object.assign(control, { extractCalls: 0, verified: [] });
      const again = await postScan(key.key);
      expect(again.statusCode).toBe(200);
      expect(again.headers['x-replay']).toBe('HIT');
      expect(control.extractCalls).toBe(0);
      const streamed = await stream(key.key);
      expect(streamed.statusCode).toBe(200);
      expect(events(streamed.body).filter((e) => e.type === 'claim_verified').length).toBe(3);
      expect(events(streamed.body).find((e) => e.type === 'complete')?.replayed).toBe(true);
      expect((await postScan(key.key, 'Another new checkable fact.')).statusCode).toBe(503);
    } finally {
      setClaimMeterAppendForTests(null);
    }
  });

  it('a cap lowered below what was used: the repeat is served, new work is refused 402', async () => {
    const key = customer();
    expect((await postScan(key.key)).statusCode).toBe(200);
    getKeyStore().update(key.id, { claimCap: 1 });
    const again = await postScan(key.key);
    expect([again.statusCode, again.headers['x-replay']]).toEqual([200, 'HIT']);
    expect((await stream(key.key)).statusCode).toBe(200);
    expect((await postScan(key.key, 'A new checkable fact.')).statusCode).toBe(402);
  });

  it('an exhausted monthly scan quota: the repeat is served, new work is refused 402', async () => {
    const saved = [process.env.FAULTLINE_USAGE_CAP, process.env.FAULTLINE_CAP_FREE];
    process.env.FAULTLINE_USAGE_CAP = 'on';
    process.env.FAULTLINE_CAP_FREE = '1';
    try {
      const key = customer();
      expect((await postScan(key.key)).statusCode).toBe(200);
      const again = await postScan(key.key);
      expect([again.statusCode, again.headers['x-replay']]).toEqual([200, 'HIT']);
      expect((await stream(key.key)).statusCode).toBe(200);
      const refused = await postScan(key.key, 'A new checkable fact.');
      expect(refused.statusCode).toBe(402);
    } finally {
      if (saved[0] === undefined) delete process.env.FAULTLINE_USAGE_CAP; else process.env.FAULTLINE_USAGE_CAP = saved[0];
      if (saved[1] === undefined) delete process.env.FAULTLINE_CAP_FREE; else process.env.FAULTLINE_CAP_FREE = saved[1];
    }
  });

  it('a partly recorded request still passes every gate: it needs new verification', async () => {
    const key = customer();
    expect((await postScan(key.key)).statusCode).toBe(200);
    getKeyStore().update(key.id, { claimCap: 1 });
    // Same text, a different verify cap: a different request with no record, so it is new work.
    const other = await app.inject({ method: 'POST', url: '/scan', headers: headers(key.key), payload: { text: THREE, provider: ENGINE_PROVIDER, maxClaims: 2 } });
    expect(other.statusCode).toBe(402);
  });
});

describe('a full scan interrupted by a restart keeps the verdicts it billed (N4)', () => {
  /** Start a full scan and return its id without waiting for it to finish. */
  async function startFullScan(key: string, idempotencyKey: string): Promise<string> {
    const est = await app.inject({ method: 'POST', url: '/scan/full/estimate', headers: headers(key), payload: { text: THREE, provider: ENGINE_PROVIDER } });
    const start = await app.inject({
      method: 'POST', url: '/scan/full', headers: { ...headers(key), 'idempotency-key': idempotencyKey }, payload: { estimateId: est.json().estimateId },
    });
    expect(start.statusCode).toBe(202);
    return start.json().jobId as string;
  }
  const poll = (key: string, jobId: string) => app.inject({ method: 'GET', url: `/scan/full/${jobId}`, headers: { 'x-api-key': key } });
  const progressOf = (view: Record<string, any>) =>
    (view.progress as Array<{ claimId: string; status: string; reason?: string; verdict?: unknown }>).map((p) => [p.claimId, p.status, p.reason ?? null, p.verdict !== undefined]);
  async function until(check: () => boolean, label: string): Promise<void> {
    for (let i = 0; i < 400; i++) {
      if (check()) return;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error(`timed out waiting for ${label}`);
  }

  it('a restart mid-job: the job is polled as stopped with its recorded verdicts, not job_lost, and a second restart answers the same', async () => {
    const key = customer();
    control.hold = 'Bravo holds true';
    const jobId = await startFullScan(key.key, 'idem-restart-full-0001');
    await until(() => usageRows(key.id).length === 2, 'Alpha and Charlie to be billed');
    expect((await poll(key.key, jobId)).json().status).toBe('running');
    // The process restarts while Bravo is still being checked.
    resetStores();
    for (let i = 0; i < 2; i++) {
      const res = await poll(key.key, jobId);
      expect(res.statusCode).toBe(200);
      const view = res.json();
      expect(view.status).toBe('stopped');
      expect(progressOf(view)).toEqual([
        ['c1', 'served', null, true], ['c2', 'unserved', 'not_attempted', false], ['c3', 'served', null, true],
      ]);
      expect(view.units).toMatchObject({ charged: 1, served: 1, refund: 0 });
      expect(view.durable).toBe(true);
      resetStores();
    }
    // Nothing was billed for Bravo, and nothing was voided.
    expect(usageRows(key.id).map((r) => r.claimId)).toEqual(['c1', 'c3']);
    expect(ledgerLines().filter((l) => l.kind === 'void')).toEqual([]);
  });

  it('a restarted server finishes the interrupted job when it starts, before any poll', async () => {
    const key = customer();
    control.hold = 'Bravo holds true';
    const jobId = await startFullScan(key.key, 'idem-restart-full-0004');
    await until(() => usageRows(key.id).length === 2, 'Alpha and Charlie to be billed');
    const jobsLedger = process.env.FAULTLINE_FULL_JOBS_LEDGER as string;
    const terminalRow = () => (existsSync(jobsLedger) ? readFileSync(jobsLedger, 'utf8') : '')
      .split('\n').filter((l) => l.startsWith('{')).map((l) => JSON.parse(l) as Record<string, unknown>).find((r) => r.jobId === jobId);
    expect(terminalRow()).toBeUndefined();
    // A new process: the server starts, and nothing is asked of it yet.
    await app.close();
    resetStores();
    app = buildServer();
    await app.ready();
    expect(terminalRow()).toMatchObject({ jobId, status: 'stopped', servedClaims: 2 });
  });

  it('a verdict whose progress was kept but whose usage row failed is not shown or billed after a restart', async () => {
    const key = customer();
    control.hold = 'Bravo holds true';
    // Charlie's usage row cannot be written; Alpha's can.
    setClaimMeterAppendForTests((path, data) => {
      if (data.includes('"claimId":"c3"')) throw new Error('no space left on device');
      appendFileSync(path, data);
    });
    try {
      const jobId = await startFullScan(key.key, 'idem-restart-full-0002');
      await until(() => getClaimMeter().getWriteFailures() > 0 && usageRows(key.id).length === 1, 'Charlie\'s row to fail');
      // Charlie's verdict reached the kept progress before its row failed.
      expect((getReplayStore().keptJob(jobId, key.id)?.verdicts as unknown[])[2]).not.toBeNull();
      setClaimMeterAppendForTests(null);
      resetStores();
      const view = (await poll(key.key, jobId)).json();
      expect(view.status).toBe('stopped');
      expect(progressOf(view)).toEqual([
        ['c1', 'served', null, true], ['c2', 'unserved', 'not_attempted', false], ['c3', 'unserved', 'not_attempted', false],
      ]);
      expect(usageRows(key.id).map((r) => r.claimId)).toEqual(['c1']);
    } finally {
      setClaimMeterAppendForTests(null);
    }
  });

  it('a progress write that fails stops the job before the verdict is billed or shown', async () => {
    const key = customer();
    // The first verdict's progress cannot be kept.
    setReplayAppendForTests((path, data) => {
      if (data.includes('"kind":"job"') && data.includes('"supported"')) throw new Error('no space left on device');
      appendFileSync(path, data);
    });
    try {
      const jobId = await startFullScan(key.key, 'idem-restart-full-0003');
      let view: Record<string, any> = {};
      for (let i = 0; i < 400 && !['done', 'stopped', 'failed'].includes(view.status); i++) {
        view = (await poll(key.key, jobId)).json().job ?? (await poll(key.key, jobId)).json();
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      expect(view.status).toBe('stopped');
      expect((view.progress as Array<{ status: string; verdict?: unknown }>).every((p) => p.status !== 'served' && p.verdict === undefined)).toBe(true);
      expect(usageRows(key.id)).toEqual([]);
      expect(used(key.id)).toBe(0);
    } finally {
      setReplayAppendForTests(null);
    }
  });
});

describe('a ledger failure in flight is never reported as success (M1)', () => {
  const ORIGIN = 'http://localhost:3000';
  const stream = (method: 'GET' | 'POST', key: string) => (method === 'POST'
    ? app.inject({ method: 'POST', url: '/scan/stream', headers: { ...headers(key), origin: ORIGIN }, payload: { text: THREE, provider: ENGINE_PROVIDER } })
    : app.inject({ method: 'GET', url: `/scan/stream?provider=${ENGINE_PROVIDER}&text=${encodeURIComponent(THREE)}`, headers: { 'x-api-key': key, origin: ORIGIN } }));
  const events = (body: string) => body.split('\n\n').filter((f) => f.startsWith('data: ')).map((f) => JSON.parse(f.slice(6)) as Record<string, any>);
  const failRowsFor = (claimIds: string[]) => setClaimMeterAppendForTests((path, data) => {
    if (claimIds.some((id) => data.includes(`"claimId":"${id}"`))) throw new Error('no space left on device');
    appendFileSync(path, data);
  });

  it.each(['GET', 'POST'] as const)('%s /scan/stream: a failure before anything was published answers 503 ledger_unavailable, with CORS, not 200', async (method) => {
    const key = customer();
    failRowsFor(['c1', 'c2', 'c3']);
    try {
      const res = await stream(method, key.key);
      expect(res.statusCode).toBe(503);
      expect(res.json()).toEqual({ error: 'ledger_unavailable' });
      expect(res.headers['access-control-allow-origin']).toBe(ORIGIN);
      expect(usageRows(key.id)).toEqual([]);
      expect(getClaimMeter().reservedFor(key.id)).toBe(0);
    } finally {
      setClaimMeterAppendForTests(null);
    }
  });

  it.each(['GET', 'POST'] as const)('%s /scan/stream: a failure after streaming began ends the stream with an error event, code ledger_unavailable', async (method) => {
    const key = customer();
    failRowsFor(['c2']);
    try {
      const res = await stream(method, key.key);
      expect(res.statusCode).toBe(200);
      const sent = events(res.body);
      expect(sent.some((e) => e.type === 'claim_verified' && e.claim.id === 'c1')).toBe(true);
      expect(sent.some((e) => e.type === 'claim_verified' && e.claim.id === 'c2')).toBe(false);
      expect(sent.some((e) => e.type === 'complete')).toBe(false);
      expect(sent[sent.length - 1]).toMatchObject({ type: 'error', error: 'ledger_unavailable', code: 'ledger_unavailable' });
    } finally {
      setClaimMeterAppendForTests(null);
    }
  });

  it('full scan: poll and stop of a job stopped by a ledger failure answer 503 ledger_unavailable, with its recorded verdicts', async () => {
    const key = customer();
    failRowsFor(['c2', 'c3']);
    try {
      const est = await app.inject({ method: 'POST', url: '/scan/full/estimate', headers: headers(key.key), payload: { text: THREE, provider: ENGINE_PROVIDER } });
      const start = await app.inject({
        method: 'POST', url: '/scan/full', headers: { ...headers(key.key), 'idempotency-key': 'idem-m1-full-0001' }, payload: { estimateId: est.json().estimateId },
      });
      const jobId = start.json().jobId as string;
      let res = await app.inject({ method: 'GET', url: `/scan/full/${jobId}`, headers: { 'x-api-key': key.key } });
      for (let i = 0; i < 400 && (res.json().job ?? res.json()).status !== 'stopped'; i++) {
        await new Promise((resolve) => setTimeout(resolve, 5));
        res = await app.inject({ method: 'GET', url: `/scan/full/${jobId}`, headers: { 'x-api-key': key.key } });
      }
      setClaimMeterAppendForTests(null);
      expect(res.statusCode).toBe(503);
      expect(res.json().error).toBe('ledger_unavailable');
      const progress = res.json().job.progress as Array<{ claimId: string; status: string; reason?: string; verdict?: unknown }>;
      expect(progress.find((p) => p.claimId === 'c1')).toMatchObject({ status: 'served' });
      expect(progress.find((p) => p.claimId === 'c1')?.verdict).toBeDefined();
      expect(progress.filter((p) => p.status === 'unserved').every((p) => p.reason === 'ledger_unavailable' && p.verdict === undefined)).toBe(true);
      const stop = await app.inject({ method: 'POST', url: `/scan/full/${jobId}/stop`, headers: { 'x-api-key': key.key } });
      expect(stop.statusCode).toBe(503);
      expect(stop.json().job.jobId).toBe(jobId);
      // After a restart the recorded verdict is still there, and the answer is the same.
      resetStores();
      const after = await app.inject({ method: 'GET', url: `/scan/full/${jobId}`, headers: { 'x-api-key': key.key } });
      expect(after.statusCode).toBe(503);
      expect((after.json().job.progress as Array<{ claimId: string; status: string }>).find((p) => p.claimId === 'c1')?.status).toBe('served');
    } finally {
      setClaimMeterAppendForTests(null);
    }
  });
});
