// Validates: the billing event (docs/billing-event.md), rules 1 to 3: a claim is billed once,
// when its verdict is recorded; billing never depends on delivery; the same key may fetch a
// recorded result again, unbilled, for 7 days.
//
// Real engine, real claim meter and real routes. POST /scan runs through Fastify inject; the
// streams run on a real listening socket with a real HTTP client, so a client can drop the
// connection mid-stream (inject buffers a hijacked reply and cannot model that).
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { request as httpRequest, type ClientRequest } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import type { Claim, VerificationResult } from '@nxtg/faultline/types.js';
import { ENGINE_PROVIDER, ONE_SOURCE, placeholderProviderKey } from './helpers/engine-stand-in.js';
import { buildServer } from '../src/server.js';
import { getKeyStore, resetKeyStore } from '../src/store/keys.js';
import { getClaimMeter, resetClaimMeter } from '../src/store/claim-meter.js';
import { resetRateLimiter } from '../src/store/ratelimit.js';
import { getUsageMeter, resetUsageMeter } from '../src/store/usage.js';
import { resetCache } from '../src/store/cache.js';
import { resetProviderSpendLedger } from '../src/store/provider-spend.js';
import { resetCircuitBreaker } from '../src/store/circuit-breaker.js';
import { getReplayStore, ReplayStore, resetReplayStore } from '../src/store/replay.js';

/** Calls the provider received, and the claims whose verify waits for a gate or fails. */
const control = {
  extractCalls: 0,
  verified: [] as string[],
  gates: new Map<string, Promise<void>>(),
  failing: new Set<string>(),
};

vi.mock('@nxtg/faultline/providers/registry.js', async (importOriginal) => {
  const { engineStandInRegistry } = await import('./helpers/engine-stand-in.js');
  return engineStandInRegistry(await importOriginal(), () => ({
    name: 'Replay fixture',
    modelId: 'fixture-v1',
    extractClaims: async (text: string): Promise<Claim[]> => {
      control.extractCalls += 1;
      return text.split(/[.!?]+/).map((s) => s.trim()).filter(Boolean)
        .map((s, i) => ({ id: `c${i + 1}`, text: s, type: 'fact' as const, importance: 5 }));
    },
    verifyClaim: async (claim: Claim): Promise<VerificationResult> => {
      const gate = control.gates.get(claim.id);
      if (gate) await gate;
      control.verified.push(claim.id);
      // A provider error, as the engine reports one after its retries: never billed, never recorded.
      if (control.failing.has(claim.id)) {
        return { claimId: claim.id, status: 'unverified', explanation: 'rate limited', sources: [], apiError: true, apiErrorReason: 'rate_limited' } as VerificationResult;
      }
      return { claimId: claim.id, status: 'supported', explanation: `checked ${claim.id}`, sources: ONE_SOURCE } as VerificationResult;
    },
    generateCritiqueAndPrompt: async () => ({ critique: '', improvedPrompt: '' }),
  }));
});

const SERVER_KEY = 'replay-billing-server-key-0123456789';
const ENV_KEYS = ['GEMINI_API_KEY', 'FAULTLINE_API_KEY', 'FAULTLINE_CLAIM_METER', 'FAULTLINE_CLAIM_METER_LEDGER',
  'FAULTLINE_PROVIDER_SPEND_LEDGER', 'FAULTLINE_GROUNDING_LEDGER', 'FAULTLINE_KEY_IDEMPOTENCY_LEDGER'];
let saved: Record<string, string | undefined>;
let dir: string;
let app: FastifyInstance;
let serverSockets: Socket[];

beforeAll(() => { process.env.FAULTLINE_CUSTOMER_KEYS = 'on'; });
afterAll(() => { delete process.env.FAULTLINE_CUSTOMER_KEYS; });

