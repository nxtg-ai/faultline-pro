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
import { distinct, occurrencesOf } from './occurrences.js';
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

/** The text of a title given as a markdown link ("[Deep learning](https://...)"). */
const LINKED_TITLE = /^\[([^\]]*)\]\(\S*\)?$/;
/** A web address or a site ("nature.com"): where a source is, not what it is called. */
const ADDRESS = /^(?:https?:\S+|www\.\S+|[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|org|net|edu|gov|int|info|io|ai|eu|uk|us|ca|au|de|fr)(?:\/\S*)?)$/u;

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
  const title = citation.title?.replace(LINKED_TITLE, '$1').trim();
  citation.title = title && !ADDRESS.test(title) ? title : undefined;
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

/** What stands before and after a last name that is given alone: no longer word, and no capitalised word but an opener before it. */
const STANDS_ALONE_BEFORE = new RegExp(`(?<!(?!(?:${OPENERS}) )\\b\\p{Lu}[\\p{L}-]{0,40} )(?<![\\p{L}\\p{N}])`, 'uy');
const STANDS_ALONE_AFTER = /(?![\p{L}\p{N}])(?! \p{Lu}[\p{L}-]{0,40}\p{Ll})/uy;

/** A word that makes a name an organisation's, not a person's. */
const ORGANISATION = /\b(?:organi[sz]ation|institute?|university|college|school|agency|association|foundation|group|society|council|commission|committee|department|ministry|office|bureau|cent(?:er|re)|company|corporation|inc|ltd|bank|fund|press|times|post|journal|news|review|union|board|trust|authority|service|network|project|team)\b/i;

/** The input in the forms citations are looked up in, each read once for all of them. */
interface InputText {
  input: string;
  /** forLookup, addresses left out. */
  text: string;
  /** Where a needle stands in plainWords of `text`. */
  places: (needle: string) => Places;
  /** nameWords of `text`, a space each side. */
  names: string;
  /** The words of `names`. */
  nameParts: ReadonlySet<string>;
  /** Every run of letters and digits in `text`. */
  runs: ReadonlySet<string>;
  /** Where a piece of `text` starts, each looked up once. */
  startsOf: (piece: string) => readonly number[];
  /** The letters that stand alone in `text`. */
  initials: ReadonlySet<string>;
  etAl: boolean;
  /** Where a year stands in plainWords of `text` with only the years written as a reference's (withReferenceYears). */
  yearPlaces: (year: string) => Places;
  near: (a: Places, b: Places) => boolean;
  /** What groundedAuthors found for a name, each looked up once. */
  nameForms: { whole: NameLookup; last: NameLookup };
  /** The input in lower case, as written and with its % codes read. */
  lower: string;
  decoded: string;
  undated: boolean;
}

type NameLookup = (name: string, look: () => string | undefined) => string | undefined;
function lookedUpOnce(): NameLookup {
  const seen = new Map<string, string | undefined>();
  return (name, look) => {
    if (!seen.has(name)) seen.set(name, look());
    return seen.get(name);
  };
}

/** The matches in `text` of a sticky `pattern` that can only start at one of `starts`, as matchAll finds them, without trying it at every character. */
function* matchesAt(text: string, starts: readonly number[], pattern: RegExp): Generator<RegExpExecArray> {
  let from = 0;
  for (const at of starts) {
    if (at < from) continue;
    pattern.lastIndex = at;
    const m = pattern.exec(text);
    if (m === null) continue;
    yield m;
    from = at + m[0].length;
  }
}

/** One reading of `make`, when it is first asked for. */
function once<T>(make: () => T): () => T {
  let made: { value: T } | undefined;
  return () => (made ??= { value: make() }).value;
}

