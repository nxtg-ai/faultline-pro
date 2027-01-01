/** Texts are read in a process of their own: the same claims, a server that goes on answering, and a text that is too much refused alone. */
// Validates: GoPMO 1.18.11.41
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect, type AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { extractForFullScan, scan, splitSentences } from '@nxtg/faultline/cli/scan.js';
import { registerProvider } from '@nxtg/faultline/providers/registry.js';
import type { Claim } from '@nxtg/faultline/types.js';
import { buildServer } from '../src/server.js';
import { setReaderLimitsForTests, startTextReader, stopTextReader } from '../src/lib/text-reader.js';
import { withPlace } from '../src/lib/scan-spend.js';
import { Places, places, resetPlaces } from '../src/store/places.js';
import { getFullScanJobStore, resetFullScanJobStore } from '../src/store/full-scan-jobs.js';
import { resetScanStore } from '../src/store/scans.js';
import { resetCache } from '../src/store/cache.js';

const PROSE = Array.from({ length: 30 }, (_, i) => `The harbour of Port ${i} moved ${1000 + i * 7} tonnes in ${1990 + i}, and its cranes were rebuilt two years later. We visited it.`).join(' ');
const NAME = 'reader-fixture';
const KEY = 'reader-test-key-0001';
const env = { ...process.env };
let server: FastifyInstance;

const listed = (text: string): Claim[] => splitSentences(text).map((t, i) => ({ id: `c${i}`, text: t, type: 'fact', importance: 3 }));
const whole = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

beforeAll(async () => {
  Object.assign(process.env, { GEMINI_API_KEY: 'fixture-unused', FAULTLINE_API_KEY: KEY, FAULTLINE_KEYSTORE_FILE: 'off', FAULTLINE_FULL_JOBS_LEDGER: join(mkdtempSync(join(tmpdir(), 'reader-')), 'jobs.jsonl') });
  registerProvider(NAME, () => ({ name: NAME, modelId: 'fixture', extractClaims: async (t: string) => listed(t), extractContext: async (_: string, claims: Array<{ id: string }>) => claims.map(({ id }) => ({ id, subject: 'harbour' })), verifyClaim: async () => { throw new Error('not asked'); }, generateCritiqueAndPrompt: async () => ({ critique: '', improvedPrompt: '' }) }) as never);
  server = buildServer();
  await server.ready();
});
beforeEach(() => { startTextReader(); });
afterEach(async () => { setReaderLimitsForTests(); await stopTextReader(); resetFullScanJobStore(); resetScanStore(); resetCache(); });
afterAll(async () => { await server.close(); process.env = env; });

const post = (url: string, payload: object) => server.inject({ method: 'POST', url, headers: { 'x-api-key': KEY, 'content-type': 'application/json' }, payload });
/** How long this thread was kept from its next turn at most, while `run` runs. */
async function longestPause(run: () => Promise<unknown>): Promise<number> {
  let longest = 0;
  let last = performance.now();
  const timer = setInterval(() => { const now = performance.now(); longest = Math.max(longest, now - last); last = now; }, 5);
  await run();
  clearInterval(timer);
  return longest;
}

