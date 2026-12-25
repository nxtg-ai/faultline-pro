/**
 * Nothing in a report that is not in the customer's text (ruling 2026-12-23).
 *
 * An extraction model writes the claims. It may read a title out of a link's
 * address, guess a year, or add a name or figure it knows from elsewhere, and the
 * judge then marks a statement false that the customer never made. This is the
 * code check on every extracted claim, before sentence coverage: a claim is kept
 * as the model wrote it only when each name, number and address in it is in the
 * input. Any other claim is replaced by the sentence it came from, word for word,
 * so a rewording the check does not know ("the EU" as "the European Union") loses
 * no statement, and an invented one never reaches the judge.
 */
import type { Claim } from '../types.js';
import { addressesIn, withoutAddresses } from './claim-context.js';
import { citationClaimText, citationsIn, isCitationClaim } from './citation.js';

const UNITS: readonly string[] = [
  'zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen',
  'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen',
];
const TENS: readonly string[] = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];

/** 0 to 99 in words ("ninety-seven", "ninety seven"), mapped to digits, so "97%" is read as in the text. */
const SPELLED: ReadonlyMap<string, string> = new Map([
  ...UNITS.map((w, n): [string, string] => [w, String(n)]),
  ...TENS.flatMap((t, i): Array<[string, string]> => (t === '' ? [] : [
    [t, String(i * 10)],
    ...UNITS.slice(1, 10).map((u, n): [string, string] => [`${t} ${u}`, String(i * 10 + n + 1)]),
  ])),
]);

/** Size and share words, with the short forms a text may write right after a figure ("4.2M"). "5 million" is not in a text that says "5 billion". */
const MAGNITUDES: ReadonlyMap<string, readonly string[]> = new Map([
  ['half', []], ['quarter', []], ['third', []], ['majority', []], ['dozen', []], ['hundred', []],
  ['thousand', ['k']], ['million', ['m', 'mn', 'mm', 'mio']], ['billion', ['b', 'bn']], ['trillion', ['t', 'tn']],
]);

/** Every decimal digit (Arabic-Indic, Devanagari, full-width, ...) as 0 to 9. */
function asciiDigits(text: string): string {
  return text.normalize('NFKC').replace(/(?![0-9])\p{Nd}/gu, (d) => {
    let value = 0;
    while (value < 9 && /\p{Nd}/u.test(String.fromCodePoint(d.codePointAt(0)! - value - 1))) value++;
    return String(value);
  }).replace(/(\d)\u066C(?=\d)/g, '$1,').replace(/(\d)\u066B(?=\d)/g, '$1.');
}

/** Words of `text`: accents folded, addresses out, digits with their inner , and . kept as one number ("2,600" is 2600, "4.25" stays 4.25). */
function tokens(text: string): string[] {
  const flat = asciiDigits(withoutAddresses(text, true)).normalize('NFKD').replace(/\p{M}/gu, '')
    .replace(/\b(?:\p{Lu}\.){2,}/gu, (initials) => `${initials.replace(/\./g, '')} `)
    .replace(/(\d),(?=\d{3}(?!\d))/g, '$1');
  return flat.match(/\d+(?:\.\d+)*|\p{L}[\p{L}\p{N}]*/gu) ?? [];
}

const NUMBER = /^\d/;
const trimZeros = (n: string): string => (/^\d+\.\d+$/.test(n) ? n.replace(/\.?0+$/, '') : n);
const NOT_LATIN = /^[^\p{Script=Latin}\d]+$/u;

/** What the input holds, for looking a claim's words up. */
interface InputForms {
  words: Set<string>;
  /** The words the input writes with a capital letter, lowercased. */
  names: Set<string>;
  /** Each word with the word after it, lowercased. */
  pairs: Set<string>;
  /** The short size words written right after a figure ("4.2M", "$5 bn"). */
  sizes: Set<string>;
  /** The words in other scripts, by their first characters (sharesStem needs STEM of them alike). */
  notLatin: ReadonlyMap<string, readonly string[]>;
}

const singular = (word: string): string => word.replace(/s$/, '');