function readInput(input: string): InputText {
  const text = once(() => forLookup(withoutAddresses(input)));
  const inWords = once(() => placesIn(plainWords(text())));
  const names = once(() => ` ${nameWords(text())} `);
  const nameParts = once(() => new Set(names().split(' ')));
  const runs = once(() => new Set(text().match(/[\p{L}\p{N}]+/gu) ?? []));
  const pieces = new Map<string, number[]>();
  const startsOf = (piece: string): readonly number[] => {
    let starts = pieces.get(piece);
    if (starts === undefined) {
      starts = [];
      for (let at = text().indexOf(piece); at >= 0; at = text().indexOf(piece, at + 1)) starts.push(at);
      pieces.set(piece, starts);
    }
    return starts;
  };
  const initials = once(() => new Set(text().match(INITIAL) ?? []));
  const etAl = once(() => ET_AL.test(text()));
  const inYears = once(() => placesIn(plainWords(withReferenceYears(text()))));
  const lower = once(() => input.toLowerCase());
  const decoded = once(() => decodePercent(input).toLowerCase());
  const undated = once(() => UNDATED.test(input));
  return {
    input,
    get text() { return text(); },
    places: (needle) => inWords()(needle),
    get names() { return names(); },
    get nameParts() { return nameParts(); },
    get runs() { return runs(); },
    startsOf,
    get initials() { return initials(); },
    get etAl() { return etAl(); },
    yearPlaces: (year) => inYears()(year),
    near: nearby(),
    nameForms: { whole: lookedUpOnce(), last: lookedUpOnce() },
    get lower() { return lower(); },
    get decoded() { return decoded(); },
    get undated() { return undated(); },
  };
}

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
function groundedAuthors(authors: string, { text, names: held, nameParts, runs, startsOf, initials, etAl: givesEtAl, nameForms }: InputText): { authors: string; forms: string[] } | undefined {
  /** `name` as the text writes it (first or last name first, any of it in capitals), or undefined. */
  const formOf = (name: string): string | undefined => nameForms.whole(name, () => {
    const parts = name.split(' ');
    const lastFirst = [parts.at(-1), ...parts.slice(0, -1)].join(' ');
    return [name, lastFirst].flatMap((form) => [form, form.toUpperCase()]).find((form) => form.split(' ').every((word) => nameParts.has(word)) && held.includes(` ${form} `));
  });
  /** The last name of a person's name, when the text gives it with no capitalised word before or after it. */
  const lastNameOf = (name: string): string | undefined => nameForms.last(name, () => {
    if (ORGANISATION.test(name) || !/^(?!The )\p{Lu}[\p{L}-]*(?: \p{Lu}[\p{L}-]*){1,2}$/u.test(name)) return undefined;
    const last = name.split(' ').at(-1)!;
    if (!runs.has(last.split('-')[0]!)) return undefined;
    // "Jones Smith" and "Smith Barney" are someone else; "As Smith (2016) argues" is not a longer name.
    return startsOf(last).some((at) => {
      STANDS_ALONE_BEFORE.lastIndex = at;
      STANDS_ALONE_AFTER.lastIndex = at + last.length;
      return STANDS_ALONE_BEFORE.test(text) && STANDS_ALONE_AFTER.test(text);
    }) ? last : undefined;
  });
  const line = authors.replace(/\s+/g, ' ').trim();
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
function yearFollowsName({ text, startsOf }: InputText, names: readonly string[], year: string): boolean {
  return [...new Set(names)].some((name) => {
    const words = name.split(' ');
    // The year stands within this many characters, whatever the pattern below lets between them.
    const reach = name.length + words.length * 30 + 60 + year.length;
    const starts = startsOf(words[0]!).filter((at) => text.slice(at, at + reach).includes(year));
    if (starts.length === 0) return false;
    const body = name.split(' ').map(escapeRegExp).join('[^\\p{L}\\p{N}]{1,3}(?:\\p{Lu}[^\\p{L}\\p{N}]{1,3}){0,3}');
    const pattern = new RegExp(`(?<![\\p{L}\\p{N}])${body}((?:,? ?\\p{Lu}\\.?){0,3}(?!\\p{L}))(,? ?et ?al\\b\\.?)?,? ?(?:([(\\[]) ?|\\[\\d{4}\\] ?)?${escapeRegExp(year)}(?![\\p{L}\\p{N}])`, 'uy');
    for (const m of matchesAt(text, starts, pattern)) if (isReferenceYear(m)) return true;
    return false;
    function isReferenceYear(m: RegExpExecArray): boolean {
      const [whole, initialsBefore, etAl, bracket] = m;
      if (etAl !== undefined || bracket !== undefined) return true;
      // "Pollan, M 2006, The dilemma": a comma and initials before the year, punctuation or a
      // quoted title after it. "Pope Leo X 1521, a Medici" has no such comma.
      if (initialsBefore!.startsWith(',') && /^(?:[,.;)]| ?["'\u2018\u201c*_])/.test(text.slice(m.index + whole.length))) return true;
      const before = text.slice(Math.max(0, m.index - 200), m.index);
      const inBrackets = Math.max(before.lastIndexOf('('), before.lastIndexOf('[')) > Math.max(before.lastIndexOf(')'), before.lastIndexOf(']'));
      return inBrackets || (names.length > 1 && /(?:\band|&) $/.test(before));
    }
  });
}

/** Every place one needle stands at: where each starts, in order, and how long the needle is. */
interface Places { starts: readonly number[]; length: number }

/** Every place a needle stands in ` ${words} ` as whole words, each needle looked up once. */
function placesIn(words: string): (needle: string) => Places {
  const text = ` ${words} `;
  const seen = new Map<string, Places>();
  return (needle) => {
    let found = seen.get(needle);
    if (found === undefined) {
      const starts: number[] = [];
      const whole = ` ${needle} `;
      if (needle !== '') for (let at = text.indexOf(whole); at >= 0; at = text.indexOf(whole, at + 1)) starts.push(at);
      found = { starts, length: needle.length };
      seen.set(needle, found);
    }
    return found;
  };
}

const stands = (places: Places): boolean => places.starts.length > 0;

/** True when some place of `a` and some place of `b` are within SAME_REFERENCE_CHARS; each pair of needles is compared once. */
function nearby(): (a: Places, b: Places) => boolean {
  const seen = new Map<Places, Map<Places, boolean>>();
  return (a, b) => {
    let of = seen.get(a);
    if (of === undefined) seen.set(a, (of = new Map()));
    let near = of.get(b);
    if (near === undefined) of.set(b, (near = a.starts.length <= b.starts.length ? someNear(a, b) : someNear(b, a)));
    return near;
  };
}

/** For each place of `few`, the first of `many` that does not end too far before it must not start too far after it. */
function someNear(few: Places, many: Places): boolean {
  for (const start of few.starts) {
    const earliest = start - SAME_REFERENCE_CHARS - many.length;
    let low = 0;
    let high = many.starts.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (many.starts[middle]! < earliest) low = middle + 1; else high = middle;
    }
    if (low < many.starts.length && many.starts[low]! - (start + few.length) <= SAME_REFERENCE_CHARS) return true;
  }
  return false;
}

/** True when `text` marks `title` as a title: in quotation marks or emphasis, or as a whole link text that reads as a name. */
function isMarkedTitle(title: string, text: string): boolean {
  const words = title.match(/[\p{L}\p{N}]+/gu) ?? [];
  if (words.length === 0) return false;
  const body = words.map(escapeRegExp).join('[^\\p{L}\\p{N}]+');
  if (new RegExp(`["“„«‘*_《「『]\\s*${body}[^\\p{L}\\p{N}]*["”“»’*_》」』]`, 'iu').test(text)) return true;
  const named = words.every((w) => !/^\p{Ll}/u.test(w) || w.length <= 4);
  // The gap holds no `[`: every `[` starts a match of its own, so the text is read once.
  return named && new RegExp(`\\[[^\\p{L}\\p{N}\\[\\]]*${body}[^\\p{L}\\p{N}]*\\]\\(`, 'iu').test(text);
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
  return citationsIn(input)(citation);
}

/** groundCitation for many citations of one input, which is read once. */
export function citationsIn(input: string): (citation: CitationRef) => CitationRef | undefined {
  const read = readInput(input);
  return (citation) => groundedIn(citation, read);
}

function groundedIn(citation: CitationRef, read: InputText): CitationRef | undefined {
  const at = (value: string): Places => read.places(plainWords(forLookup(value)));
  const together = (a: readonly Places[], b: readonly Places[]): boolean => a.some((x) => b.some((y) => read.near(x, y)));
  const out: CitationRef = { ...citation };
  const titleAt = out.title === undefined ? [] : [at(out.title)].filter(stands);
  if (titleAt.length === 0) delete out.title;

  const authors = out.authors === undefined ? undefined : groundedAuthors(out.authors, read);
  const authorsAt = (authors?.forms ?? []).map((name) => { const whole = at(name); return stands(whole) ? whole : at(name.split(' ').at(-1)!); });
  if (authors === undefined || (titleAt.length > 0 && !together(titleAt, authorsAt))) delete out.authors;
  else out.authors = authors.authors;

  if (out.year !== undefined) {
    const year = out.year.trim();
    const anchors = [...titleAt, ...(out.authors ? authorsAt : [])];
    const nearName = (): boolean => out.authors !== undefined && yearFollowsName(read, authors!.forms, year);
    if (!/^\d{4}[a-z]?$/i.test(year) || !(together([read.yearPlaces(plainWords(year))], anchors) || nearName())) delete out.year;
  }
  if (out.venue !== undefined && !stands(at(out.venue))) delete out.venue;
  if (out.doi !== undefined && !read.lower.includes(out.doi) && !read.decoded.includes(out.doi)) delete out.doi;
  // raw decides which sentences count as parts of the reference (citationSpans), so an invented one is dropped too.
  if (out.raw !== undefined && !stands(at(withoutAddresses(out.raw)))) delete out.raw;
  // A year the model gave and the input does not is an invented one; a reference may also say it has none.
  const undated = citation.year === undefined && read.undated;
  if (out.doi || (out.authors && (out.year || undated))) return out;
  return out.title && (out.authors || out.year || isMarkedTitle(out.title, read.input)) ? out : undefined;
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
function isReferenceLine({ line, lower, words }: ReadLine, c: CitationRef): boolean {
  const title = c.title && c.title.split(/\s+/).length >= 3 ? c.title.toLowerCase() : undefined;
  const namesWork = (c.doi !== undefined && lower.includes(c.doi)) || (title !== undefined && lower.includes(title));
  if (!namesWork || !(c.year ? lower.includes(c.year.toLowerCase()) : UNDATED.test(line))) return false;
  return authorSurnames(c.authors).some((surname) => words().has(surname));
}

/** A line of the text, read once for all citations. */
interface ReadLine { line: string; lower: string; words: () => ReadonlySet<string> }
function readLine(line: string): ReadLine {
  const lower = line.toLowerCase();
  return { line, lower, words: once(() => new Set(lower.match(/\p{L}[\p{L}'\u2019-]+/gu) ?? [])) };
}

/** The authors field cut into its first author and the capitalised words of the others: "Smith, A., & Lee, B." is "smith", "a" and ["lee"]. */
function authorParts(authors: string): { first: string; given?: string; others: string[] } {
  const flat = forLookup(authors).replace(ET_AL, '');
  const m = /^([^,&]+?)(?:, ((?:\p{Lu}\.?[ -]?)+))?(?=$|[,&]|\s+and\s)/u.exec(flat);
  const first = m?.[1] ?? flat;
  const rest = flat.slice(m?.[0].length ?? flat.length);
  return { first: plainWords(first), ...(m?.[2] ? { given: m[2][0]!.toLowerCase() } : {}), others: (rest.match(/\p{Lu}[\p{L}-]+/gu) ?? []).map((w) => w.toLowerCase()) };
}

/** One person written last name first with the first name in full: "Kuhn, Thomas S.". Read so for a listed work only: a cited "Smith, Jones" may be two people. */
function listedPerson(listed: string): ReturnType<typeof authorParts> | undefined {
  const m = /^(\p{Lu}[\p{L}-]*(?: \p{Lu}[\p{L}-]*)?), (\p{Lu}\p{Ll}[\p{L}-]*)(?: \p{Lu}\.?)*[.,]?$/u.exec(forLookup(listed));
  return m ? { first: plainWords(m[1]!), given: m[2]!.toLowerCase(), others: [] } : undefined;
}

/** True when two first names, each in full or an initial, can be one person's. */
const sameGiven = (a: string | undefined, b: string | undefined): boolean =>
  a === undefined || b === undefined || (a.length > 1 && b.length > 1 ? a === b : a[0] === b[0]);

/**
 * True when `cited` can be the authors of a work by `listed`: the same first
 * author (a person's whole surname, with the same first name or initial when both
 * give one; an organisation's whole name) and the others all listed, with some on
 * both sides or on neither. "World Bank" is not "World Health Organization", "Smith &
 * Lee" is not "Smith, A.", "Reyes et al." is not "Reyes, M.", "Jane Kim" is not "Kim, John".
 */
type SameAuthors = (cited: string, listed: string) => boolean;
/** The comparison, each authors string read once. */
function authorsCompared(): SameAuthors {
  const seen = new Map<string, ReadAuthors>();
  const read = (authors: string): ReadAuthors => {
    let found = seen.get(authors);
    if (found === undefined) {
      const parts = authorParts(authors);
      found = { plain: plainWords(forLookup(authors)), parts, listed: listedPerson(authors) ?? parts, etAl: ET_AL.test(authors) };
      seen.set(authors, found);
    }
    return found;
  };
  return (cited, listed) => sameAuthors(read(cited), read(listed));
}
interface ReadAuthors { plain: string; parts: ReturnType<typeof authorParts>; listed: ReturnType<typeof authorParts>; etAl: boolean }
function sameAuthors(cited: ReadAuthors, listed: ReadAuthors): boolean {
  if (cited.plain === listed.plain) return true;
  const c = cited.parts;
  const l = listed.listed;
  if (c.first === '') return false;
  const more = ({ etAl }: ReadAuthors, others: string[]): boolean => others.length > 0 || etAl;
  if (more(cited, c.others) !== more(listed, l.others) || !c.others.every((o) => l.others.includes(o))) return false;
  // Without "et al." every author is named: "Smith & Lee" is not "Smith, Lee, & Kim".
  if (!cited.etAl && !listed.etAl && c.others.length !== l.others.length) return false;
  if (c.first === l.first) return sameGiven(c.given, l.given);
  // "Alan Smith" cites "Smith, A.": first name first.
  const [given, ...surname] = c.first.split(' ');
  return l.given !== undefined && surname.join(' ') === l.first && sameGiven(given, l.given);
}

/** True when the reference as written gives the authors and a year and nothing else. */
function isNamesOnly(c: CitationRef): boolean {
  return c.year !== undefined && c.raw !== undefined && nameWordsOf(c.raw) === nameWordsOf(c.authors);
}

/**
 * `claims` with each cited work once. Two things are left out, only when it is certain
 * that nothing goes unchecked:
 * - a work with the same title, authors and year as another and no other DOI, as when
 *   the model returns it for the sentence and again for the reference list; the fuller
 *   one stays. Its reference as written must be the same, or names and a year only:
 *   "(2020, April)" and "(2020, October)" are two reports;
 * - an in-text citation, "(Okafor et al., 2019)", names and a year only, when exactly one
 *   work here is by the same authors in the same year. One that fits two works
 *   ("Kim (2020)") or gives no year is kept.
 * Only the model's own claims are compared: code that read the reference list itself
 * took a journal for a title and a writer's sentence for an entry (2026-12-24).
 */
export function mergeRepeatedCitations(claims: Claim[]): Claim[] {
  const works = claims.filter((c) => isCitationClaim(c) && c.citation!.title !== undefined);
  const size = (c: CitationRef): number => (c.doi === undefined ? 0 : 1e6) + (c.raw?.length ?? 0) + (c.authors?.length ?? 0);
  // Symbols count: "C++ How to Program" is not "C How to Program".
  const titleOf = (c: CitationRef): string => c.title!.toLowerCase().replace(/\s+/g, ' ').replace(/[."'\u201c\u201d]+$/, '').trim();
  const sameText = (a: CitationRef, b: CitationRef): boolean => isNamesOnly(a) || isNamesOnly(b) || (a.raw !== undefined && a.raw === b.raw);
  const sameAuthors = authorsCompared();
  const kept: Claim[] = [];
  /** Where the kept works with one title and year are in `kept`, in order. */
  const byTitle = new Map<string, number[]>();
  const authorsOf = (k: CitationRef, c: CitationRef): boolean => k.authors !== undefined && c.authors !== undefined && (sameAuthors(c.authors, k.authors) || sameAuthors(k.authors, c.authors));
  for (const work of works) {
    const c = work.citation!;
    const name = JSON.stringify([titleOf(c), c.year]);
    const alike = byTitle.get(name) ?? [];
    byTitle.set(name, alike);
    const at = alike.find((n) => {
      const k = kept[n]!.citation!;
      return sameText(k, c) && (k.doi === undefined || c.doi === undefined || k.doi === c.doi) && authorsOf(k, c);
    });
    if (at === undefined) alike.push(kept.push(work) - 1);
    else if (size(c) > size(kept[at]!.citation!)) kept[at] = work;
  }
  const byYear = new Map<string | undefined, CitationRef[]>();
  for (const { citation: k } of kept) {
    const same = byYear.get(k!.year);
    if (same) same.push(k!); else byYear.set(k!.year, [k!]);
  }
  const stays = new Set(kept);
  return claims.filter((claim) => {
    if (!isCitationClaim(claim)) return true;
    const c = claim.citation!;
    if (c.title !== undefined) return stays.has(claim);
    if (c.doi !== undefined || c.authors === undefined || c.year === undefined || (c.raw !== undefined && !isNamesOnly(c))) return true;
    return (byYear.get(c.year) ?? []).filter((k) => k.authors !== undefined && sameAuthors(c.authors!, k.authors)).length !== 1;
  });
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
  const lines = text.split(/\r?\n/).map(readLine);
  /** What names a work in its entry (isReferenceLine): its DOI, or its title. */
  const namesOf = (c: CitationRef): string[] => [...(c.doi === undefined ? [] : [c.doi]), ...(c.title && c.title.split(/\s+/).length >= 3 ? [c.title.toLowerCase()] : [])];
  const names = distinct(claims.flatMap(({ citation: c }) => (!c || typeof c !== 'object' || c.raw ? [] : namesOf(c))));
  const namesIn = occurrencesOf(names.values);
  const linesWith = new Map<string, number[]>(names.values.map((name) => [name, []]));
  if (names.values.length > 0) lines.forEach(({ lower }, i) => { for (const n of namesIn(lower)) linesWith.get(names.values[n]!)!.push(i); });
  const spans: string[] = [];
  for (const claim of claims) {
    const c = claim.citation;
    if (!c || typeof c !== 'object') continue;
    if (c.raw) {
      spans.push(normalizeForCoverage(c.raw));
      continue;
    }
    for (const i of [...new Set(namesOf(c).flatMap((name) => linesWith.get(name)!))].sort((a, b) => a - b)) {
      const line = lines[i]!;
      if (isReferenceLine(line, c)) spans.push(normalizeForCoverage(line.line));
    }
  }
  return spans.filter((s) => s.length > 0);
}

/** The spans in one string, each with a space each side and a line break between two, which no normalized line holds. */
const joined = new WeakMap<readonly string[], string>();
function joinedSpans(spans: readonly string[]): string {
  let all = joined.get(spans);
  if (all === undefined) {
    all = spans.map((span) => ` ${span} `).join('\n');
    joined.set(spans, all);
  }
  return all;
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
  const inSpan = (line: string): boolean => joinedSpans(spans).includes(` ${line} `);
  return lines.some(inSpan) && lines.every((line) => inSpan(line) || line.split(' ').length < 3);
}
