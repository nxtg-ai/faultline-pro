/**
 * Citation claims (N-237).
 *
 * A reference list used to come back from extraction as about six field claims
 * per reference (title, year, pages, authors, DOI...). Under the verify cap of 8
 * only about two references were then checked, and each field was judged
 * against whatever the search found, often a different work. A cited work is
 * now ONE `fact` claim carrying a `citation` object, whose text says the work
 * exists as cited. This module holds the shared extraction rule, the parse-time
 * sanitizer and the deterministic claim text.
 */
import type { CitationRef, Claim } from '../types.js';

/** Longest value kept for one citation field; `raw` gets more room for a whole reference. */
const MAX_FIELD_CHARS = 500;
const MAX_RAW_CHARS = 2000;
/** How far into a `year` field a year is looked for: past "published in September " and no further. */
const YEAR_WITHIN_CHARS = 32;

/**
 * The extraction rule every provider's prompt includes, so all four extract
 * citations the same way.
 */
export const CITATION_EXTRACTION_RULE = `CITATIONS RULE: A bibliography or reference-list entry, or an inline citation, is ONE claim, never one claim per field. For each cited work return a single claim with type "fact" and a "citation" object with the keys "title", "authors", "year", "venue", "doi" and "raw" (omit any key the text does not give; "raw" is the reference exactly as it appears in the text). Do NOT also return separate claims for the title, authors, year, volume, pages, venue or DOI of that work. An inline citation such as "(Smith et al., 2021)" that matches a reference-list entry adds nothing beyond that entry's claim. An inline citation with no matching entry is one citation claim with the authors and year it gives. The sentence an inline citation supports is still its own claim, without the citation.`;

/**
 * The `citation` property for Gemini's responseSchema: structured output drops any
 * property it does not declare. `raw` is written first: with it last, the model ran
 * on inside `year` ("2021IndexError: ...") in 36 of 60 replies and left out the
 * fields after it (the DOI in 27); with it first, in 0 of 60 (2026-12-24, GoPMO
 * 1.18.11.7.169).
 */
export const GEMINI_CITATION_SCHEMA = {
  type: 'OBJECT',
  properties: {
    title: { type: 'STRING' },
    authors: { type: 'STRING' },
    year: { type: 'STRING' },
    venue: { type: 'STRING' },
    doi: { type: 'STRING' },
    raw: { type: 'STRING' },
  },
  propertyOrdering: ['raw', 'title', 'authors', 'year', 'venue', 'doi'],
} as const;

/** Longest DOI accepted; real DOIs are far shorter. */
export const MAX_DOI_CHARS = 200;
/** The characters a DOI may contain here: a strict subset of the DOI syntax, nothing that changes a URL. */
const DOI_SHAPE = /^10\.\d{4,9}\/[-._;()/:a-z0-9]+$/;
/** A DOI at the start of a string, cut at the first character outside the allowed set. */
const DOI_HEAD = /^10\.\d{4,9}\/[-._;()/:A-Za-z0-9]+/;
const DOI_IN_TEXT = /\b10\.\d{4,9}\/[-._;()/:A-Za-z0-9]+/;
const DOI_PREFIX = /^(?:https?:\/\/)?(?:dx\.)?(?:doi\.org\/)|^doi:\s*|^doi\s+/i;
const TRAILING_PUNCTUATION = /[.,;:]+$/;

/** Drop a trailing ")" only when it closes nothing inside the DOI (DOIs may contain balanced parentheses). */
function stripUnbalancedParen(doi: string): string {
  let out = doi;
  while (out.endsWith(')')) {
    const opens = (out.match(/\(/g) ?? []).length;
    const closes = (out.match(/\)/g) ?? []).length;
    if (closes <= opens) break;
    out = out.slice(0, -1).replace(TRAILING_PUNCTUATION, '');
  }
  return out;
}

function decodePercent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** True when every `/`-separated segment is non-empty and none is `.` or `..` (no path traversal). */
function hasSafeSegments(doi: string): boolean {
  return doi.split('/').every((segment) => segment.length > 0 && segment !== '.' && segment !== '..');
}

