// Validates: prereg G0 §6 (docs/research/2026-10-02-prereg-verdict-accuracy-g0-v1.md): admin verify-only route
/**
 * POST /admin/verify-claims — the verify step alone, for the verdict-accuracy run.
 *
 * The Gemini SDK is mocked at the module boundary (the codebase convention), so
 * the REAL path runs underneath: registry → gemini provider → geminiService
 * .verifyClaim → recordUsage → the route's captureUsage → buildManagedCostEvent →
 * provider-spend ledger, and the process-wide observer → grounding-allowance
 * ledger. No network call and no real provider is reachable from this file.
 *
 * Sentinels in the mocked grounded reply (explanation and source title) let the
 * tests prove that no grounded text reaches the wire (Google grounding terms).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { requestKind, type GeminiRequest } from '../../cli/tests/gemini-search-judge.js';
import type { FastifyInstance } from 'fastify';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const sdk = vi.hoisted(() => ({ calls: 0, kinds: [] as string[], inFlight: 0, maxInFlight: 0 }));

const EXPLANATION_SENTINEL = 'GROUNDED-EXPLANATION-SENTINEL';
const SOURCE_SENTINEL = 'SOURCE-TITLE-SENTINEL';
const FINDINGS_SENTINEL = 'SEARCH-FINDINGS-SENTINEL';

vi.mock('@google/genai', () => ({
  GoogleGenAI: class {
    models = {
      generateContent: async (params: GeminiRequest) => {
        const kind = requestKind(params);
        sdk.calls += 1;
        sdk.kinds.push(kind);
        sdk.inFlight += 1;
        sdk.maxInFlight = Math.max(sdk.maxInFlight, sdk.inFlight);
        await new Promise((resolve) => setTimeout(resolve, 5));
        sdk.inFlight -= 1;
        const prompt = String(params.contents);
        if (prompt.includes('THROW-ME')) throw new Error('503 model overloaded');
        if (kind === 'search') {
          // 'TOKENS-<in>-<out>' in a claim sets its search's token counts (default 100 in, 20 out).
          const tokens = /TOKENS-(\d+)-(\d+)/.exec(prompt);
          return {
            text: FINDINGS_SENTINEL,
            usageMetadata: {
              promptTokenCount: tokens ? Number(tokens[1]) : 100,
              candidatesTokenCount: tokens ? Number(tokens[2]) : 20,
            },
            candidates: [{
              // The findings look whole, but the provider stopped at the output ceiling.
              finishReason: prompt.includes('SEARCH-CUT-OFF') ? 'MAX_TOKENS' : 'STOP',
              groundingMetadata: {
                groundingChunks: prompt.includes('NO-SOURCE') ? [] : [{ web: { title: SOURCE_SENTINEL, uri: 'https://example.com/sentinel' } }],
              },
            }],
          };
        }
        // The judge's own token counts, so a cost that leaves out either request shows.
        const judged = { usageMetadata: { promptTokenCount: 70, candidatesTokenCount: 10 }, candidates: [{ finishReason: 'STOP' }] };
        if (prompt.includes('JUDGE-FAILS')) throw new Error('503 model overloaded');
        if (prompt.includes('JUDGE-CUT-OFF')) {
          // A complete-looking verdict, but the provider stopped at the output ceiling.
          return { ...judged, candidates: [{ finishReason: 'MAX_TOKENS' }], text: JSON.stringify({ status: 'supported', explanation: EXPLANATION_SENTINEL }) };
        }
        if (prompt.includes('NOT-JSON')) {
          return { ...judged, text: `The evidence is thin. ${EXPLANATION_SENTINEL}` };
        }
        if (prompt.includes('NOT-ADDRESSED')) {
          // The judge says the sources it found are not about the claim (GoPMO 1.18.11.7.19).
          return { ...judged, text: JSON.stringify({ status: 'contradicted', sourcesAddressClaim: false, explanation: EXPLANATION_SENTINEL }) };
        }
        const status = prompt.includes('FALSE-CLAIM') ? 'contradicted' : prompt.includes('NO-VERDICT') ? 'unverified' : 'supported';
        return { ...judged, text: JSON.stringify({ status, explanation: EXPLANATION_SENTINEL }) };
      },
    };
  },
}));

import { buildServer } from '../src/server.js';
import { resetKeyStore, getKeyStore } from '../src/store/keys.js';
import { resetRateLimiter } from '../src/store/ratelimit.js';
import { getCostStore, buildManagedCostEvent, scanCostLogRow } from '../src/store/costs.js';
import { recordProviderSpend, resetProviderSpendLedger } from '../src/store/provider-spend.js';
import {
  getGroundingAllowanceStatus,
  resetGroundingAllowanceLedger,
} from '../src/store/grounding-allowance.js';

const ADMIN_KEY = 'test-admin-key-verify-claims';
const ENV_KEYS = [
  'FAULTLINE_API_KEY',
  'GEMINI_API_KEY',
  'FAULTLINE_GROUNDING_LEDGER',
  'FAULTLINE_PROVIDER_SPEND_LEDGER',
  'FAULTLINE_PROVIDER_SPEND_CAP',
  'FAULTLINE_PROVIDER_SPEND_CAP_USD',
];

let savedEnv: Record<string, string | undefined>;
let tmpDir: string;
let spendLedger: string;
let server: FastifyInstance;

type ClaimInput = { id: string; text: string };

/** A claim's mocked search: 100 in, 20 out, one grounded prompt. */
const SEARCH_LEG = {
  provider: 'gemini', model: 'gemini-3.5-flash-lite', callType: 'grounded-retrieve:gemini',
  inputTokens: 100, outputTokens: 20, isGrounding: true,
};
/** Its judge: 70 in, 10 out, no search tool, so no grounding fee. */
const JUDGE_LEG = {
  provider: 'gemini', model: 'gemini-3.5-flash-lite', callType: 'grounded-verify:gemini',
  inputTokens: 70, outputTokens: 10, isGrounding: false,
};
// USD per million tokens 0.30 in and 2.50 out, and 0.014 for the search query.
const SEARCH_USAGE = {
  inputTokens: 100, outputTokens: 20, groundingCalls: 1, googleGroundingCalls: 1,
  costUsd: expect.closeTo((100 * 0.30 + 20 * 2.50) / 1_000_000 + 0.014, 10), priced: true,
};
/** One checked claim is both requests: 170 in, 30 out, and still one grounded prompt. */
const GEMINI_USAGE = {
  inputTokens: 170, outputTokens: 30, groundingCalls: 1, googleGroundingCalls: 1,
  costUsd: expect.closeTo((170 * 0.30 + 30 * 2.50) / 1_000_000 + 0.014, 10), priced: true,
};
const UNPRICED_USAGE = { inputTokens: 0, outputTokens: 0, groundingCalls: 0, googleGroundingCalls: 0, costUsd: 0, priced: false };