describe('the text reader', () => {
  it('gives the claims a scan has without it', async () => {
    const apart = await extractForFullScan(PROSE, NAME);
    await stopTextReader();
    const here = await extractForFullScan(PROSE, NAME);
    expect(apart.claims.length).toBeGreaterThan(50);
    expect(whole(apart)).toEqual(whole(here));
  });

  it('asks for the context of the sentences a scan checks, as it does without the reader (1.18.11.42)', async () => {
    const asked: string[][] = [];
    registerProvider('reader-long', () => ({
      name: 'reader-long', modelId: 'fixture',
      extractClaims: async (t: string) => listed(t).map((c, i) => ({ ...c, importance: i % 25 === 24 ? 4 : 2 })),
      extractContext: async (_: string, claims: Array<{ id: string }>) => { asked.push(claims.map((c) => c.id)); return claims.map(({ id }) => ({ id, subject: 'Output' })); },
      verifyClaim: async (c: Claim) => ({ claimId: c.id, status: 'supported', explanation: 'ok', sources: [{ title: 't', uri: 'https://e.example' }] }),
      generateCritiqueAndPrompt: async () => ({ critique: '', improvedPrompt: '' }),
    }) as never);
    const text = Array.from({ length: 200 }, (_, i) => `Output of mill ${i} rose by ${i + 3} percent in the year.`).join(' ');
    const apart = await scan(text, 'reader-long');
    const askedApart = asked.splice(0);
    await stopTextReader();
    const here = await scan(text, 'reader-long');
    expect(askedApart).toHaveLength(1);
    expect(askedApart[0]).toHaveLength(32);
    expect(asked).toEqual(askedApart);
    expect(whole(apart.claims)).toEqual(whole(here.claims));
    // A full check still asks about every one.
    startTextReader();
    asked.length = 0;
    await extractForFullScan(text, 'reader-long');
    expect(asked.flat()).toHaveLength(200);
  }, 20_000); // Starts the reader twice.

  it('refuses a text that takes too long, alone: the one that waits behind it is read', async () => {
    setReaderLimitsForTests({ ms: 400 });
    const odd = Array.from({ length: 6_000 }, (_, i) => `It ${i % 24} it ${i % 23} it ${i}. `).join('').slice(0, 50_000);
    const [refused, read] = await Promise.allSettled([extractForFullScan(odd.repeat(6), NAME), extractForFullScan('It rose 5% in May.', NAME)]);
    expect(refused).toMatchObject({ status: 'rejected', reason: { reason: 'text_too_demanding', message: expect.stringMatching(/smaller parts/) } });
    expect(read).toMatchObject({ status: 'fulfilled', value: { factClaims: 1 } });
  }, 20_000); // Starts the reader twice.

  it('refuses a text that takes too much memory, alone', async () => {
    setReaderLimitsForTests({ heapMb: 40 });
    await expect(extractForFullScan(Array.from({ length: 40_000 }, (_, i) => `Up ${i} it. `).join(''), NAME)).rejects.toMatchObject({ reason: 'text_too_demanding' });
    setReaderLimitsForTests();
    await expect(extractForFullScan('It rose 5% in May.', NAME)).resolves.toMatchObject({ factClaims: 1 });
  }, 20_000); // Starts the reader three times.

  it('leaves this process free while it reads and while the rules look at a text', async () => {
    const letters = `It rose 5%. ${'a'.repeat(49_900)}`;
    let status = 0;
    const pause = await longestPause(async () => { status = (await post('/scan', { text: letters, provider: 'mock' })).statusCode; });
    expect(status).toBe(200);
    expect(pause).toBeLessThan(700);
  }, 20_000); // The rules need seconds for this text, in the other process.
});

describe('the place of a scan', () => {
  it('is given back when the scan ends, also when it fails', async () => {
    let during = 0;
    await withPlace('a', async () => { during = places.scans.taken; }, 3);
    await expect(withPlace('a', async () => { throw new Error('no'); })).rejects.toThrow('no');
    expect(during).toBe(3);
    expect(places.scans.taken).toBe(0);
  });

  it('a scan and an estimate get one plain sentence when there is none, before a model is asked', async () => {
    resetPlaces({ scans: new Places(0) });
    for (const url of ['/scan', '/scan/full/estimate']) {
      const answer = await post(url, { text: PROSE, provider: 'mock' });
      expect(answer.statusCode).toBe(503);
      expect(answer.headers['retry-after']).toBe('60');
      expect(answer.json()).toEqual({ error: 'extraction_failed', reason: 'busy', message: 'Too much is being checked right now. Try again in a minute. Nothing was checked and nothing was charged.' });
    }
    resetPlaces();
    expect((await post('/scan', { text: PROSE, provider: 'mock' })).statusCode).toBe(200);
  });

  it('a batch takes all its places in one step or none', async () => {
    resetPlaces({ scans: new Places(3) });
    const refused = await post('/scan/batch', { texts: Array.from({ length: 4 }, (_, i) => `Port ${i} rose 5%.`), provider: 'mock' });
    expect([refused.statusCode, refused.json().reason]).toEqual([503, 'busy']);
    expect(places.scans.taken).toBe(0);
    const taken = await post('/scan/batch', { texts: ['Port 1 rose 5%.', 'Port 2 rose 5%.', 'Port 3 rose 5%.'], provider: 'mock' });
    expect(taken.json()).toMatchObject({ succeeded: 3, failed: 0 });
    expect(places.scans.taken).toBe(0);
    resetPlaces();
  });

  it('a deep scan takes a list of 2,600 results, and says what to do with a text of too many sentences', async () => {
    const list = (n: number) => Array.from({ length: n }, (_, i) => `- Port ${i} won 3-1.`).join('\n').slice(0, 50_000);
    const taken = await post('/scan/full/estimate', { text: list(2_600), provider: 'mock' });
    expect(taken.statusCode).toBe(200);
    expect(taken.json().factClaims).toBeGreaterThan(2_300);
    const refused = await post('/scan/full/estimate', { text: 'Up 5. '.repeat(8_000), provider: 'mock' });
    expect(refused.statusCode).toBe(422);
    expect(refused.json()).toMatchObject({ reason: 'text_too_demanding', message: expect.stringMatching(/^This text is too much for one check\. Send it in smaller parts\./) });
  }, 15_000);
});

