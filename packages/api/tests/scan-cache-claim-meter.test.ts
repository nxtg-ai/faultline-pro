// Validates: claim meter and usage-record contract (a cache hit is not billed again)
/**
 * A cached result is served back only to the caller that ran it (same key,
 * same user behind the server key), for the same text, provider and plan cap
 * (store/cache.ts). Its verdicts were billed when the scan ran. Serving them
 * again from the cache, for example to a client retrying after a timeout,
 * calls no provider and must not add a second usage row for the same claims.
 *
 * The cache entry keeps the scan id its verdicts are billed under, and a hit
 * commits under that id: the usage record's `scanId:claimId` identifier makes
 * the commit a no-op when the claims are already billed, and bills them once
 * when they never were (an entry stored while the key was not metered).
 *
 * The cache refuses Gemini grounded results, so the billable side is a
 * consensus-shaped verdict whose retriever is 'openai-web-search'. The
 * engine's scan() is mocked to return it; route, cache and meter are real.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';

const fixture = vi.hoisted(() => ({ scanCalls: 0 }));

/** A consensus-shaped verdict that keeps the engine's retriever: billable. */
function billableVerdict(claimId: string): Record<string, unknown> {
  return {
    claimId,
    status: 'supported',
    explanation: 'ok',
    sources: [{ title: 'p', uri: 'https://publisher.example/a' }],
    provenance: {
      provider: 'consensus',
      model: 'openai:gpt-4o-mini+claude:claude-test',
      verifiedAt: '2026-10-01T00:00:00.000Z',
      retriever: 'openai-web-search',
      retrievedAt: '2026-10-01T00:00:00.000Z',
    },
  };
}

vi.mock('@nxtg/faultline/cli/scan.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@nxtg/faultline/cli/scan.js')>();
  return {
    ...actual,
    // The real engine on the mock provider, its verdicts replaced by billable ones.
    scan: vi.fn(async (text: string) => {
      fixture.scanCalls += 1;
      const result = await actual.scan(text, 'mock');
      const ids = Object.keys(result.verifications);
      expect(ids.length).toBeGreaterThan(0);
      return { ...result, verifications: Object.fromEntries(ids.map((id) => [id, billableVerdict(id)])) };
    }),
  };
});

// A named non-Gemini provider is Enterprise only; entitlement is tested elsewhere.
vi.mock('../src/plugins/provider-entitlement.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/plugins/provider-entitlement.js')>()),
  enforceProviderEntitlement: async () => {},
  entitledProvider: (_request: unknown, named: string | undefined) => named,
}));

import { buildServer } from '../src/server.js';
import { getKeyStore, resetKeyStore } from '../src/store/keys.js';
import { getClaimMeter, resetClaimMeter, setClaimMeterAppendForTests } from '../src/store/claim-meter.js';
import { resetRateLimiter } from '../src/store/ratelimit.js';
import { resetUsageMeter } from '../src/store/usage.js';
import { resetCache } from '../src/store/cache.js';
import { resetProviderSpendLedger } from '../src/store/provider-spend.js';
import { resetCircuitBreaker } from '../src/store/circuit-breaker.js';
import { resetGroundingAllowanceLedger } from '../src/store/grounding-allowance.js';

const SERVER_KEY = 'cache-meter-server-key-0123456789';
const TEXT = 'The Eiffel Tower was completed in 1889. The Louvre opened in 1793.';
const ENV_KEYS = ['FAULTLINE_API_KEY', 'FAULTLINE_CLAIM_METER', 'FAULTLINE_CLAIM_METER_LEDGER', 'FAULTLINE_PROVIDER_SPEND_LEDGER',
  'FAULTLINE_GROUNDING_LEDGER', 'FAULTLINE_PROVIDER_SPEND_CAP', 'FAULTLINE_CONSENSUS', 'OPENAI_API_KEY'];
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
  dir = mkdtempSync(join(tmpdir(), 'fl-cache-meter-'));
  delete process.env.FAULTLINE_CONSENSUS;
  delete process.env.FAULTLINE_PROVIDER_SPEND_CAP;
  process.env.FAULTLINE_API_KEY = SERVER_KEY;
  process.env.FAULTLINE_CLAIM_METER = '1';
  process.env.FAULTLINE_CLAIM_METER_LEDGER = join(dir, 'claim-meter.jsonl');
  process.env.FAULTLINE_PROVIDER_SPEND_LEDGER = join(dir, 'provider-spend.jsonl');
  process.env.FAULTLINE_GROUNDING_LEDGER = join(dir, 'grounding.jsonl');
  process.env.OPENAI_API_KEY = ['fixture', 'openai', 'value'].join('-');
  fixture.scanCalls = 0;
  resetClaimMeter();
  resetKeyStore();
  resetRateLimiter();
  resetUsageMeter();
  resetCache();
  resetProviderSpendLedger();
  resetCircuitBreaker();
  resetGroundingAllowanceLedger();
  app = buildServer();
  await app.ready();
});

