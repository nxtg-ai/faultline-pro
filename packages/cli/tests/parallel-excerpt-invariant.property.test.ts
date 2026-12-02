/**
 * The cherry-pick guard as an invariant (ruling al:77e2c5bf39aa2afb), checked
 * with fast-check on generated pages.
 *
 * A contradiction candidate is a sentence holding at least one of the claim's
 * topic words (its content words, numbers and unit words left out) and at
 * least one figure that is not one of the claim's, at most the cap long.
 * INVARIANT: for any over-cap excerpt set holding a candidate, a non-null
 * claimAwareSnippet result holds at least one candidate, whatever the count,
 * order, wording and length of the supporting sentences.
 *
 * Oracle type: PROPERTY-BASED. Fixed seed, so a failure replays.
 */
import { describe, it, expect } from 'vitest';
import * as fc from 'fast-check';
import { claimAwareSnippet, parseParallelResults, PARALLEL_SEARCH_CEILING } from '../providers/parallel_search_retriever';

const CAP = PARALLEL_SEARCH_CEILING.maxCharsPerResult;
const SEED = 20261202;
const RUNS = 500;
const CLAIM = 'Buyer adoption was 94%.';

/** Padding words: no digit, no topic word of the claim, no unit word. */
const PAD = ['quarterly', 'survey', 'noted', 'overall', 'teams', 'across', 'firms', 'again', 'steady', 'later'];

/** A run of padding words about `chars` long (at least one word). */
const padding = (chars: number, seed: number): string => {
  const words: string[] = [];
  let n = 0;
  for (let k = seed; n < chars || words.length === 0; k++) {
    const w = PAD[k % PAD.length];
    words.push(w);
    n += w.length + 1;
  }
  return words.join(' ');
};

/** Supporting sentences: the claim's figure only, several wordings, 10 to 400 characters. */
const supportive = fc.tuple(fc.integer({ min: 0, max: 3 }), fc.integer({ min: 0, max: 370 }), fc.nat()).map(([shape, len, k]) => {
  const pad = len < 8 ? '' : ` ${padding(len, k)}`;
  switch (shape) {
    case 0: return 'Buyer adoption was 94%.';
    case 1: return `Buyer adoption${pad} was 94%.`;
    case 2: return `Adoption among buyers${pad} reached 94%.`;
    default: return `Buyer adoption stood at 94 percent${pad}.`;
  }
});

/** Contradiction candidates: a topic word and a figure other than the claim's. */
const candidate = fc.tuple(fc.integer({ min: 1, max: 99 }).filter((n) => n !== 94), fc.integer({ min: 0, max: 3 }), fc.integer({ min: 0, max: 300 }), fc.nat())
  .map(([n, shape, len, k]) => {
    const pad = len < 8 ? '' : ` ${padding(len, k)}`;
    if (shape === 0) return `Buyer adoption was ${n}%.`;
    if (shape === 1) return `Adoption${pad} came to ${n}% that year.`;
    if (shape === 2) return `Among buyers${pad}, ${n} percent said adoption stalled.`;
    // Also holds the claim's figure, so it ranks with the supporting sentences.
    return `Buyer adoption${pad} was 94% in one region but ${n}% overall.`;
  });

/** Off-topic sentences: figure-only or unit-only overlap with the claim, or plain filler. */
const offTopic = fc.tuple(fc.integer({ min: 0, max: 3 }), fc.integer({ min: 0, max: 200 }), fc.nat()).map(([shape, len, k]) => {
  if (shape === 0) return 'Battery uptime was 94 percent.';
  if (shape === 1) return 'Server uptime fell 12 percentage points.';
  if (shape === 2) return 'Our platform kept 94% uptime.';
  return `The ${padding(Math.max(len, 10), k)} closed early.`;
});

/** A page: shuffled sentences split into 1 to 5 excerpts, over the cap. */
const page = fc.record({
  support: fc.array(supportive, { minLength: 0, maxLength: 120 }),
  dupes: fc.integer({ min: 0, max: 10 }),
  cands: fc.array(candidate, { minLength: 1, maxLength: 3 }),
  noise: fc.array(offTopic, { minLength: 0, maxLength: 20 }),
  order: fc.nat(),
  pieces: fc.integer({ min: 1, max: 5 }),
}).chain((p) => {
  const all = [...p.support, ...Array(p.dupes).fill('Buyer adoption was 94%.'), ...p.cands, ...p.noise];
  return fc.shuffledSubarray(all, { minLength: all.length, maxLength: all.length }).map((sentences) => {
    // Pad with filler so the joined excerpts are over the cap.
    while (sentences.join(' ').length <= CAP + 50) sentences.push(`The ${padding(120, sentences.length)} closed early.`);
    const size = Math.ceil(sentences.length / p.pieces);
    const excerpts: string[] = [];
    for (let i = 0; i < sentences.length; i += size) excerpts.push(sentences.slice(i, i + size).join(' '));
    return { excerpts, cands: p.cands };
  });
});

describe('claimAwareSnippet: the cherry-pick guard is an invariant (ruling al:77e2c5bf39aa2afb)', () => {
  it(`a page holding a contradiction candidate always shows one, within the cap (${RUNS} runs, seed ${SEED})`, () => {
    let nonNull = 0;
    fc.assert(fc.property(page, ({ excerpts, cands }) => {
      expect(excerpts.join(' … ').length).toBeGreaterThan(CAP);
      const snippet = claimAwareSnippet(excerpts, CLAIM, CAP);
      if (snippet === null) return;
      nonNull += 1;
      expect(snippet.length).toBeLessThanOrEqual(CAP);
      expect(cands.some((c) => snippet.includes(c))).toBe(true);
    }), { numRuns: RUNS, seed: SEED });
    // The property is not vacuous: most pages get a chosen snippet.
    expect(nonNull).toBeGreaterThan(RUNS / 2);
  });

  it(`under the cap, the snippet is byte-identical to the old head behaviour (${RUNS} runs, seed ${SEED})`, () => {
    const short = fc.array(fc.oneof(supportive, candidate, offTopic), { minLength: 1, maxLength: 6 }).chain((s) =>
      fc.integer({ min: 1, max: 3 }).map((k) => {
        const size = Math.ceil(s.length / k);
        const excerpts: string[] = [];
        for (let i = 0; i < s.length; i += size) excerpts.push(s.slice(i, i + size).join(' '));
        return excerpts;
      })).filter((e) => e.join(' … ').length <= CAP);
    fc.assert(fc.property(short, (excerpts) => {
      const [source] = parseParallelResults({ results: [{ url: 'https://example.com/p', title: 'P', excerpts }] }, 8, CLAIM);
      expect(source.snippet).toBe(excerpts.join(' … '));
    }), { numRuns: RUNS, seed: SEED });
  });
});