describe('a caller who leaves', () => {
  /** A request on a real connection, broken off after `ms`. */
  const leave = (port: number, head: string, body: string, ms: number) => new Promise<void>((done) => {
    const socket = connect(port, '127.0.0.1', () => { socket.write(`${head}\r\n\r\n${body}`); setTimeout(() => { socket.destroy(); setTimeout(done, 60); }, ms); });
    socket.on('error', () => {});
  });
  const headOf = (url: string, length: number, key = `x-api-key: ${KEY}\r\n`) => `POST ${url} HTTP/1.1\r\nHost: x\r\ncontent-type: application/json\r\n${key}content-length: ${length}`;

  it('gives back the places of a body that never comes, of one that was sent, and of one without a key', async () => {
    const live = buildServer();
    await live.listen({ port: 0, host: '127.0.0.1' });
    const { port } = live.server.address() as AddressInfo;
    const payload = JSON.stringify({ text: PROSE, provider: 'mock' });
    await leave(port, headOf('/scan', 900_000), payload.slice(0, 500), 40);
    await leave(port, headOf('/nope', 900_000, ''), '{', 40);
    await leave(port, headOf('/scan', Buffer.byteLength(payload)), payload, 5);
    for (let i = 0; i < 100 && places.scans.taken > 0; i++) await new Promise((r) => setTimeout(r, 20));
    expect(places.bodies.taken).toBe(0);
    expect(places.scans.taken).toBe(0);
    await live.close();
  }, 15_000);
});

describe('waiting and finished deep scans', () => {
  it('hold their places, and are written as they were', async () => {
    const estimate = (await post('/scan/full/estimate', { text: PROSE, provider: 'mock' })).json();
    expect([places.quotes.taken, places.results.taken]).toEqual([1, 0]);
    const start = await server.inject({ method: 'POST', url: '/scan/full', headers: { 'x-api-key': KEY, 'content-type': 'application/json', 'idempotency-key': 'reader-job-0001' }, payload: { estimateId: estimate.estimateId } });
    expect(start.statusCode).toBe(202);
    const { jobId } = start.json();
    const poll = () => server.inject({ method: 'GET', url: `/scan/full/${jobId}`, headers: { 'x-api-key': KEY } });
    let answer = await poll();
    for (let i = 0; i < 200 && answer.json().status !== 'done'; i++) { await new Promise((r) => setTimeout(r, 25)); answer = await poll(); }
    expect(answer.headers['content-type']).toBe('application/json; charset=utf-8');
    const view = answer.json();
    expect(view).toMatchObject({ status: 'done', resultAvailable: true, factClaims: estimate.factClaims });
    expect(view.progress).toHaveLength(estimate.factClaims);
    expect(view.progress.every((p: { verdict?: { explanation?: string } }) => typeof p.verdict?.explanation === 'string')).toBe(true);
    expect(Object.keys(view.result.verifications)).toHaveLength(estimate.factClaims);
    expect([places.quotes.taken, places.results.taken]).toEqual([0, 1]);
    // Read again: it is still there, as it was.
    expect((await poll()).json()).toEqual(view);
  }, 15_000); // Runs a job.
});