afterEach(async () => {
  setClaimMeterAppendForTests(null);
  await app.close();
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  resetClaimMeter();
  resetKeyStore();
  resetGroundingAllowanceLedger();
  resetProviderSpendLedger();
  rmSync(dir, { recursive: true, force: true });
});

const metered = (name = 'customer', claimCap = 100) => getKeyStore().create(name, ['scan'], undefined, { metered: true, claimCap });

async function post(path: '/scan' | '/scan/deep', apiKey: string) {
  const res = await app.inject({
    method: 'POST', url: path,
    headers: { 'x-api-key': apiKey, 'content-type': 'application/json' },
    payload: { text: TEXT, provider: 'openai' },
  });
  expect(res.statusCode).toBe(200);
  return { cache: res.headers['x-cache'], body: res.json() as Record<string, any> };
}

/** The usage rows of one key, as `claimId` per row. */
function billedClaims(keyId: string): string[] {
  return getClaimMeter().page(0, 1000).records.filter((r) => r.keyId === keyId && r.kind === 'usage').map((r) => r.claimId);
}

describe.each(['/scan', '/scan/deep'] as const)('%s: a cache hit is not billed again', (path) => {
  it('the same request served from the cache adds no second usage row for the same claims', async () => {
    const key = metered();
    const miss = await post(path, key.key);
    expect(miss.cache).toBe('MISS');
    const claimIds = Object.keys(miss.body.verifications);
    expect(claimIds.length).toBe(2);
    expect(billedClaims(key.id).sort()).toEqual([...claimIds].sort());

    const hit = await post(path, key.key);
    const again = await post(path, key.key);
    expect([hit.cache, again.cache]).toEqual(['HIT', 'HIT']);
    expect(fixture.scanCalls).toBe(1);
    // The caller still gets every verdict, under a fresh scan id...
    expect(Object.keys(hit.body.verifications).sort()).toEqual([...claimIds].sort());
    expect(hit.body.scanId).not.toBe(miss.body.scanId);
    // ...and no claim is billed twice.
    expect(billedClaims(key.id).sort()).toEqual([...claimIds].sort());
    expect(getClaimMeter().usageFor(key.id).used).toBe(2);
    expect(getClaimMeter().reservedFor(key.id)).toBe(0);
    // The hit says which scan its verdicts are billed under: the miss's.
    expect(hit.body.cache).toMatchObject({ hit: true, billedScanId: miss.body.scanId });
  });

  // A hit verifies nothing and bills nothing new, so it must not need the reservation a
  // fresh scan needs: sized after the cache lookup, it reserves only unbilled claims (none).
  it('a key whose cap a fresh scan no longer fits still gets its cache hit, holding nothing', async () => {
    const key = metered('at-cap', 8);
    const miss = await post(path, key.key);
    expect(miss.cache).toBe('MISS');
    expect(getClaimMeter().usageFor(key.id).used).toBe(2);
    // 2 used + a fresh scan's 8 > 8: a miss would be refused, the hit is served.
    const hit = await post(path, key.key);
    expect(hit.cache).toBe('HIT');
    expect(fixture.scanCalls).toBe(1);
    expect(getClaimMeter().usageFor(key.id).used).toBe(2);
    expect(getClaimMeter().reservedFor(key.id)).toBe(0);
    const fresh = await app.inject({
      method: 'POST', url: path,
      headers: { 'x-api-key': key.key, 'content-type': 'application/json' },
      payload: { text: `${TEXT} The Seine flows through Paris.`, provider: 'openai' },
    });
    expect([fresh.statusCode, fresh.json().error]).toEqual([402, 'claim_cap_reached']);
  });

  it('a different key sending the same text is billed for its own scan', async () => {
    const first = metered('first');
    const second = metered('second');
    expect((await post(path, first.key)).cache).toBe('MISS');
    // The cache is per caller, so the second key runs (and pays for) its own scan.
    expect((await post(path, second.key)).cache).toBe('MISS');
    expect(fixture.scanCalls).toBe(2);
    expect(getClaimMeter().usageFor(first.id).used).toBe(2);
    expect(getClaimMeter().usageFor(second.id).used).toBe(2);
  });
});

