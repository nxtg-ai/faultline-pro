/**
 * gemini-usage-e2e.test.ts — BLG-005 fold-2 (Wolf): gemini SDK ALS propagation.
 *
 * gemini is the DEFAULT provider, yet the openai/claude e2e deletes GEMINI_API_KEY,
 * leaving the GoogleGenAI-SDK usage path unproven. This drives a real gemini scan
 * (extraction + verify through geminiService → ai.models.generateContent) inside a
 * captureUsage() scope and asserts the SDK's usageMetadata propagates back as legs.
 *
 * The SDK is mocked at the module boundary (the codebase-wide convention — every
 * gemini test does this), BUT the mock's generateContent resolves across a real
 * setTimeout MACROTASK boundary — exactly where naive context-passing breaks — so
 * this genuinely exercises AsyncLocalStorage propagation through the gemini async
 * chain, not just the recordGeminiUsage wiring.
 *
 * Residual (documented, accepted): the real @google/genai transport (node-fetch vs
 * global fetch) is not exercised — but ALS across standard async/await + timers is
 * a Node platform guarantee, and geminiService uses a plain `await
 * ai.models.generateContent()`, so context propagation through it is what's proven.
 *
 * Validates: BLG-CLX9-20260703-005 (default-provider gemini usage survives ALS)
 */
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';

const VERDICT = '{"status":"supported","explanation":"Holds."}';
const tick = () => new Promise((r) => setTimeout(r, 0));

// Mock the SDK: generateContent returns usageMetadata AFTER a real macrotask.
vi.mock('@google/genai', () => ({
  GoogleGenAI: class {
    models = {
      generateContent: async (req: GeminiRequest) => {
        await tick(); // real async boundary — ALS store must survive it
        const claims = '[{"id":"1","text":"The Eiffel Tower was completed in 1889.","type":"fact","importance":3}]';
        return {
          ...await searchThenJudge({ text: requestKind(req) === 'extract' ? claims : VERDICT, candidates: ONE_SOURCE })(req),
          usageMetadata: { promptTokenCount: 150, candidatesTokenCount: 40, toolUsePromptTokenCount: 30, thoughtsTokenCount: 60 },
        };
      },
    };
  },
}));

import { ONE_SOURCE, requestKind, searchThenJudge, type GeminiRequest } from './gemini-search-judge.js';
import { scan } from '../cli/scan.js';
import { captureUsage } from '../lib/usage-sink.js';

const TEXT =
  'The Eiffel Tower was completed in 1889. Mount Everest is the highest mountain above sea level.';

describe('gemini SDK usage propagation (e2e through scan())', () => {
  const saved = process.env.GEMINI_API_KEY;
  beforeAll(() => { process.env.GEMINI_API_KEY = 'test-gemini'; });
  afterAll(() => { if (saved === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = saved; });

  it('GUE-01: gemini SDK usageMetadata propagates back as legs (default provider, ALS across macrotask)', async () => {
    const { legs } = await captureUsage(() => scan(TEXT, 'gemini'));
    // legs came back → ALS survived scan()'s Promise.all + the SDK call's await/timer
    expect(legs.length).toBeGreaterThan(0);
    expect(legs.every((l) => l.provider === 'gemini')).toBe(true);
    // the REAL SDK-reported usageMetadata (150/40), not a text-length estimate
    // input = prompt 150 + tool-use prompt 30; output = candidates 40 + thoughts 60 (both billed by Google)
    expect(legs.some((l) => l.model === 'gemini-3.5-flash-lite' && l.inputTokens === 180 && l.outputTokens === 100)).toBe(true);
  });

  it('GUE-02: thinking and tool-use prompt tokens are counted on every gemini leg, never dropped', async () => {
    const { result, legs } = await captureUsage(() => scan(TEXT, 'gemini'));
    // The extraction and the context call (both recorded as extraction), then a search and a judge for each claim checked.
    const checked = Object.keys(result.verifications).length;
    expect(checked).toBeGreaterThan(0);
    expect(legs.map((l) => l.callType).sort()).toEqual([
      'extraction', 'extraction', ...Array(checked).fill('grounded-retrieve:gemini'), ...Array(checked).fill('grounded-verify:gemini'),
    ]);
    for (const l of legs) {
      expect(l.inputTokens).toBe(180);
      expect(l.outputTokens).toBe(100);
    }
  });
});
