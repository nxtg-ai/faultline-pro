import type { Claim, ClaimContext } from '../types';

/**
 * Claim context fields (Claim.context): what a claim depends on from elsewhere
 * in its paragraph, so it is searched and judged as applying to the right
 * subject, scope, time and baseline.
 *
 * Extraction asks the model for the fields. The model's values are never
 * trusted: a field is kept only when it is an exact substring of the claim's own
 * paragraph after whitespace and quote-mark normalisation (checkContextFields).
 * A field the model invented is therefore dropped by construction.
 *
 * With no field set, nothing here changes a request: contextSearchTerms is '' (the
 * search runs on the claim text alone) and the judge block is an empty string.
 */

/** The context fields, in the order they are searched and shown to the judge. */
export const CONTEXT_FIELDS = ['subject', 'scope', 'time', 'baseline'] as const;
export type ContextField = (typeof CONTEXT_FIELDS)[number];

/**
 * The extraction prompt's line for the context object, shared by every
 * provider so the field means the same thing whichever model extracts.
 */
export const CONTEXT_EXTRACTION_RULE = `- context: optional. Include it only when the claim depends on words elsewhere in the same paragraph for what it means. An object with any of these fields, each copied word for word from the paragraph:
  - subject: who or what the claim is about, when the claim refers to it only by a pronoun or a short reference. This includes first person (I, we, our, us, my): copy the name of the person or organization the paragraph says is speaking
  - scope: the group, place or condition the claim is limited to
  - time: the time frame the claim applies to
  - baseline: what a comparison or change in the claim is measured against
  Leave out any field the claim's own text already states, and leave out context when the claim stands on its own.`;

/** The Gemini responseSchema entry for the context object: four optional strings. */
export const GEMINI_CONTEXT_SCHEMA = {
  type: 'OBJECT',
  properties: {
    subject: { type: 'STRING' },
    scope: { type: 'STRING' },
    time: { type: 'STRING' },
    baseline: { type: 'STRING' },
  },
} as const;

const SINGLE_QUOTES = /[‘’‚‛′`´]/g;
const DOUBLE_QUOTES = /[“”„‟″«»]/g;

/**
 * Text as compared for the substring check: curly and other quote marks and
 * apostrophes read as straight ones, every run of whitespace as one space, ends
 * trimmed. Case and every other character are kept.
 */
export function normaliseForMatch(text: string): string {
  return text
    .normalize('NFC')
    .replace(SINGLE_QUOTES, "'")
    .replace(DOUBLE_QUOTES, '"')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * The context fields that survive the check against `paragraph`, or undefined
 * when none does. A field survives only when it is a non-empty string whose
 * normalised text is a substring of the normalised paragraph. Anything else (an
 * invented phrase, a near miss, an empty or non-string value, an unknown key, a
 * context that is not an object) is dropped. A kept value is the model's text
 * with its whitespace collapsed.
 */
export function checkContextFields(context: unknown, paragraph: string): ClaimContext | undefined {
  if (typeof context !== 'object' || context === null || Array.isArray(context)) return undefined;
  if (typeof paragraph !== 'string') return undefined;
  const haystack = normaliseForMatch(paragraph);
  if (haystack === '') return undefined;
  const out: ClaimContext = {};
  for (const field of CONTEXT_FIELDS) {
    const value = (context as Record<string, unknown>)[field];
    if (typeof value !== 'string') continue;
    const needle = normaliseForMatch(value);
    if (needle === '' || !haystack.includes(needle)) continue;
    out[field] = value.replace(/\s+/g, ' ').trim();
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * The shape check extraction applies before the paragraph check: only the four
 * fields, only non-empty strings. Undefined when nothing is left. It does not
 * check the paragraph; checkContextFields does.
 */
export function contextShapeOf(context: unknown): ClaimContext | undefined {
  if (typeof context !== 'object' || context === null || Array.isArray(context)) return undefined;
  const out: ClaimContext = {};
  for (const field of CONTEXT_FIELDS) {
    const value = (context as Record<string, unknown>)[field];
    if (typeof value === 'string' && value.trim() !== '') out[field] = value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** The set fields of a claim's context, in CONTEXT_FIELDS order. Empty when there is none. */
export function contextEntries(claim: Pick<Claim, 'context'>): Array<[ContextField, string]> {
  const context = claim.context;
  if (!context || typeof context !== 'object') return [];
  return CONTEXT_FIELDS
    .map((field): [ContextField, unknown] => [field, (context as Record<string, unknown>)[field]])
    .filter((entry): entry is [ContextField, string] => typeof entry[1] === 'string' && entry[1].trim() !== '');
}

/**
 * The set fields the claim text does not already contain (compared normalised,
 * ignoring case), each once, joined by a space. '' when there are none.
 */
export function contextSearchTerms(claim: Pick<Claim, 'text' | 'context'>): string {
  const text = normaliseForMatch(claim.text).toLowerCase();
  const seen = new Set<string>();
  const terms: string[] = [];
  for (const [, value] of contextEntries(claim)) {
    const key = normaliseForMatch(value).toLowerCase();
    if (key === '' || text.includes(key) || seen.has(key)) continue;
    seen.add(key);
    terms.push(value.trim());
  }
  return terms.join(' ');
}

const FIELD_LABELS: Record<ContextField, string> = {
  subject: 'Subject',
  scope: 'Scope',
  time: 'Time',
  baseline: 'Baseline',
};

/**
 * The judge prompt's context block, each line prefixed by `indent`, starting
 * with a blank line. '' when the claim has no context, so a prompt built with it
 * is byte-identical to one built without it. `searchHint` adds the line that asks
 * a judge with its own search tool to search for the context terms.
 */
export function contextJudgeBlock(claim: Pick<Claim, 'text' | 'context'>, indent: string, searchHint = false): string {
  const entries = contextEntries(claim);
  if (entries.length === 0) return '';
  const lines = [
    'CONTEXT RULE: the claim was taken from a longer text. Judge it as applying to this context, copied from that text:',
    ...entries.map(([field, value]) => `- ${FIELD_LABELS[field]}: ${value.trim()}`),
    'Evidence about a different subject, scope, time or baseline neither supports nor contradicts the claim.',
  ];
  const terms = searchHint ? contextSearchTerms(claim) : '';
  if (terms !== '') lines.push(`When you search, include: ${terms}`);
  return `\n\n${lines.map((line) => `${indent}${line}`).join('\n')}`;
}