describe('POST /scan: an entry stored while the meter was off', () => {
  it('is billed once, on its first metered delivery, and not again', async () => {
    const key = metered();
    delete process.env.FAULTLINE_CLAIM_METER;
    const miss = await post('/scan', key.key);
    expect(miss.cache).toBe('MISS');
    expect(billedClaims(key.id)).toEqual([]);
    process.env.FAULTLINE_CLAIM_METER = '1';
    const first = await post('/scan', key.key);
    const second = await post('/scan', key.key);
    expect([first.cache, second.cache]).toEqual(['HIT', 'HIT']);
    expect(fixture.scanCalls).toBe(1);
    expect(billedClaims(key.id).sort()).toEqual(Object.keys(miss.body.verifications).sort());
    expect(first.body.cache.billedScanId).toBe(miss.body.scanId);
    expect(second.body.cache.billedScanId).toBe(miss.body.scanId);
  });

  it('is held to the claim cap: a hit with claims to bill reserves them, and is refused when they do not fit', async () => {
    const key = metered('near-cap', 8);
    delete process.env.FAULTLINE_CLAIM_METER;
    const miss = await post('/scan', key.key);
    expect(Object.keys(miss.body.verifications).length).toBe(2);
    process.env.FAULTLINE_CLAIM_METER = '1';
    // 7 of 8 claims used elsewhere: the entry's 2 unbilled claims do not fit.
    getClaimMeter().commitUsage(key.id, randomUUID(), Array.from({ length: 7 }, (_, i) => ({ claimId: `o${i}`, verdict: 'supported', provider: 'openai' })), null);
    const res = await app.inject({
      method: 'POST', url: '/scan',
      headers: { 'x-api-key': key.key, 'content-type': 'application/json' },
      payload: { text: TEXT, provider: 'openai' },
    });
    expect([res.statusCode, res.json().error]).toEqual([402, 'claim_cap_reached']);
    expect(getClaimMeter().usageFor(key.id).used).toBe(7);
    expect(fixture.scanCalls).toBe(1);
  });
});

describe.each(['/scan', '/scan/deep'] as const)('%s: nothing is cached for verdicts whose rows were not written', (path) => {
  it('a fresh scan refused with 503 ledger_unavailable leaves no cache entry: the retry runs and is billed once', async () => {
    const key = metered();
    setClaimMeterAppendForTests(() => { throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' }); });
    const refused = await app.inject({
      method: 'POST', url: path,
      headers: { 'x-api-key': key.key, 'content-type': 'application/json' },
      payload: { text: TEXT, provider: 'openai' },
    });
    expect([refused.statusCode, refused.json()]).toEqual([503, { error: 'ledger_unavailable' }]);
    setClaimMeterAppendForTests(null);
    const retry = await post(path, key.key);
    expect(retry.cache).toBe('MISS');
    expect(fixture.scanCalls).toBe(2);
    expect(getClaimMeter().usageFor(key.id).used).toBe(2);
  });
});

// H2: two POST /scan requests that differ only in maxClaims, both above the plan's cap,
// verify the same number of claims; they still are different requests and must not share
// one cache entry (and so one billedScanId). The requested limit, as sent, is in the key.
describe('POST /scan: the requested maxClaims is part of the cache key', () => {
  const send = (apiKey: string, maxClaims?: number) => app.inject({
    method: 'POST', url: '/scan',
    headers: { 'x-api-key': apiKey, 'content-type': 'application/json' },
    payload: { text: TEXT, provider: 'openai', ...(maxClaims === undefined ? {} : { maxClaims }) },
  });

  it('maxClaims 9 and 10 over a plan cap of 8 are two entries: the second runs and is billed under its own scan', async () => {
    const key = metered();
    const nine = await send(key.key, 9);
    expect([nine.statusCode, nine.headers['x-cache']]).toEqual([200, 'MISS']);
    const ten = await send(key.key, 10);
    expect([ten.statusCode, ten.headers['x-cache']]).toEqual([200, 'MISS']);
    expect(ten.json().cache).toBeUndefined();
    expect(fixture.scanCalls).toBe(2);
    expect(ten.json().scanId).not.toBe(nine.json().scanId);
    // Each request is billed under its own scan.
    expect(billedClaims(key.id)).toHaveLength(4);
    // The same request again is still a hit on its own entry, billed under its own scan.
    const tenAgain = await send(key.key, 10);
    expect(tenAgain.headers['x-cache']).toBe('HIT');
    expect(tenAgain.json().cache.billedScanId).toBe(ten.json().scanId);
    const nineAgain = await send(key.key, 9);
    expect(nineAgain.headers['x-cache']).toBe('HIT');
    expect(nineAgain.json().cache.billedScanId).toBe(nine.json().scanId);
    expect(fixture.scanCalls).toBe(2);
  });

  it('no maxClaims and maxClaims equal to the plan cap are two entries', async () => {
    const key = metered();
    expect((await send(key.key)).headers['x-cache']).toBe('MISS');
    expect((await send(key.key, 8)).headers['x-cache']).toBe('MISS');
    expect((await send(key.key)).headers['x-cache']).toBe('HIT');
    expect(fixture.scanCalls).toBe(2);
  });
});
