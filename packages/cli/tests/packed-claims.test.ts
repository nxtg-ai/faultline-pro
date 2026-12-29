/** Claims packed for keeping or for another thread come back as they were, and small; the steps of claimsOrQuestions lead to the claims of a scan. */
// Validates: GoPMO 1.18.11.41
import { describe, expect, it } from 'vitest';
import { claimsOrQuestions, extractForFullScan, splitSentences, type Answers } from '../cli/scan.js';
import { packClaims, unpackClaims } from '../lib/packed-claims.js';
import { inPieces, SENTENCE_END, SENTENCES, WORD_END, WORDS } from '../lib/claim-grounding.js';
import { hasFirstPersonWord } from '../lib/claim-context.js';
import { registerProvider } from '../providers/registry.js';
import type { Claim } from '../types.js';

const listed = (text: string): Claim[] => splitSentences(text).map((t, i) => ({ id: `c${i}`, text: t, type: 'fact', importance: 3 }));
const TEXTS = {
  prose: 'Northwind opened its mill in 1911. It employed 400 people by 1920. We moved there in 2019.\n\n## Trade\n\nIn 1950 exports rose 12% (Smith, 2020). That was a record.',
  repeated: `Edition 1 is out. ${'Up 5. '.repeat(60)}${Array.from({ length: 40 }, (_, i) => `Up 5 a${i}. `).join('')}`,
};
/** Everything a claim holds, its source sentences written out. */
const whole = (claims: readonly Claim[]): unknown => JSON.parse(JSON.stringify(claims));

/** All steps, with the provider's answers given in between, and how many there were. */
async function inSteps(text: string, context?: (claims: Array<{ id: string; text: string }>, call: number) => unknown): Promise<{ claims: Claim[]; steps: number }> {
  const answers: Answers = { contexts: {} };
  for (let steps = 1, calls = 0; steps < 10; steps++) {
    const step = await claimsOrQuestions(text, answers, context !== undefined);
    if ('claims' in step) return { claims: step.claims, steps };
    if ('extract' in step) answers.claims = listed(step.extract);
    else for (const { key, claims } of step.contexts) answers.contexts[key] = context!(claims, calls++) ?? null;
  }
  throw new Error('no end');
}

describe('packed claims', () => {
  it.each(Object.entries(TEXTS))('come back as they were (%s)', async (_, text) => {
    const { claims } = await inSteps(text);
    expect(claims.length).toBeGreaterThan(3);
    expect(claims.some((c) => (c.sourceSentences?.length ?? 0) > 0)).toBe(true);
    const back = unpackClaims(packClaims(claims));
    expect(whole(back)).toEqual(whole(claims));
    expect(back.map((c) => Object.keys(c))).toEqual(claims.map((c) => Object.keys(c)));
  });

  it('write sentences that many claims share once', async () => {
    const { claims } = await inSteps(TEXTS.repeated);
    expect(claims.some((c) => c.sourceSentences!.length > 16)).toBe(true);
    expect(packClaims(claims).length).toBeLessThan(JSON.stringify(claims).length / 10);
  });

  it('keep claims made elsewhere, with their sentences', () => {
    const claims: Claim[] = [{ id: 'a', text: 'It rose.', type: 'fact', importance: 1, sourceSentences: [{ sentence: 'It rose.', neighbours: ['x'] }] }, { id: 'b', text: 'It fell.', type: 'opinion', importance: 2 }];
    expect(unpackClaims(packClaims(claims))).toEqual(claims);
  });
});

describe('claims made in steps', () => {
  const named = (claims: Array<{ id: string; text: string }>) => claims.map(({ id }) => ({ id, subject: 'Northwind' }));
  const NAME = 'steps-fixture';
  const inOne = async (text: string, context: (claims: Array<{ id: string; text: string }>, call: number) => unknown): Promise<Claim[]> => {
    const saved = process.env.GEMINI_API_KEY;
    process.env.GEMINI_API_KEY = 'fixture-unused';
    let calls = 0;
    registerProvider(NAME, () => ({
      name: NAME, modelId: 'fixture', extractClaims: async (t: string) => listed(t),
      extractContext: async (_: string, claims: Array<{ id: string; text: string }>) => {
        const answer = context(claims, calls++);
        if (answer === undefined) throw new Error('call failed');
        return answer;
      },
      verifyClaim: async () => { throw new Error('not asked'); }, generateCritiqueAndPrompt: async () => ({ critique: '', improvedPrompt: '' }),
    }) as never);
    try {
      return (await extractForFullScan(text, NAME)).claims;
    } finally {
      if (saved === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = saved;
    }
  };

  it.each([
    ['every claim answered', named, 3],
    ['the first call failed, so its halves are asked', (claims: Array<{ id: string; text: string }>, call: number) => (call === 0 ? undefined : named(claims)), 5],
    ['every call failed', () => undefined, 5],
    ['no answer for any of a few claims', () => [], 3],
  ] as const)('are those of one run: %s', async (_, context, steps) => {
    const stepped = await inSteps(TEXTS.prose, context);
    expect(stepped.steps).toBe(steps);
    expect(whole(stepped.claims)).toEqual(whole(await inOne(TEXTS.prose, context)));
  });

  it('end with the error a scan ends with', async () => {
    await expect(claimsOrQuestions('It rose 5% in May.', { claims: [], contexts: {} }, false)).rejects.toMatchObject({ reason: 'no_fact_claims' });
  });
});

describe('long texts read in pieces', () => {
  it.each(['5% of "a" and (b) in 3.5 to 1,000; e.g. x-ray\t\ttabs  two', '"a "b "c', '...... a.b, .c ,d', "it's o'clock 'quoted' _a_ {b} [c]", 'Up 5. Up 6. It fell. “No.” She left! Он ушёл. 漢字 é'])('are cut only where a word or sentence ends: %s', (text) => {
    const lower = text.toLowerCase();
    expect([...lower.matchAll(WORD_END)].length).toBeGreaterThan(0);
    expect([...inPieces(WORDS, lower, WORD_END, 1)].map((s) => [s.segment, s.isWordLike])).toEqual([...WORDS.segment(lower)].map((s) => [s.segment, s.isWordLike]));
    expect([...inPieces(SENTENCES, text, SENTENCE_END, 1)].map((s) => s.segment)).toEqual([...SENTENCES.segment(text)].map((s) => s.segment));
  });

  it('a text without a space has places to cut too', () => {
    for (const text of ['"a'.repeat(5000), '.'.repeat(9000), '\t '.repeat(5000)]) expect([...text.matchAll(WORD_END)].length).toBeGreaterThan(4000);
  });
});

describe('quoted speech is left out of the first-person test', () => {
  it.each([
    ['She said “we lost” and left.', false], ['“We lost,” she said; we agreed.', true], ['He wrote "I am here" twice.', false],
    ['„Wir“ and „we“ are words.', false], ['An open “ mark, and we stay.', true], ['«we» or ‘we’', false], ['“a “we” b” we', true],
  ])('%s', (text, expected) => { expect(hasFirstPersonWord(text)).toBe(expected); });
});