function claims(n: number, text = 'The Eiffel Tower is in Paris.'): ClaimInput[] {
  return Array.from({ length: n }, (_, i) => ({ id: String(i), text }));
}

/** `key: null` sends no x-api-key header at all. */
function post(payload: unknown, key: string | null = ADMIN_KEY) {
  return server.inject({
    method: 'POST',
    url: '/admin/verify-claims',
    headers: { 'content-type': 'application/json', ...(key === null ? {} : { 'x-api-key': key }) },
    payload: payload as Record<string, unknown>,
  });
}

function spendRows(): Array<Record<string, unknown>> {
  if (!existsSync(spendLedger)) return [];
  return readFileSync(spendLedger, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

/** Every object key anywhere in a JSON value. */
function allKeys(value: unknown, into: Set<string> = new Set()): Set<string> {
  if (Array.isArray(value)) value.forEach((v) => allKeys(v, into));
  else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      into.add(k);
      allKeys(v, into);
    }
  }
  return into;
}

beforeEach(async () => {
  savedEnv = {};
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  for (const k of ENV_KEYS) delete process.env[k];
  tmpDir = mkdtempSync(join(tmpdir(), 'fl-admin-verify-'));
  spendLedger = join(tmpDir, 'provider-spend.jsonl');
  process.env.FAULTLINE_API_KEY = ADMIN_KEY;
  process.env.GEMINI_API_KEY = 'test-gemini';
  process.env.FAULTLINE_GROUNDING_LEDGER = join(tmpDir, 'grounding-prompts.jsonl');
  process.env.FAULTLINE_PROVIDER_SPEND_LEDGER = spendLedger;
  resetGroundingAllowanceLedger();
  resetProviderSpendLedger();
  resetKeyStore();
  resetRateLimiter();
  getCostStore().reset();
  sdk.calls = 0;
  sdk.kinds = [];
  sdk.inFlight = 0;
  sdk.maxInFlight = 0;
  server = buildServer();
  await server.ready();
});

