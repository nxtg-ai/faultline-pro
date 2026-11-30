// Validates: claim meter and usage-record contract (M1: a stream on a metered key sends its 200
// only once the first billable commit outcome is known)
//
// On a metered key, GET and POST /scan/stream hold the 200, the SSE headers and every event
// until the first billable verdict's usage row is written (or the scan ends). A usage row
// that fails before anything was sent is a plain 503 {"error":"ledger_unavailable"}; one that
// fails after the stream began ends it with an error event carrying code ledger_unavailable.
// An unmetered stream is unchanged: its headers reach the client with its first write.
// inject() buffers a hijacked reply, so these tests run a real listening server and client.
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { request as httpRequest, type ClientRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { appendFileSync, mkdtempSync, rmSync } from 'node:fs';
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

/** Verifies of the claims named here wait until the test opens their gate. */
const control = { gates: new Map<string, Promise<void>>(), unverified: new Set<string>(), verifyCalls: 0 };

vi.mock('@nxtg/faultline/providers/registry.js', async (importOriginal) => {
  const { engineStandInRegistry } = await import('./helpers/engine-stand-in.js');
  return engineStandInRegistry(await importOriginal(), () => ({
    name: 'Stream header fixture',
    modelId: 'fixture-v1',
    extractClaims: async (text: string): Promise<Claim[]> =>
      text.split(/[.!?]+/).map((s) => s.trim()).filter(Boolean)
        .map((s, i) => ({ id: `c${i + 1}`, text: s, type: 'fact' as const, importance: 5 })),
    verifyClaim: async (claim: Claim): Promise<VerificationResult> => {
      control.verifyCalls += 1;
      const gate = control.gates.get(claim.id);
      if (gate) await gate;
      if (control.unverified.has(claim.id)) return { claimId: claim.id, status: 'unverified', explanation: 'no source', sources: [] };
      return { claimId: claim.id, status: 'supported', explanation: 'ok', sources: ONE_SOURCE };
    },
    generateCritiqueAndPrompt: async () => ({ critique: '', improvedPrompt: '' }),
  }));
});

const ENV_KEYS = ['GEMINI_API_KEY', 'FAULTLINE_API_KEY', 'FAULTLINE_CLAIM_METER', 'FAULTLINE_CLAIM_METER_LEDGER',
  'FAULTLINE_PROVIDER_SPEND_LEDGER', 'FAULTLINE_GROUNDING_LEDGER'];
let saved: Record<string, string | undefined>;
let dir: string;
let app: FastifyInstance;

beforeAll(() => { process.env.FAULTLINE_CUSTOMER_KEYS = 'on'; });
afterAll(() => { delete process.env.FAULTLINE_CUSTOMER_KEYS; });

beforeEach(async () => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  dir = mkdtempSync(join(tmpdir(), 'fl-stream-headers-'));
  process.env.FAULTLINE_API_KEY = 'stream-headers-server-key';
  process.env.FAULTLINE_CLAIM_METER = '1';
  process.env.GEMINI_API_KEY = placeholderProviderKey();
  process.env.FAULTLINE_CLAIM_METER_LEDGER = join(dir, 'claim-meter.jsonl');
  process.env.FAULTLINE_PROVIDER_SPEND_LEDGER = join(dir, 'provider-spend.jsonl');
  process.env.FAULTLINE_GROUNDING_LEDGER = join(dir, 'grounding.jsonl');
  Object.assign(control, { gates: new Map(), unverified: new Set(), verifyCalls: 0 });
  resetClaimMeter();
  resetKeyStore();
  resetRateLimiter();
  resetUsageMeter();
  resetCache();
  resetProviderSpendLedger();
  app = buildServer();
  await app.listen({ port: 0, host: '127.0.0.1' });
});

afterEach(async () => {
  setClaimMeterAppendForTests(null);
  control.gates = new Map();
  await app.close();
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  resetClaimMeter();
  resetKeyStore();
  rmSync(dir, { recursive: true, force: true });
});

