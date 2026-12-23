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
import { citationClaimText, groundCitation, isCitationClaim } from './citation.js';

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

/** Size words, with the short forms a text may use for them ("4.2M"). "5 million" is not in a text that says "5 billion". */
const MAGNITUDES: ReadonlyMap<string, readonly string[]> = new Map([
  ['half', []], ['dozen', []], ['hundred', []],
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
interface InputForms { words: Set<string>; notLatin: string[] }

/** Every word (lowercased, a trailing s dropped) and number the input holds, spelled numbers also as digits. */
function inputForms(text: string): InputForms {
  const list = tokens(text).map((t) => (NUMBER.test(t) ? trimZeros(t) : t.toLowerCase()));
  const words = new Set<string>();
  list.forEach((t, i) => {
    words.add(t);
    if (!NUMBER.test(t)) words.add(t.replace(/s$/, ''));
    const pair = i + 1 < list.length ? SPELLED.get(`${t} ${list[i + 1]}`) : undefined;
    const single = SPELLED.get(t);
    if (pair !== undefined) words.add(pair);
    if (single !== undefined) words.add(single);
  });
  return { words, notLatin: [...words].filter((w) => NOT_LATIN.test(w)) };
}

/** How much of a word's end may change with its case in a language that inflects names ("Москва", "Москве"). */
const MAX_ENDING = 3;

function sharesStem(a: string, b: string): boolean {
  let n = 0;
  while (n < a.length && n < b.length && a[n] === b[n]) n++;
  return n >= 3 && a.length - n <= MAX_ENDING && b.length - n <= MAX_ENDING;
}

function holdsWord(held: InputForms, word: string): boolean {
  if (held.words.has(word) || held.words.has(word.replace(/s$/, ''))) return true;
  return NOT_LATIN.test(word) && held.notLatin.some((w) => sharesStem(w, word));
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
 * is a word with a capital letter, the first word included: that is where a model
 * puts the name it takes a pronoun to mean. A number is a run of digits in any
 * script, a spelled number or a size word (MAGNITUDES). Spelled numbers in the
 * input count as their digits.
 */
export function inventedTokens(claim: string, input: string): string[] {
  const held = inputForms(input);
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
    const short = MAGNITUDES.get(word.replace(/s$/, ''));
    if (short !== undefined) {
      if (!holdsWord(held, word) && !short.some((s) => held.words.has(s))) out.push(t);
      return;
    }
    if (/^\p{Lu}/u.test(t) && !NOT_NAMES.has(word) && !holdsWord(held, word)) out.push(t);
  });
  return out;
}

/** Words that say nothing about which sentence a claim came from. */
const COMMON: ReadonlySet<string> = new Set(['the', 'and', 'was', 'were', 'are', 'has', 'have', 'had', 'its', 'for', 'from', 'with', 'that', 'this', 'than', 'their', 'they', 'which', 'also', 'been', 'who', 'not', 'but']);

/** The telling words of `text` in any script (a script without spaces is split by the platform's word rules). */
function tellingWords(text: string): Set<string> {
  const flat = asciiDigits(withoutAddresses(text, true)).normalize('NFKD').replace(/\p{M}/gu, '').replace(/(\d),(?=\d{3}(?!\d))/g, '$1').toLowerCase();
  const out = new Set<string>();
  for (const { segment, isWordLike } of new Intl.Segmenter(undefined, { granularity: 'word' }).segment(flat)) {
    if (!isWordLike || COMMON.has(segment)) continue;
    if (/^\d/.test(segment)) out.add(trimZeros(segment));
    else if (segment.length >= 3 || NOT_LATIN.test(segment)) out.add(segment.length > 3 ? segment.replace(/s$/, '') : segment);
  }
  return out;
}

/** The sentence of `sentences` that shares the most telling words with `claim`: at least two, or half of the claim's; else -1. */
function sentenceOf(claim: Set<string>, sentences: ReadonlyArray<Set<string>>): number {
  let best = -1;
  let most = 0;
  sentences.forEach((words, i) => {
    let shared = 0;
    for (const w of claim) if (words.has(w) || (NOT_LATIN.test(w) && [...words].some((x) => NOT_LATIN.test(x) && sharesStem(x, w)))) shared++;
    if (shared > most) { best = i; most = shared; }
  });
  return most >= 2 || (most === 1 && claim.size <= 2) ? best : -1;
}

/** The sentences of `text` by the platform's own rules, for scripts the scan's splitter does not read. */
function segmentsOf(text: string): string[] {
  return text.split(/\n+/).flatMap((line) => [...new Intl.Segmenter(undefined, { granularity: 'sentence' }).segment(line)].map((s) => s.segment.trim()))
    .filter((s) => /\p{L}/u.test(s));
}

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
 * `sentences` are the scan's own (splitSentences). Order and other ids are unchanged.
 */
export function groundClaims(input: string, claims: Claim[], sentences: readonly string[]): Claim[] {
  const checked = claims.map((claim): Claim | 'invented' | undefined => {
    if (isCitationClaim(claim)) {
      const citation = groundCitation(claim.citation!, input);
      return citation ? { ...claim, citation, text: citationClaimText(citation) } : undefined;
    }
    return inventedTokens(claim.text, input).length === 0 ? claim : 'invented';
  });
  if (!checked.includes('invented')) return checked.filter((c): c is Claim => c !== undefined && c !== 'invented');

  const readable = [...sentences];
  const words = readable.map(tellingWords);
  const taken = new Set<number>();
  for (const c of checked) {
    if (c && c !== 'invented' && c.type === 'fact' && !isCitationClaim(c)) taken.add(sentenceOf(tellingWords(c.text), words));
  }
  let others: { text: string[]; words: Array<Set<string>> } | undefined;
  const used = new Set<string>();
  const out: Claim[] = [];
  checked.forEach((c, i) => {
    if (c === undefined) return;
    if (c !== 'invented') { out.push(c); return; }
    const claim = claims[i]!;
    const own = tellingWords(claim.text);
    let text: string | undefined;
    const at = sentenceOf(own, words);
    if (at >= 0) {
      if (taken.has(at)) return;
      text = readable[at];
    } else {
      if (others === undefined) { const t = segmentsOf(input).filter((s) => !/\p{Script=Latin}{3}/u.test(s)); others = { text: t, words: t.map(tellingWords) }; }
      const found = sentenceOf(own, others.words);
      text = found >= 0 ? others.text[found] : undefined;
    }
    if (text === undefined || used.has(text)) return;
    used.add(text);
    out.push({ ...claim, text });
  });
  return out;
}
