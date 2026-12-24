/**
 * An installed copy keeps working after Google retires its built-in model
 * (GoPMO 1.18.11.35). NEXUS: 0.12.3 shipped gemini-2.5-flash as the default;
 * from December 2026 newer keys got a 404 for it and nothing was checked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { requestKind, searchThenJudge } from './gemini-search-judge.js';

const sdk = vi.hoisted(() => ({ calls: [] as string[], refuse: new Map<string, unknown>() }));
vi.mock('@google/genai', () => ({
  GoogleGenAI: class {
    models = {
      generateContent: async (req: { model: string; config?: { responseSchema?: { type?: string } } }) => {
        sdk.calls.push(req.model);
        if (sdk.refuse.has(req.model)) throw sdk.refuse.get(req.model);
        const usageMetadata = { promptTokenCount: 10, candidatesTokenCount: 5 };
        if (requestKind(req) === 'extract') return { text: JSON.stringify([{ id: 'c1', text: 'The Eiffel Tower is in Paris.', type: 'fact', importance: 4 }]), usageMetadata };
        return searchThenJudge({
          text: JSON.stringify({ status: 'supported', explanation: 'Yes.', sourcesAddressClaim: true }), usageMetadata,
          candidates: [{ finishReason: 'STOP', groundingMetadata: { groundingChunks: [{ web: { uri: 'https://example.org/a', title: 'A' } }] } }],
        })(req);
      },
    };
  },
}));

const gone = () => Object.assign(new Error('{"error":{"code":404,"message":"This model is no longer available to new users.","status":"NOT_FOUND"}}'), { status: 404 });
const ENV = ['FAULTLINE_GEMINI_MODEL', 'FAULTLINE_GEMINI_EXTRACTION_MODEL', 'FAULTLINE_GEMINI_FALLBACK_MODEL', 'FAULTLINE_GEMINI_EXTRACTION_FALLBACK_MODEL'];
let saved: Record<string, string | undefined>;
let warn: { mock: { calls: unknown[][] } };
beforeEach(() => {
  vi.resetModules();
  sdk.calls = [];
  sdk.refuse.clear();
  saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
  for (const k of ENV) delete process.env[k];
  warn = vi.spyOn(process.stderr, 'write').mockImplementation(() => true) as never;
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  for (const k of ENV) saved[k] === undefined ? delete process.env[k] : (process.env[k] = saved[k]);
  vi.restoreAllMocks();
});
const load = async () => ({ service: await import('../services/geminiService.js'), sink: await import('../lib/usage-sink.js') });
const CLAIM = { id: 'c1', text: 'The Eiffel Tower is in Paris.', type: 'fact', importance: 4 } as never;

describe('the built-in Gemini model', () => {
  it('is not a model Google has retired', async () => {
    const { service } = await load();
    expect(service.GEMINI_MODEL).toBe('gemini-3.5-flash-lite');
    expect([service.DEFAULT_GEMINI_MODEL, service.NEXT_GEMINI_MODEL].join()).not.toMatch(/gemini-(1|2)\./);
  });

  it('refused as gone: the next one runs, is named once on stderr, and is the one on the verdict and the cost', async () => {
    sdk.refuse.set('gemini-3.5-flash-lite', gone());
    const { service, sink } = await load();
    const { result, legs } = await sink.captureUsage(async () => {
      const [claim] = await service.extractClaims('The Eiffel Tower is in Paris.', 'key');
      return [await service.verifyClaim(claim!, 'key'), await service.verifyClaimGrounded(claim!, [{ title: 'A', uri: 'https://example.org/a' }], 'key')];
    });
    // Extraction twice (refused, then answered), the search, its judge, the shared-source judge.
    expect(sdk.calls).toEqual(['gemini-3.5-flash-lite', 'gemini-flash-lite-latest', 'gemini-flash-lite-latest', 'gemini-flash-lite-latest', 'gemini-flash-lite-latest']);
    expect(result.map((v) => [v.status, v.provenance?.model, v.provenance?.judgeFallback])).toEqual([
      ['supported', 'gemini-flash-lite-latest', undefined], ['supported', 'gemini-flash-lite-latest', undefined]]);
    expect(legs.map((l) => [l.callType, l.model])).toEqual([
      ['extraction', 'gemini-flash-lite-latest'], ['grounded-retrieve:gemini', 'gemini-flash-lite-latest'],
      ['grounded-verify:gemini', 'gemini-flash-lite-latest'], ['grounded-verify:gemini', 'gemini-flash-lite-latest']]);
    expect(warn.mock.calls.map((c) => String(c[0]))).toEqual([expect.stringMatching(/no longer offers gemini-3\.5-flash-lite.*Using gemini-flash-lite-latest instead/)]);
  });

  it('refused as gone: the source search records the model that ran as its cost', async () => {
    sdk.refuse.set('gemini-3.5-flash-lite', gone());
    const { service, sink } = await load();
    const { legs } = await sink.captureUsage(async () => { await service.retrieveSourcesWithStatus('The Eiffel Tower is in Paris.', 'key'); await service.retrieveSources('The Eiffel Tower is in Paris.', 'key').catch(() => []); });
    expect(legs.map((l) => [l.callType, l.model])).toEqual([['grounded-retrieve:gemini', 'gemini-flash-lite-latest'], ['grounded-retrieve:gemini', 'gemini-flash-lite-latest']]);
  });

  it('two calls refused at the same moment both go on, with one line on stderr', async () => {
    sdk.refuse.set('gemini-3.5-flash-lite', gone());
    const { service } = await load();
    const both = await Promise.all([service.verifyClaim(CLAIM, 'key'), service.verifyClaim(CLAIM, 'key')]);
    expect(both.map((v) => v.provenance?.model)).toEqual(['gemini-flash-lite-latest', 'gemini-flash-lite-latest']);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('an extraction model the user named is not replaced, while the unnamed judge is', async () => {
    process.env.FAULTLINE_GEMINI_EXTRACTION_MODEL = 'gemini-3.5-flash-lite';
    sdk.refuse.set('gemini-3.5-flash-lite', gone());
    const { service } = await load();
    await expect(service.extractClaims('The Eiffel Tower is in Paris.', 'key')).rejects.toThrow(/extraction/i);
    expect(sdk.calls).toEqual(['gemini-3.5-flash-lite']);
    expect((await service.verifyClaim(CLAIM, 'key')).provenance?.model).toBe('gemini-flash-lite-latest');
  });

  it('extraction rate-limited on a named model: the unnamed judge model it falls back to is replaced when gone', async () => {
    process.env.FAULTLINE_GEMINI_EXTRACTION_MODEL = 'gemini-3.8-flash';
    process.env.FAULTLINE_EXTRACTION_RETRY_MS = '0';
    sdk.refuse.set('gemini-3.8-flash', Object.assign(new Error('{"error":{"code":429,"status":"RESOURCE_EXHAUSTED"}}'), { status: 429 }));
    sdk.refuse.set('gemini-3.5-flash-lite', gone());
    const { service } = await load();
    expect(await service.extractClaims('The Eiffel Tower is in Paris.', 'key')).toHaveLength(1);
    expect(sdk.calls).toEqual(['gemini-3.8-flash', 'gemini-3.8-flash', 'gemini-3.5-flash-lite', 'gemini-flash-lite-latest']);
    delete process.env.FAULTLINE_EXTRACTION_RETRY_MS;
  });

  it('a consensus verdict names the model that voted', async () => {
    sdk.refuse.set('gemini-3.5-flash-lite', gone());
    await load();
    const { consensusVerify } = await import('../consensus/consensus_engine.js');
    const { getProvider } = await import('../providers/index.js');
    const provider = getProvider('key', 'gemini');
    const verdict = await consensusVerify(CLAIM, { name: 'stub', retrieve: async () => [{ title: 'A', uri: 'https://example.org/a' }] } as never, [{ name: 'gemini', provider }] as never);
    expect(verdict.provenance?.model).toBe('gemini:gemini-flash-lite-latest');
  });

  it('both gone: nothing is checked, and stderr names what to set', async () => {
    sdk.refuse.set('gemini-3.5-flash-lite', gone());
    sdk.refuse.set('gemini-flash-lite-latest', gone());
    const { service } = await load();
    await expect(service.extractClaims('The Eiffel Tower is in Paris.', 'key')).rejects.toThrow(/extraction/i);
    await expect(service.extractClaims('The Eiffel Tower is in Paris.', 'key')).rejects.toThrow(/extraction/i);
    expect(warn.mock.calls.map((c) => String(c[0]))).toEqual([
      expect.stringMatching(/Using gemini-flash-lite-latest instead/), expect.stringMatching(/does not offer the model gemini-flash-lite-latest to this key.*FAULTLINE_GEMINI_MODEL/)]);
  });

  it.each([['a rate limit', Object.assign(new Error('{"error":{"code":429}}'), { status: 429 })], ['a bad key', Object.assign(new Error('{"error":{"code":400}}'), { status: 400 })], ['an outage', Object.assign(new Error('{"error":{"code":503}}'), { status: 503 })]])(
    '%s does not change the model', async (_name, error) => {
      sdk.refuse.set('gemini-3.5-flash-lite', error);
      const { service } = await load();
      expect((await service.verifyClaim(CLAIM, 'key')).apiError).toBe(true);
      expect(new Set(sdk.calls)).toEqual(new Set(['gemini-3.5-flash-lite']));
    });

  it('a model the user named is never replaced, and stderr says it is gone', async () => {
    process.env.FAULTLINE_GEMINI_MODEL = 'gemini-3.5-flash-lite';
    sdk.refuse.set('gemini-3.5-flash-lite', gone());
    const { service } = await load();
    expect((await service.verifyClaim(CLAIM, 'key')).apiError).toBe(true);
    expect(sdk.calls).toEqual(['gemini-3.5-flash-lite']);
    expect(String(warn.mock.calls[0]?.[0])).toMatch(/does not offer the model gemini-3\.5-flash-lite.*FAULTLINE_GEMINI_MODEL/);
  });
});

it('no help text says that a free Gemini key is enough', async () => {
  const { readFileSync } = await import('node:fs');
  for (const file of ['../cli/index.ts', '../cli/provider-keys.ts', '../cli/mcp/server.ts', '../README.md', '../../../README.md', '../../../docs/PROVIDERS.md', '../../mcp/README.md', '../../mcp/src/server.ts', '../../api/docs/index.html', '../../api/docs/openapi.yaml']) {
    const text = readFileSync(new URL(file, import.meta.url), 'utf8');
    expect(text.length).toBeGreaterThan(200);
    expect(text, file).not.toMatch(/free (?:gemini |api )?key|\(free: |no credit card/i);
  }
});