async function until(check: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out waiting for ${label}`);
}

/** Hold the verify of `claimId` until the returned function is called. */
function gate(claimId: string): () => void {
  let open!: () => void;
  control.gates.set(claimId, new Promise<void>((resolve) => { open = resolve; }));
  return () => open();
}

interface OpenStream {
  req: ClientRequest;
  /** Status and content type once the response head arrived; null before. */
  head: { status: number; contentType: string } | null;
  events: Array<Record<string, any>>;
  body: string;
  ended: () => boolean;
}

/** Open GET or POST /scan/stream on a real socket; record when its head arrives and what it sends. */
function openStream(method: 'GET' | 'POST', apiKey: string, text: string): OpenStream {
  const { port } = app.server.address() as AddressInfo;
  const body = JSON.stringify({ text, provider: ENGINE_PROVIDER });
  const path = method === 'GET' ? `/scan/stream?provider=${ENGINE_PROVIDER}&text=${encodeURIComponent(text)}` : '/scan/stream';
  const headers: Record<string, string | number> = { 'x-api-key': apiKey };
  if (method === 'POST') Object.assign(headers, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
  const req = httpRequest({ host: '127.0.0.1', port, path, method, headers });
  let done = false;
  const stream: OpenStream = { req, head: null, events: [], body: '', ended: () => done };
  let buffer = '';
  req.on('error', () => {});
  req.on('response', (res) => {
    stream.head = { status: res.statusCode ?? 0, contentType: String(res.headers['content-type'] ?? '') };
    res.setEncoding('utf8');
    res.on('data', (chunk: string) => {
      stream.body += chunk;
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

const types = (s: OpenStream): string[] => s.events.map((e) => e.type as string);
const metered = () => getKeyStore().create('metered', ['scan'], undefined, { metered: true, claimCap: 100 });
const unmetered = () => getKeyStore().create('unmetered', ['scan'], undefined, { metered: false });
const TWO = 'First checkable fact. Second checkable fact.';
const settle = () => new Promise((resolve) => setTimeout(resolve, 60));

describe.each(['GET', 'POST'] as const)('%s /scan/stream: success headers and the first billable commit (M1)', (method) => {
  it('on a metered key, no 200 and no event reach the client until the first billable verdict is recorded', async () => {
    const key = metered();
    control.unverified.add('c1'); // not billable: produced first, held
    const openC2 = gate('c2');
    const s = openStream(method, key.key, TWO);
    await until(() => control.verifyCalls >= 2, 'both verifies to start');
    await settle();
    expect(s.head).toBeNull();
    expect(s.events).toEqual([]);
    openC2();
    await until(() => s.ended(), 'the stream to end');
    expect(s.head).toEqual({ status: 200, contentType: 'text/event-stream' });
    expect(types(s)).toEqual(['start', 'claim_verified', 'claim_verified', 'complete']);
    expect(getClaimMeter().usageFor(key.id).used).toBe(1);
  });

  it('on an unmetered key, the 200 and the first events reach the client as they are produced, as before', async () => {
    const key = unmetered();
    control.unverified.add('c1');
    const openC2 = gate('c2');
    const s = openStream(method, key.key, TWO);
    await until(() => s.events.length >= 2, 'the first events');
    expect(s.head).toEqual({ status: 200, contentType: 'text/event-stream' });
    expect(types(s)).toEqual(['start', 'claim_verified']);
    openC2();
    await until(() => s.ended(), 'the stream to end');
    expect(types(s)).toEqual(['start', 'claim_verified', 'claim_verified', 'complete']);
    expect(getClaimMeter().usageFor(key.id).used).toBe(0);
  });

  it('a usage row that fails before anything was sent is a plain 503 ledger_unavailable, not a 200 stream', async () => {
    const key = metered();
    control.unverified.add('c1'); // held, then dropped with the 503
    setClaimMeterAppendForTests(() => { throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' }); });
    const s = openStream(method, key.key, TWO);
    await until(() => s.ended(), 'the response to end');
    expect(s.head?.status).toBe(503);
    expect(s.head?.contentType).toMatch(/^application\/json/);
    expect(JSON.parse(s.body)).toEqual({ error: 'ledger_unavailable' });
    expect(getClaimMeter().usageFor(key.id).used).toBe(0);
    expect(getClaimMeter().reservedFor(key.id)).toBe(0);
  });

  it('a usage row that fails after the stream began ends it with an error event coded ledger_unavailable', async () => {
    const key = metered();
    const openC2 = gate('c2');
    // c1's frame lands; every later append fails.
    let frames = 0;
    setClaimMeterAppendForTests((path, data) => {
      frames += 1;
      if (frames > 1) throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
      appendFileSync(path, data);
    });
    const s = openStream(method, key.key, TWO);
    await until(() => s.events.some((e) => e.type === 'claim_verified'), 'c1 to arrive');
    expect(s.head).toEqual({ status: 200, contentType: 'text/event-stream' });
    openC2();
    await until(() => s.ended(), 'the stream to end');
    expect(types(s)).toEqual(['start', 'claim_verified', 'error']);
    expect(s.events[1].claim.id).toBe('c1');
    expect(s.events[2]).toMatchObject({ type: 'error', error: 'ledger_unavailable', code: 'ledger_unavailable' });
    expect(getClaimMeter().usageFor(key.id).used).toBe(1);
    expect(getClaimMeter().reservedFor(key.id)).toBe(0);
  });

  // Rule 2 (docs/billing-event.md): billing never depends on delivery. A verdict recorded after
  // the client went away is billed; nothing is voided for it.
  it('a verdict recorded after the client disconnected mid-stream is billed, and nothing stays held', async () => {
    const key = metered();
    const openC2 = gate('c2');
    const s = openStream(method, key.key, TWO);
    await until(() => s.events.some((e) => e.type === 'claim_verified'), 'c1 to arrive');
    s.req.destroy();
    await settle();
    openC2();
    await until(() => getClaimMeter().usageFor(key.id).used === 2 && getClaimMeter().reservedFor(key.id) === 0, 'c2 to be recorded and the hold released');
    expect(getClaimMeter().page(0, 100).records.filter((r) => r.keyId === key.id).map((r) => [r.kind, r.claimId])).toEqual([['usage', 'c1'], ['usage', 'c2']]);
  });

  it('a client that disconnects while the headers are held: the verdict is still recorded and billed, and the server keeps serving', async () => {
    const key = metered();
    control.unverified.add('c1');
    const openC2 = gate('c2');
    const s = openStream(method, key.key, TWO);
    await until(() => control.verifyCalls >= 2, 'both verifies to start');
    expect(s.head).toBeNull();
    s.req.destroy();
    await settle();
    openC2();
    await until(() => getClaimMeter().usageFor(key.id).used === 1 && getClaimMeter().reservedFor(key.id) === 0, 'c2 to be recorded and the hold released');
    // The opened-then-dead reply broke nothing: the next stream on the same server completes.
    control.unverified.clear();
    const next = openStream(method, key.key, 'Third checkable fact.');
    await until(() => next.ended(), 'the next stream to end');
    expect(next.head?.status).toBe(200);
    expect(types(next)).toEqual(['start', 'claim_verified', 'complete']);
    expect(getClaimMeter().usageFor(key.id).used).toBe(2);
  });
});