beforeEach(async () => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  dir = mkdtempSync(join(tmpdir(), 'fl-replay-billing-'));
  process.env.FAULTLINE_API_KEY = SERVER_KEY;
  process.env.FAULTLINE_CLAIM_METER = '1';
  process.env.GEMINI_API_KEY = placeholderProviderKey();
  process.env.FAULTLINE_CLAIM_METER_LEDGER = join(dir, 'claim-meter.jsonl');
  process.env.FAULTLINE_PROVIDER_SPEND_LEDGER = join(dir, 'provider-spend.jsonl');
  process.env.FAULTLINE_GROUNDING_LEDGER = join(dir, 'grounding.jsonl');
  process.env.FAULTLINE_KEY_IDEMPOTENCY_LEDGER = join(dir, 'key-idempotency.jsonl');
  Object.assign(control, { extractCalls: 0, verified: [], gates: new Map(), failing: new Set() });
  resetClaimMeter();
  resetReplayStore();
  resetKeyStore();
  resetRateLimiter();
  resetUsageMeter();
  resetCache();
  resetProviderSpendLedger();
  resetCircuitBreaker();
  app = buildServer();
  serverSockets = [];
  app.server.on('connection', (socket: Socket) => serverSockets.push(socket));
  await app.listen({ port: 0, host: '127.0.0.1' });
});

afterEach(async () => {
  vi.useRealTimers();
  control.gates = new Map();
  await app.close();
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  resetClaimMeter();
  resetReplayStore();
  resetKeyStore();
  rmSync(dir, { recursive: true, force: true });
});

const THREE = 'First checkable fact. Second checkable fact. Third checkable fact.';
const customer = (claimCap = 100) => getKeyStore().create('customer', ['scan'], undefined, { claimCap, metered: true });

function postScan(key: string, text: string = THREE) {
  return app.inject({ method: 'POST', url: '/scan', headers: { 'x-api-key': key, 'content-type': 'application/json' }, payload: { text, provider: ENGINE_PROVIDER } });
}

const ledgerPath = () => process.env.FAULTLINE_CLAIM_METER_LEDGER as string;
const ledgerLines = (): Array<Record<string, unknown>> => (existsSync(ledgerPath()) ? readFileSync(ledgerPath(), 'utf8') : '')
  .split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
/** The claim ids with a usage row for the key, in the order they were written. */
const billed = (keyId: string): string[] => ledgerLines().filter((l) => l.kind === 'usage' && l.keyId === keyId).map((l) => l.claimId as string);
const usage = (keyId: string) => ({ used: getClaimMeter().usageFor(keyId).used, reserved: getClaimMeter().reservedFor(keyId) });