afterEach(async () => {
  await server.close();
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  resetGroundingAllowanceLedger();
  resetProviderSpendLedger();
  rmSync(tmpDir, { recursive: true, force: true });
});

describe('POST /admin/verify-claims — access (requireAdmin)', () => {
  it('refuses a request with no key (403) and never calls the provider', async () => {
    const res = await post({ claims: claims(1) }, null);
    expect(res.statusCode).toBe(403);
    expect(sdk.calls).toBe(0);
  });

  it('refuses a valid non-admin key (403) and never calls the provider', async () => {
    const key = getKeyStore().create('Pro Key', ['pro', 'scan']);
    const res = await post({ claims: claims(1) }, key.key);
    expect(res.statusCode).toBe(403);
    expect(sdk.calls).toBe(0);
  });

  it('refuses a wrong key (403)', async () => {
    const res = await post({ claims: claims(1) }, 'not-the-admin-key');
    expect(res.statusCode).toBe(403);
    expect(sdk.calls).toBe(0);
  });

  it('accepts a keystore key holding the admin permission', async () => {
    const key = getKeyStore().create('Ops', ['admin']);
    const res = await post({ claims: claims(1) }, key.key);
    expect(res.statusCode).toBe(200);
  });
});

describe('POST /admin/verify-claims — body validation', () => {
  it('rejects more than 25 claims with 400 before any provider call', async () => {
    const res = await post({ claims: claims(26) });
    expect(res.statusCode).toBe(400);
    expect(sdk.calls).toBe(0);
  });

  it('accepts exactly 25 claims', async () => {
    const res = await post({ claims: claims(25) });
    expect(res.statusCode).toBe(200);
    expect(res.json().results).toHaveLength(25);
  });

  it('rejects a missing or empty claim list, a claim over 2,000 chars, a missing id or text, and an unknown provider', async () => {
    const bodies = [
      {},
      { claims: [] },
      { claims: [{ id: '0', text: 'x'.repeat(2001) }] },
      { claims: [{ id: '0', text: '' }] },
      { claims: [{ text: 'no id' }] },
      { claims: [{ id: '0' }] },
      { claims: claims(1), provider: 'not-a-provider' },
    ];
    for (const body of bodies) {
      const res = await post(body);
      expect(res.statusCode, JSON.stringify(body).slice(0, 80)).toBe(400);
    }
    expect(sdk.calls).toBe(0);
  });

  it('drops unknown fields (Fastify removeAdditional, as on /scan): consensus cannot be switched on', async () => {
    const res = await post({
      claims: [{ id: '0', text: 'ok', explanation: 'caller text' }],
      pipelineConfig: { consensus: true },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().provider).toBe('gemini');
    expect(res.body).not.toContain('caller text');
    // One claim is one search and one judge; a consensus run would send more.
    expect(sdk.kinds).toEqual(['search', 'judge']);
  });

  it('accepts a claim of exactly 2,000 chars', async () => {
    const res = await post({ claims: [{ id: '0', text: 'x'.repeat(2000) }] });
    expect(res.statusCode).toBe(200);
  });

  it('rejects duplicate claim ids with 400 before any provider call', async () => {
    const res = await post({ claims: [{ id: '7', text: 'a' }, { id: '7', text: 'b' }] });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('duplicate_claim_id');
    expect(sdk.calls).toBe(0);
  });

  it('answers 503 provider_not_configured when the provider key is missing, without calling it', async () => {
    delete process.env.GEMINI_API_KEY;
    const res = await post({ claims: claims(1) });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ error: 'provider_not_configured', provider: 'gemini' });
    expect(sdk.calls).toBe(0);
  });
});