/** Every word (lowercased, a trailing s dropped) and number the input holds, spelled numbers also as digits. */
function inputForms(text: string): InputForms {
  const asWritten = tokens(text);
  const list = asWritten.map((t) => (NUMBER.test(t) ? trimZeros(t) : t.toLowerCase()));
  const words = new Set<string>();
  const names = new Set<string>();
  const pairs = new Set<string>();
  asWritten.forEach((t, i) => {
    if (/^\p{Lu}/u.test(t)) { names.add(list[i]!); names.add(singular(list[i]!)); }
    if (i + 1 < list.length) pairs.add(`${singular(list[i]!)} ${singular(list[i + 1]!)}`);
  });
  const sizes = new Set([...text.matchAll(/\d\s?(k|mn|mm|mio|m|bn|b|tn|t)(?![\p{L}\p{N}])/giu)].map((m) => m[1]!.toLowerCase()));
  list.forEach((t, i) => {
    words.add(t);
    if (!NUMBER.test(t)) words.add(singular(t));
    const pair = i + 1 < list.length ? SPELLED.get(`${t} ${list[i + 1]}`) : undefined;
    const single = SPELLED.get(t);
    if (pair !== undefined) words.add(pair);
    if (single !== undefined) words.add(single);
  });
  return { words, names, pairs, sizes, notLatin: byStem(words) };
}

/** How much of a word's end may change with its case in a language that inflects names ("Москва", "Москве"). */
const MAX_ENDING = 3;
/** The fewest first characters two forms of one name share. */
const STEM = 3;

/** The words of other scripts than the Latin one among `words`, by their first STEM characters. */
function byStem(words: Iterable<string>): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const w of words) {
    if (w.length < STEM || !NOT_LATIN.test(w)) continue;
    const list = out.get(w.slice(0, STEM));
    if (list) list.push(w); else out.set(w.slice(0, STEM), [w]);
  }
  return out;
}

function sharesStem(a: string, b: string): boolean {
  let n = 0;
  while (n < a.length && n < b.length && a[n] === b[n]) n++;
  return n >= STEM && a.length - n <= MAX_ENDING && b.length - n <= MAX_ENDING;
}

function holdsWord(held: InputForms, word: string): boolean {
  if (held.words.has(word) || held.words.has(singular(word))) return true;
  return NOT_LATIN.test(word) && (held.notLatin.get(word.slice(0, STEM)) ?? []).some((w) => sharesStem(w, word));
}

/**
 * True when a capitalised word of a claim is the text's own: the text writes it
 * with a capital, or it is the claim's first word and the text has it, in lower
 * case, before the same next word ("Revenue grew" from "its revenue grew").
 * "Target missed its sales" is not in "missed its sales target": there the word
 * is a name the model made of an ordinary one.
 */
function holdsCapitalised(held: InputForms, word: string, next: string | undefined, first: boolean): boolean {
  if (NOT_LATIN.test(word)) return holdsWord(held, word);
  if (held.names.has(word) || held.names.has(singular(word))) return true;
  return first && holdsWord(held, word) && (next === undefined || held.pairs.has(`${singular(word)} ${singular(next)}`));
}

/** Capitalised words a model may put at a claim's start or add as grammar, which name nothing. */
const NOT_NAMES: ReadonlySet<string> = new Set([
  'the', 'a', 'an', 'in', 'on', 'at', 'of', 'to', 'for', 'by', 'from', 'with', 'as', 'and', 'or', 'but', 'it', 'its', 'he', 'she', 'his', 'her', 'they', 'their',
  'this', 'that', 'these', 'those', 'there', 'i', 'we', 'our', 'my', 'according', 'author', 'writer', 'speaker', 'text', 'no', 'not', 'some', 'most', 'all',
  'many', 'more', 'less', 'over', 'under', 'about', 'after', 'before', 'during', 'between', 'when', 'while', 'if', 'both', 'each', 'percent',
  'around', 'approximately', 'roughly', 'nearly', 'almost', 'only', 'just', 'at', 'up', 'among', 'since', 'until', 'other', 'another', 'every', 'any', 'one',
  'people', 'person', 'respondents', 'respondent', 'participants', 'researchers', 'users', 'companies', 'company', 'survey', 'study', 'report', 'authors',
]);

/**
 * The names, numbers and addresses in `claim` that `input` does not hold. A name
 * is a word with a capital letter (holdsCapitalised), the first word included: that
 * is where a model puts the name it takes a pronoun to mean. A number is a run of digits in any
 * script, a spelled number or a size word (MAGNITUDES). Spelled numbers in the
 * input count as their digits.
 */