/**
 * A cited DOI in canonical form, or null when `raw` is not a DOI. Strips a
 * resolver prefix (`https://doi.org/`, `dx.doi.org/`, `doi:`) and decodes
 * percent-escapes, then keeps `10.<registrant>/<suffix>` only up to the first
 * character outside `-._;()/:` and ASCII letters and digits (so the rest of a
 * reference is never swallowed), drops trailing punctuation and an unbalanced
 * closing parenthesis, and lowercases (DOIs are case-insensitive). It is then
 * ALLOWLISTED: the strict shape, at most MAX_DOI_CHARS characters, and no
 * empty, `.` or `..` path segment. Only a string that passes reaches a DOI
 * lookup URL, so nothing but a DOI can leave in that request, and it cannot
 * walk the URL path (N-237).
 *
 * @example
 *   normalizeDoi('https://doi.org/10.1038/NATURE14539.') // '10.1038/nature14539'
 *   normalizeDoi('doi: 10.1038/nature14539')            // '10.1038/nature14539'
 *   normalizeDoi('10.1038/../../secret')                // null
 *   normalizeDoi('not a doi')                           // null
 */
export function normalizeDoi(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  let doi = raw.trim();
  for (let i = 0; i < 3 && DOI_PREFIX.test(doi); i++) doi = doi.replace(DOI_PREFIX, '').trim();
  const head = DOI_HEAD.exec(decodePercent(doi));
  if (!head) return null;
  doi = stripUnbalancedParen(head[0].replace(TRAILING_PUNCTUATION, '')).toLowerCase();
  if (doi.length > MAX_DOI_CHARS || !DOI_SHAPE.test(doi) || !hasSafeSegments(doi)) return null;
  return doi;
}

/** The first DOI written anywhere in `text`, normalized, or null. */
export function findDoiInText(text: string): string | null {
  const match = DOI_IN_TEXT.exec(text);
  return match ? normalizeDoi(match[0]) : null;
}

/** A field as a single-line string of at most `max` characters, or undefined when empty or not text. */
function cleanField(value: unknown, max: number): string | undefined {
  const text = typeof value === 'number' && Number.isFinite(value) ? String(value) : value;
  if (typeof text !== 'string') return undefined;
  // eslint-disable-next-line no-control-regex
  const flat = text.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return flat.length > 0 ? flat.slice(0, max) : undefined;
}

/** Authors may arrive as one string or a list of names. */
function cleanAuthors(value: unknown): string | undefined {
  if (Array.isArray(value)) {
    const names = value.map((v) => cleanField(v, MAX_FIELD_CHARS)).filter((v): v is string => v !== undefined);
    return names.length > 0 ? cleanField(names.join(', '), MAX_FIELD_CHARS) : undefined;
  }
  return cleanField(value, MAX_FIELD_CHARS);
}

/** An author written last name first with initials ("Okafor, N."). */
const LISTED_AUTHOR = /\p{Lu}[\p{L}'\u2019-]+, (?:\p{Lu}\.[ -]?)+/u;

/** The bullet or number a list puts before an entry. */
const LIST_MARK = /^(?:[-*\u2022]|\[\d{1,3}\]|\d{1,3}[.)])\s+/;

/** One entry of a reference list in the form "Authors (year). Title. Venue ...". `title` only when it is plain where it ends. */
interface ReferenceEntry { authors: string; year: string; title?: string; raw: string }

