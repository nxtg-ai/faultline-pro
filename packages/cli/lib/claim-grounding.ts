/**
 * Nothing in a report that is not in the customer's text (ruling 2026-12-23).
 *
 * An extraction model writes the claims. It may read a title out of a link's
 * address, guess a year, or add a name or figure it knows from elsewhere, and the
 * judge then marks a statement false that the customer never made. This is the
 * code check on every extracted claim, before sentence coverage: a claim is kept
 * only when each name and number in it is in the input. A dropped claim loses
 * nothing: the sentence it came from is then checked word for word by the
 * coverage guarantee (cli/scan.ts guaranteeClaimPerSentence), unbilled.
 */
import type { Claim } from '../types.js';
import { withoutUrls } from './claim-context.js';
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

/** Words of `text`: accents folded, addresses out, digits with their inner , and . kept as one number ("2,600" is 2600, "4.25" stays 4.25). */
function tokens(text: string): string[] {
  const flat = withoutUrls(text).normalize('NFKD').replace(/\p{M}/gu, '').replace(/(\d),(?=\d{3}(?!\d))/g, '$1');
  return flat.match(/\d+(?:\.\d+)*|\p{L}[\p{L}\p{N}]*/gu) ?? [];
}

const NUMBER = /^\d/;
const trimZeros = (n: string): string => (/^\d+\.\d+$/.test(n) ? n.replace(/\.?0+$/, '') : n);

/** Every word (lowercased, a trailing s dropped) and number the input holds, spelled numbers also as digits. */
function inputForms(text: string): Set<string> {
  const list = tokens(text).map((t) => (NUMBER.test(t) ? trimZeros(t) : t.toLowerCase()));
  const out = new Set<string>();
  list.forEach((t, i) => {
    out.add(t);
    if (!NUMBER.test(t)) out.add(t.replace(/s$/, ''));
    const pair = i + 1 < list.length ? SPELLED.get(`${t} ${list[i + 1]}`) : undefined;
    const single = SPELLED.get(t);
    if (pair !== undefined) out.add(pair);
    if (single !== undefined) out.add(single);
  });
  return out;
}

/** Capitalised words a model may add at a claim's start or as grammar, which name nothing. */
const NOT_NAMES: ReadonlySet<string> = new Set([
  'the', 'a', 'an', 'in', 'on', 'at', 'of', 'to', 'for', 'by', 'from', 'with', 'as', 'and', 'or', 'but', 'it', 'its', 'he', 'she', 'they', 'their',
  'this', 'that', 'these', 'those', 'there', 'i', 'we', 'our', 'my', 'according', 'author', 'writer', 'speaker', 'text', 'no', 'not', 'some', 'most', 'all',
  'many', 'more', 'less', 'over', 'under', 'about', 'after', 'before', 'during', 'between', 'when', 'while', 'if', 'both', 'each', 'percent',
]);

/**
 * The names and numbers in `claim` that `input` does not hold. A name is a word
 * with a capital letter that is not the claim's first word (a first word is
 * capitalised by grammar); a number is any run of digits. Spelled numbers in the
 * input count as their digits.
 */
export function inventedTokens(claim: string, input: string): string[] {
  const held = inputForms(input);
  const out: string[] = [];
  tokens(claim).forEach((t, i) => {
    if (NUMBER.test(t)) {
      if (!held.has(trimZeros(t))) out.push(t);
      return;
    }
    if (i === 0 || !/^\p{Lu}/u.test(t)) return;
    const word = t.toLowerCase();
    if (!NOT_NAMES.has(word) && !held.has(word) && !held.has(word.replace(/s$/, ''))) out.push(t);
  });
  return out;
}

/**
 * `claims` with nothing in them the input does not give:
 * - a citation claim keeps only the fields the input holds (groundCitation) and its
 *   text is rebuilt from them; one that then names no work is dropped;
 * - any other claim holding a name or number the input does not is dropped.
 * The order and ids of the others are unchanged.
 */
export function groundClaims(input: string, claims: Claim[]): Claim[] {
  const out: Claim[] = [];
  for (const claim of claims) {
    if (isCitationClaim(claim)) {
      const citation = groundCitation(claim.citation!, input);
      if (citation) out.push({ ...claim, citation, text: citationClaimText(citation) });
    } else if (inventedTokens(claim.text, input).length === 0) {
      out.push(claim);
    }
  }
  return out;
}