export function inventedTokens(claim: string, input: string, held: InputForms = inputForms(input)): string[] {
  const out = addressesIn(claim).filter((address) => !input.includes(address));
  const list = tokens(claim);
  list.forEach((t, i) => {
    if (NUMBER.test(t)) {
      if (!held.words.has(trimZeros(t))) out.push(t);
      return;
    }
    const word = t.toLowerCase();
    const pair = i + 1 < list.length ? SPELLED.get(`${word} ${list[i + 1]!.toLowerCase()}`) : undefined;
    const digits = pair ?? SPELLED.get(word);
    if (digits !== undefined) {
      // "one" and "zero" are also ordinary words ("no one", "one of the").
      if (Number(digits) > 1 && !held.words.has(digits)) out.push(t);
      return;
    }
    const short = MAGNITUDES.get(singular(word));
    if (short !== undefined) {
      if (!holdsWord(held, word) && !short.some((s) => held.sizes.has(s))) out.push(t);
      return;
    }
    if (/^\p{Lu}/u.test(t) && !NOT_NAMES.has(word) && !holdsCapitalised(held, word, list[i + 1]?.toLowerCase(), i === 0)) out.push(t);
  });
  return out;
}

/** Words that say nothing about which sentence a claim came from. */
const COMMON: ReadonlySet<string> = new Set(['the', 'and', 'was', 'were', 'are', 'has', 'have', 'had', 'its', 'for', 'from', 'with', 'that', 'this', 'than', 'their', 'they', 'which', 'also', 'been', 'who', 'not', 'but']);

export const WORDS = new Intl.Segmenter(undefined, { granularity: 'word' });
/** How much of a long text is cut into words or sentences at once: each entry of the platform's reader carries all it was given. */
const PIECE_CHARS = 250;
/** What `reader` makes of a text. A long one is read in pieces, each cut where `cut` ends, a place where a word or sentence always ends. */
export function* inPieces(reader: Intl.Segmenter, text: string, cut: RegExp, chars = PIECE_CHARS): Generator<Intl.SegmentData> {
  let start = 0;
  while (start < text.length) {
    cut.lastIndex = start + chars;
    const m = text.length - start > chars ? cut.exec(text) : null;
    const end = m === null ? text.length : m.index + m[0].length;
    yield* reader.segment(text.slice(start, end));
    start = end;
  }
}
/**
 * Where a word always ends, in a lowercased text: between a space or tab and a plain character
 * that is not the same, after a plain mark that is never part of a word, and between two plain
 * marks. ("." and "," may stand inside a word or number: "3.5", "e.g".)
 */
