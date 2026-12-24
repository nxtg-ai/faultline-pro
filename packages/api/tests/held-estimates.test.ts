/** Held estimates stay within their memory, however many there are: ordinary texts and texts of many short sentences. */
// Validates: NEXUS N-234 follow-up, GoPMO 1.18.11.41
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Claim } from '@nxtg/faultline/types.js';
import { extractForFullScan, splitSentences } from '@nxtg/faultline/cli/scan.js';
import { registerProvider } from '@nxtg/faultline/providers/registry.js';
import { ESTIMATE_TTL_MS, estimateBytes, getFullScanJobStore, MAX_ESTIMATE_BYTES, resetFullScanJobStore } from '../src/store/full-scan-jobs.js';

const NAME = 'held-estimates-fixture';
let said: Claim[] = [];
let gc: () => void;
let savedKey: string | undefined;

beforeAll(() => {
  savedKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = 'fixture-unused';
  process.env.FAULTLINE_FULL_JOBS_LEDGER = join(mkdtempSync(join(tmpdir(), 'held-')), 'jobs.jsonl');
  setFlagsFromString('--expose_gc');
  gc = runInNewContext('gc') as () => void;
  registerProvider(NAME, () => ({ name: NAME, modelId: 'fixture', extractClaims: async () => said.map((c) => ({ ...c })), verifyClaim: async () => { throw new Error('not asked'); }, generateCritiqueAndPrompt: async () => ({ critique: '', improvedPrompt: '' }) }) as never);
});
afterAll(() => { if (savedKey === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = savedKey; });
afterEach(() => { said = []; resetFullScanJobStore(); });

/** Ordinary prose of about `chars` characters, no two texts the same. */
const prose = (n: number, chars: number): string => {
  let text = `Edition ${n}. `;
  for (let i = 0; text.length < chars; i++) text += `The harbour of Port ${i % 40} moved ${1000 + i * 7} tonnes in ${1990 + (i % 30)}, and its cranes were rebuilt two years later. `;
  return text;
};
const repeated = (n: number, chars: number): string => {
  let text = `Edition ${n} is out. `;
  for (let i = 0; text.length < chars; i++) text += i % 3 === 2 ? `Up 5 a${i}. ` : 'Up 5. ';
  return text;
};
async function hold(text: string): Promise<string> {
  said = splitSentences(text).map((t, i): Claim => ({ id: `c${i}`, text: t, type: 'fact', importance: 3 }));
  const { claims, factClaims, notCheckable, units } = await extractForFullScan(text, NAME);
  return getFullScanJobStore().createEstimate({ keyId: 'k', userRef: 'u', provider: NAME, claims, text, factClaims, notCheckable, units }).estimateId;
}
async function heap(): Promise<number> {
  for (let i = 0; i < 3; i++) { gc(); await new Promise((done) => setTimeout(done, 10)); }
  const { heapUsed, arrayBuffers } = process.memoryUsage();
  return heapUsed + arrayBuffers;
}

describe('held estimates', () => {
  it('forty ordinary texts of 20,000 characters take less than half a megabyte each, and all are held', async () => {
    await hold(prose(-1, 20_000));
    const before = await heap();
    const ids: string[] = [];
    for (let i = 0; i < 40; i++) ids.push(await hold(prose(i, 20_000)));
    said = [];
    expect(await heap() - before).toBeLessThan(40 * 500_000);
    expect(ids.every((id) => getFullScanJobStore().getEstimate(id) !== undefined)).toBe(true);
  }, 20_000); // Forty extractions.

  it('texts of many short sentences push out the oldest before they take more than the limit', async () => {
    await hold(repeated(-1, 20_000));
    const before = await heap();
    const ids: string[] = [];
    for (let i = 0; i < 30; i++) ids.push(await hold(repeated(i, 20_000)));
    said = [];
    expect(await heap() - before).toBeLessThan(MAX_ESTIMATE_BYTES);
    const held = ids.map((id) => getFullScanJobStore().getEstimate(id)).filter((e) => e !== undefined);
    expect(held.length).toBeGreaterThan(5);
    expect(held.length).toBeLessThan(30);
    expect(held.at(-1)!.estimateId).toBe(ids.at(-1));
    expect(held.reduce((sum, e) => sum + estimateBytes(e), 0)).toBeLessThanOrEqual(MAX_ESTIMATE_BYTES);
  }, 20_000); // Thirty extractions.

  // Sentences that stand 16 times are held as lists, 17 times are gathered (cli/scan.ts).
  it.each([1, 2, 16, 17])('counts at least what an estimate takes when each sentence stands %i times', async (times) => {
    const text = (n: number): string => {
      let out = `Edition ${n} is out. `;
      for (let i = 0; out.length < 20_000; i++) out += `Up a${i % 100}b${Math.floor(i / 100)}. `.repeat(times);
      return out;
    };
    await hold(text(-1));
    const before = await heap();
    const start = getFullScanJobStore().estimateBytesHeld();
    for (let i = 0; i < 6; i++) await hold(text(i));
    said = [];
    const taken = await heap() - before;
    expect(taken).toBeGreaterThan(6 * 40_000);
    expect(taken).toBeLessThanOrEqual(getFullScanJobStore().estimateBytesHeld() - start + 300_000);
  }, 20_000); // Seven extractions.

  it('an estimate counts the same when it is dropped as when it was added, also after a job took its claims', () => {
    const store = getFullScanJobStore();
    const text = 'Cranes rose in May. '.repeat(50);
    const claims: Claim[] = [{ id: 'c1', text: 'Cranes rose in May.', type: 'fact', importance: 3 }];
    const start = Date.now();
    const make = () => store.createEstimate({ keyId: 'k', userRef: 'u', provider: NAME, claims: [...claims], text, factClaims: 1, notCheckable: 0, units: 1 }, start);
    const one = make();
    const each = store.estimateBytesHeld();
    expect(each).toBe(estimateBytes({ text, claims }));
    for (let i = 0; i < 20; i++) store.finish(store.startJob(make(), { idempotencyKey: `i${i}`, tier: 'pro', spendCapTier: 'pro' }, start), 'stopped');
    one.claims!.push(...claims);
    expect(store.estimateBytesHeld()).toBeGreaterThan(each);
    expect(store.estimateBytesHeld()).toBeLessThan(2 * each + 20 * 20_000);
    expect(store.getEstimate(one.estimateId, start + ESTIMATE_TTL_MS)).toBeUndefined();
    make();
    // Ten minutes after the last pruning, expired estimates go.
    store.createEstimate({ keyId: 'k', userRef: 'u', provider: NAME, claims: [], text: '', factClaims: 0, notCheckable: 0, units: 0 }, start + 2 * ESTIMATE_TTL_MS);
    expect(store.estimateBytesHeld()).toBe(estimateBytes({ text: '', claims: [] }));
  });

  it('counts a claim that gathers its sentences without gathering them', () => {
    let gathered = 0;
    const claim = { id: 'c1', text: 'Up 5.', type: 'fact', importance: 3, get sourceSentences() { gathered++; return []; } } as Claim;
    const plain: Claim = { id: 'c1', text: 'Up 5.', type: 'fact', importance: 3, sourceSentences: [] };
    const text = 'Up 5. '.repeat(100);
    expect(estimateBytes({ text, claims: [claim] })).toBeGreaterThan(estimateBytes({ text, claims: [plain] }) + 20 * text.length);
    expect(gathered).toBe(0);
  });

  it('counts context and citation', () => {
    const claim: Claim = { id: 'c1', text: 'It rose.', type: 'fact', importance: 3 };
    const bare = estimateBytes({ text: '', claims: [claim] });
    expect(estimateBytes({ text: '', claims: [{ ...claim, context: { subject: 'x'.repeat(1000) } }] })).toBeGreaterThan(bare + 1000);
    expect(estimateBytes({ text: '', claims: [{ ...claim, citation: { raw: 'x'.repeat(1000) } }] })).toBeGreaterThan(bare + 1000);
    expect(estimateBytes({ text: '', claims: [{ ...claim, text: 'М'.repeat(1000) }] })).toBeGreaterThan(bare + 1900);
    expect(estimateBytes({ text: undefined, claims: undefined })).toBeLessThan(20_000);
  });
});