/** Short forms whose period does not end a title. */
const TITLE_ABBREVIATION = /(?:^|[\s(])(?:St|Dr|Mr|Mrs|Ms|Jr|Sr|Capt|Col|Lt|Sgt|Rev|Hon|vs|v|Vol|Inc|Ltd|Co|Corp|Ed|Eds|Prof|Mt|Ft|Gen|Gov|Sen|Rep|etc|al|e\.g|i\.e|\p{L}(?:\.\p{L})+)$/u;

/**
 * The title at the start of `rest` ("The St. Louis fair. Quay Press."), or undefined
 * when where it ends cannot be told: after a short word in capitals ("The state of
 * AI. Quay Press.") or a question mark that a venue or a second half may follow.
 */
function titleOf(rest: string): string | undefined {
  const text = rest.replace(/^["\u201c*_]{1,2}/, '');
  for (const m of text.matchAll(/[.?!](?=["\u201d*_]{0,2}(?:\s|$))/g)) {
    const head = text.slice(0, m.index);
    if (head.length > 400) return undefined;
    if (m[0] === '.') {
      if (TITLE_ABBREVIATION.test(head) || (/(?:^|\s)No$/.test(head) && /^\.\s\d/.test(text.slice(m.index)))) continue;
      return head.trim().length < 3 || /(?:^|\s)\p{Lu}{1,4}$/u.test(head) ? undefined : head.replace(/["\u201d*_]+$/, '').trim();
    }
    // "How long do ships wait? Port Studies, 4(2), 88-104.": a numbered venue follows, so the title ends here.
    const after = text.slice(m.index + 1).replace(/^["\u201d*_]{0,2}\s*/, '');
    if (after === '' || /^[^.?!]{2,120}, ?\d/.test(after)) return head.trim() + m[0];
    // Two more parts ("Evidence from six trials. Quay Press."): the first of them belongs to the title.
    if (!/[.?!]\s+\S/.test(after)) return undefined;
  }
  return undefined;
}

/**
 * `line` read as a reference entry, or undefined. "Okafor, N., & Lind, T. (2019).
 * Weather and Waiting at Sea. Harbour Press." A line of the text that only looks
 * like one ("Okafor (2019). The port closed in May.") is not: outside a reference
 * list (`listed`) the authors must be written last name first with initials.
 */
function referenceEntry(line: string, listed: boolean): ReferenceEntry | undefined {
  if (line.length > MAX_RAW_CHARS) return undefined;
  const raw = line.trim().replace(LIST_MARK, '');
  const m = /^(\p{Lu}[^()]{1,400}?),? \((\d{4}[a-z]?)(?:, [^()]{1,30})?\)[.,:]? (?=\S)/u.exec(raw);
  if (!m || (!listed && !LISTED_AUTHOR.test(m[1]!))) return undefined;
  const title = titleOf(raw.slice(m[0].length));
  return { authors: m[1]!, year: m[2]!, ...(title === undefined ? {} : { title }), raw };
}

/**
 * The year a `year` field gives: four digits standing alone near its start, with an
 * optional letter ("2021a"), or undefined. What follows them is cut, because a model
 * can run on inside the field ("2021IndexError: ", "2017-01-01"); a value with no
 * such digits ("2021000", "n.d.") is no year.
 */
function yearOf(value: unknown): string | undefined {
  const text = cleanField(value, YEAR_WITHIN_CHARS + 6);
  const m = text === undefined ? null : /(?<!\d)\d{4}(?!\d)(?:[a-z](?![\p{L}\p{N}]))?/u.exec(text);
  return m !== null && m.index <= YEAR_WITHIN_CHARS ? m[0] : undefined;
}

/** `raw` read as a reference with a title ("Authors (year). Title. Venue."), or undefined. "Okafor (2019) found that ..." is a sentence, not one. */
function entryOfRaw(raw: string | undefined): ReferenceEntry | undefined {
  if (raw === undefined || !/\(\d{4}[a-z]?[^()]{0,40}\)[.:]/.test(raw)) return undefined;
  return referenceEntry(raw, true);
}

/**
 * The title that stands right after the authors in `raw`, for the styles that put the
 * year later: "Hartwell J, Osei P. Sleep debt and sales. J Appl Focus. 2021", or
 * LeCun, Yann, et al. "Deep Learning." Nature, 2015. Undefined when `raw` does not open
 * with `authors`, gives no year, or goes on as a sentence ("Smith et al. found that").
 */
function titleAfterAuthors(raw: string | undefined, authors: string | undefined): string | undefined {
  const names = authors?.replace(/[\s.,;:]+$/, '');
  if (raw === undefined || !names || !/(?<!\d)\d{4}(?!\d)/.test(raw)) return undefined;
  const line = raw.replace(LIST_MARK, '');
  if (!line.startsWith(names)) return undefined;
  const gap = /^\s*[.,:]?\s*(?:(?<=[.:]\s*)(?=[\p{Lu}\p{N}])|(?=["\u201c]))/u.exec(line.slice(names.length));
  return gap === null ? undefined : titleOf(line.slice(names.length + gap[0].length));
}

/**
 * The citation object a model returned, reduced to known string fields of
 * bounded length, or undefined when it names neither a title nor authors and
 * a year (nothing to look up). A DOI that fails normalizeDoi is dropped. A title,
 * authors, year or DOI the model left out is read from `raw`, the reference as
 * written, when it gives one; a `year` that is no year is dropped (yearOf).
 */
export function sanitizeCitation(value: unknown): CitationRef | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const v = value as Record<string, unknown>;
  const raw = cleanField(v.raw, MAX_RAW_CHARS);
  const written = entryOfRaw(raw);
  const authors = cleanAuthors(v.authors) ?? cleanField(written?.authors, MAX_FIELD_CHARS);
  const citation: CitationRef = {
    title: cleanField(v.title, MAX_FIELD_CHARS) ?? cleanField(written?.title ?? titleAfterAuthors(raw, authors), MAX_FIELD_CHARS),
    authors,
    year: yearOf(v.year) ?? written?.year,
    venue: cleanField(v.venue, MAX_FIELD_CHARS),
    doi: normalizeDoi(v.doi) ?? (raw ? findDoiInText(raw) : null) ?? undefined,
    raw,
  };
  if (!citation.title && !(citation.authors && citation.year)) return undefined;
  for (const key of Object.keys(citation) as Array<keyof CitationRef>) {
    if (citation[key] === undefined) delete citation[key];
  }
  return citation;
}

/**
 * The claim text for a citation, built from its fields so every provider
 * phrases it the same way and the verifier is asked whether the work exists
 * as cited.
 *
 * @example
 *   citationClaimText({ title: 'Deep learning', authors: 'LeCun, Y.', year: '2015', venue: 'Nature', doi: '10.1038/nature14539' })
 *   // 'The work "Deep learning" by LeCun, Y. (2015), DOI 10.1038/nature14539 exists as cited.'
 *   citationClaimText({ authors: 'Smith et al.', year: '2021' })
 *   // 'A work by Smith et al. (2021) exists as cited.'
 */
export function citationClaimText(c: CitationRef): string {
  const head = c.title ? `The work "${c.title}"` : 'A work';
  const by = c.authors ? ` by ${c.authors}` : '';
  const year = c.year ? ` (${c.year})` : '';
  // The venue stays on the claim's citation fields but out of the text the
  // verifier judges: volume, issue and conference numbering often differ for a
  // correct citation (NeurIPS 2017 is the 31st conference, proceedings volume
  // 30), and a judge asked about them contradicted a real paper.
  const doi = c.doi ? `, DOI ${c.doi}` : '';
  return `${head}${by}${year}${doi} exists as cited.`;
}

/**
 * True for a citation with no title and no DOI: "A work by Okafor (2019) exists as
 * cited." is true of anyone who published that year, so a search that supports it
 * has not found the work (lib/verdict-guard.ts unnamedReferenceVerdict).
 */
export function isUnnamedReference(citation: CitationRef | undefined): boolean {
  return citation !== undefined && !citation.title && !citation.doi;
}

/** True for a claim extraction marked as a citation. */
export function isCitationClaim(claim: Claim): boolean {
  return claim.citation !== undefined && claim.citation !== null && typeof claim.citation === 'object';
}

/**
 * `item` (one extracted claim, already checked) with its citation applied: a
 * valid citation makes it a `fact` with the canonical text; an invalid one is
 * removed so nothing unchecked rides on the claim.
 */
export function applyCitation(claim: Claim): Claim {
  if (!('citation' in claim)) return claim;
  const citation = sanitizeCitation(claim.citation);
  if (!citation) {
    const { citation: _dropped, ...rest } = claim;
    return rest;
  }
  return { ...claim, type: 'fact', text: citationClaimText(citation), citation };
}

/** Lowercase alphanumerics and single spaces, for coverage matching. */
function normalizeForCoverage(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9 ]/g, '').replace(/\s+/g, ' ').trim();
}

const NOT_SURNAMES = new Set(['et', 'al', 'and', 'eds', 'ed']);

/** Author surnames (words of 2+ letters, lowercased) from an authors string; initials and "et al." left out. */
export function authorSurnames(authors: string | undefined): string[] {
  if (!authors) return [];
  return (authors.match(/\p{L}[\p{L}'\u2019-]+/gu) ?? [])
    .map((w) => w.toLowerCase())
    .filter((w) => !NOT_SURNAMES.has(w));
}

/**
 * True when `line` is itself the reference entry for `c`: it names the work
 * (its DOI, or its title of at least 3 words) AND carries the citation's year
 * AND at least one author surname. A body sentence that only mentions the
 * title is not a reference entry.
 */
function isReferenceLine(line: string, c: CitationRef): boolean {
  const lower = line.toLowerCase();
  const title = c.title && c.title.split(/\s+/).length >= 3 ? c.title.toLowerCase() : undefined;
  const namesWork = (c.doi !== undefined && lower.includes(c.doi)) || (title !== undefined && lower.includes(title));
  if (!namesWork || !c.year || !lower.includes(c.year.toLowerCase())) return false;
  const words = new Set(lower.match(/\p{L}[\p{L}'\u2019-]+/gu) ?? []);
  return authorSurnames(c.authors).some((surname) => words.has(surname));
}

/**
 * The stretches of `text` the citation claims account for, normalized like
 * the per-sentence guarantee normalizes sentences: each citation's `raw`, or,
 * only when the model gave none, each line of `text` that is itself the
 * reference entry (isReferenceLine: the work, its year and an author surname
 * on one line). A sentence inside one of these is a fragment of a reference,
 * not a separate assertion. A body sentence that merely contains a cited
 * title is never suppressed (N-237).
 */
export function citationSpans(text: string, claims: Claim[]): string[] {
  const lines = text.split(/\r?\n/);
  const spans: string[] = [];
  for (const claim of claims) {
    const c = claim.citation;
    if (!c || typeof c !== 'object') continue;
    if (c.raw) {
      spans.push(normalizeForCoverage(c.raw));
      continue;
    }
    for (const line of lines) {
      if (isReferenceLine(line, c)) spans.push(normalizeForCoverage(line));
    }
  }
  return spans.filter((s) => s.length > 0);
}

/**
 * True when `sentence` is made of reference fragments: each of its lines
 * either lies wholly inside one of `spans` (the whole normalized line appears
 * in a span, on word boundaries) or is a short line of under 3 words, such as a "References"
 * heading the splitter joined to the first entry; and at least one line is
 * inside a span. A sentence can run across two entries when one lacks closing
 * punctuation, so lines are checked one by one. Matching only the first 40
 * characters (before 2026-12) let a body sentence that begins with a cited
 * title ("Synthetic benchmarks for imaginary tasks cut costs by 90 percent.")
 * pass as part of the reference and go unchecked.
 */
export function isInsideReferences(sentence: string, spans: string[]): boolean {
  if (spans.length === 0) return false;
  const lines = sentence.split(/\r?\n/).map(normalizeForCoverage).filter((l) => l.length > 0);
  // Whole words: padded, so "ice rose" is not inside "why the price rose".
  const inSpan = (line: string): boolean => spans.some((span) => ` ${span} `.includes(` ${line} `));
  return lines.some(inSpan) && lines.every((line) => inSpan(line) || line.split(' ').length < 3);
}
