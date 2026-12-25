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

/** How many of a claim's words each of many word sets holds, without comparing it with each. The list is used again by the next call. */
export function sharedWords(sets: ReadonlyArray<ReadonlySet<string>>): (words: Iterable<string>) => Int32Array {
  const holders = new Map<string, number[]>();
  sets.forEach((set, i) => {
    for (const word of set) {
      const list = holders.get(word);
      if (list) list.push(i); else holders.set(word, [i]);
    }
  });
  const counts = new Int32Array(sets.length);
  return (words) => {
    counts.fill(0);
    for (const word of words) for (const i of holders.get(word) ?? []) counts[i]!++;
    return counts;
  };
}

/** The highest of `counts`, where it stands first, and whether it stands there only. `open` leaves places out. */
export function highest(counts: Int32Array, open?: (i: number) => boolean): { count: number; at: number; alone: boolean } {
  let count = 0;
  let at = -1;
  let alone = false;
  for (let i = 0; i < counts.length; i++) {
    if (counts[i]! < count || counts[i] === 0 || (open !== undefined && !open(i))) continue;
    alone = counts[i]! > count;
    if (alone) { count = counts[i]!; at = i; }
  }
  return { count, at, alone };
}

/** Numbers from 0 up to a fixed size, each once and in order, one bit for each: thousands of them stay small in memory. */
export class Places {
  private constructor(private readonly bits: Uint32Array, readonly length: number, /** The lowest, -1 when there is none. */ readonly first: number, /** A sum over them, the same for the same numbers. */ readonly sum: number) {}

  /** The numbers whose mark is 1. */
  static marked(marks: Uint8Array): Places {
    const bits = new Uint32Array((marks.length + 31) >> 5);
    let length = 0;
    let first = -1;
    let sum = 0;
    for (let i = 0; i < marks.length; i++) {
      if (marks[i] !== 1) continue;
      sum = (Math.imul(sum, 31) + i) | 0;
      bits[i >> 5]! |= 1 << (i & 31);
      if (length++ === 0) first = i;
    }
    return new Places(bits, length, first, sum);
  }

  static of(numbers: readonly number[], size: number): Places {
    const marks = new Uint8Array(size);
    for (const n of numbers) marks[n] = 1;
    return Places.marked(marks);
  }

  /** True as soon as `test` is true of one of them, in order. */
  some(test: (n: number) => boolean): boolean {
    for (let w = 0; w < this.bits.length; w++) {
      for (let left = this.bits[w]!; left !== 0; left &= left - 1) if (test((w << 5) + 31 - Math.clz32(left & -left))) return true;
    }
    return false;
  }

  /** A list of what `read` makes of each, in order. */
  map<T>(read: (n: number) => T): T[] {
    const out = new Array<T>(this.length);
    let at = 0;
    this.some((n) => { out[at++] = read(n); return false; });
    return out;
  }

  equals(other: Places): boolean {
    return this.length === other.length && this.first === other.first && this.bits.every((word, w) => word === other.bits[w]);
  }
}
