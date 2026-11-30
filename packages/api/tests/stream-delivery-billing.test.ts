// Validates: claim meter and usage-record contract (a streamed verdict bills only once delivered)
//
// A streamed verdict is billed when it is written to the caller's open socket.
// A client that disconnects while a verdict is still being verified never
// receives it, so that verdict must leave no usage row, and the claims it held
// go back to the key. Fastify's inject() cannot model a socket that closes
// mid-stream (the reply is hijacked and inject buffers the whole response), so
// these tests run a real listening server and a real HTTP client.
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { request as httpRequest, type ClientRequest } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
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

/** Verifies of the claims named here wait until the test opens their gate. */
const control = { gates: new Map<string, Promise<void>>(), unverified: new Set<string>() };

vi.mock('@nxtg/faultline/providers/registry.js', async (importOriginal) => {
  const { engineStandInRegistry } = await import('./helpers/engine-stand-in.js');
  return engineStandInRegistry(await importOriginal(), () => ({
    name: 'Stream delivery fixture',
    modelId: 'fixture-v1',
    extractClaims: async (text: string): Promise<Claim[]> =>
      text.split(/[.!?]+/).map((s) => s.trim()).filter(Boolean)
        .map((s, i) => ({ id: `c${i + 1}`, text: s, type: 'fact' as const, importance: 5 })),
    verifyClaim: async (claim: Claim): Promise<VerificationResult> => {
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
/** Server-side sockets, so a test can wait until the server has seen the client go. */
let serverSockets: Socket[];

beforeAll(() => { process.env.FAULTLINE_CUSTOMER_KEYS = 'on'; });
afterAll(() => { delete process.env.FAULTLINE_CUSTOMER_KEYS; });

beforeEach(async () => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  dir = mkdtempSync(join(tmpdir(), 'fl-stream-delivery-'));
  process.env.FAULTLINE_API_KEY = 'stream-delivery-server-key';
  process.env.FAULTLINE_CLAIM_METER = '1';
  process.env.GEMINI_API_KEY = placeholderProviderKey();
  process.env.FAULTLINE_CLAIM_METER_LEDGER = join(dir, 'claim-meter.jsonl');
  process.env.FAULTLINE_PROVIDER_SPEND_LEDGER = join(dir, 'provider-spend.jsonl');
  process.env.FAULTLINE_GROUNDING_LEDGER = join(dir, 'grounding.jsonl');
  control.gates = new Map();
  control.unverified = new Set();
  resetClaimMeter();
  resetKeyStore();
  resetRateLimiter();
  resetUsageMeter();
  resetCache();
  resetProviderSpendLedger();
  app = buildServer();
  serverSockets = [];
  app.server.on('connection', (socket: Socket) => serverSockets.push(socket));
  await app.listen({ port: 0, host: '127.0.0.1' });
});

afterEach(async () => {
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
  /** Parsed SSE events received so far. */
  events: Array<Record<string, any>>;
  ended: () => boolean;
}

/** Open GET or POST /scan/stream on a real socket and collect its events as they arrive. */
function openStream(method: 'GET' | 'POST', apiKey: string, text: string): OpenStream {
  const { port } = app.server.address() as AddressInfo;
  const body = JSON.stringify({ text, provider: ENGINE_PROVIDER });
  const path = method === 'GET' ? `/scan/stream?provider=${ENGINE_PROVIDER}&text=${encodeURIComponent(text)}` : '/scan/stream';
  const headers: Record<string, string | number> = { 'x-api-key': apiKey };
  if (method === 'POST') Object.assign(headers, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
  const req = httpRequest({ host: '127.0.0.1', port, path, method, headers });
  const stream: OpenStream = { req, events: [], ended: () => done };
  let done = false;
  let buffer = '';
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

const verdictIds = (s: OpenStream): string[] => s.events.filter((e) => e.type === 'claim_verified').map((e) => e.claim.id);

/** The claim ids with a usage row for `keyId`. */
function billedClaims(keyId: string): string[] {
  return getClaimMeter().page(0, 1000).records.filter((r) => r.keyId === keyId && r.kind === 'usage').map((r) => r.claimId).sort();
}

const metered = () => getKeyStore().create('customer', ['scan'], undefined, { metered: true, claimCap: 100 });
const THREE = 'First checkable fact. Second checkable fact. Third checkable fact.';

describe.each(['GET', 'POST'] as const)('%s /scan/stream bills only verdicts written to an open socket', (method) => {
  it('a verdict still being verified when the client disconnects leaves no usage row', async () => {
    const key = metered();
    const openC2 = gate('c2');
    const s = openStream(method, key.key, 'First checkable fact. Second checkable fact.');
    await until(() => verdictIds(s).includes('c1'), 'c1 to arrive');
    // c1 is billed as soon as it is written, while c2 is still being verified.
    await until(() => billedClaims(key.id).length > 0, 'c1 to be billed');
    expect(billedClaims(key.id)).toEqual(['c1']);
    s.req.destroy();
    // The server must have seen the close before c2's verdict exists.
    await until(() => serverSockets.length > 0 && serverSockets.every((sock) => sock.destroyed), 'the server to see the disconnect');
    openC2();
    await until(() => getClaimMeter().reservedFor(key.id) === 0, 'the stream to finish and release');
    // Settle any commit still queued behind the release.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(verdictIds(s)).toEqual(['c1']);
    expect(billedClaims(key.id)).toEqual(['c1']);
    expect(getClaimMeter().usageFor(key.id).used).toBe(1);
    expect(getClaimMeter().reservedFor(key.id)).toBe(0);
  });

  it('a client that disconnects before any verdict arrived is billed nothing and counts no scan', async () => {
    const key = metered();
    const openC1 = gate('c1');
    const openC2 = gate('c2');
    const s = openStream(method, key.key, 'First checkable fact. Second checkable fact.');
    await until(() => getClaimMeter().reservedFor(key.id) > 0, 'the stream to reserve');
    s.req.destroy();
    await until(() => serverSockets.length > 0 && serverSockets.every((sock) => sock.destroyed), 'the server to see the disconnect');
    openC1();
    openC2();
    await until(() => getClaimMeter().reservedFor(key.id) === 0, 'the stream to finish and release');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(verdictIds(s)).toEqual([]);
    expect(billedClaims(key.id)).toEqual([]);
    expect(getUsageMeter().getMonthlyCount(key.id)).toBe(0);
  });

  it('a full stream bills every delivered verdict', async () => {
    const key = metered();
    const s = openStream(method, key.key, THREE);
    await until(s.ended, 'the stream to end');
    expect(verdictIds(s).sort()).toEqual(['c1', 'c2', 'c3']);
    expect(s.events.at(-1)?.type).toBe('complete');
    expect(billedClaims(key.id)).toEqual(['c1', 'c2', 'c3']);
    expect(getUsageMeter().getMonthlyCount(key.id)).toBe(1);
    expect(getClaimMeter().reservedFor(key.id)).toBe(0);
  });

  it('a client that disconnects after every billable verdict arrived is billed for all of them', async () => {
    const key = metered();
    // A fourth claim, unbillable, keeps the scan running after the client leaves.
    control.unverified.add('c4');
    const openC4 = gate('c4');
    const s = openStream(method, key.key, `${THREE} Fourth checkable fact.`);
    await until(() => verdictIds(s).length === 3, 'every billable verdict to arrive');
    s.req.destroy();
    await until(() => serverSockets.length > 0 && serverSockets.every((sock) => sock.destroyed), 'the server to see the disconnect');
    openC4();
    await until(() => getClaimMeter().reservedFor(key.id) === 0, 'the stream to finish and release');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(billedClaims(key.id)).toEqual(['c1', 'c2', 'c3']);
  });
});