export const WORD_END = /[ \t](?=[!-~])|\t(?= )| (?=\t)|[-"()/*|#%$&+<=>@[\]\\^`{}~!?](?=[ -~])|[.,;:'](?=[ !-/:-@[-^`{-~])/g;
/** After ". " with a plain capital behind it. */
export const SENTENCE_END = /\. (?=[A-Z])/g;
/** The telling words of `text` in any script (a script without spaces is split by the platform's word rules). */
function tellingWords(text: string): Set<string> {
  const flat = asciiDigits(withoutAddresses(text, true)).normalize('NFKD').replace(/\p{M}/gu, '').replace(/(\d),(?=\d{3}(?!\d))/g, '$1').toLowerCase();
  const out = new Set<string>();
  for (const { segment, isWordLike } of inPieces(WORDS, flat, WORD_END)) {
    if (!isWordLike || COMMON.has(segment)) continue;
    if (/^\d/.test(segment)) out.add(trimZeros(segment));
    else if (segment.length >= 3 || NOT_LATIN.test(segment)) out.add(segment.length > 3 ? segment.replace(/s$/, '') : segment);
  }
  return out;
}

/** For a claim's telling words, the sentence of `sentences` that shares the most of them, the first of several: at least two, or half of the claim's; else -1. */
function sentenceOf(sentences: ReadonlyArray<ReadonlySet<string>>): (claim: ReadonlySet<string>) => number {
  const holders = new Map<string, number[]>();
  sentences.forEach((words, i) => {
    for (const w of words) {
      const list = holders.get(w);
      if (list) list.push(i); else holders.set(w, [i]);
    }
  });
  const stems = byStem(holders.keys());
  const holding = new Map<string, Iterable<number>>();
  /** The sentences that hold `w`, or in another script a form of it. */
  const holdersOf = (w: string): Iterable<number> => {
    let found = holding.get(w);
    if (found === undefined) {
      const forms = NOT_LATIN.test(w) ? (stems.get(w.slice(0, STEM)) ?? []).filter((x) => x !== w && sharesStem(x, w)) : [];
      found = forms.length === 0 ? holders.get(w) ?? [] : new Set([w, ...forms].flatMap((x) => holders.get(x) ?? []));
      holding.set(w, found);
    }
    return found;
  };
  const shared = new Int32Array(sentences.length);
  return (claim) => {
    shared.fill(0);
    for (const w of claim) for (const i of holdersOf(w)) shared[i]!++;
    let best = -1;
    let most = 0;
    for (let i = 0; i < shared.length; i++) if (shared[i]! > most) { best = i; most = shared[i]!; }
    return most >= 2 || (most === 1 && claim.size <= 2) ? best : -1;
  };
}

/** The sentences of `text` by the platform's own rules, for scripts the scan's splitter does not read. */
function segmentsOf(text: string): string[] {
  const out: string[] = [];
  for (const line of text.split(/\n+/)) {
    for (const { segment } of inPieces(SENTENCES, line, SENTENCE_END)) if (/\p{L}/u.test(segment)) out.push(segment.trim());
  }
  return out;
}
export const SENTENCES = new Intl.Segmenter(undefined, { granularity: 'sentence' });

/**
 * `claims` with nothing in them the input does not give:
 * - a citation claim keeps only the fields the input holds (groundCitation) and its
 *   text is rebuilt from them; one that then names no work is dropped;
 * - any other claim holding a name, number or address the input does not
 *   (inventedTokens) becomes the sentence it came from, as written, one claim per
 *   sentence. It keeps its id, type and importance. When a kept fact claim already
 *   comes from that sentence, it is dropped instead: the coverage guarantee
 *   (cli/scan.ts guaranteeClaimPerSentence) then checks the sentence unbilled. A
 *   claim that shares nothing with any sentence is dropped.
 * `sentences` are the scan's own, headings included. Order and other ids are unchanged.
 */
export function groundClaims(input: string, claims: Claim[], sentences: readonly string[]): Claim[] {
  const held = inputForms(input);
  const grounded = citationsIn(input);
  const checked = claims.map((claim): Claim | 'invented' | undefined => {
    if (isCitationClaim(claim)) {
      const citation = grounded(claim.citation!);
      return citation ? { ...claim, citation, text: citationClaimText(citation) } : undefined;
    }
    return inventedTokens(claim.text, input, held).length === 0 ? claim : 'invented';
  });
  if (!checked.includes('invented')) return checked.filter((c): c is Claim => c !== undefined && c !== 'invented');

  const readable = [...sentences];
  const closest = sentenceOf(readable.map(tellingWords));
  const taken = new Set<number>();
  for (const c of checked) {
    if (c && c !== 'invented' && c.type === 'fact' && !isCitationClaim(c)) taken.add(closest(tellingWords(c.text)));
  }
  let others: { text: string[]; closest: (claim: ReadonlySet<string>) => number } | undefined;
  /** The sentence a claim is replaced by, or undefined when a kept claim already comes from it or none fits. */
  const replacement = (claim: Claim): string | undefined => {
    const own = tellingWords(claim.text);
    const at = closest(own);
    if (at >= 0) return taken.has(at) ? undefined : readable[at];
    if (others === undefined) {
      const segments = segmentsOf(input).filter((segment) => !/\p{Script=Latin}{3}/u.test(segment));
      others = { text: segments, closest: sentenceOf(segments.map(tellingWords)) };
    }
    const found = others.closest(own);
    return found >= 0 ? others.text[found] : undefined;
  };
  // Facts choose first: an opinion or interpretation from the same sentence never takes the place of the fact that gets checked.
  const used = new Set<string>();
  const texts = new Map<number, string>();
  for (const facts of [true, false]) {
    checked.forEach((c, i) => {
      if (c !== 'invented' || (claims[i]!.type === 'fact') !== facts) return;
      const text = replacement(claims[i]!);
      if (text === undefined || used.has(text)) return;
      used.add(text);
      texts.set(i, text);
    });
  }
  return checked.flatMap((c, i): Claim[] => {
    if (c !== 'invented') return c ? [c] : [];
    const text = texts.get(i);
    return text === undefined ? [] : [{ ...claims[i]!, text }];
  });
}