describe('POST /admin/verify-claims — verdicts, flags, and nothing grounded on the wire', () => {
  it('defaults to the production provider (gemini) and returns one row per claim in order', async () => {
    const res = await post({
      claims: [
        { id: '10', text: 'A FALSE-CLAIM about the moon.' },
        { id: '11', text: 'Water boils at 100 C at sea level.' },
      ],
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.provider).toBe('gemini');
    expect(body.results).toEqual([
      { id: '10', status: 'contradicted', apiError: false, parseFallback: false, noSourceAbstain: false, notCheckable: false, apiErrorReason: null, model: 'gemini-3.5-flash-lite', judgeModel: 'gemini-3.5-flash-lite', judgeFallback: false, sourcesCount: 1, usage: GEMINI_USAGE },
      { id: '11', status: 'supported', apiError: false, parseFallback: false, noSourceAbstain: false, notCheckable: false, apiErrorReason: null, model: 'gemini-3.5-flash-lite', judgeModel: 'gemini-3.5-flash-lite', judgeFallback: false, sourcesCount: 1, usage: GEMINI_USAGE },
    ]);
    // Two claims, a search and a judge for each.
    expect([...sdk.kinds].sort()).toEqual(['judge', 'judge', 'search', 'search']);
  });

  // Since 2026-10-16 (al:5b18840b0116047a item c) an unreadable reply is no verdict: apiError, never 'mixed'.
  it('reports a non-JSON model reply as apiError with parseFallback, never as mixed', async () => {
    const res = await post({ claims: [{ id: '3', text: 'NOT-JSON reply please.' }] });
    expect(res.json().results[0]).toEqual({
      id: '3', status: 'unverified', apiError: true, parseFallback: true, noSourceAbstain: false, notCheckable: false, apiErrorReason: 'provider_unparseable', model: null, judgeModel: null, judgeFallback: false, sourcesCount: 0,
      // The unreadable reply still spent tokens, so it is priced.
      usage: GEMINI_USAGE,
    });
  });

  it.each([
    // A cut-off search stops there, so only the search is priced; a cut-off judge has spent both requests.
    ['search', 'SEARCH-CUT-OFF reply.', SEARCH_USAGE], ['judge', 'JUDGE-CUT-OFF reply.', GEMINI_USAGE],
  ])('labels a %s reply cut off at the output ceiling output_truncated, never a verdict (GoPMO 1.18.11.7.18)', async (_kind, text, usage) => {
    const res = await post({ claims: [{ id: '6', text }] });
    expect(res.json().results[0]).toEqual({
      id: '6', status: 'unverified', apiError: true, parseFallback: false, noSourceAbstain: false, notCheckable: false, apiErrorReason: 'output_truncated', model: null, judgeModel: null, judgeFallback: false, sourcesCount: 0,
      usage,
    });
  });

  it('reports a provider failure as apiError, never as a verdict', async () => {
    const res = await post({ claims: [{ id: '4', text: 'THROW-ME now.' }, { id: '5', text: 'Fine claim.' }] });
    const [failed, ok] = res.json().results;
    expect(failed).toMatchObject({ id: '4', status: 'unverified', apiError: true, parseFallback: false, noSourceAbstain: false, model: null });
    expect(typeof failed.apiErrorReason).toBe('string');
    expect(ok.apiErrorReason).toBeNull();
    expect(ok).toMatchObject({ id: '5', status: 'supported', apiError: false });
  });

  it('carries no explanation, sources or any grounded text anywhere in the response', async () => {
    const res = await post({ claims: [{ id: '1', text: 'Fine claim.' }, { id: '2', text: 'NOT-JSON reply.' }] });
    expect(res.statusCode).toBe(200);
    expect(res.body).not.toContain(EXPLANATION_SENTINEL);
    expect(res.body).not.toContain(SOURCE_SENTINEL);
    expect(res.body).not.toContain(FINDINGS_SENTINEL);
    expect(res.body).not.toContain('example.com');
    const keys = allKeys(res.json());
    expect(keys.size).toBeGreaterThan(0);
    for (const forbidden of ['explanation', 'sources', 'searchEntryPoint', 'groundingMetadata']) {
      expect(keys.has(forbidden)).toBe(false);
    }
    // A provider result's own claimId never reaches a per-claim result; only
    // billing names claims, by the ids the caller sent, with our own reason labels.
    const resultKeys = allKeys(res.json().results);
    expect(resultKeys.size).toBeGreaterThan(0);
    expect(resultKeys.has('claimId')).toBe(false);
    expect(res.json().billing.unbilled.map((u: { claimId: string }) => u.claimId).every((id: string) => id === '1' || id === '2')).toBe(true);
    expect([...keys].sort()).toEqual([
      'apiError', 'apiErrorReason', 'billedClaims', 'billing', 'claimId', 'costUsd', 'googleGroundingCalls', 'grounding',
      'groundingCalls', 'id', 'inputTokens', 'judgeFallback', 'judgeModel', 'model', 'noSourceAbstain', 'notCheckable', 'outputTokens', 'parseFallback', 'priced', 'provider',
      'reason', 'results', 'sourcesCount', 'status', 'unbilled', 'unbilledClaims', 'usage',
    ]);
  });

  it('keeps at most 4 claims in flight at once', async () => {
    const res = await post({ claims: claims(25) });
    expect(res.statusCode).toBe(200);
    // 25 searches and 25 judges; a claim's two requests run one after the other.
    expect(sdk.calls).toBe(50);
    expect(sdk.maxInFlight).toBe(4);
  });

  it('honours an explicit mock provider and reports its model', async () => {
    const res = await post({ claims: claims(2), provider: 'mock' });
    expect(res.statusCode).toBe(200);
    // The mock says supported with no source, so each claim is reported as unverified.
    expect(res.json().results.map((r: { status: string; model: string; noSourceAbstain: boolean }) => [r.status, r.model, r.noSourceAbstain]))
      .toEqual([['unverified', 'mock-v1', true], ['unverified', 'mock-v1', true]]);
    expect(sdk.calls).toBe(0);
  });
});

describe('POST /admin/verify-claims — per-claim usage', () => {
  type Usage = { inputTokens: number; outputTokens: number; groundingCalls: number; costUsd: number; priced: boolean };

  it('prices each claim from its own legs, and the per-claim costs sum to the batch ledger row', async () => {
    const res = await post({
      claims: [
        { id: '1', text: 'TOKENS-1834-212 A long grounded claim.' },
        { id: '2', text: 'TOKENS-655-48 A short one.' },
        { id: '3', text: 'TOKENS-12077-1903 A claim with a big search block.' },
        { id: '4', text: 'THROW-ME before any usage is recorded.' },
        { id: '5', text: 'TOKENS-401-77 NOT-JSON reply that still spent tokens.' },
      ],
    });
    expect(res.statusCode).toBe(200);
    const usages: Usage[] = res.json().results.map((r: { usage: Usage }) => r.usage);
    expect(usages).toHaveLength(5);
    // Each claim's own search tokens plus its judge's 70 in and 10 out; the failed search spent nothing.
    expect(usages.map((u) => u.inputTokens)).toEqual([1834 + 70, 655 + 70, 12077 + 70, 0, 401 + 70]);
    expect(usages.map((u) => u.outputTokens)).toEqual([212 + 10, 48 + 10, 1903 + 10, 0, 77 + 10]);
    expect(usages.map((u) => u.groundingCalls)).toEqual([1, 1, 1, 0, 1]);
    expect(usages.map((u) => u.priced)).toEqual([true, true, true, false, true]);
    // Each claim differs, so a constant price per claim cannot match the batch below.
    expect(new Set(usages.map((u) => u.costUsd)).size).toBe(5);

    const rows = spendRows();
    expect(rows).toHaveLength(1);
    const batchCost = rows[0].costUsd as number;
    expect(batchCost).toBeGreaterThan(0);
    const sum = usages.reduce((total, u) => total + u.costUsd, 0);
    expect(Math.abs(sum - batchCost)).toBeLessThan(1e-9);
    const events = getCostStore().getManagedEvents();
    expect(events).toHaveLength(1);
    expect(Math.abs(events[0].costUsd - sum)).toBeLessThan(1e-9);
    expect(events[0].inputTokens).toBe(usages.reduce((total, u) => total + u.inputTokens, 0));
    expect(events[0].groundingCalls).toBe(usages.reduce((total, u) => total + u.groundingCalls, 0));
  });

  it('a judge that fails after its search answered is an API error, and the search is still priced', async () => {
    const res = await post({ claims: [{ id: '1', text: 'JUDGE-FAILS on this claim.' }] });
    expect(res.json().results[0]).toMatchObject({ status: 'unverified', apiError: true, sourcesCount: 0, usage: SEARCH_USAGE });
    expect(res.json().billing).toMatchObject({ billedClaims: 0, unbilledClaims: 1 });
    const rows = spendRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ costUsd: SEARCH_USAGE.costUsd, verifiedCount: 0 });
  });

  it('reports priced:false and costUsd 0 for a failed call and for the mock provider', async () => {
    const failed = await post({ claims: [{ id: '1', text: 'THROW-ME now.' }, { id: '2', text: 'Fine claim.' }] });
    const [thrown, ok] = failed.json().results;
    expect(thrown.usage).toEqual(UNPRICED_USAGE);
    expect(ok.usage).toEqual(GEMINI_USAGE);

    const mock = await post({ claims: claims(2), provider: 'mock' });
    expect(mock.statusCode).toBe(200);
    const results = mock.json().results as Array<{ usage: Usage }>;
    expect(results).toHaveLength(2);
    for (const r of results) {
      expect(r.usage.priced).toBe(false);
      expect(r.usage.costUsd).toBe(0);
    }
  });
});

