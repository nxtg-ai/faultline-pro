/**
 * The disposition of a checked claim: short labels, beside its status, that say
 * what the verdict rests on (rulings Dx3 e697f854 and 7d6099c8, GoPMO
 * 1.18.11.7.153). A status of `unverified` alone does not tell a reader that the
 * sentence is the writer speaking about themselves; the label does.
 *
 * Every label comes from facts the code already holds when the verdict is made.
 * No model is asked and no request changes, and the status is never changed.
 */
import type { Claim, VerificationResult } from '../types.js';
import { isFirstPersonClaim, isNotCheckable, sourceNames } from './verdict-guard.js';
import { contentWords, normaliseForMatch, selfIntroducedName } from './claim-context.js';

/** The vocabulary, in the order labels are listed. */
export const DISPOSITIONS = [
  /** The sentence is the writer (or their organisation) speaking about themselves. */
  'first_person',
  /** Nothing independent confirms a first-person sentence: it stands on the speaker's word. `url`: where the speaker published it, when a copy was found. */
  'speaker_own_account',
  /** A source was a copy of the text under check and did not count. `url`: that copy. */
  'copy_set_aside',
  /** The search gave no source that could count. */
  'no_source_found',
  /** Sources were found and read, but none names who or what the claim is about. Not said when a source came with no page text (Google grounding gives a title and an address). */
  'subject_not_named_in_sources',
  /** The verdict rests on at least one source that is not a copy of the text. */
  'independent_source',
] as const;
export type DispositionKind = (typeof DISPOSITIONS)[number];
export interface Disposition { kind: DispositionKind; url?: string }

/** True when a source carries text of its page, so what it names can be read. */
function hasPageText(source: { excerpts?: unknown; snippet?: unknown }): boolean {
  return [source.snippet, ...(Array.isArray(source.excerpts) ? source.excerpts : [])].some((t) => typeof t === 'string' && t.trim() !== '');
}

/** True when `source` names `subject`: as written, or with all its words in another order ("IBM's Breach Report 2024", "the 2024 breach report by IBM"). A person's name counts only as written. */
function names(source: { title?: unknown; snippet?: unknown; excerpts?: unknown }, subject: string): boolean {
  if (sourceNames(source, subject)) return true;
  const words = [...contentWords(subject)];
  if (words.length < 3) return false;
  // A whole sentence given as the subject is not a name a source could hold.
  if (subject.split(/\s+/).length > MAX_NAME_WORDS) return true;
  const held = contentWords([source.title, source.snippet, ...(Array.isArray(source.excerpts) ? source.excerpts : [])].filter((t) => typeof t === 'string').join(' '));
  return words.every((w) => held.has(w));
}

const MAX_NAME_WORDS = 8;

const DEFINITE: ReadonlySet<string> = new Set(['supported', 'contradicted', 'mixed']);

/**
 * The labels for `result`, in DISPOSITIONS order; undefined for a claim that was
 * not checked (an API error, a skipped or refused one), which has its own reason.
 */
export function dispositionOf(claim: Claim, result: VerificationResult): Disposition[] | undefined {
  if (!result || result.apiError === true || (!DEFINITE.has(result.status) && result.status !== 'unverified')) return undefined;
  const sources = Array.isArray(result.sources) ? result.sources : [];
  const copies = sources.filter((s) => s?.copyOfInput === true);
  const independent = sources.filter((s) => s && s.copyOfInput !== true);
  const definite = DEFINITE.has(result.status);
  const firstPerson = isFirstPersonClaim(claim);
  const subject = normaliseForMatch(claim.context?.subject?.trim() || (firstPerson ? selfIntroducedName(claim.text) ?? '' : ''));

  const out: Disposition[] = [];
  if (firstPerson) out.push({ kind: 'first_person' });
  if (firstPerson && !definite) out.push({ kind: 'speaker_own_account', ...(copies[0]?.uri ? { url: copies[0].uri } : {}) });
  for (const c of copies) out.push({ kind: 'copy_set_aside', ...(c.uri ? { url: c.uri } : {}) });
  if (independent.length === 0 && !isNotCheckable(result)) out.push({ kind: 'no_source_found' });
  if (independent.length > 0 && subject !== '' && independent.every(hasPageText) && !independent.some((s) => names(s, subject))) out.push({ kind: 'subject_not_named_in_sources' });
  if (definite && independent.length > 0) out.push({ kind: 'independent_source' });
  return out.length > 0 ? out : undefined;
}
