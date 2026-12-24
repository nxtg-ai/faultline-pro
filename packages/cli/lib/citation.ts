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
import { withoutAddresses } from './claim-context.js';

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
 * fields after it (the DOI in 27); with it first, in 0 of 60. `title` must be given,
 * null when the reference prints none: left optional, 14 of 60 printed titles were
 * left out; required, 0 of 90. Its description keeps the address of a plain link from
 * being given as one: 0 of 48 with it, 9 made-up titles without it (2026-12-24, gemini-3.5-flash-lite, GoPMO 1.18.11.7.169).
 */
export const GEMINI_CITATION_SCHEMA = {
  type: 'OBJECT',
  properties: {
    title: {
      type: 'STRING', nullable: true,
      description: 'The title of the work exactly as printed, or null when the reference prints no title. A web address, a site name or an author with a year is not a title.',
    },
    authors: { type: 'STRING' },
    year: { type: 'STRING' },
    venue: { type: 'STRING' },
    doi: { type: 'STRING' },
    raw: { type: 'STRING' },
  },
  propertyOrdering: ['raw', 'title', 'authors', 'year', 'venue', 'doi'],
  required: ['raw', 'title'],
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
const OPENS_WITH_LISTED_AUTHOR = new RegExp(`^${LISTED_AUTHOR.source}`, 'u');

/** The bullet or number a list puts before an entry. */
const LIST_MARK = /^(?:[-*\u2022]|\[\d{1,3}\]|\d{1,3}[.)])\s+/;

/** One entry of a reference list in the form "Authors (year). Title. Venue ...". `title` only when it is plain where it ends. */
interface ReferenceEntry { authors: string; year: string; title?: string; doi?: string; raw: string }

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
 * True when `title`, taken from the start of `rest` by code, can only be a title: at
 * least two words, no volume or page numbers in it, and a venue of more than one word
 * after it. Some styles print no title, so what stands after the year is the journal:
 * "Physical Review Letters, 116(6), 061102.", "Phys. Rev. Lett. 116.", "Nature. 521."
 */
