import type { Claim } from '../types.js';
import { Places } from './occurrences.js';

/**
 * Claims as text, small enough to keep many texts' claims in memory or hand them to
 * another thread. A claim's source sentences are written once for all claims, and each
 * claim names them by number: written out, a text whose claims each relate to thousands
 * of sentences would be hundreds of times its own length.
 */

type Probe = NonNullable<Claim['sourceSentences']>[number];

/** Sentence numbers in order: a list, or Places where there are many. */
type Numbers = Places | readonly number[];

/** The most source sentences a claim holds as a list. */
const LISTED_SENTENCES = 16;

/** Where the source sentences of a claim made by withSourceSentences are. */
const sourceOf = new WeakMap<Claim, { at: Numbers; probes: readonly Probe[] }>();

/**
 * `claim` with its source sentences. More than LISTED_SENTENCES are gathered when they are
 * asked for: few are ever asked. A function of its own, so that a held claim keeps these
 * three and nothing else that was read to find them.
 */
export function withSourceSentences(claim: Claim, at: Numbers, probes: readonly Probe[]): Claim {
  const gather = (): Probe[] => (at as readonly number[]).map((i) => probes[i]!);
  const made: Claim = at.length <= LISTED_SENTENCES
    ? { ...claim, sourceSentences: gather() }
    : { ...claim, get sourceSentences() { return gather(); } };
  sourceOf.set(made, { at, probes });
  return made;
}

/** Each sentence with those next to it, for withSourceSentences. */
export function probesOf(sentences: readonly string[]): Probe[] {
  return sentences.map((sentence, i) => ({
    sentence,
    neighbours: [sentences[i - 1], sentences[i + 1]].filter((x): x is string => typeof x === 'string' && x.trim() !== ''),
  }));
}

interface Packed {
  /** The claims; one with source sentences found by withSourceSentences has them in `at` instead. */
  claims: Claim[];
  /** For each claim, which entry of `places` holds its sentences; -1 for none. */
  at: number[];
  /** Runs of sentence numbers: how many are left out before each run, and how many it has. */
  places: number[][];
  sentences: string[];
}

const withoutSentences = (claim: Claim): Claim =>
  Object.fromEntries(Object.keys(claim).filter((key) => key !== 'sourceSentences').map((key) => [key, claim[key as keyof Claim]])) as unknown as Claim;

function runsOf(places: Numbers): number[] {
  const runs: number[] = [];
  let next = 0;
  (places as readonly number[]).some((n) => {
    if (n === next && runs.length > 0) runs[runs.length - 1]!++;
    else runs.push(n - next, 1);
    next = n + 1;
    return false;
  });
  return runs;
}

/** All claims of one text (claimsOfText) as text; unpackClaims gives them back as they were. */
export function packClaims(claims: readonly Claim[]): string {
  const probes = claims.map((claim) => sourceOf.get(claim)?.probes).find((found) => found !== undefined);
  const numbers = new Map<Numbers, number>();
  const packed: Packed = { claims: [], at: [], places: [], sentences: probes?.map((probe) => probe.sentence) ?? [] };
  for (const claim of claims) {
    const source = sourceOf.get(claim);
    if (source === undefined || source.probes !== probes) {
      packed.claims.push(claim);
      packed.at.push(-1);
      continue;
    }
    let number = numbers.get(source.at);
    if (number === undefined) {
      number = packed.places.length;
      numbers.set(source.at, number);
      packed.places.push(runsOf(source.at));
    }
    packed.claims.push(withoutSentences(claim));
    packed.at.push(number);
  }
  return JSON.stringify(packed);
}

export function unpackClaims(text: string): Claim[] {
  const packed = JSON.parse(text) as Packed;
  const probes = probesOf(packed.sentences);
  const places = packed.places.map((runs): Numbers => {
    if (runs.length === 2 && runs[1] === 1) return [runs[0]!];
    const marks = new Uint8Array(packed.sentences.length);
    for (let i = 0, at = 0; i < runs.length; i += 2) {
      at += runs[i]!;
      marks.fill(1, at, at += runs[i + 1]!);
    }
    return Places.marked(marks);
  });
  return packed.claims.map((claim, i) => (packed.at[i]! < 0 ? claim : withSourceSentences(claim, places[packed.at[i]!]!, probes)));
}