describe('POST /admin/verify-claims — the ledgers a scan writes', () => {
  it('counts one grounded prompt per answered claim on the daily grounding allowance: its search, not its judge', async () => {
    expect(getGroundingAllowanceStatus().groundedPrompts).toBe(0);
    const res = await post({ claims: [...claims(3), { id: 'x', text: 'THROW-ME' }] });
    expect(res.statusCode).toBe(200);
    // The failed call returned no response, so it is not a grounded prompt (N-230 rule).
    expect(getGroundingAllowanceStatus().groundedPrompts).toBe(3);
    expect(sdk.kinds.filter((k) => k === 'judge')).toHaveLength(3);
  });

  it('a claim whose search finds no source is searched twice, and both searches are counted and priced', async () => {
    const res = await post({ claims: [{ id: '1', text: 'NO-SOURCE The Eiffel Tower is in Paris.' }] });
    expect(res.statusCode).toBe(200);
    expect(sdk.kinds).toEqual(['search', 'search']);
    // Two searches of 100 in, 20 out and one query each; no judge ran.
    expect(res.json().results[0].usage).toEqual({
      inputTokens: 200, outputTokens: 40, groundingCalls: 2, googleGroundingCalls: 2,
      costUsd: expect.closeTo(2 * ((100 * 0.30 + 20 * 2.50) / 1_000_000 + 0.014), 10), priced: true,
    });
    expect(getGroundingAllowanceStatus().groundedPrompts).toBe(2);
  });

  it('appends one priced provider-spend row for the batch, priced from the captured legs', async () => {
    expect(spendRows()).toHaveLength(0);
    const res = await post({ claims: claims(3) });
    expect(res.statusCode).toBe(200);

    const rows = spendRows();
    expect(rows).toHaveLength(1);
    // Three claims, each a search and a judge.
    const claimLegs = [SEARCH_LEG, JUDGE_LEG];
    const expected = buildManagedCostEvent([...claimLegs, ...claimLegs, ...claimLegs], {
      text: 'unused', provider: 'gemini', claimCount: 3, tier: 'enterprise', latencyMs: 0,
      claims: { extracted: 3, verified: 3 },
    });
    expect(expected.costUsd).toBeGreaterThan(0);
    expect(rows[0]).toMatchObject({ provider: 'gemini', modelId: 'gemini-3.5-flash-lite', tier: 'enterprise' });
    expect(rows[0].costUsd as number).toBeCloseTo(expected.costUsd, 10);
  });

  it('both ledger rows carry the batch claim count and its billable verdict count', async () => {
    // Three answered claims and one whose provider call fails: 4 submitted, 3 billable verdicts.
    const res = await post({ claims: [...claims(3), { id: 'x', text: 'THROW-ME' }] });
    expect(res.statusCode).toBe(200);
    const rows = spendRows();
    expect(rows.length).toBeGreaterThan(0);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ claimCount: 4, verifiedCount: 3 });
    const events = getCostStore().getManagedEvents();
    expect(events.length).toBeGreaterThan(0);
    expect(JSON.parse(scanCostLogRow(events[0]))).toMatchObject({ scan_id: rows[0].scanId, kind: 'admin-verify', claim_count: 4, verified_count: 3 });
  });

  it('counts only the sourced supported verdict as verified: not a zero-source supported, an unverified or an API error', async () => {
    const res = await post({ claims: [
      { id: 'sourced', text: 'The Eiffel Tower is in Paris.' },
      { id: 'no-source', text: 'NO-SOURCE The Eiffel Tower is in Paris.' },
      { id: 'unverified', text: 'NO-VERDICT The Eiffel Tower is in Paris.' },
      { id: 'error', text: 'THROW-ME' },
      { id: 'not-addressed', text: 'NOT-ADDRESSED This report covers three models.' },
    ] });
    expect(res.statusCode).toBe(200);
    const results = res.json().results as Array<{ id: string; status: string; apiError: boolean; noSourceAbstain: boolean; notCheckable: boolean; sourcesCount: number }>;
    expect(results).toHaveLength(5);
    // The zero-source supported verdict is reported as unverified, flagged noSourceAbstain.
    // The claim the judge said its sources do not address is unverified, flagged notCheckable, with no source.
    expect(results.map((r) => [r.id, r.status, r.apiError, r.noSourceAbstain, r.notCheckable, r.sourcesCount])).toEqual([
      ['sourced', 'supported', false, false, false, 1],
      ['no-source', 'unverified', false, true, false, 0],
      ['unverified', 'unverified', false, false, false, 1],
      ['error', 'unverified', true, false, false, 0],
      ['not-addressed', 'unverified', false, false, true, 0],
    ]);
    expect(res.json().billing.unbilled).toContainEqual({ claimId: 'not-addressed', reason: 'not_checkable' });
    const rows = spendRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ claimCount: 5, verifiedCount: 1 });
    const events = getCostStore().getManagedEvents();
    expect(events).toHaveLength(1);
    expect(JSON.parse(scanCostLogRow(events[0]))).toMatchObject({ verified_count: 1 });
  });

  it('records the batch as kind admin-verify: provider spend still rises, scan percentiles do not', async () => {
    expect(spendRows()).toHaveLength(0);
    const res = await post({ claims: claims(3) });
    expect(res.statusCode).toBe(200);
    const events = getCostStore().getManagedEvents();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ kind: 'admin-verify', tier: 'enterprise', provider: 'gemini' });
    expect(events[0].costUsd).toBeGreaterThan(0);
    // Money still counts: the ledger row carries the batch's full cost.
    const rows = spendRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].costUsd as number).toBeCloseTo(events[0].costUsd, 10);
    expect(getCostStore().getPercentiles(30, 'enterprise').count).toBe(0);
  });

  it('records the batch in the managed cost store, the same store a scan writes (mock provider)', async () => {
    expect(getCostStore().getManagedEvents()).toHaveLength(0);
    const res = await post({ claims: claims(2), provider: 'mock' });
    expect(res.statusCode).toBe(200);
    const events = getCostStore().getManagedEvents();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ provider: 'mock', keyMode: 'managed' });
    // Mock prices at $0 and the spend ledger refuses $0 rows, as it does for a mock scan.
    expect(spendRows()).toHaveLength(0);
  });

  it('is refused by the provider-spend cap when the server key forwards a free plan and the budget is exhausted, with no provider call', async () => {
    process.env.FAULTLINE_PROVIDER_SPEND_CAP_USD = '1';
    process.env.FAULTLINE_PROVIDER_SPEND_CAP = 'on';
    recordProviderSpend({
      scanId: 'prior', ts: new Date().toISOString(), tier: 'pro', keyMode: 'managed',
      provider: 'gemini', modelId: 'gemini-3.5-flash-lite', inputTokens: 1, outputTokens: 1,
      groundingCalls: 0, costUsd: 1.5, latencyMs: 1,
    }, 'customer');
    const res = await server.inject({
      method: 'POST',
      url: '/admin/verify-claims',
      headers: { 'content-type': 'application/json', 'x-api-key': ADMIN_KEY, 'x-user-tier': 'free' },
      payload: { claims: claims(1) },
    });
    expect(res.statusCode).toBe(503);
    expect(res.json().error).toMatch(/provider budget exhausted/i);
    expect(sdk.calls).toBe(0);
    expect(spendRows()).toHaveLength(1);
    expect(getGroundingAllowanceStatus().groundedPrompts).toBe(0);
  });

  it('the server key with no plan header is refused by an exhausted budget; with a paid plan header it passes', async () => {
    process.env.FAULTLINE_PROVIDER_SPEND_CAP_USD = '1';
    process.env.FAULTLINE_PROVIDER_SPEND_CAP = 'on';
    recordProviderSpend({
      scanId: 'prior', ts: new Date().toISOString(), tier: 'pro', keyMode: 'managed',
      provider: 'gemini', modelId: 'gemini-3.5-flash-lite', inputTokens: 1, outputTokens: 1,
      groundingCalls: 0, costUsd: 1.5, latencyMs: 1,
    }, 'customer');
    // No plan header: the caller cannot be told apart from free traffic.
    const refused = await post({ claims: claims(1), provider: 'mock' });
    expect(refused.statusCode).toBe(503);
    expect(refused.json().error).toMatch(/provider budget exhausted/i);
    const res = await server.inject({
      method: 'POST',
      url: '/admin/verify-claims',
      headers: { 'content-type': 'application/json', 'x-api-key': ADMIN_KEY, 'x-user-tier': 'enterprise' },
      payload: { claims: claims(1), provider: 'mock' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().results).toHaveLength(1);
  });

  it('passes the burst rate limiter (sets X-RateLimit headers)', async () => {
    const res = await post({ claims: claims(1) });
    expect(res.headers['x-ratelimit-limit']).toBeDefined();
    expect(res.headers['x-ratelimit-remaining']).toBeDefined();
  });
});

describe('GET /health — engine commit', () => {
  it('reports the build commit when FAULTLINE_GIT_SHA is a hex sha, else null', async () => {
    const saved = process.env.FAULTLINE_GIT_SHA;
    try {
      delete process.env.FAULTLINE_GIT_SHA;
      expect((await server.inject({ method: 'GET', url: '/health' })).json().commit).toBeNull();
      process.env.FAULTLINE_GIT_SHA = '4de048a1b2c3d4e5f60718293a4b5c6d7e8f9012';
      expect((await server.inject({ method: 'GET', url: '/health' })).json().commit)
        .toBe('4de048a1b2c3d4e5f60718293a4b5c6d7e8f9012');
      process.env.FAULTLINE_GIT_SHA = '<script>';
      expect((await server.inject({ method: 'GET', url: '/health' })).json().commit).toBeNull();
    } finally {
      if (saved === undefined) delete process.env.FAULTLINE_GIT_SHA;
      else process.env.FAULTLINE_GIT_SHA = saved;
    }
  });
});