function isPlainTitle(title: string, rest: string): boolean {
  if (title.split(/\s+/).length < 2 || /\d\s*[(:]\s*\d|[,;] ?\d|\s\d+$/.test(title)) return false;
  const after = rest.slice(rest.indexOf(title) + title.length).replace(/^[.?!"\u201d*_\s]+/, '');
  return !/^(?:https?:|doi\b|10\.)/i.test(after) && !/^\p{L}+\.\s/u.test(after) && /^\p{Lu}[^.]*\p{L}{2}/u.test(after);
}

/**
 * `line` read as a reference entry, or undefined. "Okafor, N., & Lind, T. (2019).
 * Weather and Waiting at Sea. Harbour Press." A line of the text that only looks
 * like one ("Okafor (2019). The port closed in May.") is not: outside a reference
 * list (`listed`) the line must open with an author written last name first with
 * initials, so a sentence before a reference is never read as its author.
 */
function referenceEntry(line: string, listed: boolean): ReferenceEntry | undefined {
  if (line.length > MAX_RAW_CHARS) return undefined;
  const raw = line.trim().replace(LIST_MARK, '');
  const m = /^(\p{Lu}[^()]{1,400}?),? \((\d{4}[a-z]?)(?:, [^()]{1,30})?\)[.,:]? (?=\S)/u.exec(raw);
  if (!m || (!listed && !OPENS_WITH_LISTED_AUTHOR.test(m[1]!))) return undefined;
  const rest = raw.slice(m[0].length);
  const read = titleOf(rest);
  const title = read !== undefined && isPlainTitle(read, rest) ? read : undefined;
  // A line that holds two references holds two DOIs, or one of the other's.
  const doi = raw.match(/\(\d{4}[a-z]?[),]/g)!.length === 1 ? findDoiInText(raw) : null;
  return { authors: m[1]!, year: m[2]!, ...(title === undefined ? {} : { title }), ...(doi === null ? {} : { doi }), raw };
}

/**
 * The year a `year` field gives: four digits standing alone near its start, with an
 * optional letter ("2021a") or a second year ("1998-2005"), or undefined. What follows them is cut, because a model
 * can run on inside the field ("2021IndexError: ", "2017-01-01"); a value with no
 * such digits ("2021000", "n.d.") is no year.
 */
function yearOf(value: unknown): string | undefined {
  const text = cleanField(value, YEAR_WITHIN_CHARS + 6);
  const m = text === undefined ? null : /(?<!\d)\d{4}(?!\d)(?:[a-z](?![\p{L}\p{N}])| ?[-\u2013/] ?\d{4}(?!\d))?/u.exec(text);
  return m !== null && m.index <= YEAR_WITHIN_CHARS ? m[0] : undefined;
}

/** The words of a names-and-year string, without the year, "et al.", "and" and punctuation. */
function nameWordsOf(value: string | undefined): string {
  return (value ?? '').toLowerCase().replace(/\b(?:et al|and|\d{4}[a-z]?|n\.?d)\b/g, ' ').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

/** True when `title` is the authors' names again, whatever else a reference adds to names ("Vaswani et al., 2017"). */
function repeatsAuthors(title: string | undefined, authors: string | undefined): boolean {
  const names = nameWordsOf(authors);
  return names !== '' && nameWordsOf(title) === names;
}

/** A web address, a site ("nature.com") or a markdown link: where a source is, not what it is called. */
const ADDRESS = /^(?:\[[^\]]*\]\(\S*\)?|https?:\S+|www\.\S+|[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|org|net|edu|gov|int|info|io|ai|eu|uk|us|ca|au|de|fr)(?:\/\S*)?)$/u;

/** What an in-text citation has and a title does not: "et al.", or a year at its end. */
const CITED_BY_NAME = /\bet al\b|\b(?:\d{4}[a-z]?|n\.d\.?)\)?$/i;

/**
 * The citation object a model returned, reduced to known string fields of
 * bounded length, or undefined when it names neither a title nor authors with a
 * DOI or a date (nothing to look up). A DOI that fails normalizeDoi is dropped; when
 * no `doi` is given, one written in `raw` is used. A `year` that is no year ("n.d.",
 * "in press") is dropped and the reference kept (yearOf).
 */
export function sanitizeCitation(value: unknown): CitationRef | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const v = value as Record<string, unknown>;
  const raw = cleanField(v.raw, MAX_RAW_CHARS);
  const citation: CitationRef = {
    title: cleanField(v.title, MAX_FIELD_CHARS),
    authors: cleanAuthors(v.authors),
    year: yearOf(v.year),
    venue: cleanField(v.venue, MAX_FIELD_CHARS),
    doi: normalizeDoi(v.doi) ?? (raw ? findDoiInText(raw) : null) ?? undefined,
    raw,
  };
  if (citation.title && ADDRESS.test(citation.title)) delete citation.title;
  if (repeatsAuthors(citation.title, citation.authors)) {
    // Asked for a title, the model gave "Vaswani et al., 2017" for that in-text citation in
    // 2 of 16 replies (2026-12-24): no work is called that. Otherwise the work has no
    // authors ("In re Gault", "Data Protection Act 2018") and its title was copied there.
    const copied = citation.title === citation.authors && !/\bet al\b/i.test(citation.title!);
    if (!copied && CITED_BY_NAME.test(citation.title!)) delete citation.title;
    else delete citation.authors;
  }
  const dated = cleanField(v.year, 1) !== undefined;
  if (!citation.title && !(citation.authors && (dated || citation.doi))) return undefined;
  for (const key of Object.keys(citation) as Array<keyof CitationRef>) {
    if (citation[key] === undefined) delete citation[key];
  }
  return citation;
}

/** Text for the "is it in the input" test: letters and digits only, lowercased, accents folded, single spaces. */
function plainWords(text: string): string {
  return text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

/**
 * Text as names, titles and years are looked up in it, the same for the input and
 * for the citation's own fields: full-width forms as plain ones, accents folded, a
 * possessive 's left out ("Kahneman's (2011)"), an apostrophe inside a name closed up
 * ("O'Neil" and "O’Neil" are one name), and every run of white space one space, so
 * no pattern below ever meets a long one.
 */
function forLookup(text: string): string {
  return text.normalize('NFKD').replace(/\p{M}/gu, '')
    .replace(/(?<=\p{L})['\u2019]s(?![\p{L}\p{N}])/giu, '').replace(/(?<=\p{L})['\u2019](?=\p{L})/gu, '')
    .replace(/\s+/g, ' ').trim();
}

/** Letters and digits of a forLookup text as written (case kept), single spaces; a letter standing alone (an initial) is left out. */
function nameWords(text: string): string {
  return text.replace(/[^\p{L}\p{N}]+/gu, ' ').trim().split(' ').filter((w) => !/^\p{L}$/u.test(w)).join(' ');
}

const INITIAL = /(?<!\p{L})\p{Lu}(?!\p{L})/gu;
const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const ET_AL = /,? ?\bet ?al\b\.?/i;

/** Words that stand with a capital letter before a name and are not part of it. */
const OPENERS = 'As|In|On|At|By|For|From|To|With|When|While|Where|Since|After|Before|Because|Although|Though|If|But|And|Or|So|See|Like|Unlike|Both|Here|Later|Recently|Then|Also|Cf|Per|Following|Yet|Professor|Prof|Dr';

/** A word that makes a name an organisation's, not a person's. */
const ORGANISATION = /\b(?:organi[sz]ation|institute?|university|college|school|agency|association|foundation|group|society|council|commission|committee|department|ministry|office|bureau|cent(?:er|re)|company|corporation|inc|ltd|bank|fund|press|times|post|journal|news|review|union|board|trust|authority|service|network|project|team)\b/i;

/**
 * `authors` with only the names and initials the text gives, or undefined when it
 * gives none. Each name must be in the text as written: its words next to each
 * other, with their capital letters (or in all capitals), so "The New York Times"
 * is not found in "The new tariff". An initial must stand in the text as a letter
 * of its own. A name the text writes last name first ("LeCun, Yann") is the same
 * name. When the text gives only a person's last name, that is what is kept.
 * "et al." stays only when the text says it. When every part is in the text the
 * string is returned as it is. `forms` are the names as the text writes them.
 */
function groundedAuthors(authors: string, text: string): { authors: string; forms: string[] } | undefined {
  const held = ` ${nameWords(text)} `;
  const initials = new Set(text.match(INITIAL) ?? []);
  /** `name` as the text writes it (first or last name first, any of it in capitals), or undefined. */
  const formOf = (name: string): string | undefined => {
    const parts = name.split(' ');
    const lastFirst = [parts.at(-1), ...parts.slice(0, -1)].join(' ');
    return [name, lastFirst].flatMap((form) => [form, form.toUpperCase()]).find((form) => held.includes(` ${form} `));
  };
  /** The last name of a person's name, when the text gives it with no capitalised word before or after it. */
  const lastNameOf = (name: string): string | undefined => {
    if (ORGANISATION.test(name) || !/^(?!The )\p{Lu}[\p{L}-]*(?: \p{Lu}[\p{L}-]*){1,2}$/u.test(name)) return undefined;
    const last = name.split(' ').at(-1)!;
    // "Jones Smith" and "Smith Barney" are someone else; "As Smith (2016) argues" is not a longer name.
    const alone = new RegExp(`(?<!(?!(?:${OPENERS}) )\\b\\p{Lu}[\\p{L}-]{0,40} )(?<![\\p{L}\\p{N}])${escapeRegExp(last)}(?![\\p{L}\\p{N}])(?! \\p{Lu}[\\p{L}-]{0,40}\\p{Ll})`, 'u');
    return alone.test(text) ? last : undefined;
  };
  const line = authors.replace(/\s+/g, ' ').trim();
  const givesEtAl = ET_AL.test(text);
  const saysEtAl = ET_AL.test(line);
  let whole = !saysEtAl || givesEtAl;
  const kept: string[] = [];
  const forms: string[] = [];
  let lastKept = false;
  for (const part of line.replace(ET_AL, '').split(/ ?(?:[,;&]|\band\b) ?/i).map((p) => p.trim()).filter((p) => p !== '')) {
    const name = nameWords(forLookup(part));
    const letters = forLookup(part).match(INITIAL) ?? [];
    const initialsHeld = letters.every((l) => initials.has(l));
    if (name === '') {
      // Initials alone ("Okafor, N."): they belong to the name before them.
      if (lastKept && initialsHeld && letters.length > 0) kept[kept.length - 1] += `, ${part}`;
      else whole = false;
      continue;
    }
    const form = formOf(name);
    const last = form === undefined ? lastNameOf(name) : undefined;
    lastKept = form !== undefined || last !== undefined;
    if (form !== undefined) {
      // The name as the model wrote it, without initials the text does not give.
      kept.push(initialsHeld ? part : part.split(' ').filter((w) => !/^(?:\p{Lu}\.?-?)+$/u.test(w) || w.replace(/[^\p{L}]/gu, '').length > 1).join(' '));
      forms.push(form);
    } else if (last !== undefined) {
      kept.push(part.split(' ').at(-1)!);
      forms.push(last);
    }
    if (form === undefined || !initialsHeld) whole = false;
  }
  if (kept.length === 0) return undefined;
  return { authors: whole ? authors : `${kept.join(', ')}${saysEtAl && givesEtAl ? ' et al.' : ''}`, forms };
}

/** The furthest apart, in characters of plain text, a title, its authors and its year may stand and still be one reference. */
const SAME_REFERENCE_CHARS = 200;

/**
 * `text` with every year that is not written as a reference's taken out, each by
 * letters of the same length so places do not move. A reference's year stands
 * between punctuation: "(2017)", ", 2017.", "(May 2019,". "In May 2024 sales
 * rose" and "rose in 2024." do not.
 */
function withReferenceYears(text: string): string {
  return text.replace(/(?<![\p{L}\p{N}])\d{4}[a-z]?(?![\p{L}\p{N}])/gu, (year, at: number) => {
    const before = text.slice(Math.max(0, at - 24), at);
    const after = text.slice(at + year.length, at + year.length + 2);
    const opened = /(?:^|[(\[,.;:/&"'\u201d\u2019*_-])\s*(?:\d{1,2}\s+)?(?:(?:\p{Lu}\p{L}{2,8})\.?\s+(?:\d{1,2},?\s+)?)?$/u.test(before);
    return opened && /^\s*(?:$|[)\],.;:/"'\u201d\u2019*_-])/u.test(after) ? year : 'y'.repeat(year.length);
  });
}

/**
 * True when `text` (forLookup) gives `year` right after one of `names` as a
 * reference does: "Okafor (2019)", "Vaswani et al. 2017", "Smith and Jones 2020",
 * or, inside brackets, "(Smith 2020, p. 4)". "Toyota 2024 sales rose" and "In Paris
 * 2024, athletes won" do not: one name, no bracket and no "et al.".
 */
function yearFollowsName(text: string, names: readonly string[], year: string): boolean {
  return names.some((name) => {
    const body = name.split(' ').map(escapeRegExp).join('[^\\p{L}\\p{N}]{1,3}(?:\\p{Lu}[^\\p{L}\\p{N}]{1,3}){0,3}');
    const pattern = new RegExp(`(?<![\\p{L}\\p{N}])${body}((?:,? ?\\p{Lu}\\.?){0,3}(?!\\p{L}))(,? ?et ?al\\b\\.?)?,? ?(?:([(\\[]) ?|\\[\\d{4}\\] ?)?${escapeRegExp(year)}(?![\\p{L}\\p{N}])`, 'gu');
    return [...text.matchAll(pattern)].some((m) => {
      const [whole, initialsBefore, etAl, bracket] = m;
      if (etAl !== undefined || bracket !== undefined) return true;
      // "Pollan, M 2006, The dilemma": a comma and initials before the year, punctuation or a
      // quoted title after it. "Pope Leo X 1521, a Medici" has no such comma.
      if (initialsBefore!.startsWith(',') && /^(?:[,.;)]| ?["'\u2018\u201c*_])/.test(text.slice(m.index + whole.length))) return true;
      const before = text.slice(Math.max(0, m.index - 200), m.index);
      const inBrackets = Math.max(before.lastIndexOf('('), before.lastIndexOf('[')) > Math.max(before.lastIndexOf(')'), before.lastIndexOf(']'));
      return inBrackets || (names.length > 1 && /(?:\band|&) $/.test(before));
    });
  });
}

/** Every place `needle` stands in ` ${words} ` as whole words: [start, end]. */
function places(words: string, needle: string): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  if (needle === '') return out;
  const text = ` ${words} `;
  for (let at = text.indexOf(` ${needle} `); at >= 0; at = text.indexOf(` ${needle} `, at + 1)) out.push([at, at + needle.length]);
  return out;
}

/** True when some place of `a` and some place of `b` are within SAME_REFERENCE_CHARS. */
function together(a: Array<[number, number]>, b: Array<[number, number]>): boolean {
  return a.some(([s1, e1]) => b.some(([s2, e2]) => Math.max(s1 - e2, s2 - e1) <= SAME_REFERENCE_CHARS));
}

/** True when `text` marks `title` as a title: in quotation marks or emphasis, or as a whole link text that reads as a name. */
function isMarkedTitle(title: string, text: string): boolean {
  const words = title.match(/[\p{L}\p{N}]+/gu) ?? [];
  if (words.length === 0) return false;
  const body = words.map(escapeRegExp).join('[^\\p{L}\\p{N}]+');
  if (new RegExp(`["“„«‘*_《「『]\\s*${body}[^\\p{L}\\p{N}]*["”“»’*_》」』]`, 'iu').test(text)) return true;
  const named = words.every((w) => !/^\p{Ll}/u.test(w) || w.length <= 4);
  return named && new RegExp(`\\[[^\\p{L}\\p{N}\\]]*${body}[^\\p{L}\\p{N}]*\\]\\(`, 'iu').test(text);
}

/**
 * The citation with only the fields the input really gives, or undefined when
 * what is left names no work. Addresses are taken out of the input first
 * (withoutAddresses), so a title or a year read from a link's address is not the
 * writer's citation. A field is kept when:
 * - title: its words appear in the input in the same order, next to each other.
 *   A title with no author, year or DOI beside it must also be marked as one
 *   (isMarkedTitle): the words of an ordinary link or sentence are not a work;
 * - authors: name by name (groundedAuthors), and near the title when there is one;
 * - year: four digits (with an optional letter, "2021a"), written as a reference's
 *   year (withReferenceYears) near the title or an author, or right after an author (yearFollowsName);
 * - venue: its words appear in the input;
 * - doi: it is written anywhere in the input, addresses included (a DOI is often given as a link).
 * A model may otherwise turn a linked source into a work with a title from the
 * address and an invented year, which is then judged false although the writer
 * cited no such work (2026-12-15, scan-161adf29).
 */
export function groundCitation(citation: CitationRef, input: string): CitationRef | undefined {
  const text = forLookup(withoutAddresses(input));
  const words = plainWords(text);
  const at = (value: string): Array<[number, number]> => places(words, plainWords(forLookup(value)));
  const out: CitationRef = { ...citation };
  const titleAt = out.title === undefined ? [] : at(out.title);
  if (titleAt.length === 0) delete out.title;

  const authors = out.authors === undefined ? undefined : groundedAuthors(out.authors, text);
  const authorsAt = (authors?.forms ?? []).flatMap((name) => { const whole = at(name); return whole.length > 0 ? whole : at(name.split(' ').at(-1)!); });
  if (authors === undefined || (titleAt.length > 0 && !together(titleAt, authorsAt))) delete out.authors;
  else out.authors = authors.authors;

  if (out.year !== undefined) {
    const year = out.year.trim();
    const anchors = [...titleAt, ...(out.authors ? authorsAt : [])];
    const nearName = out.authors !== undefined && yearFollowsName(text, authors!.forms, year);
    if (!/^\d{4}[a-z]?$/i.test(year) || !(nearName || together(places(plainWords(withReferenceYears(text)), plainWords(year)), anchors))) delete out.year;
  }
  if (out.venue !== undefined && at(out.venue).length === 0) delete out.venue;
  if (out.doi !== undefined && !input.toLowerCase().includes(out.doi) && !decodePercent(input).toLowerCase().includes(out.doi)) delete out.doi;
  // raw decides which sentences count as parts of the reference (citationSpans), so an invented one is dropped too.
  if (out.raw !== undefined && at(withoutAddresses(out.raw)).length === 0) delete out.raw;
  if (out.doi || (out.authors && out.year)) return out;
  return out.title && (out.authors || out.year || isMarkedTitle(out.title, input)) ? out : undefined;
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

/** How a reference says it has no year. */
const UNDATED = /\bn\.\s?d\b|\bno date\b|\bin press\b|\bforthcoming\b/i;

/**
 * True when `line` is itself the reference entry for `c`: it names the work
 * (its DOI, or its title of at least 3 words) AND carries the citation's year
 * (or says it has none: "n.d.", "in press")
 * AND at least one author surname. A body sentence that only mentions the
 * title is not a reference entry.
 */
function isReferenceLine(line: string, c: CitationRef): boolean {
  const lower = line.toLowerCase();
  const title = c.title && c.title.split(/\s+/).length >= 3 ? c.title.toLowerCase() : undefined;
  const namesWork = (c.doi !== undefined && lower.includes(c.doi)) || (title !== undefined && lower.includes(title));
  if (!namesWork || !(c.year ? lower.includes(c.year.toLowerCase()) : UNDATED.test(line))) return false;
  const words = new Set(lower.match(/\p{L}[\p{L}'\u2019-]+/gu) ?? []);
  return authorSurnames(c.authors).some((surname) => words.has(surname));
}

/** A heading that opens a list of references. */
const REFERENCE_HEADING = /^[\s#*_]*(?:references?|bibliography|works\s+cited|literature(?:\s+cited)?|sources|citations)[\s:*_]*$/i;
/** The authors field cut into its first author and the capitalised words of the others: "Smith, A., & Lee, B." is "smith", "a" and ["lee"]. */
function authorParts(authors: string): { first: string; initial?: string; others: string[] } {
  const flat = forLookup(authors).replace(ET_AL, '');
  const m = /^([^,&]+?)(?:, ((?:\p{Lu}\.?[ -]?)+))?(?=$|[,&]|\s+and\s)/u.exec(flat);
  const first = m?.[1] ?? flat;
  const rest = flat.slice(m?.[0].length ?? flat.length);
  return { first: plainWords(first), ...(m?.[2] ? { initial: m[2][0]!.toLowerCase() } : {}), others: (rest.match(/\p{Lu}[\p{L}-]+/gu) ?? []).map((w) => w.toLowerCase()) };
}

/**
 * True when `cited` can be the authors of an entry by `listed`: the same first
 * author (a person's whole surname, with the same initial when one is given; an
 * organisation's whole name) and no author the entry does not list. "World Bank" is
 * not "World Health Organization", "Smith & Lee" is not "Smith, A.".
 */
function sameAuthors(cited: string, listed: string): boolean {
  const c = authorParts(cited);
  const l = authorParts(listed);
  if (c.first === '') return false;
  // "Alan Smith" cites "Smith, A.": first name first.
  const [given, ...surname] = c.first.split(' ');
  const same = c.first === l.first || (l.initial !== undefined && surname.join(' ') === l.first && given![0] === l.initial);
  return same && (c.initial === undefined || l.initial === undefined || c.initial === l.initial) && c.others.every((o) => l.others.includes(o));
}

/**
 * `claims` with the reference list of `text` read by code. A citation the model
 * returned without its title or authors takes them from its own entry, word for
 * word: "A work by Kahneman, D. (2011)" cannot be looked up, its title can. A
 * citation that fits two entries ("Kim (2020)") takes nothing. Every citation of an
 * entry gets the whole entry as `raw`, so no piece of it ("Harbour Press.") is
 * checked as a statement. An entry the model left out is added as a coverage
 * re-check, which is never billed.
 */
export function completeReferences(text: string, claims: Claim[]): Claim[] {
  const entries: ReferenceEntry[] = [];
  let listed = false;
  for (const line of text.split(/\r?\n/)) {
    if (REFERENCE_HEADING.test(line)) { listed = true; continue; }
    if (/^\s*#/.test(line)) listed = false;
    const entry = referenceEntry(line, listed);
    if (entry) entries.push(entry);
  }
  if (entries.length === 0) return claims;
  const plain = (s: string | undefined): string => plainWords(s ?? '');
  const forms = entries.map((e) => ({ entry: e, whole: ` ${plain(e.raw)} ` }));
  const used = new Set<ReferenceEntry>();
  const out = claims.map((claim) => {
    if (!isCitationClaim(claim)) return claim;
    const c = claim.citation!;
    const title = plain(c.title);
    const fits = forms.filter((f) => (c.title !== undefined ? title !== '' && f.whole.includes(` ${title} `) && (c.year === undefined || c.year === f.entry.year)
      : c.year === f.entry.year && c.authors !== undefined && sameAuthors(c.authors, f.entry.authors)));
    if (fits.length !== 1) return claim;
    const { entry } = fits[0]!;
    // A second citation of the same entry (the inline one) keeps its own words and still covers the entry.
    if (used.has(entry) && c.title === undefined) return { ...claim, citation: { ...c, raw: entry.raw } };
    used.add(entry);
    const fromEntry = c.title ?? entry.title;
    const citation: CitationRef = { ...c, ...(fromEntry === undefined ? {} : { title: fromEntry }), authors: c.authors ?? entry.authors, year: c.year ?? entry.year, ...(c.doi ?? entry.doi ? { doi: c.doi ?? entry.doi } : {}), raw: entry.raw };
    return { ...claim, citation, text: citationClaimText(citation) };
  });
  const ids = new Set(out.map((c) => c.id));
  let n = 1;
  for (const entry of entries) {
    if (used.has(entry)) continue;
    while (ids.has(`r${n}`)) n++;
    const id = `r${n++}`;
    out.push({ id, text: citationClaimText(entry), type: 'fact', importance: 3, citation: { ...entry }, coverageRecheck: true });
  }
  return out;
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