async function until(check: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out waiting for ${label}`);
}

function gate(claimId: string): () => void {
  let open!: () => void;
  control.gates.set(claimId, new Promise<void>((resolve) => { open = resolve; }));
  return () => open();
}

interface OpenStream { req: ClientRequest; events: Array<Record<string, any>>; ended: () => boolean }

function openStream(method: 'GET' | 'POST', apiKey: string, text: string): OpenStream {
  const { port } = app.server.address() as AddressInfo;
  const body = JSON.stringify({ text, provider: ENGINE_PROVIDER });
  const path = method === 'GET' ? `/scan/stream?provider=${ENGINE_PROVIDER}&text=${encodeURIComponent(text)}` : '/scan/stream';
  const headers: Record<string, string | number> = { 'x-api-key': apiKey };
  if (method === 'POST') Object.assign(headers, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
  const req = httpRequest({ host: '127.0.0.1', port, path, method, headers });
  let done = false;
  let buffer = '';
  const stream: OpenStream = { req, events: [], ended: () => done };
  req.on('error', () => {});
  req.on('response', (res) => {
    res.setEncoding('utf8');
    res.on('data', (chunk: string) => {
      buffer += chunk;
      let at: number;
      while ((at = buffer.indexOf('\n\n')) >= 0) {
        const frame = buffer.slice(0, at);
        buffer = buffer.slice(at + 2);
        if (frame.startsWith('data: ')) stream.events.push(JSON.parse(frame.slice(6)));
      }
    });
    res.on('error', () => {});
    res.on('end', () => { done = true; });
  });
  req.end(method === 'POST' ? body : undefined);
  return stream;
}

const streamed = (s: OpenStream): string[] => s.events.filter((e) => e.type === 'claim_verified').map((e) => e.claim.id).sort();
const complete = (s: OpenStream): Record<string, any> | undefined => s.events.find((e) => e.type === 'complete');

describe('POST /scan: a repeat within 7 days is served from the record, unbilled', () => {
  it('serves the recorded verdicts under the same scan id, writes no row, calls no provider, and its billing says 0 billed (H6 c)', async () => {
    const key = customer();
    const first = await postScan(key.key);
    expect(first.statusCode).toBe(200);
    expect(first.json().billing.billedClaims).toBe(3);
    expect(billed(key.id)).toEqual(['c1', 'c2', 'c3']);
    Object.assign(control, { extractCalls: 0, verified: [] });

    const again = await postScan(key.key);
    expect(again.statusCode).toBe(200);
    expect(again.json().scanId).toBe(first.json().scanId);
    expect(again.json().verifications).toEqual(first.json().verifications);
    expect(again.json().billing).toEqual({
      billedClaims: 0,
      unbilledClaims: 3,
      unbilled: [{ claimId: 'c1', reason: 'already_billed' }, { claimId: 'c2', reason: 'already_billed' }, { claimId: 'c3', reason: 'already_billed' }],
    });
    expect([control.extractCalls, control.verified]).toEqual([0, []]);
    expect(billed(key.id)).toEqual(['c1', 'c2', 'c3']);
    expect(usage(key.id)).toEqual({ used: 3, reserved: 0 });
    // The repeat counts no scan toward the monthly quota either.
    expect(getUsageMeter().getMonthlyCount(key.id)).toBe(1);
  });

  it('a repeat by a key at its cap is served, not refused: the record is read before the claims are reserved (H6 a)', async () => {
    // A scan reserves the plan's verify cap (8): with 3 of 10 used, 7 are left, too few for new work.
    const key = customer(10);
    expect((await postScan(key.key)).statusCode).toBe(200);
    expect(usage(key.id).used).toBe(3);
    // Other work this month uses the rest of the cap.
    const other = ['o1', 'o2', 'o3', 'o4', 'o5', 'o6', 'o7'].map((claimId) => ({ claimId, verdict: 'supported', provider: ENGINE_PROVIDER }));
    expect(getClaimMeter().commitUsage(key.id, randomUUID(), other, null)).toBe(7);
    expect(usage(key.id).used).toBe(10);
    const again = await postScan(key.key);
    expect(again.statusCode).toBe(200);
    expect(again.json().billing.billedClaims).toBe(0);
    // A different text is new work, and the cap refuses it.
    expect((await postScan(key.key, 'A new checkable fact.')).statusCode).toBe(402);
  });

  it('after 7 days the same request is new work: verified and billed again under a new scan id', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-06-01T10:00:00Z'));
    const key = customer();
    const first = await postScan(key.key);
    vi.setSystemTime(new Date('2026-06-08T09:59:00Z'));
    const inside = await postScan(key.key);
    expect([inside.json().scanId, inside.json().billing.billedClaims]).toEqual([first.json().scanId, 0]);
    vi.setSystemTime(new Date('2026-06-08T10:01:00Z'));
    Object.assign(control, { extractCalls: 0, verified: [] });
    const after = await postScan(key.key);
    expect(after.statusCode).toBe(200);
    expect(after.json().scanId).not.toBe(first.json().scanId);
    expect(after.json().billing.billedClaims).toBe(3);
    expect(control.extractCalls).toBe(1);
    expect(billed(key.id)).toEqual(['c1', 'c2', 'c3', 'c1', 'c2', 'c3']);
  });

  // Rewritten for durable records: the verdicts used to be held in memory, so a restart
  // re-verified the request (unbilled). The record is now on the ledger volume.
  it('a restart keeps the record: a repeat after it is served from the record, with no provider call and no row', async () => {
    const key = customer();
    const first = await postScan(key.key);
    // A restart: the meter and the record store reread their files.
    resetClaimMeter();
    resetReplayStore();
    Object.assign(control, { extractCalls: 0, verified: [] });
    const again = await postScan(key.key);
    expect(again.statusCode).toBe(200);
    expect([control.extractCalls, control.verified]).toEqual([0, []]);
    expect(again.json().scanId).toBe(first.json().scanId);
    expect(again.json().verifications).toEqual(first.json().verifications);
    expect(again.json().billing.billedClaims).toBe(0);
    expect(billed(key.id)).toEqual(['c1', 'c2', 'c3']);
    expect(usage(key.id)).toEqual({ used: 3, reserved: 0 });
  });

  it('the record file sits beside the claim ledger, and a record is never served to another key, before or after a restart', async () => {
    const a = customer();
    const b = customer();
    await postScan(a.key);
    const file = join(dir, 'replay-records.jsonl');
    expect(existsSync(file)).toBe(true);
    const records = readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(records.length).toBeGreaterThan(0);
    expect(records.every((r) => r.keyId === a.id)).toBe(true);
    const c = customer();
    for (const [other, restart] of [[b, false], [c, true]] as const) {
      if (restart) { resetClaimMeter(); resetReplayStore(); }
      Object.assign(control, { extractCalls: 0, verified: [] });
      const res = await postScan(other.key);
      expect(res.headers['x-replay']).toBeUndefined();
      expect(control.extractCalls).toBe(1);
      expect(billed(other.id)).toEqual(['c1', 'c2', 'c3']);
    }
  });

  it('a record is purged from the file at 7 days, and the request is then new work', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-06-01T10:00:00Z'));
    const key = customer();
    await postScan(key.key);
    const file = join(dir, 'replay-records.jsonl');
    expect(readFileSync(file, 'utf8')).toContain(key.id);
    vi.setSystemTime(new Date('2026-06-08T10:01:00Z'));
    getReplayStore().purge();
    expect(readFileSync(file, 'utf8')).not.toContain(key.id);
    resetReplayStore();
    resetClaimMeter();
    Object.assign(control, { extractCalls: 0, verified: [] });
    const after = await postScan(key.key);
    expect(control.extractCalls).toBe(1);
    expect(after.json().billing.billedClaims).toBe(3);
  });

  it('the oldest record is evicted over the size bound; evicting it voids nothing and a repeat of it bills nothing new', async () => {
    process.env.FAULTLINE_REPLAY_MAX_RECORDS = '2';
    try {
      resetReplayStore();
      const key = customer();
      const texts = ['Alpha holds. Bravo holds.', 'Charlie holds. Delta holds.', 'Echo holds. Foxtrot holds.'];
      for (const text of texts) expect((await postScan(key.key, text)).statusCode).toBe(200);
      expect(billed(key.id).length).toBe(6);
      // The first record was evicted, in memory and (after a restart) on disk.
      resetReplayStore();
      resetClaimMeter();
      Object.assign(control, { extractCalls: 0, verified: [] });
      const repeat = await postScan(key.key, texts[0]);
      expect(repeat.statusCode).toBe(200);
      expect(control.extractCalls).toBe(1); // re-verified: its record is gone
      expect(repeat.json().billing.billedClaims).toBe(0); // and not billed again
      expect(billed(key.id).length).toBe(6);
      expect(ledgerLines().filter((l) => l.kind === 'void')).toEqual([]);
      // The newer two are still served from their records.
      Object.assign(control, { extractCalls: 0, verified: [] });
      expect((await postScan(key.key, texts[2])).headers['x-replay']).toBe('HIT');
      expect(control.extractCalls).toBe(0);
    } finally {
      delete process.env.FAULTLINE_REPLAY_MAX_RECORDS;
      resetReplayStore();
    }
  });

  it('another key sending the same text is not served the first key\'s record, and is billed', async () => {
    const a = customer();
    const b = customer();
    const first = await postScan(a.key);
    const other = await postScan(b.key);
    expect(other.statusCode).toBe(200);
    expect(other.json().scanId).not.toBe(first.json().scanId);
    expect(other.json().billing.billedClaims).toBe(3);
    expect(billed(b.id)).toEqual(['c1', 'c2', 'c3']);
  });

  it('two identical requests in flight share one scan id, so each claim is billed once', async () => {
    const key = customer();
    const openC1 = gate('c1');
    const both = [postScan(key.key), postScan(key.key)];
    await until(() => usage(key.id).reserved > 0, 'the requests to reserve');
    openC1();
    const [a, b] = await Promise.all(both);
    expect([a.statusCode, b.statusCode]).toEqual([200, 200]);
    expect(a.json().scanId).toBe(b.json().scanId);
    expect(billed(key.id).sort()).toEqual(['c1', 'c2', 'c3']);
    // Billing metadata agrees with the record: one response billed 3, the other 0 (H6 c).
    expect([a.json().billing.billedClaims, b.json().billing.billedClaims].sort()).toEqual([0, 3]);
    expect(usage(key.id)).toEqual({ used: 3, reserved: 0 });
  });

  it('a record serves no definite verdict without an openable source (the read guard)', () => {
    const store = getReplayStore();
    const entry = store.open('k', 'a'.repeat(64));
    const sourceless = { claimId: 'c1', status: 'supported', explanation: 'x', sources: [] } as unknown as VerificationResult;
    store.recordResult(entry, { claims: [{ id: 'c1', text: 't', type: 'fact', importance: 5 }], verifications: { c1: sourceless } });
    const held = store.open('k', 'a'.repeat(64));
    expect(held.verifications.c1.status).toBe('unverified');
    expect((held.result as { verifications: Record<string, VerificationResult> }).verifications.c1.status).toBe('unverified');
  });

  it('the usage row carries the replay key as a hash, never the text', async () => {
    const key = customer();
    await postScan(key.key);
    const rows = ledgerLines().filter((l) => l.kind === 'usage');
    expect(rows.length).toBe(3);
    expect(rows.every((r) => typeof r.replay === 'string' && /^[0-9a-f]{64}$/.test(r.replay as string))).toBe(true);
    expect(readFileSync(ledgerPath(), 'utf8')).not.toContain('checkable fact');
    // The feed serves the contract fields only.
    const feed = await app.inject({ method: 'GET', url: '/admin/usage-records?limit=10', headers: { 'x-api-key': SERVER_KEY } });
    expect(Object.keys(feed.json().records[0])).not.toContain('replay');
  });
});

describe.each(['GET', 'POST'] as const)('%s /scan/stream: billed when recorded, replayed when repeated', (method) => {
  it('a verdict recorded after the client dropped is billed, and a retry re-sends every recorded verdict unbilled', async () => {
    const key = customer();
    const openC2 = gate('c2');
    const openC3 = gate('c3');
    const s = openStream(method, key.key, THREE);
    await until(() => streamed(s).includes('c1'), 'c1 to arrive');
    s.req.destroy();
    await until(() => serverSockets.length > 0 && serverSockets.every((sock) => sock.destroyed), 'the server to see the disconnect');
    openC2();
    openC3();
    await until(() => usage(key.id).reserved === 0 && billed(key.id).length === 3, 'the stream to record every verdict');
    // Billing does not depend on delivery: c2 and c3 were recorded, so they are billed.
    expect(streamed(s)).toEqual(['c1']);
    expect(billed(key.id).sort()).toEqual(['c1', 'c2', 'c3']);

    Object.assign(control, { extractCalls: 0, verified: [] });
    const retry = openStream(method, key.key, THREE);
    await until(retry.ended, 'the retry to end');
    expect(streamed(retry)).toEqual(['c1', 'c2', 'c3']);
    expect(complete(retry)?.billing.billedClaims).toBe(0);
    expect([control.extractCalls, control.verified]).toEqual([0, []]);
    expect(billed(key.id).length).toBe(3);
    expect(usage(key.id)).toEqual({ used: 3, reserved: 0 });
  });

  it('a retry of a partly recorded stream re-sends the recorded verdicts and verifies only the rest', async () => {
    const key = customer();
    // c2's provider call fails (a provider error is never recorded): c1 and c3 are.
    control.failing.add('c2');
    const s = openStream(method, key.key, THREE);
    await until(s.ended, 'the first stream to end');
    expect(billed(key.id).sort()).toEqual(['c1', 'c3']);

    control.failing.clear();
    Object.assign(control, { extractCalls: 0, verified: [] });
    const retry = openStream(method, key.key, THREE);
    await until(retry.ended, 'the retry to end');
    expect(streamed(retry)).toEqual(['c1', 'c2', 'c3']);
    expect(control.extractCalls).toBe(0);
    expect(control.verified).toEqual(['c2']);
    expect(complete(retry)?.billing).toEqual({
      billedClaims: 1,
      unbilledClaims: 2,
      unbilled: [{ claimId: 'c1', reason: 'already_billed' }, { claimId: 'c3', reason: 'already_billed' }],
    });
    expect(billed(key.id).sort()).toEqual(['c1', 'c2', 'c3']);
    expect(usage(key.id)).toEqual({ used: 3, reserved: 0 });
  });

  it('a reconnect while the first stream is still running bills each claim once across both, and their billing agrees (H6 b, c)', async () => {
    const key = customer();
    const openC2 = gate('c2');
    const openC3 = gate('c3');
    const first = openStream(method, key.key, THREE);
    await until(() => streamed(first).includes('c1'), 'c1 to arrive');
    const second = openStream(method, key.key, THREE);
    await until(() => streamed(second).includes('c1'), 'the reconnect to re-send c1');
    openC2();
    openC3();
    await until(() => first.ended() && second.ended(), 'both streams to end');
    expect(streamed(second)).toEqual(['c1', 'c2', 'c3']);
    expect(control.extractCalls).toBe(1);
    expect(billed(key.id).sort()).toEqual(['c1', 'c2', 'c3']);
    expect((complete(first)?.billing.billedClaims ?? 0) + (complete(second)?.billing.billedClaims ?? 0)).toBe(3);
    expect(usage(key.id)).toEqual({ used: 3, reserved: 0 });
  });

  it('POST /scan after a dropped stream serves the stream\'s record without verifying again', async () => {
    const key = customer();
    const s = openStream(method, key.key, THREE);
    await until(s.ended, 'the stream to end');
    Object.assign(control, { extractCalls: 0, verified: [] });
    const res = await postScan(key.key);
    expect(res.statusCode).toBe(200);
    expect(Object.keys(res.json().verifications).sort()).toEqual(['c1', 'c2', 'c3']);
    expect(res.json().billing.billedClaims).toBe(0);
    expect([control.extractCalls, control.verified]).toEqual([0, []]);
    expect(billed(key.id).length).toBe(3);
  });
});

// Every other verifying route: a repeat is verified again but billed nothing new (billing dedup
// at the meter), and it is admitted on the room left; claims it had not billed must still fit.
describe('POST /scan/deep: a repeat is re-verified, never billed twice, and never past the cap', () => {
  const deep = (key: string) => app.inject({ method: 'POST', url: '/scan/deep', headers: { 'x-api-key': key, 'content-type': 'application/json' }, payload: { text: THREE, provider: ENGINE_PROVIDER } });

  it('a repeat at the cap whose new verdicts need room is refused 402 with nothing served and no row', async () => {
    const key = customer(100);
    control.failing.add('c2'); // a provider error: c1 and c3 are billed, c2 is not
    expect((await deep(key.key)).statusCode).toBe(200);
    expect(billed(key.id).sort()).toEqual(['c1', 'c3']);
    getKeyStore().update(key.id, { claimCap: 2 });
    control.failing.clear();
    // Now c2 gets a billable verdict: one new claim, and no room for it.
    const refused = await deep(key.key);
    expect(refused.statusCode).toBe(402);
    expect(refused.json()).toMatchObject({ error: 'claim_cap_reached', cap: 2, used: 2 });
    expect(refused.body).not.toContain('"verifications"');
    expect(billed(key.id).sort()).toEqual(['c1', 'c3']);
    expect(usage(key.id)).toEqual({ used: 2, reserved: 0 });
    // With room for it, the repeat bills only c2, and says the others were billed already.
    getKeyStore().update(key.id, { claimCap: 3 });
    const ok = await deep(key.key);
    expect(ok.statusCode).toBe(200);
    expect(ok.json().billing.billedClaims).toBe(1);
    expect(billed(key.id).sort()).toEqual(['c1', 'c2', 'c3']);
  });
});

