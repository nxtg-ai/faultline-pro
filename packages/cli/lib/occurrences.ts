/**
 * Many patterns looked up in a text in one pass (Aho-Corasick), so that comparing every
 * claim with every sentence does not take a search for each pair.
 */

interface Trie { next: Map<number, number>; fail: Int32Array; ends: Int32Array; shorter: Int32Array }

/** The code unit and the state it leaves from, as one key. */
const key = (state: number, code: number): number => state * 0x10000 + code;

function trieOf(patterns: readonly string[]): Trie {
  const next = new Map<number, number>();
  const parents: number[] = [0];
  const codes: number[] = [0];
  const depths: number[] = [0];
  const ends: number[] = [-1];
  patterns.forEach((pattern, n) => {
    let state = 0;
    for (let i = 0; i < pattern.length; i++) {
      const k = key(state, pattern.charCodeAt(i));
      let to = next.get(k);
      if (to === undefined) {
        to = parents.length;
        next.set(k, to);
        parents.push(state);
        codes.push(pattern.charCodeAt(i));
        depths.push(i + 1);
        ends.push(-1);
      }
      state = to;
    }
    if (state !== 0) ends[state] = n;
  });
  // Shorter states first: a state's fallback is always a shorter one.
  const fail = new Int32Array(parents.length);
  const shorter = new Int32Array(parents.length);
  const byDepth = Array.from(depths.keys()).sort((a, b) => depths[a]! - depths[b]!);
  for (const state of byDepth) {
    if (depths[state]! > 1) {
      let from = fail[parents[state]!]!;
      let to = next.get(key(from, codes[state]!));
      while (to === undefined && from !== 0) {
        from = fail[from]!;
        to = next.get(key(from, codes[state]!));
      }
      fail[state] = to ?? 0;
    }
    // The nearest shorter state that ends a pattern, 0 for none.
    shorter[state] = ends[fail[state]!]! >= 0 ? fail[state]! : shorter[fail[state]!]!;
  }
  return { next, fail, ends: Int32Array.from(ends), shorter };
}

/**
 * A search for `patterns`, all different: given a text, the indexes of the patterns
 * that stand in it, each once and in no order. The same answer as
 * `patterns.filter((p) => text.includes(p))`, the empty pattern included.
 */
export function occurrencesOf(patterns: readonly string[]): (text: string) => number[] {
  const empty = patterns.indexOf('');
  const { next, fail, ends, shorter } = trieOf(patterns);
  const seenIn = new Int32Array(patterns.length);
  let search = 0;
  return (text) => {
    search++;
    const out: number[] = empty >= 0 ? [empty] : [];
    let state = 0;
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      let to = next.get(key(state, code));
      while (to === undefined && state !== 0) {
        state = fail[state]!;
        to = next.get(key(state, code));
      }
      state = to ?? 0;
      for (let at = ends[state]! >= 0 ? state : shorter[state]!; at !== 0; at = shorter[at]!) {
        const n = ends[at]!;
        // Everything shorter that ends here was found the first time this pattern was.
        if (seenIn[n] === search) break;
        seenIn[n] = search;
        out.push(n);
      }
    }
    return out;
  };
}

/** `list` numbered: the different values in order of first appearance, and for each place in `list` the number of its value. */
export function distinct(list: readonly string[]): { values: string[]; numberOf: number[]; places: number[][] } {
  const numbers = new Map<string, number>();
  const values: string[] = [];
  const places: number[][] = [];
  const numberOf = list.map((value, i) => {
    let n = numbers.get(value);
    if (n === undefined) {
      n = values.length;
      numbers.set(value, n);
      values.push(value);
      places.push([]);
    }
    places[n]!.push(i);
    return n;
  });
  return { values, numberOf, places };
}

/** Which of many word sets share the most words with a claim, without comparing it with each. */
export function wordIndex(sets: ReadonlyArray<ReadonlySet<string>>): {
  /** How many of `words` each set holds; the array is used again by the next call. */
  shared: (words: Iterable<string>) => { counts: Int32Array; touched: number[] };
} {
  const holders = new Map<string, number[]>();
  sets.forEach((set, i) => {
    for (const word of set) {
      const list = holders.get(word);
      if (list) list.push(i); else holders.set(word, [i]);
    }
  });
  const counts = new Int32Array(sets.length);
  let touched: number[] = [];
  return {
    shared: (words) => {
      for (const i of touched) counts[i] = 0;
      touched = [];
      for (const word of words) for (const i of holders.get(word) ?? []) if (counts[i]!++ === 0) touched.push(i);
      return { counts, touched };
    },
  };
}
