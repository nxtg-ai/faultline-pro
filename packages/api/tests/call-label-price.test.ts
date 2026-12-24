// Every cost label the Gemini engine writes must have a price, or a call on a model without its own rate counts as free (GoPMO 1.18.11.7.162).
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { CALLTYPE_DEFAULT_MODEL, CONSENSUS_MODEL_RATES, priceLeg } from '../src/store/consensus-cost.js';

const ENGINE = readFileSync(fileURLToPath(new URL('../../cli/services/geminiService.ts', import.meta.url)), 'utf8');
const LABELS = [...new Set([
  ...[...ENGINE.matchAll(/recordGeminiUsage\([^;]*?,\s*(?:true|false),\s*'([^']+)'/g)].map((m) => m[1]!),
  ...[...ENGINE.matchAll(/askJudge\(apiKey,[^;]*?'([a-z-]+:gemini)'/g)].map((m) => m[1]!),
])];

describe('the price of each cost label', () => {
  it('finds the labels the engine writes', () => {
    expect(LABELS).toEqual(expect.arrayContaining(['extraction', 'grounded-retrieve:gemini', 'grounded-verify:gemini', 'same-subject:gemini', 'open-figure:gemini', 'second-opinion:gemini', 'about-speaker:gemini']));
  });

  it.each(LABELS)('%s on a model without a rate of its own is priced at a known one, never at 0', (callType) => {
    expect(CONSENSUS_MODEL_RATES[CALLTYPE_DEFAULT_MODEL[callType]!]).toBeDefined();
    expect(priceLeg({ provider: 'gemini', model: 'gemini-flash-lite-latest', callType, inputTokens: 1_000_000, outputTokens: 0, isGrounding: false })).toBeGreaterThan(0);
  });
});
