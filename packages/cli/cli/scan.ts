import type { EvidenceOptions } from '../evidence/passage.js';
import type { IndependentEvidenceOptions } from '../evidence/independent.js';
import type { DoiCheckOptions } from '../evidence/doi.js';
import { kindOf } from './text-file.js';
import { groundingFromEnv, type GroundingMode } from './grounding.js';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, relative } from 'node:path';
import type { Claim, VerificationResult, AnalysisState, RetrievalStatus } from '../types.js';
import { generateComplianceReport, type ComplianceReport } from '../compliance/report_generator.js';
import { calculateRisk } from '../lib/overall-risk.js';
import { citationSpans, mergeRepeatedCitations, isCitationClaim, isInsideReferences } from '../lib/citation.js';
import { groundClaims } from '../lib/claim-grounding.js';
import { distinct, highest, occurrencesOf, Places, sharedWords } from '../lib/occurrences.js';
import { stripAiMarkup } from '../lib/ai-markup.js';
import { probesOf, withSourceSentences } from '../lib/packed-claims.js';
import { CUT_MARK, contextFieldsIn, contentTokens, contentWords as contentWordsOnce, contextShapeOf, hasFirstPersonWord, hasReferenceWord, holdsOwnLink, isLeaningFinding, lastStudyNamed, linksOf, leansOnSentenceBefore, namesNothing, needsContext, normaliseForMatch, withoutAddresses, withoutLinks, withoutUrls } from '../lib/claim-context.js';
import type { LLMProvider } from '../providers/base_provider.js';
import { runAllRules, runRules, type Finding } from '../rules/index.js';
import { ExtractionError, isExtractionError, type ExtractionErrorReason } from '../providers/extraction-error.js';
import {
  DEFAULT_VERIFY_CAP,
  resolveVerifyCap,
  rankEligibleClaims,
  buildVerificationSummary,
  type VerificationSummary,
} from './verify-cap.js';
import {
  resolveScanProviders,
  resolveExtractionProvider,
  resolveVerifier,
  runVerification,
  type PipelineConfig,
  type ScanProgressCallback,
  type ScanClaimCallback,
  type Verifier,
} from './verify-runner.js';
import {
  partitionForFullScan,
  unitsForFullScan,
  buildFullVerificationSummary,
  type FullVerificationSummary,
  type ScanMode,
} from './full-scan.js';

export { DEFAULT_VERIFY_CAP, resolveVerifyCap, type VerificationSummary };
export {
  VERIFY_CONCURRENCY,
  resolveVerifyConcurrency,
  type ProviderName,
  type PipelineConfig,
  type ScanProgressCallback,
  type ScanClaimCallback,
} from './verify-runner.js';
export {
  CLAIMS_PER_UNIT,
  unitsForFullScan,
  unitAccounting,
  partitionForFullScan,
  type FullVerificationSummary,
  type ScanMode,
  type UnitAccounting,
} from './full-scan.js';

/**
 * Server-side scan options. Deliberately separate from PipelineConfig, which
 * the API accepts from the request body: nothing here may come from a caller.
 */
export interface ScanOptions {
  /**
   * Maximum claims sent to verification (default DEFAULT_VERIFY_CAP = 8).
   * Normalised by resolveVerifyCap, so an invalid value falls back to 8.
   * Ignored in `full` mode.
   */
  verifyCap?: number;
  /**
   * `quick` (default): verify the top `verifyCap` facts of importance >= 2.
   * `full`: verify every fact claim, any importance, in extraction order, and
   * report opinions and interpretations as not checkable. Any value other than
   * 'full' runs quick, so a bad value can never lift the cost bound.
   */
  mode?: ScanMode;
  /**
   * Fetch each cited source and attach the best-matching passage from the page
   * (evidence/passage.ts). Off unless set; the API passes its guarded fetch.
   */
  evidence?: EvidenceOptions;
  /** Attach a second retriever's passages as independentEvidence (off unless set). */
  independentEvidence?: IndependentEvidenceOptions;
  /**
   * The DOI lookup for citation claims (evidence/doi.ts). Omitted: the engine
   * default; `false`: off. See RunVerificationOptions.doi.
   */
  doi?: DoiCheckOptions | false;
  /**
   * Which search grounds a non-consensus gemini verify (cli/grounding.ts).
   * Absent means google, today's behaviour. The engine never reads
   * FAULTLINE_GROUNDING itself: the caller decides per request and passes it.
   */
  grounding?: GroundingMode;
}

// ─────────────────────────────────────────────────────────────────────────────

export interface ScanResult {
  /** One line that stands on top of every printed form. Only the prepared demo sets it: nothing was checked. */
  notice?: string;
  /** The first 200 UTF-16 code units of the scanned text: a preview, not the record. */
  input: string;
  /**
   * SHA-256 (hex) of the whole scanned text as UTF-8, and its length in Unicode
   * code points. These fingerprint what was checked; `input` is only a preview,
   * so an audit report built from it alone could not prove which text ran.
   */
  inputSha256?: string;
  inputChars?: number;
  provider: string;
  claims: Claim[];
  verifications: Record<string, VerificationResult>;
  overallRisk: AnalysisState['overallRisk'];
  complianceReport: ComplianceReport;
  ruleFindings: Finding[];
  /**
   * Count of claims whose verification FAILED to run due to a provider/API
   * error (quota 429, model 503, network) — NOT a real verdict.
   */
  verificationErrors?: number;
  /**
   * True when one or more verifications could not be performed. A degraded scan
   * is NOT trustworthy: 'unverified' results may mean "never checked", not
   * "no support found". Surfaces LOUDLY so a paid/public surface never presents
   * a confident scorecard built on un-run verifications (e.g. a quota-exhausted
   * key returning all-'unverified'). Consumers should show a degraded banner
   * and must not bill or consume quota for a fully-degraded scan.
   */
  degraded?: boolean;
  /**
   * What the verify stage did to this scan. Quick mode: what the cap left
   * unchecked (VerificationSummary, no `mode` field). Full mode: the
   * FullVerificationSummary (`mode: 'full'`). scan() always sets it; it is
   * optional because results read back from history files or an older hosted
   * API do not carry it.
   */
  verification?: VerificationSummary | FullVerificationSummary;
  /**
   * How the independent search went across the scan, so a report can say once
   * that corroboration is incomplete. Present only when at least one verdict
   * carries `independentEvidence`.
   */
  evidenceCoverage?: EvidenceCoverage;
}

/** The whole-text fingerprint a scan result carries beside its 200-character preview. */
export function inputFingerprint(text: string): { inputSha256: string; inputChars: number } {
  return { inputSha256: createHash('sha256').update(text, 'utf8').digest('hex'), inputChars: [...text].length };
}

/** The scan-level summary of every verdict's independentEvidence status. */
export interface EvidenceCoverage {
  /** partial when fewer claims were corroborated than were checked. */
  state: 'complete' | 'partial';
  /** Verdicts that carry independentEvidence. */
  checked: number;
  /** Of those, the ones whose search returned sources (status hits). */
  corroborated: number;
  /** Count of each status seen. */
  byStatus: Partial<Record<RetrievalStatus, number>>;
}

/** The evidence coverage of a scan, or undefined when the independent search never ran. */
export function buildEvidenceCoverage(verifications: Record<string, VerificationResult>): EvidenceCoverage | undefined {
  const byStatus: Partial<Record<RetrievalStatus, number>> = {};
  let checked = 0;
  for (const v of Object.values(verifications)) {
    const ie = v?.independentEvidence;
    if (!ie) continue;
    checked++;
    // A result read back from before statuses existed counts by what it holds.
    const status: RetrievalStatus = ie.status ?? (ie.sources?.length > 0 ? 'hits' : 'zero');
    byStatus[status] = (byStatus[status] ?? 0) + 1;
  }
  if (checked === 0) return undefined;
  const corroborated = byStatus.hits ?? 0;
  return { state: corroborated < checked ? 'partial' : 'complete', checked, corroborated, byStatus };
}

/** The result of a full scan run: a ScanResult with the full-mode summary. */
export interface FullScanResult extends ScanResult {
  verification: FullVerificationSummary;
  /** Fact claims never started because the run was stopped (same as verification.uncheckedClaimIds). */
  notAttemptedClaimIds: string[];
}

/** The estimate of a full scan: extraction only, no verification. */
export interface FullScanEstimate {
  /** The claims a full scan of this text checks, after the per-sentence guarantee. */
  claims: Claim[];
  /** Claims of type `fact`: the ones that will be verified. */
  factClaims: number;
  /** Opinions and interpretations: reported as not checkable. */
  notCheckable: number;
  /** Units charged: ceil(factClaims / CLAIMS_PER_UNIT), 0 when there are no facts. */
  units: number;
}

/** Options for verifyFullScan. */
export interface VerifyFullScanOptions {
  providerName?: string;
  pipelineConfig?: PipelineConfig;
  /** Fired once per verified fact claim, with its index among the facts and the fact total. */
  onClaim?: ScanClaimCallback;
  onProgress?: ScanProgressCallback;
  /** Stops starting new claims; claims never started are reported as not attempted. */
  signal?: AbortSignal;
  /** Fact claims verified at the same time (default VERIFY_CONCURRENCY, 8). The API's full scan uses 4. */
  concurrency?: number;
  /** The scanned text, when available: sets `input` and runs the local rules (no provider call). */
  text?: string;
  minConfidence?: number;
  ruleNames?: string[];
  /** Attach evidence passages from each cited source (see ScanOptions.evidence). */
  evidence?: EvidenceOptions;
  independentEvidence?: IndependentEvidenceOptions;
  /** See ScanOptions.doi. */
  doi?: DoiCheckOptions | false;
  /** See ScanOptions.grounding. */
  grounding?: GroundingMode;
  /** As RunVerificationOptions.keep: the result then holds what it returns. */
  keep?: (verdict: VerificationResult) => VerificationResult;
}

// ── Sentence-level claim coverage guarantee ───────────────────────────────────

/**
 * Words that end in a period without ending a sentence: case captions ("Park v. Kim"),
 * reporters and courts ("F. Supp.", "9th Cir."), company suffixes, titles, months.
 * Splitting at them cut "...in Delmont v. Arcadia Freight Systems, Inc., 947 F.3d 1182
 * (9th Cir. 2020), holding..." into fragments, and the fragment naming only "Delmont v."
 * was then verified on its own and came back SUPPORTED against an unrelated case
 * (ce proof run, al:4e0038613d2563e1, 2026-10-12).
 */
const NON_TERMINAL_ABBREVIATIONS = new Set([
  'v', 'vs', 'inc', 'corp', 'co', 'ltd', 'llc', 'llp', 'plc', 'cir', 'fed', 'supp', 'app', 'cal', 'ct',
  'no', 'nos', 'cf', 'al', 'mr', 'mrs', 'ms', 'dr', 'prof', 'st', 'jr', 'sr', 'gen', 'gov', 'sen', 'rep',
  'jan', 'feb', 'mar', 'apr', 'jun', 'jul', 'aug', 'sep', 'sept', 'oct', 'nov', 'dec',
  'dept', 'univ', 'vol', 'pp', 'para', 'art', 'sec', 'ch', 'fig', 'approx',
]);

/** A month name (English, German, Dutch, Scandinavian, and their short forms) at the start of a string. */
const MONTH = /^(?:jan(?:uar[yi]?)?|feb(?:ruar[yi]?)?|mar(?:ch|ts)?|märz|maart|apr(?:il)?|may|mai|maj|mei|june?|juni|july?|juli|aug(?:ust(?:us|i)?)?|sept?(?:ember)?|o[ck]t(?:ober)?|nov(?:ember)?|de[czs](?:ember)?)(?!\p{L})/iu;

/** True when the text ending in `lastWord` + punctuation really ends a sentence before `next`; `rest` is the text from `next` on. */
function isSentenceBoundary(lastWord: string, punct: string, next: string, rest: string): boolean {
  // A sentence starts with a capital letter (or a quote/bracket before one). A lower-case
  // word or a digit after the period continues the sentence ("Cir. 2020)").
  if (!/^[A-Z]/.test(next)) return false;
  if (!punct.startsWith('.')) return true;
  const word = lastWord.replace(/^[("'\[\u201c\u2018]+/, '');
  // An ordinal day before its month: "endet am 31. Dezember 2024", "1. January 2025".
  if (/^\d{1,2}$/.test(word) && Number(word) >= 1 && Number(word) <= 31 && MONTH.test(rest)) return false;
  if (/^[A-Z]$/.test(word)) return false;                    // an initial: "John F. Kennedy"
  if (/^(?:[A-Za-z]\.)+[A-Za-z]$/.test(word)) return false;  // "U.S", "e.g", "i.e"
  return !NON_TERMINAL_ABBREVIATIONS.has(word.toLowerCase());
}

/**
 * Split text into independently verifiable sentence candidates.
 * Keeps every sentence of 3 or more words, and a shorter one only when it
 * carries a checkable fact (carriesCheckableFact): "Sales doubled." is kept,
 * "Yes.", "Thank you." and "Table 2." are not.
 */
export function splitSentences(text: string): string[] {
  return sentencesOf(text).filter((s) => !s.heading).map((s) => s.text);
}

/** Every sentence of the text in order, headings included and marked. */
function sentencesOf(text: string): Array<{ text: string; heading: boolean }> {
  const blocks = blocksOf(text);
  const listed = new Set(sourceListOf(blocks));
  return blocks.flatMap((block, i) => (listed.has(block) ? []
    : sentencesOfBlock(block.text).map((s) => ({ text: s, heading: blocks.length > 1 && isHeading(s, block, blocks[i + 1]) }))));
}

/**
 * The lines of the text's source lists. Only under a heading that announces one: "Capital:
 * [Munich](https://...)" elsewhere is a fact. The list goes on to the first line that is neither
 * an item nor an entry; an item in it that states something is no entry and is still checked.
 */
function sourceListOf(blocks: readonly Block[]): Block[] {
  let under = false;
  return blocks.filter((block) => {
    const text = block.text.trim();
    if (SOURCES_HEADING.test(text)) { under = true; return false; }
    const entry = isSourceListEntry(text);
    if (text !== '' && !entry && block.kind !== 'item') under = false;
    return under && entry;
  });
}

/** True for a claim that only repeats a line of a source list, its address kept or left out. */
function isListedSource(listed: ReadonlySet<string>, claimText: string): boolean {
  const claim = plainLine(claimText);
  return claim !== '' && listed.has(claim);
}
/** What a claim may be to repeat one of `lines`: the line, or the part of it before a bracket. */
const listedForms = (lines: readonly string[]): Set<string> => new Set(lines.flatMap((line) => [line, ...[...line.matchAll(/ (?=\()/g)].map((m) => line.slice(0, m.index))]));
const plainLine = (line: string): string => normaliseForMatch(withoutLinks(line).replace(LIST_MARK, '').replace(/[*_`]/g, '')).replace(/\.$/, '').toLowerCase();

/** A line that announces a list of sources: "**Sources**", "## References:". */
const SOURCES_HEADING = /^#{0,6}\s*[*_]{0,3}(?:sources?|references?|bibliography|further reading|quellen)[*_]{0,3}:?[*_]{0,3}$/iu;

/** A list item's mark at the start of a line: "- ", "* ", "• ", "1. ", "2) ". The digits are its number. */
const LIST_MARK = /^[ \t]*(?:[-*+•‣◦▪–—]|(\d{1,3})[.)])[ \t]+/;
/** A markdown heading line. */
const HEADING_MARK = /^[ \t]*#{1,6}[ \t]+/;

/** A stretch of the text that no sentence crosses, an exact slice of it. */
interface Block { text: string; kind: 'item' | 'heading' | 'prose' }

/** The most lines one list item may take for the next item to be found. */
const ITEM_LINES = 5;

/**
 * For each line, the length of its list mark, or 0. A mark is a list's only when
 * the text is laid out as one, since hard-wrapped prose may break a line before a
 * dash or a number ("fell to\n- 40 degrees", "endet am\n31. Dezember"). A dash or
 * bullet needs another such line near it, or a line before it that is blank, is
 * the start of the text, or ends in punctuation (and then no digit after it: that
 * dash may be a minus sign). A number needs the number before or after it on the
 * next such line. An item may wrap over up to ITEM_LINES lines.
 */
function listMarks(lines: readonly string[]): number[] {
  const marks = lines.map((line) => LIST_MARK.exec(line));
  const filled = lines.flatMap((line, i) => (line.trim() === '' ? [] : [i]));
  const out = lines.map(() => 0);
  filled.forEach((at, k) => {
    const mark = marks[at];
    if (!mark) return;
    const numbered = mark[1] !== undefined;
    // The next mark of the same kind on each side: an item may wrap over a few lines.
    const beside = (step: 1 | -1): RegExpExecArray | undefined => {
      for (let n = 1; n <= ITEM_LINES; n++) {
        const other = marks[filled[k + n * step] ?? -1];
        if (other && (other[1] !== undefined) === numbered) return other;
      }
      return undefined;
    };
    const around = [beside(-1), beside(1)].filter((other) => other !== undefined);
    let isItem: boolean;
    if (numbered) {
      isItem = around.some((other) => Math.abs(Number(other[1]) - Number(mark[1])) === 1);
    } else {
      const before = at === 0 ? '' : lines[at - 1]!.trim();
      isItem = around.length > 0
        || ((before === '' || /[.!?:;…]["”’)\]]*$/.test(before)) && !/^\d/.test(lines[at]!.slice(mark[0].length)));
    }
    if (isItem) out[at] = mark[0].length;
  });
  return out;
}

/**
 * The text's blocks: a blank line, a list item (listMarks) and a markdown heading
 * each start a new one, so a heading, a link in a list or a line with no full stop
 * is never joined to the sentence after it. A block starts after its own mark. Any
 * other line break is inside a sentence (hard-wrapped text).
 */
function blocksOf(text: string): Block[] {
  const lines = text.split(/(?<=\n)/);
  const items = listMarks(lines);
  const blocks: Block[] = [];
  let start = 0;
  let at = 0;
  let kind: Block['kind'] = 'prose';
  const close = (end: number): void => {
    if (text.slice(start, end).trim() !== '') blocks.push({ text: text.slice(start, end), kind });
  };
  lines.forEach((line, i) => {
    const heading = HEADING_MARK.exec(line);
    if (heading || items[i]! > 0 || line.trim() === '' || kind === 'heading') {
      close(at);
      start = at + (heading?.[0].length ?? items[i]!);
      kind = heading ? 'heading' : items[i]! > 0 ? 'item' : 'prose';
    }
    at += line.length;
  });
  close(text.length);
  return blocks;
}

const LINKING_WORDS = 'of|for|from|in|on|at|to|and|or|by|with|as|about|between|versus|vs|under|over|per|that|which';
/**
 * Words that make an unpunctuated line a statement: a common verb, a past tense, or
 * a word in -s with a word after it that does not link nouns ("Aspirin prevents
 * cancer", "Vaccines cause autism"), or a short line that ends in one ("The vaccine
 * works"). A noun group ("Key findings for the region")
 * has none of them.
 */
const STATES = new RegExp(`(?<![\\p{L}\\p{N}])(?:(?:is|are|was|were|be|has|have|had|will|can|could|did|does|do|must|should|may|not|says?|said|shows?|found|made|built|rose|fell|grew|leads?|led|won|sold|cut|costs?|hit|lost|began|begins?|wrote|gave|took|came|went|saw|drew|ran|runs|held|kept|left|met|paid|sent|spent|stood|stands|taught|told|broke|chose|drove|flew|knew|spoke|threw|bought|brought|caught|fought|sang|sank|beat|became|means|needs|\\p{L}{2,40}ed)(?![\\p{L}\\p{N}])|\\p{L}{2,40}s\\s+(?!(?:${LINKING_WORDS})(?![\\p{L}\\p{N}]))\\p{L})|^(?:The|A|An|This|That|It|He|She|Our|My|Its)\\s+(?:\\p{L}+\\s+)?\\p{Ll}{2,40}s$`, 'u');
/** The part of a heading that asks or announces ("How companies use agents", "...: where things stand"): its verb states nothing. A comma or a second verb makes it a sentence ("What leaders expect is growth"). */
const statedTimes = (sentence: string): number => [...sentence.replace(/(?<![\p{L}])(?:do|does|did|can|could|will|should|must|may|not)(?![\p{L}])/gu, '').matchAll(new RegExp(STATES.source, 'gu'))].length;
const ANNOUNCES = /(?:^|[:\u2013\u2014-]\s{1,3})(?:what|how|why|where|who|which)\s[^,]*$/iu;
const HEADING_WORDS = 8;
const LABEL_ITEM_WORDS = 3;

/**
 * True when a sentence is a heading or a topic label, not a statement. It must be
 * one line with no closing punctuation, no figure other than a year and no word that
 * states something (STATES), and be placed like one: a markdown heading; a line of
 * at most 8 words with a blank line after it and more text to come; or a list item
 * of at most 3 words ("Supply chain visibility"). Anything else is checked: a
 * heading checked by mistake costs one verdict, a statement passed over hides an
 * error.
 */
function isHeading(sentence: string, block: Block, next: Block | undefined): boolean {
  if (sentence !== block.text.trim() || /[.!?;…"”'’)\]]$/.test(sentence) || /[\r\n]/.test(sentence) || /[$€£¥%]/.test(sentence)) return false;
  const words = sentence.split(/\s+/).length;
  if (block.kind === 'prose' && (words > HEADING_WORDS || next === undefined)) return false;
  if (block.kind === 'item' && words > LABEL_ITEM_WORDS) return false;
  if (STATES.test(sentence.replace(ANNOUNCES, '')) || (ANNOUNCES.test(sentence) && statedTimes(sentence) > 1)) return false;
  return !(sentence.match(/\d[\d.,]*/g) ?? []).some((n) => !/^(?:1[5-9]|20)\d\d$/.test(n.replace(/[.,]$/, '')));
}

function sentencesOfBlock(text: string): string[] {
  const sentences: string[] = [];
  const boundary = /(?<![.!?])([.!?]+)(["'\)\]\u201d\u2019]*)\s+(["'\(\[\u201c\u2018]*)(\S?)/g;
  let start = 0;
  let m: RegExpExecArray | null;
  while ((m = boundary.exec(text)) !== null) {
    const head = text.slice(start, m.index);
    // Walk back from the end of head over non-whitespace (same set as \s). Linear, unlike
    // head.search(/\S+$/), which is quadratic on a long run of non-space characters.
    let wordStart = head.length;
    while (wordStart > 0 && !/\s/.test(head[wordStart - 1]!)) wordStart--;
    const lastWord = head.slice(wordStart);
    if (!isSentenceBoundary(lastWord, m[1]!, m[4] ?? '', text.slice(boundary.lastIndex - (m[4]?.length ?? 0), boundary.lastIndex + 14))) {
      boundary.lastIndex = m.index + m[1]!.length; // keep scanning past this period
      continue;
    }
    const end = m.index + m[1]!.length + m[2]!.length;
    sentences.push(text.slice(start, end));
    start = end;
    boundary.lastIndex = end;
  }
  sentences.push(text.slice(start));
  return sentences
    .map(s => s.trim())
    .filter(s => s.length > 0 && /[a-zA-Z]/.test(s) && !isSourceLabel(s) && (s.split(/\s+/).length >= 3 || carriesCheckableFact(s)));
}

/** Small words a title leaves in lower case. */
const TITLE_SMALL_WORDS: ReadonlySet<string> = new Set(['a', 'an', 'the', 'of', 'and', 'or', 'in', 'on', 'at', 'to', 'for', 'by', 'from', 'with', 'via', 'vs']);

/** "Harbour Museum: [The raising](https://...) (divers, salvage)": who published it, its linked title, perhaps a note. */
const SOURCE_LIST_ENTRY = /^(?:[-*+\u2022]\s+|\d{1,3}[.)]\s+)?([^:.!?[\]()\n]{1,60}):\s*\[([^[\]\n]{1,200})\]\([^()\s]{1,2048}\)\s*(?:\([^()\n]{0,120}\))?\.?$/u;

/** True for a line of a source list (asked only under a heading that announces one, sourceListOf). A title that states something (a verb, money, a share) is still checked. */
function isSourceListEntry(sentence: string): boolean {
  const m = SOURCE_LIST_ENTRY.exec(sentence.trim());
  return m !== null && m[1]!.trim().split(/\s+/).every((w) => /^[\p{Lu}\p{N}]/u.test(w) || TITLE_SMALL_WORDS.has(w)) && !/[$\u20ac\u00a3\u00a5%]/.test(m[2]!) && !HEADLINE_VERB.test(m[2]!);
}

/**
 * True when `sentence` is only the name of a source, not a statement: one or more
 * markdown links or addresses with nothing but punctuation or a "Source:" word
 * around them, and link text that reads as a name (no closing punctuation, every
 * word capitalised, a number, or a small title word): "[Zip Enterprise AI
 * Index](https://...)". A linked statement ("[Revenue grew 40% in 2025](https://...)")
 * has a lower-case word, and a headline with a figure in it is a statement too, so
 * both are still checked.
 */
export function isSourceLabel(sentence: string): boolean {
  if (!holdsOwnLink(sentence)) return false;
  const { labels, around } = linksOf(sentence);
  // Taken out, then tested: one pattern for "only these words and punctuation" backtracks without end on a list of links.
  if (/[\p{L}\p{N}]/u.test(around.replace(/(?<![\p{L}\p{N}])(?:sources?|references?|links?|see|via|read\s+more|and)(?![\p{L}\p{N}])/giu, ' '))) return false;
  return labels.every((label) => {
    const name = label.replace(/[*_`]/g, '').trim();
    if (/[.!?]$/.test(name)) return false;
    // A figure other than a year is a statement in headline style ("Apple Acquires Beats for $9 Billion").
    if (/[$€£¥%]/.test(name) || (name.match(/\d[\d.,]*/g) ?? []).some((n) => !/^(?:1[5-9]|20)\d\d$/.test(n))) return false;
    return name.split(/\s+/).every((w) => !/^\p{Ll}/u.test(w.replace(/^[^\p{L}\p{N}]+/u, '')) || TITLE_SMALL_WORDS.has(w.toLowerCase()));
  });
}

/**
 * True for a citation with a title and nothing else, when every line of the text
 * that holds the title only names a source ("Source: [IBM Newsroom](https://...)"):
 * the writer says where something comes from and cites no work by that name.
 */
function isNamedSourceOnly(text: string, claim: Claim): boolean {
  const c = claim.citation;
  if (!isCitationClaim(claim) || !c?.title || c.authors || c.year || c.doi) return false;
  const lines = linesOf(text).filter((line) => line.includes(c.title!));
  return lines.length > 0 && lines.every((line) => isSourceLabel(line.replace(/^\s*(?:[-*+\u2022]|\d{1,3}[.)])\s+/, '').trim()));
}

/** A verb in a headline ("Elon Musk Founded SpaceX"); a word in -s may be part of a name ("Reuters Business News"). */
const HEADLINE_VERB = /(?<![\p{L}])(?:is|are|was|were|has|have|had|will|can|rose|fell|grew|won|sold|cut|hit|lost|made|built|led|\p{L}{2,40}ed)(?![\p{L}])/iu;

/** True when a claim's text is only an address or a source's linked name: nothing a source could confirm. */
function isBareLink(claimText: string): boolean {
  return addressesOnly(claimText) || (isSourceLabel(claimText) && !linksOf(claimText).labels.some((label) => HEADLINE_VERB.test(label)));
}

/** A label for a source ("Harbour Office reference 1", "Fleet Register link"): up to seven words, then a word for a source and perhaps its number. */
const SOURCE_LABEL = /^((?:\S+\s+){0,7})(?:references?|sources?|links?|citations?|footnotes?|urls?|websites?|web\s?pages?)(\s+(?:no\.?\s*|#)?\d{1,3})?[.:]?$/iu;
/** Verbs that make a short text a statement about sources ("The report cites source 3"). */
const SOURCE_VERB = /(?<![\p{L}])(?:cites?|uses?|gives?|lists?|names?|needs?|links?|relies|shows?|says?|comes?|holds?|contains?|includes?|adds?)(?![\p{L}])/iu;

/** The words of `text` in order, lower case, one space before and after each ("a-title%202026" gives " a title 2026 "). */
const wordRun = (text: string): string => ` ${(text.replace(/%[0-9a-f]{2}/giu, ' ').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).join(' ')} `;

/**
 * True when a claim's words stand in the text only inside an address: a model read them out of a
 * link ("harbour trends 2026" from ".../harbour-trends-2026"), and the writer says nothing of the kind.
 * A claim that holds an address or a domain itself is not such a one. An address ends at a table
 * bar or a quote mark, so the next cell is the writer's. The sentence is still checked as written
 * (guaranteeFactCoverage, or sentencesInstead when no other fact is left).
 */
export function isReadFromAddress(text: string, claimText: string): boolean {
  return readFromAddresses(text, [claimText]).has(claimText);
}

/** Those of `claimTexts` that isReadFromAddress is true of. */
function readFromAddresses(text: string, claimTexts: readonly string[]): Set<string> {
  const said = distinct(claimTexts).values.map((claimText) => ({ claimText, run: wordRun(claimText) }))
    .filter(({ claimText, run }) => run.trim() !== '' && run === wordRun(withoutAddresses(claimText)));
  const runs = distinct(said.map(({ run }) => run));
  const runsIn = occurrencesOf(runs.values);
  const outside = new Set(runsIn(wordRun(withoutAddresses(text.replace(/[|"]/g, ' ')))));
  const anywhere = new Set(runsIn(wordRun(text)));
  return new Set(said.filter((_, i) => anywhere.has(runs.numberOf[i]!) && !outside.has(runs.numberOf[i]!)).map(({ claimText }) => claimText));
}

/** The text's sentences in place of `count` facts read out of its addresses: that many are claims like any other, further ones free re-checks. */
function sentencesInstead(text: string, claims: Claim[], count: number): Claim[] {
  const covered = guaranteeClaimPerSentence(text, claims);
  const free = covered.filter((c) => c.coverageRecheck === true);
  // A sentence with an address in it comes first: the wording was read there.
  const linked = (c: Claim): boolean => withoutAddresses(c.text) !== c.text;
  const chosen = new Set([...free.filter(linked), ...free.filter((c) => !linked(c))].slice(0, count));
  return covered.map((claim) => {
    if (!chosen.has(claim)) return claim;
    const { coverageRecheck: _free, ...own } = claim;
    return own;
  });
}

/** True when a claim is a label a model made for a bare address: it only names a source, and the text does not hold it. */
export function isInventedLabel(text: string, claimText: string): boolean {
  const claim = claimText.trim();
  const label = SOURCE_LABEL.exec(claim);
  if (label === null || plainText(text).includes(normaliseForMatch(claim).toLowerCase())) return false;
  // Capitalised words name ("United Nations source 1"); only the others can be a verb.
  const plain = label[1]!.split(/\s+/).filter((w) => /^\p{Ll}/u.test(w)).join(' ');
  // A numbered one may hold plain words ("Harbour industry report source 1"); one without a number only names.
  // So may one that ends in "reference" or "link" ("Harbour news reference"); "sources" also ends a statement ("Bees prefer wild sources").
  if (label[2] !== undefined || /(?:references?|links?|citations?|footnotes?|urls?)[.:]?$/iu.test(claim)) return !HEADLINE_VERB.test(plain) && !SOURCE_VERB.test(plain);
  return label[1]!.split(/\s+/).every((w) => !/^\p{Ll}/u.test(w) || TITLE_SMALL_WORDS.has(w.toLowerCase()));
}

function addressesOnly(text: string): boolean {
  return text.trim() !== '' && !/[\p{L}\p{N}]/u.test(withoutAddresses(text));
}

/**
 * Words that make a short sentence a reply, a courtesy or a reaction, not a
 * statement: a sentence of only these ("Yes.", "Thank you.", "Great question!")
 * says nothing checkable.
 */
const DISCOURSE_WORDS: ReadonlySet<string> = new Set([
  'yes', 'yeah', 'yep', 'no', 'nope', 'ok', 'okay', 'sure', 'right', 'correct', 'exactly', 'indeed', 'agreed',
  'absolutely', 'certainly', 'definitely', 'of', 'course', 'thanks', 'thank', 'you', 'please', 'sorry', 'hello',
  'hi', 'hey', 'welcome', 'well', 'wow', 'great', 'good', 'nice', 'cool', 'awesome', 'perfect', 'fine', 'done',
  'noted', 'understood', 'question', 'point', 'luck', 'cheers', 'i', 'agree', 'disagree', 'see', 'maybe', 'perhaps',
]);

/** First words of a label that numbers a part of the text ("Table 2.", "Step 1.", "Part IV."): a heading, not a fact. */
const LABEL_WORDS: ReadonlySet<string> = new Set([
  'table', 'figure', 'fig', 'step', 'section', 'chapter', 'part', 'item', 'note', 'page', 'appendix', 'exhibit',
  'slide', 'question', 'example', 'option', 'case', 'line', 'phase', 'stage', 'round', 'version', 'level', 'answer',
  'references', 'reference', 'bibliography', 'sources', 'source', 'notes', 'footnote', 'footnotes',
]);

/** Words that make a sentence the writer's view ("I think ...", "In my opinion ..."). */
const OPINION_MARKER = /\b(?:i|we)\s+(?:think|believe|feel|love|like|hate|prefer|guess|suppose|reckon|hope|wish|find)\b|\bin\s+my\s+(?:opinion|view)\b|\bpersonally\b/i;

/**
 * True when `sentence` states something a source could confirm or contradict.
 * The rule, in order:
 * - one word is never a statement ("Yes.", "Agreed.");
 * - two words are a statement unless both are reply or courtesy words
 *   ("Thank you.", "Great question!"), they are a numbered label ("Table 2.",
 *   "Step 1.", "References 1."), or they sit on two lines (a heading and the
 *   next line's list number), so "Sales doubled." and "Founded 1998." are statements;
 * - a sentence that gives the writer's view ("I think ...", "In my opinion ...")
 *   carries a checkable fact only when it also holds a figure (a digit): "I think
 *   revenue grew 40% in 2025." does, "In my opinion Paris is lovely." does not;
 * - any other sentence is a statement.
 * splitSentences uses it for sentences under 3 words; guaranteeClaimPerSentence
 * uses it to decide whether a claim typed opinion or interpretation may account
 * for a sentence.
 */
export function carriesCheckableFact(sentence: string): boolean {
  const words = sentence.split(/\s+/).filter(w => /[A-Za-z0-9]/.test(w));
  if (words.length < 2) return false;
  const bare = words.map(w => w.toLowerCase().replace(/[^a-z0-9]/g, ''));
  if (words.length === 2) {
    // Two words on two lines are a heading and the next line's list number
    // ("References\n1."), not a statement.
    if (/[\r\n]/.test(sentence.trim())) return false;
    if (bare.every(w => DISCOURSE_WORDS.has(w))) return false;
    if (LABEL_WORDS.has(bare[0]!) && /^(?:\d+[a-z]?|[ivxlc]+)$/.test(bare[1]!)) return false;
  }
  return !OPINION_MARKER.test(sentence) || /\d/.test(sentence);
}

function normalizeSentenceOnce(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9 ]/g, '').replace(/\s+/g, ' ').trim();
}

/**
 * Normalisation for the whole-sentence coverage test. Like normalizeSentence, but
 * a decimal point or thousands mark between digits, a percent sign, a currency sign
 * and a minus are kept, so "1.5 mg" and "15 mg", "90%" and "90", "$5" and "\u20ac5", or
 * "-4%" and "4%", are different.
 */
const CURRENCY: Readonly<Record<string, string>> = { $: 'usd', '\u20ac': 'eur', '\u00a3': 'gbp', '\u00a5': 'jpy' };
function coverageText(s: string): string {
  return s.toLowerCase()
    .replace(/(\d)[.,](?=\d)/g, '$1\u2024')
    .replace(/[$\u20ac\u00a3\u00a5]/g, (sign) => ` ${CURRENCY[sign]!} `)
    .replace(/(?<![\p{L}\p{N}\u2024%)])[-\u2212](?=\d)/gu, ' minus ')
    .replace(/[^a-z0-9%\u2024 ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Every claim is compared with every sentence, several times, so each text is read
 * once per scan. claimsOfText empties these when it ends: no text of a customer
 * stays in memory after its claims are made.
 */
const readTexts: Array<Map<string, unknown>> = [];
function oncePerText<T>(read: (text: string) => T): (text: string) => T {
  const seen = new Map<string, T>();
  readTexts.push(seen as Map<string, unknown>);
  return (text) => {
    if (seen.has(text)) return seen.get(text)!;
    const value = read(text);
    seen.set(text, value);
    return value;
  };
}
/** One reading of each key, kept only as long as its owner. */
function oncePer<K, T>(read: (key: K) => T): (key: K) => T {
  const seen = new Map<K, T>();
  return (key) => {
    if (!seen.has(key)) seen.set(key, read(key));
    return seen.get(key)!;
  };
}
const forgetTexts = (): void => { for (const seen of readTexts) seen.clear(); };
const normalizeSentence = oncePerText(normalizeSentenceOnce);
const coverageForm = oncePerText(coverageFormOnce);
const contentWords = oncePerText(contentWordsOnce);
/** The whole text in the forms the checks below look claims up in. */
const linesOf = oncePerText((text: string) => text.split(/\r?\n/));
const plainText = oncePerText((text: string) => normaliseForMatch(text).toLowerCase());

const NEGATION_WORDS: ReadonlySet<string> = new Set(['not', 'no', 'never', 'none', 'nor', 'neither', 'nothing', 'nobody', 'cannot', 'false', 'untrue']);

/** How many negating words `s` holds (a word ending in n't counts as one). */
function negationCount(s: string): number {
  return s.toLowerCase().replace(/\u2019/g, "'").split(/[^a-z']+/).filter((w) => NEGATION_WORDS.has(w) || w.endsWith("n't")).length;
}

/**
 * True when `claim` holds the whole of `sentence` and says nothing more against
 * it: the sentence's text is inside the claim's (numbers kept exactly), and the
 * claim has no more negating words than the sentence ("It is not true that X"
 * holds X but denies it).
 */
function holdsWholeSentence(claim: CoverageForm, sentence: CoverageForm): boolean {
  // Whole words only: padded with a space each side, so "ice rose" is not found
  // inside "the price rose" and "sales fell" not inside "wholesales fell".
  return claim.padded.includes(sentence.padded) && claim.negations <= sentence.negations;
}

/** A text as the coverage test reads it, computed once per text. */
interface CoverageForm {
  /** coverageText, with a space each side (whole-word matching). */
  padded: string;
  negations: number;
  /** normalizeSentence (the 40-character fingerprint's form). */
  normalized: string;
}

/** One work in a citing bracket: "Okafor et al., 2019", "Smith & Jones, 2020, p. 4", "Lee, 2021". */
const CITED_WORK = /^(?:(?:see|cf\.?|e\.g\.,?)\s)?(\p{Lu}[\p{L}'\u2019-]{1,40})(?:,? (?:et al\.?|&|and|\p{Lu}[\p{L}.'\u2019-]{0,40})){0,8}, (\d{4}[a-z]?)(?:, pp?\. ?[\d\u2013-]{1,12})?$/u;

/**
 * `sentence` without its brackets that only cite works checked as claims of their
 * own ("(Okafor et al., 2019)" with a citation claim for Okafor 2019). Any other
 * bracket ("(March 1932)", "(Paris, 2019)") says something and stays.
 */
function withoutCitedWorks(sentence: string, works: ReadonlySet<string>): string {
  if (works.size === 0) return sentence;
  return sentence.replace(/\s?\(([^()]{4,300})\)/g, (whole, inside: string) => {
    const cited = inside.split(/;\s*/).map((part) => CITED_WORK.exec(part.trim()));
    return cited.every((m) => m !== null && works.has(`${m[1]!.toLowerCase()} ${m[2]!}`)) ? '' : whole;
  });
}

/** The works the citation claims check, each as "surname year". */
function citedWorks(claims: readonly Claim[]): Set<string> {
  return new Set(claims.filter(isCitationClaim).flatMap((c) => {
    const { authors, year } = c.citation!;
    return typeof authors === 'string' && typeof year === 'string' ? (authors.match(/\p{Lu}[\p{L}'\u2019-]+/gu) ?? []).map((name) => `${name.toLowerCase()} ${year}`) : [];
  }));
}

/** Addresses are left out, a bare domain kept ("Node.js" is a name): a claim that drops its sentence's link still holds everything the sentence says. */
function coverageFormOnce(written: string): CoverageForm {
  const text = withoutAddresses(written, true);
  return { padded: ` ${coverageText(text)} `, negations: negationCount(text), normalized: normalizeSentenceOnce(text) };
}

/**
 * True when `parts` (the texts of claims that are checked, as in CoverageForm.padded, each
 * of them in `words`) together hold every word of the sentence `words`, in its order, with
 * nothing left over but an "and" between two of
 * them: "K2 is the second-highest mountain \u2014 it was first climbed in 1954." split in
 * two. Any other word left over ("if", "because", "or", "not") carries meaning no part
 * holds, so the sentence is not covered. Numbers count exactly, as in coverageText.
 */
function madeOfParts(words: string, parts: readonly string[]): boolean {
  const byLength = new Map<number, Set<string>>();
  for (const part of parts) {
    const alike = byLength.get(part.length);
    if (alike) alike.add(part); else byLength.set(part.length, new Set([part]));
  }
  // Places a part may start at: each is the space before a word.
  const reached = new Set([0]);
  for (const at of reached) {
    if (at === words.length - 1) return true;
    if (at > 0 && words.startsWith(' and ', at)) reached.add(at + 4);
    for (const [length, alike] of byLength) if (at + length <= words.length && alike.has(words.slice(at, at + length))) reached.add(at + length - 1);
  }
  return false;
}

/** Words that stand for something named elsewhere; "that bridge" stands for it with its noun. */
const REFERENTS: ReadonlySet<string> = new Set(['it', 'its', 'he', 'him', 'his', 'she', 'her', 'hers', 'they', 'them', 'their', 'theirs']);
const POINTING: ReadonlySet<string> = new Set(['this', 'that', 'these', 'those']);
/** Bounds on a sentence that is compared this way, so the pattern below stays cheap. */
const NAMED_MAX_WORDS = 80;
const NAMED_MAX_REFERENTS = 3;

/** A sentence with words that stand for something named elsewhere, for finding the claims that name it. */
interface NamedShape {
  /** The pattern, as text: two sentences that differ only in which such word they use share it. */
  source: string;
  pattern: () => RegExp;
  /** Its longest run of words that stay as they are, a space each side; '' when it has none. A claim that matches holds it. */
  run: string;
  /** The words that stay as they are: a claim that matches holds each. */
  fixed: readonly string[];
  /** Every word that stays as it is, or may. */
  kept: ReadonlySet<string>;
}

/**
 * A pattern for a claim that is `sentence` with a name (one to six words) in place
 * of a word that stands for it, and every other word the same: "The Harbour Bridge
 * is located in Sydney" for "It is located in Sydney". Undefined for a sentence
 * without such a word, with more than NAMED_MAX_REFERENTS, or a very long one.
 */
function withReferentsNamed(sentence: CoverageForm): NamedShape | undefined {
  const words = sentence.padded.trim().split(' ');
  if (words.length < 3 || words.length > NAMED_MAX_WORDS) return undefined;
  const name = '((?:[a-z0-9]+ ){0,5}[a-z0-9]+)';
  let count = 0;
  const parts: string[] = [];
  const kept = new Set<string>();
  const fixed: string[] = [];
  let run: string[] = [];
  let longest: string[] = [];
  const named = (part: string): void => { count++; parts.push(part); run = []; };
  for (let i = 0; i < words.length; i++) {
    const word = words[i]!;
    if (REFERENTS.has(word)) named(name);
    else if (POINTING.has(word) && i + 1 < words.length - 1) {
      named(`(?:${name} ${words[i + 1]}|${name})`);
      kept.add(words[i + 1]!);
      i++;
    } else {
      parts.push(word);
      kept.add(word);
      fixed.push(word);
      run.push(word);
      if (run.length > longest.length) longest = [...run];
    }
  }
  if (count === 0 || count > NAMED_MAX_REFERENTS) return undefined;
  const source = `^${parts.join(' ')}$`;
  let pattern: RegExp | undefined;
  return { source, pattern: () => (pattern ??= new RegExp(source)), run: longest.length === 0 ? '' : ` ${longest.join(' ')} `, fixed, kept };
}

/** How far before a sentence, in characters, the name its "it" stands for may be. */
const REFERENT_CHARS = 600;

/**
 * A test for a claim that is the sentence of `shape` with a name in place of each word that stands for
 * one, and that name is in the text just before the sentence (`before`). The claim
 * then says all the sentence says, and says it without needing its context.
 */
function namesReferents(shape: NamedShape | undefined, sentenceNegations: number, before: string): (claim: CoverageForm) => boolean {
  let near: Set<string> | undefined;
  const given = (word: string): boolean => near!.has(word) || word === 's' || REFERENTS.has(word) || POINTING.has(word);
  return (claim) => {
    if (shape === undefined || claim.negations !== sentenceNegations || !holdsFixedWords(claim, shape)) return false;
    near ??= new Set(coverageText(before).split(' '));
    // Each word of such a claim is the sentence's own or one of a name given before it.
    for (const word of paddedWords(claim)) if (!shape.kept.has(word) && !given(word)) return false;
    const m = shape.pattern().exec(claim.padded.trim());
    return m !== null && m.slice(1).every((name) => name === undefined || name.split(' ').every(given));
  };
}

/**
 * For each shape, the one of its fixed words that the fewest of `forms` hold ('' when it has none):
 * only the claims with that word need a closer look.
 */
function rarestWords(forms: Iterable<CoverageForm>): (shape: NamedShape) => string {
  const holders = new Map<string, number>();
  for (const form of forms) for (const word of new Set(paddedWords(form))) holders.set(word, (holders.get(word) ?? 0) + 1);
  return (shape) => shape.fixed.reduce((rarest, word) => (rarest === '' || (holders.get(word) ?? 0) < (holders.get(rarest) ?? 0) ? word : rarest), '');
}

/** True when the claim has every fixed word of `shape`, in order: what its pattern asks first, without trying it. */
function holdsFixedWords(claim: CoverageForm, shape: NamedShape): boolean {
  const { fixed } = shape;
  let found = 0;
  const words = paddedWords(claim);
  for (let i = 0; i < words.length && found < fixed.length; i++) if (words[i] === fixed[found]) found++;
  return found === fixed.length && claim.padded.includes(shape.run);
}

/** The words of a claim's form, cut once: a claim is compared with many sentences. */
const wordsOfForm = new WeakMap<CoverageForm, string[]>();
function paddedWords(form: CoverageForm): string[] {
  let words = wordsOfForm.get(form);
  if (words === undefined) {
    words = form.padded.trim().split(' ');
    wordsOfForm.set(form, words);
  }
  return words;
}

/** Where each of `sentences` (trimmed slices of `text`, in order) starts; -1 when it cannot be found. */
function sentenceStarts(text: string, sentences: readonly string[]): number[] {
  let cursor = 0;
  return sentences.map((sentence) => {
    const at = text.indexOf(sentence, cursor);
    if (at >= 0) cursor = at + sentence.length;
    return at;
  });
}

/**
 * Guarantee that every independently verifiable sentence in the input text
 * is represented by at least one claim.
 *
 * If an LLM merges or drops sentences, this function adds a synthetic `fact`
 * claim for each unrepresented sentence. Synthetic IDs use an 's' prefix to
 * distinguish them from LLM-extracted claims (e.g. "s1", "s2"), skip any id
 * already in the scan, and stay far inside MAX_CLAIM_ID_LENGTH.
 *
 * This is the primary defence against claim-merging behaviour and works
 * identically across all providers.
 *
 * A sentence inside a reference a citation claim accounts for (citationSpans)
 * is covered: the sentence splitter cuts a reference at every period, and
 * each fragment ("Nature, 521(7553), 436-444.") is a field of that one
 * citation, not a separate assertion (N-237).
 */
export function guaranteeClaimPerSentence(text: string, claims: Claim[]): Claim[] {
  // One rule, single- or multi-sentence input (Option A): any sentence no claim
  // holds in full is checked again as written and never billed. Before it, a
  // sentence no claim related to became an ordinary billed claim in a
  // multi-sentence input, so a reworded extracted claim and the added claim were
  // both billed for one sentence; and a reworded one-sentence input was not
  // checked as written at all.
  const sentences = splitSentences(text);
  if (sentences.length === 0) return claims;

  const result = [...claims];
  // A synthetic id never reuses one already in the scan (a model may itself
  // return "s3"): ids key the verifications and the claim meter's rows.
  const taken = new Set(result.map(c => c.id));
  let idx = result.length + 1;
  const nextSyntheticId = (): string => {
    while (taken.has(`s${idx}`)) idx++;
    const id = `s${idx++}`;
    taken.add(id);
    return id;
  };

  const references = citationSpans(text, claims);
  const works = citedWorks(claims);
  const starts = sentenceStarts(text, sentences);
  const written = sentences.map((sentence) => {
    const form = coverageForm(withoutCitedWorks(sentence, works));
    // The first 40 normalised chars: only sets a re-check's importance (below).
    return { normal: normalizeSentence(sentence), fingerprint: normalizeSentence(sentence).slice(0, 40), form, shape: withReferentsNamed(form) };
  });
  const sofar = claimsSoFar(written, claims.map((c) => coverageForm(c.text)));
  for (const claim of claims) sofar.add(coverageForm(claim.text), claim.type === 'fact');

  for (const [n, sentence] of sentences.entries()) {
    const { normal, form } = written[n]!;
    if (!normal) continue;
    if (isInsideReferences(sentence, references)) continue;
    // Covered only when a claim accounts for the whole sentence. A claim that
    // merely begins like it, rewords it, or was typed opinion may have changed or
    // skipped a detail ("within 90 hours" checked as "within 90 days"), so the
    // sentence is checked again as written: a coverage re-check, never billed,
    // ranked after every extracted claim under the verify cap. Never drop a
    // sentence from checking: a duplicate costs a little, a dropped sentence
    // hides an error.
    if (sofar.holdWhole(n, carriesCheckableFact(sentence)) || sofar.holdInParts(n)) continue;
    if (sofar.nameReferents(n, text.slice(Math.max(0, starts[n]! - REFERENT_CHARS), Math.max(0, starts[n]!)))) continue;
    // The re-check keeps the importance of a claim that begins like the sentence
    // (the 40-character fingerprint), at least 2 so it stays eligible; else 3.
    const startsLike = sofar.firstLike(n);
    const importance = startsLike === undefined ? 3 : Math.max(2, result[startsLike]!.importance);
    result.push({ id: nextSyntheticId(), text: sentence, type: 'fact', importance, coverageRecheck: true });
    sofar.add(form, true);
  }

  return result;
}

interface WrittenSentence { normal: string; fingerprint: string; form: CoverageForm; shape: NamedShape | undefined }

/**
 * The claims of a text as guaranteeClaimPerSentence adds them, and what they say of its
 * sentences. Each question gets the answer a comparison of the sentence with every
 * claim so far would give. `claimForms` are the claims that will be added besides the
 * sentences themselves.
 */
function claimsSoFar(sentences: readonly WrittenSentence[], claimForms: readonly CoverageForm[]): {
  add: (form: CoverageForm, isFact: boolean) => void;
  /** True when a claim accounts for the sentence: it holds the whole of it (holdsWholeSentence),
   *  and it is a claim that gets checked (type `fact`), unless the sentence carries no
   *  checkable fact. A claim typed opinion or interpretation is never verified, so
   *  it cannot stand in for a factual sentence ("Example Air carried 4.2 million
   *  passengers in 2025." typed opinion), only for a sentence that is itself a
   *  view ("I think the new cabin design is lovely."). */
  holdWhole: (n: number, factual: boolean) => boolean;
  /** True when two or more fact claims, each inside the sentence, make it up (madeOfParts). */
  holdInParts: (n: number) => boolean;
  /** True when a fact claim says the sentence with names for its "it" (namesReferents). */
  nameReferents: (n: number, before: string) => boolean;
  /** The first claim that begins like the sentence, or the sentence like it, by its place among those added. */
  firstLike: (n: number) => number | undefined;
} {
  const whole = distinct(sentences.map((s) => s.form.padded));
  const wholeIn = occurrencesOf(whole.values);
  // The fewest negating words of a claim that holds the sentence: among fact claims, among all.
  const ofFacts = whole.values.map(() => Infinity);
  const ofAll = whole.values.map(() => Infinity);

  const parts = distinct([...claimForms, ...sentences.map((s) => s.form)].map((form) => form.padded));
  const partNumber = new Map(parts.values.map((value, n) => [value, n]));
  const partsIn = occurrencesOf(parts.values);
  const factsSaying = parts.values.map(() => 0);

  const prints = distinct(sentences.map((s) => s.fingerprint));
  const printsIn = occurrencesOf(prints.values);
  const firstHolding: Array<number | undefined> = prints.values.map(() => undefined);
  const openings = distinct([...claimForms, ...sentences.map((s) => s.form)].map((form) => form.normalized.slice(0, 40)));
  const openingNumber = new Map(openings.values.map((value, n) => [value, n]));
  const openingsIn = occurrencesOf(openings.values);
  const firstOpening: Array<number | undefined> = openings.values.map(() => undefined);

  const rarest = rarestWords([...claimForms, ...sentences.map((s) => s.form)]);
  const signs = sentences.map((s) => s.shape && rarest(s.shape));
  /** For each such word, the fact claims that hold it, each wording once. */
  const factsWith = new Map<string, CoverageForm[]>(signs.flatMap((sign) => (sign === undefined ? [] : [[sign, []]])));
  const factsRead = new Set<string>();

  let added = 0;
  return {
    add: (form, isFact) => {
      for (const n of wholeIn(form.padded)) {
        ofAll[n] = Math.min(ofAll[n]!, form.negations);
        if (isFact) ofFacts[n] = Math.min(ofFacts[n]!, form.negations);
      }
      for (const n of printsIn(form.normalized)) firstHolding[n] ??= added;
      firstOpening[openingNumber.get(form.normalized.slice(0, 40))!] ??= added;
      added++;
      if (!isFact) return;
      factsSaying[partNumber.get(form.padded)!]!++;
      const wording = `${form.negations}${form.padded}`;
      if (factsRead.has(wording)) return;
      factsRead.add(wording);
      for (const word of new Set(['', ...paddedWords(form)])) factsWith.get(word)?.push(form);
    },
    holdWhole: (n, factual) => (factual ? ofFacts : ofAll)[whole.numberOf[n]!]! <= sentences[n]!.form.negations,
    holdInParts: (n) => {
      const words = sentences[n]!.form.padded;
      if (words.trim() === '') return false;
      const inside = partsIn(words).filter((part) => factsSaying[part]! > 0 && parts.values[part]!.trim() !== '');
      return inside.reduce((sum, part) => sum + factsSaying[part]!, 0) >= 2 && madeOfParts(words, inside.map((part) => parts.values[part]!));
    },
    nameReferents: (n, before) => {
      const { shape, form } = sentences[n]!;
      return shape !== undefined && factsWith.get(signs[n]!)!.some(namesReferents(shape, form.negations, before));
    },
    firstLike: (n) => {
      const { normal } = sentences[n]!;
      const places = [firstHolding[prints.numberOf[n]!], ...openingsIn(normal).map((o) => firstOpening[o])].filter((place) => place !== undefined);
      return places.length === 0 ? undefined : places.reduce((a, b) => Math.min(a, b));
    },
  };
}

/**
 * The indexes into `sentences` (splitSentences of the input) of the sentences a
 * claim relates to, by guaranteeClaimPerSentence's own tests: the claim holds the
 * whole sentence, or one begins like the other (the 40-character fingerprint).
 * A claim the model rewrote in its first words (a pronoun replaced by its
 * referent, say) may relate to no sentence; the result is then empty.
 */
export function sentenceIndexesOfClaim(sentences: readonly string[], claimText: string): number[] {
  return relatedIn(sentences).places(claimText).map((i) => i);
}

/** The places of claims in one list of sentences (sentenceIndexesOfClaim), each claim text looked up once. */
interface Related {
  /** Look these claims up together, which is quicker than one by one. */
  read: (claimTexts: readonly string[]) => void;
  places: (claimText: string) => Places;
  /** As sentenceIndexesOfClaimWithFallback. */
  placesOrBest: (claimText: string) => Places;
}

/** Read once per list of sentences: every claim is compared with every sentence. */
const related = new WeakMap<readonly string[], Related>();
function relatedIn(sentences: readonly string[]): Related {
  let found = related.get(sentences);
  if (found === undefined) {
    found = relatedOnce(sentences);
    related.set(sentences, found);
  }
  return found;
}

function relatedOnce(sentences: readonly string[]): Related {
  // One difference from guaranteeClaimPerSentence: a claim whose normalised text is
  // empty (no a-z or 0-9 at all) relates to no sentence here, where an empty prefix
  // would "begin like" every sentence. Nor does such a sentence.
  const normals = distinct(sentences.map((s) => normalizeSentence(s)));
  const starts = distinct(normals.values.map((normal) => normal.slice(0, 40)));
  const startsIn = occurrencesOf(starts.values);
  const forms = sentences.map((s) => coverageForm(s));
  const wholes = distinct(forms.map((form) => form.padded));
  const wholesIn = occurrencesOf(wholes.values);
  const negations = Int32Array.from(forms, (form) => form.negations);
  const seen = new Map<string, Places>();
  const byForms = new Map<string, Places>();
  const marks = new Uint8Array(sentences.length);
  const normalsMarked = new Uint8Array(normals.values.length);
  /** Every one given so far, by how many it holds and the first: claims that relate to the same sentences share one. */
  const given = new Map<string, Places[]>();
  const placesMarked = (): Places => {
    const found = Places.marked(marks);
    const sign = `${found.length} ${found.first} ${found.sum}`;
    const alike = given.get(sign);
    const same = alike?.find((places) => places.equals(found));
    if (same !== undefined) return same;
    if (alike) alike.push(found); else given.set(sign, [found]);
    return found;
  };

  /** The places of a claim, given the numbers in `normals` of those that hold its first characters. */
  const placesOf = (claimText: string, holdingStart: readonly number[]): Places => {
    const normal = normalizeSentence(claimText);
    const form = coverageForm(claimText);
    // All that decides is in the two forms: claims that differ in anything else have the same places.
    const same = `${form.negations}${form.padded}\n${normal}`;
    let list = byForms.get(same);
    if (list === undefined) {
      marks.fill(0);
      normalsMarked.fill(0);
      const markNormal = (n: number): void => {
        if (normalsMarked[n] === 1 || normals.values[n] === '') return;
        normalsMarked[n] = 1;
        for (const i of normals.places[n]!) marks[i] = 1;
      };
      for (const start of startsIn(normal)) starts.places[start]!.forEach(markNormal);
      if (normal !== '') holdingStart.forEach(markNormal);
      for (const n of wholesIn(form.padded)) {
        const at = wholes.places[n]!;
        // One reading of coverageText, and so one count of negations, may still differ between sentences.
        for (const i of at) if (form.negations <= negations[i]! && normals.values[normals.numberOf[i]!] !== '') marks[i] = 1;
      }
      list = placesMarked();
      byForms.set(same, list);
    }
    return list;
  };
  const opening = (claimText: string): string => normalizeSentence(claimText).slice(0, 40);
  const places = (claimText: string): Places => {
    let at = seen.get(claimText);
    if (at === undefined) {
      const start = opening(claimText);
      at = placesOf(claimText, normals.values.flatMap((normal, n) => (normal.includes(start) ? [n] : [])));
      seen.set(claimText, at);
    }
    return at;
  };

  const best = new Map<string, Places>();
  let fallback: ((claimText: string) => number[]) | undefined;
  return {
    read: (claimTexts) => {
      const open = distinct(claimTexts.filter((text) => !seen.has(text))).values;
      const openings = distinct(open.map(opening));
      const openingsIn = occurrencesOf(openings.values);
      const holding: number[][] = openings.values.map(() => []);
      normals.values.forEach((normal, n) => { for (const o of openingsIn(normal)) holding[o]!.push(n); });
      open.forEach((text, i) => seen.set(text, placesOf(text, holding[openings.numberOf[i]!]!)));
    },
    places,
    placesOrBest: (claimText) => {
      const direct = places(claimText);
      if (direct.length > 0) return direct;
      let at = best.get(claimText);
      if (at === undefined) {
        fallback ??= bestSentence(sentences);
        at = Places.of(fallback(claimText), sentences.length);
        best.set(claimText, at);
      }
      return at;
    },
  };
}

export { contentWordsOnce as contentWords };

/** The share of a claim's content words a sentence must hold for the fallback match. */
export const CONTENT_OVERLAP_MIN = 0.6;
/** The fewest shared content words for the fallback match. */
export const CONTENT_SHARED_MIN = 3;

/**
 * sentenceIndexesOfClaim, with a fallback for a claim the model rewrote in its
 * first words ("I work alongside ..." -> "The author works alongside ..."), which
 * the opening-characters test cannot match. Only when sentenceIndexesOfClaim finds
 * no sentence, nor one it equals but for a name in place of "it": the claim's content words (contentWords) are compared with each
 * sentence's, overlap = shared / the claim's content words, and the claim maps to
 * the one sentence with the highest overlap only when overlap >= 0.6
 * (CONTENT_OVERLAP_MIN) AND at least 3 words are shared (CONTENT_SHARED_MIN). Two
 * sentences tied for the highest overlap map to none; so does a claim with no
 * content words, and a claim holding a capitalised name (contentTokens) that
 * the best sentence lacks ("Bo shipped ..." never maps to "I shipped ...").
 * Used by markFirstPersonSources and markSourceSentences only.
 */
export function sentenceIndexesOfClaimWithFallback(sentences: readonly string[], claimText: string): number[] {
  return relatedIn(sentences).placesOrBest(claimText).map((i) => i);
}

/** The fallback of sentenceIndexesOfClaimWithFallback, for a claim that no sentence is found for directly. */
function bestSentence(sentences: readonly string[]): (claimText: string) => number[] {
  // The sentences that stand for something named elsewhere, by pattern, and the patterns by their run of words.
  const bySource = new Map<string, { shape: NamedShape; places: number[] }>();
  sentences.forEach((s, i) => {
    const shape = withReferentsNamed(coverageForm(s));
    if (shape === undefined) return;
    const same = bySource.get(shape.source);
    if (same) same.places.push(i); else bySource.set(shape.source, { shape, places: [i] });
  });
  const rarest = rarestWords(sentences.map((s) => coverageForm(s)));
  const shapesWith = new Map<string, Array<{ shape: NamedShape; places: number[] }>>();
  for (const one of bySource.values()) {
    const sign = rarest(one.shape);
    const alike = shapesWith.get(sign);
    if (alike) alike.push(one); else shapesWith.set(sign, [one]);
  }
  const words = sentences.map((s) => contentWords(s));
  const shared = sharedWords(words);
  return (claimText) => {
    // The sentence with a name where it says "it" (the claim that stands for it, namesReferents).
    const form = coverageForm(claimText);
    const said = form.padded.trim();
    const named: number[] = [];
    for (const word of new Set(['', ...paddedWords(form)])) {
      for (const { shape, places } of shapesWith.get(word) ?? []) if (holdsFixedWords(form, shape) && shape.pattern().test(said)) named.push(...places.slice(0, 2));
      if (named.length > 1) break;
    }
    if (named.length === 1) return named;
    const claimWords = contentWords(claimText);
    if (claimWords.size === 0) return [];
    const { count, at: best, alone } = highest(shared(claimWords));
    if (!alone || count / claimWords.size < CONTENT_OVERLAP_MIN || count < CONTENT_SHARED_MIN) return [];
    // A name in the claim the sentence does not hold means the claim is about someone else.
    if (contentTokens(claimText).some((t) => t.name && !words[best]!.has(t.word))) return [];
    return [best];
  };
}

/** The share of a sentence's content words a claim must hold to be a rewording of all of it, not a part of it (inWritersWords). */
export const REWORDED_MIN = 0.8;

/** The input's paragraphs (split on blank lines), with where each starts and ends in the text. */
function paragraphSpans(text: string): Array<{ start: number; end: number; text: string }> {
  const spans: Array<{ start: number; end: number; text: string }> = [];
  const separator = /\n\s*\n/g;
  let start = 0;
  let m: RegExpExecArray | null;
  const push = (from: number, to: number): void => {
    const body = text.slice(from, to);
    if (body.trim() !== '') spans.push({ start: from, end: to, text: body });
  };
  while ((m = separator.exec(text)) !== null) {
    push(start, m.index);
    start = m.index + m[0].length;
  }
  push(start, text.length);
  // A list belongs to the paragraph that opens it, also with a blank line between them.
  const joined: typeof spans = [];
  spans.forEach((span, i) => {
    const last = joined.at(-1);
    // The last line of what is joined so far is that of the span before.
    if (last === undefined || !LIST_START.test(span.text) || /^\s*#/.test(spans[i - 1]!.text.trim().split('\n').at(-1)!)) joined.push({ ...span });
    else last.end = span.end;
  });
  return joined.map(({ start: from, end }) => ({ start: from, end, text: text.slice(from, end) }));
}

const LIST_START = /^\s*(?:[-*+\u2022]|\d{1,3}[.)])\s/;

/** A text's paragraphs and sentences, and which paragraph each sentence is in (-1 when it runs across two). */
const layoutOf = oncePerText((text: string) => {
  const paragraphs = paragraphSpans(text);
  const sentences = splitSentences(text);
  const starts = sentenceStarts(text, sentences);
  // Both stand in the order of the text: the first paragraph that ends after a sentence starts is the only one that can hold it.
  let p = 0;
  const paragraphOfSentence = sentences.map((sentence, i) => {
    const at = starts[i]!;
    if (at < 0) return -1;
    while (p < paragraphs.length && paragraphs[p]!.end <= at) p++;
    return p < paragraphs.length && at >= paragraphs[p]!.start && at + sentence.length <= paragraphs[p]!.end ? p : -1;
  });
  let byWords: ((claimText: string) => string | undefined) | undefined;
  const paragraphOf = new Map<string, string | undefined>();
  return {
    paragraphs,
    sentences,
    /** claimParagraph, each claim text looked up once. */
    paragraphOfClaim: (claimText: string): string | undefined => {
      if (paragraphs.length === 0) return undefined;
      if (!paragraphOf.has(claimText)) {
        const at = relatedIn(sentences).places(claimText);
        if (at.length === 0) byWords ??= paragraphByWords(paragraphs.map((paragraph) => paragraph.text));
        const first = at.length === 0 ? -1 : paragraphOfSentence[at.first]!;
        paragraphOf.set(claimText, at.length === 0 ? byWords!(claimText) : first === -1 || at.some((i) => paragraphOfSentence[i] !== first) ? undefined : paragraphs[first]!.text);
      }
      return paragraphOf.get(claimText);
    },
  };
});

/**
 * The paragraph a claim was taken from, or undefined when it cannot be told:
 * the one paragraph that holds every sentence the claim relates to
 * (sentenceIndexesOfClaim). A claim related to no sentence (one the model
 * rewrote) belongs to the paragraph that holds its words (paragraphByWords). One
 * related to sentences in two paragraphs, or only to a sentence that runs across a
 * blank line, has no paragraph, even when the input is a single paragraph.
 */
export function claimParagraph(text: string, claimText: string): string | undefined {
  return layoutOf(text).paragraphOfClaim(claimText);
}

/**
 * The paragraph of a claim the model reworded so far that no sentence can be told:
 * the one that holds the most of its content words, at least CONTENT_OVERLAP_MIN of
 * them and CONTENT_SHARED_MIN, every name included. Two that hold as many: none.
 */
function paragraphByWords(paragraphs: readonly string[]): (claimText: string) => string | undefined {
  const shared = sharedWords(paragraphs.map((p) => contentWords(p)));
  return (claimText) => {
    const names = new Set(contentTokens(claimText).filter((t) => t.name).map((t) => t.word));
    const held = names.size === 0 ? undefined : shared(names).slice();
    const words = contentWords(claimText);
    const { count, at, alone } = highest(shared(words), held && ((i) => held[i] === names.size));
    return alone && count >= CONTENT_SHARED_MIN && count / words.size >= CONTENT_OVERLAP_MIN ? paragraphs[at] : undefined;
  };
}

/** The opening of a sentence that says whose statement follows: "As Lind (2011) argues, ", "According to the agency, ", "In a 2023 study by Lind, ". */
const ATTRIBUTION = /^(?:As\s[^,]{2,100}\s(?:argues?|argued|notes?|noted|says?|said|puts?\sit|writes?|wrote|shows?|showed|finds?|found|reports?|reported|explains?|explained|observes?|observed|points?\sout|pointed\sout|suggests?|suggested)|According\sto\s[^,]{2,100}|In\s[^,]{0,80}(?:survey|report|study|paper|poll|analysis)[^,]{0,60}),\s/iu;

/**
 * `claims` with each fact claim that only rewords one sentence replaced by that
 * sentence, as written: "Ninety-one percent of respondents said ..." from
 * "Ninety-one percent said ...". The statement checked is then the writer's own, its
 * context can be found, and the coverage guarantee has nothing to check again. A
 * claim keeps its id, type and importance. It rewords a sentence when the two are
 * matched (sentenceIndexesOfClaimWithFallback, which never matches a claim with a
 * name the sentence lacks) and the claim holds at least REWORDED_MIN of the
 * sentence's content words too, so a claim about one part of a sentence stays.
 * Left as they are: a citation, a claim that holds a sentence in full, one of
 * several fact claims from a sentence, and a sentence that states no fact.
 */
function inWritersWords(text: string, claims: Claim[]): Claim[] {
  const { sentences } = layoutOf(text);
  const works = citedWorks(claims);
  const forms = sentences.map((s) => coverageForm(withoutCitedWorks(s, works)));
  const starts = sentenceStarts(text, sentences);
  const places = relatedIn(sentences);
  places.read(claims.flatMap((c) => (c.type !== 'fact' || isCitationClaim(c) ? [] : [c.text])));
  const own = claims.map((c) => {
    if (c.type !== 'fact' || isCitationClaim(c)) return -1;
    const form = coverageForm(c.text);
    const at = places.placesOrBest(c.text);
    if (at.length !== 1) return -1;
    return holdsWholeSentence(form, forms[at.first]!) ? -2 - at.first : at.first;
  });
  const references = citationSpans(text, claims);
  const claimsFrom = sentences.map(() => 0);
  // -2 - n: a claim that already holds sentence n in full; it counts as one from that sentence.
  for (const o of own) if (o !== -1) claimsFrom[o >= 0 ? o : -2 - o]!++;
  return claims.map((claim, i) => {
    const at = own[i]!;
    if (at < 0 || claimsFrom[at] !== 1) return claim;
    const sentence = sentences[at]!;
    if (!carriesCheckableFact(sentence) || isInsideReferences(sentence, references)) return claim;
    // The sentence with a name where it says "it" is clearer than the sentence: it stays.
    if (namesReferents(withReferentsNamed(forms[at]!), forms[at]!.negations, text.slice(Math.max(0, starts[at]! - REFERENT_CHARS), Math.max(0, starts[at]!)))(coverageForm(claim.text))) return claim;
    // "As Lind argues, X" with the claim "X": who said it is part of what is said.
    if (coverageForm(sentence.replace(ATTRIBUTION, '')).padded === coverageForm(claim.text).padded) return { ...claim, text: sentence };
    const words = contentWords(sentence);
    const held = contentWords(claim.text);
    const shared = [...words].filter((w) => held.has(w)).length;
    return shared >= CONTENT_SHARED_MIN && shared / words.size >= REWORDED_MIN ? { ...claim, text: sentence } : claim;
  });
}

/**
 * The code check on extracted context fields: each claim keeps only the fields
 * that are exact substrings of `text`, the text its context call was given, after
 * whitespace, quote-mark and markdown normalisation (checkContextFields). A subject
 * or scope that names nothing, or only repeats the claim, is dropped too
 * (namesNothing), and so is a time whose year is not one the claim itself gives:
 * "Output rose 41% in 2024" stands under "Results 2023" and is still about 2024.
 * Claim text, ids and order are unchanged.
 */
export function checkExtractedContext(text: string, claims: Claim[]): Claim[] {
  return claims.map(contextCheckedIn(text));
}

/** checkExtractedContext for one claim at a time, the text read once. */
function contextCheckedIn(text: string): (claim: Claim) => Claim {
  const fieldsIn = contextFieldsIn(text);
  return (claim) => {
    if (claim.context === undefined) return claim;
    const { context, ...rest } = claim;
    const entries = Object.entries(fieldsIn(context) ?? {}).filter(([field, value]) => (field === 'time' ? !otherYear(value, claim.text) : (field !== 'subject' && field !== 'scope') || !namesNothing(value, claim.text)));
    const kept = entries.length > 0 ? (Object.fromEntries(entries) as Claim['context']) : undefined;
    return kept ? { ...rest, context: kept } : rest;
  };
}

const YEAR = /(?<!\d)(?:1[5-9]|20)\d\d(?!\d)/g;

/** True when both give a year and none of the claim's own is in `time`. */
function otherYear(time: string, claimText: string): boolean {
  const own: string[] = withoutUrls(claimText).match(YEAR) ?? [];
  const given: string[] = time.match(YEAR) ?? [];
  return own.length > 0 && given.length > 0 && !given.some((y) => own.includes(y));
}

/** How many context calls (addClaimContext) may run at once. */
export const CONTEXT_CALL_CONCURRENCY = 4;
/** The most claims one context call is asked about. */
export const CONTEXT_CALL_CLAIMS = 40;
/** A text up to this long goes into its context call whole; a longer one as the part around the claims (contextWindow). */
export const CONTEXT_TEXT_CHARS = 40_000;
/** The opening of a long text that every context call gets: its title, and who it is about. */
const CONTEXT_OPENING_CHARS = 2_000;
/** What a call gets of a long text before its first claim (its headings stand there) and after its last. */
const CONTEXT_BEFORE_CHARS = 15_000;
const CONTEXT_AFTER_CHARS = 3_000;
/** How far apart the claims of one call may stand in a long text. */
const CONTEXT_SPAN_CHARS = CONTEXT_TEXT_CHARS - CONTEXT_OPENING_CHARS - CONTEXT_BEFORE_CHARS - CONTEXT_AFTER_CHARS;

/** One context call: the text it is given, and the claims (by index) it asks about. */
interface ContextCall { text: string; indexes: number[] }

/** The part of a long `text` for claims that stand between `first` and `last`: its opening, then what is around them. */
function contextWindow(text: string, first: number, last: number): string {
  const from = Math.max(0, first - CONTEXT_BEFORE_CHARS);
  const around = text.slice(from <= CONTEXT_OPENING_CHARS ? 0 : from, last + CONTEXT_AFTER_CHARS);
  return from <= CONTEXT_OPENING_CHARS ? around : `${text.slice(0, CONTEXT_OPENING_CHARS)}\n\n${CUT_MARK}\n\n${around}`;
}

/** The context calls for the claims at `indexes`: in the order of the text, CONTEXT_CALL_CLAIMS at most in one, and in a long text only claims that stand near each other. With `only`, the calls for those of them: their places still come from the whole list, since a reworded claim that matches no sentence is placed by the claim before it. */
function contextCalls(text: string, claims: Claim[], indexes: number[], only?: ReadonlySet<number>): ContextCall[] {
  const { sentences } = layoutOf(text);
  const starts = sentenceStarts(text, sentences);
  let last = 0;
  // A claim matched to no sentence stands with the claim before it.
  const placed = indexes.map((i) => {
    const at = relatedIn(sentences).placesOrBest(claims[i]!.text).first;
    if (at >= 0 && starts[at]! >= 0) last = starts[at]!;
    return { i, at: last, end: last + (at < 0 ? 0 : sentences[at]!.length) };
  });
  const whole = text.length <= CONTEXT_TEXT_CHARS;
  const grouped = (list: typeof placed): Array<typeof placed> => {
    const groups: Array<typeof placed> = [];
    for (const p of list) {
      const group = groups.at(-1);
      if (group === undefined || group.length >= CONTEXT_CALL_CLAIMS || (!whole && p.at - group[0]!.at > CONTEXT_SPAN_CHARS)) groups.push([p]);
      else group.push(p);
    }
    return groups;
  };
  const inOrder = [...placed].sort((a, b) => a.at - b.at);
  const all = grouped(inOrder);
  // What a call of the whole list would have shown around each claim: a heading far above it stays in sight.
  const seen = new Map(whole || only === undefined ? [] : all.flatMap((g) => {
    const reach = { from: g[0]!.at, to: Math.max(...g.map((p) => p.end)) };
    return g.map((p) => [p.i, reach] as const);
  }));
  return (only === undefined ? all : grouped(inOrder.filter((p) => only.has(p.i)))).map((g) => ({
    text: whole ? text : contextWindow(text, Math.min(...g.map((p) => seen.get(p.i)?.from ?? p.at)), Math.max(...g.map((p) => seen.get(p.i)?.to ?? p.end))),
    indexes: g.map((p) => p.i),
  }));
}

/** "It" and "that" point a sentence or two back, and what they mean there is carried on (addSentenceBefore). */
const CONTEXT_SENTENCES_BEFORE = 3;

/** Of the claims at `indexes`, the checked ones and those of the sentences right before a checked one. */
function aroundChecked(sentences: string[], claims: Claim[], indexes: number[], checked: ReadonlySet<number>): Set<number> {
  const places = new Map(indexes.map((i) => [i, sentenceIndexesOfClaimWithFallback(sentences, claims[i]!.text)]));
  const wanted = new Set<number>();
  for (const i of checked) for (const at of places.get(i) ?? []) for (let n = at - CONTEXT_SENTENCES_BEFORE; n <= at; n += 1) wanted.add(n);
  return new Set(indexes.filter((i) => checked.has(i) || places.get(i)!.some((at) => wanted.has(at))));
}

/** The claim without the fields only the scan's own code may set (context, ownLink). */
function withoutEngineFields(claim: Claim): Claim {
  if (!('context' in claim) && !('ownLink' in claim) && !('firstPersonSource' in claim) && !('sourceSentences' in claim)) return claim;
  const { context: _context, ownLink: _ownLink, firstPersonSource: _firstPersonSource, sourceSentences: _sourceSentences, ...rest } = claim;
  return rest;
}

/** A reply with a context for fewer than this share of its claims is thin: 1 of 16 once in 54 measured scans, all others 40% and more (2026-12-24). */
const THIN_REPLY = { claims: 6, share: 1 / 3 };

/**
 * Claim context from the second, separate context call. The claim extraction
 * request is not changed; this runs after it, on its claims:
 * 1. Any `context` or `ownLink` a model put on a claim is removed: only this
 *    step and markOwnLinks set them.
 * 2. Every claim that is not a citation goes to the context call, also one with no
 *    word that points elsewhere: a sentence under a heading or late in a paragraph
 *    can read as complete and still be about one building, one company or one year. A
 *    citation goes only when it leans on its text (needsContext), and a sentence the
 *    text holds twice never does.
 * 3. One call to the extraction provider's `extractContext` takes the whole text and
 *    all claims; a long text or many claims take several (contextCalls). A provider
 *    without it makes no call. A scan that checks only some claims (`checked`, their places
 *    in `claims`) and would need several calls asks only about those and the claims of the
 *    CONTEXT_SENTENCES_BEFORE sentences before each (aroundChecked): 353 claims took nine calls
 *    for the eight that were checked. Where one call is enough, it is the same call as ever.
 * 4. Each reply entry is matched to its claim by id, shape-checked
 *    (contextShapeOf), then checked against the text the call was given
 *    (checkExtractedContext): a field that is not an exact substring of it is dropped.
 * A call that failed, was cut off, could not be read or left most claims without an answer
 * (THIN_REPLY) is asked again as two halves, once; claims still without an answer get no context and the scan goes on. Claim
 * text, ids and order are unchanged.
 */
export async function addClaimContext(
  text: string,
  claims: Claim[],
  provider: Pick<LLMProvider, 'extractContext'>,
  checked?: ReadonlySet<number>,
  concurrency: number = CONTEXT_CALL_CONCURRENCY,
): Promise<Claim[]> {
  const clean = claims.map(withoutEngineFields);
  if (typeof provider.extractContext !== 'function') return clean;
  const { sentences } = layoutOf(text);
  // The same sentence at two places ("It fell 10%." under two companies): nobody can tell which one a claim means.
  const wording = distinct(sentences.map((s) => s.replace(/[*_`#]/g, '').trim())).numberOf;
  const places = relatedIn(sentences);
  places.read(clean.map((claim) => claim.text));
  const seenFor = new Int32Array(wording.length);
  let search = 0;
  const saidTwice = oncePer((own: Places): boolean => {
    search++;
    return own.some((n) => {
      const before = seenFor[wording[n]!] === search;
      seenFor[wording[n]!] = search;
      return before;
    });
  });
  const indexes = clean.map((_, i) => i).filter((i) => (!isCitationClaim(clean[i]!) || needsContext(clean[i]!.text)) && !saidTwice(places.places(clean[i]!.text)));
  if (indexes.length === 0) return clean;

  const withContext = [...clean];
  const ask = async (call: ContextCall): Promise<boolean> => {
    let reply: unknown;
    try {
      reply = await provider.extractContext!(call.text, call.indexes.map((i) => ({ id: clean[i]!.id, text: clean[i]!.text })));
    } catch {
      return false;
    }
    if (!Array.isArray(reply)) return false;
    const checked = contextCheckedIn(call.text);
    for (const i of call.indexes) {
      // An id the reply gives twice, or two claims sharing an id, is ambiguous: no context.
      if (call.indexes.filter((j) => clean[j]!.id === clean[i]!.id).length !== 1) continue;
      const entries = reply.filter((e) => e && typeof e === 'object' && (e as { id?: unknown }).id === clean[i]!.id);
      const shaped = entries.length === 1 ? contextShapeOf(entries[0]) : undefined;
      if (shaped) withContext[i] = checked({ ...clean[i]!, context: shaped });
    }
    const answered = call.indexes.filter((i) => withContext[i]!.context !== undefined).length;
    return call.indexes.length < THIN_REPLY.claims || answered >= call.indexes.length * THIN_REPLY.share;
  };
  const all = contextCalls(text, clean, indexes);
  const pending = checked === undefined || all.length <= 1 ? all : contextCalls(text, clean, indexes, aroundChecked(sentences, clean, indexes, checked));
  // At most `concurrency` context calls in flight at once.
  const worker = async (): Promise<void> => {
    for (let next = pending.shift(); next !== undefined; next = pending.shift()) {
      if (await ask(next)) continue;
      const half = Math.ceil(next.indexes.length / 2);
      for (const part of [next.indexes.slice(0, half), next.indexes.slice(half)]) if (part.length > 0) await ask({ text: next.text, indexes: part });
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, pending.length) }, worker));
  return addSentenceBefore(text, withContext);
}

/** A sentence whose own subject was named elsewhere ("That arch was dedicated in 1886."), so the next one's "it" may mean the same. */
const POINTS = /^[\s"'\u201c\u2018*_-]*(?:that|this|these|those|it|they|he|she)(?![\p{L}])/iu;
/** A sentence about the figure just given ("That was a 10% rise"), not about who gave it ("It employs 140,000 people"). */
const POINTS_TO_FIGURE = /^[\s"'\u201c\u2018*_-]*(?:that|this|these|those|the\s+(?:figure|number|share|rate|average|total|increase|rise|fall|drop|cost|result)s?)(?![\p{L}])/iu;
/** The longest scope the sentences before a claim may make together. */
const MAX_SCOPE_BEFORE = 400;

/**
 * A claim that points to the sentence before it (leansOnSentenceBefore) and for which
 * the context call gave neither a subject nor a scope gets that sentence, as written,
 * as its scope: what "it" or "that" means is there. What the sentence before was found
 * to be about goes first. A figure or comparison for which the call gave a subject but no
 * scope ("That was a 10% rise over the year before.") gets only the survey or report the
 * sentence before names or belongs to: another year's edition gives another figure. When a claim of that sentence has a
 * scope of its own ("In it, 76% said ..."), it goes first. Only within one
 * paragraph, and never for a first-person sentence (its subject is its speaker).
 */
function addSentenceBefore(text: string, claims: Claim[]): Claim[] {
  const open = claims.map((c) => c.context?.scope === undefined && !isCitationClaim(c) && !hasFirstPersonWord(c.text) && leansOnSentenceBefore(c.text)
    && (c.context?.subject === undefined || (isLeaningFinding(c.text) && POINTS_TO_FIGURE.test(c.text))));
  if (!open.includes(true)) return claims;
  const { sentences } = layoutOf(text);
  // The sentences too: the paragraph of the one before a claim is asked for below.
  relatedIn(sentences).read([...claims.map((c) => c.text), ...sentences]);
  const places = claims.map((c) => relatedIn(sentences).places(c.text));
  /** The scope found so far for each sentence, in the order of the text, so it carries from one sentence to the next. */
  const scopes = new Array<string | undefined>(sentences.length).fill(undefined);
  const subjects = new Array<string | undefined>(sentences.length).fill(undefined);
  const scoped = new Set<Places>();
  const named = new Set<Places>();
  const out = [...claims];
  const order = claims.map((_, i) => i).sort((a, b) => places[a]!.first - places[b]!.first);
  for (const i of order) {
    const at = places[i]!;
    const claim = claims[i]!;
    if (open[i] && at.length === 1 && at.first > 0) {
      const before = sentences[at.first - 1]!;
      const paragraph = claimParagraph(text, claim.text);
      if (paragraph !== undefined && paragraph === claimParagraph(text, before)) {
        const plain = withoutUrls(before).replace(/\s+/g, ' ').trim();
        if (claim.context?.subject !== undefined) {
          const survey = lastStudyNamed(plain) ?? scopes[at.first - 1];
          if (survey !== undefined) out[i] = { ...claim, context: { ...claim.context, scope: survey } };
        } else {
          const both = [scopes[at.first - 1], subjects[at.first - 1], plain].filter((s) => s !== undefined).join('; ');
          out[i] = { ...claim, context: { ...claim.context, scope: both.length <= MAX_SCOPE_BEFORE ? both : plain } };
        }
      }
    }
    const { scope, subject } = out[i]!.context ?? {};
    // Claims that relate to the same sentences share one list of places: the first that gives a scope gives it for all of them.
    if (scope !== undefined && !scoped.has(at)) {
      scoped.add(at);
      at.some((n) => { scopes[n] ??= scope; return false; });
    }
    if (subject !== undefined && !named.has(at) && POINTS.test(claim.text)) {
      named.add(at);
      at.some((n) => { subjects[n] ??= subject; return false; });
    }
  }
  return out;
}

/**
 * Mark each claim whose source sentence holds its own markdown link or bare URL
 * (`ownLink: true`). A claim's sentences are found by sentenceIndexesOfClaim on
 * the input's sentences with each link read as its link text, so a claim that
 * leaves the URL out still maps to its sentence. A claim that maps to no
 * sentence is not marked. No other claim changes.
 */
export function markOwnLinks(text: string, claims: Claim[]): Claim[] {
  const { sentences } = layoutOf(text);
  const linked = sentences.map(holdsOwnLink);
  if (!linked.some(Boolean)) return claims;
  const places = relatedIn(sentences.map(withoutLinks));
  places.read(claims.map((claim) => claim.text));
  const own = oncePer((at: Places) => at.some((i) => linked[i]!));
  return claims.map((claim) => (own(places.places(claim.text)) ? { ...claim, ownLink: true } : claim));
}

/**
 * Mark each claim whose source sentence speaks in the first person
 * (lib/claim-context.ts hasFirstPersonWord, URLs ignored), matched to its
 * sentence by sentenceIndexesOfClaimWithFallback (the opening-characters test,
 * then the content-word fallback). The first-person gate
 * (lib/verdict-guard.ts firstPersonVerdict) reads this mark as well as the claim
 * text, so a model that rewrites "our fleet" as "the fleet", or "I work" as "The
 * author works", does not take the claim out of the gate. A claim matched to no
 * sentence gets no mark. Requests
 * are unchanged; only the verdict after the judge is affected.
 */
export function markFirstPersonSources(text: string, claims: Claim[]): Claim[] {
  const { sentences } = layoutOf(text);
  const firstPerson = sentences.map((s) => hasFirstPersonWord(s));
  if (!firstPerson.some(Boolean)) return claims;
  const places = relatedIn(sentences);
  places.read(claims.map((claim) => claim.text));
  const spoken = oncePer((at: Places) => at.some((i) => firstPerson[i]!));
  return claims.map((claim) => (spoken(places.placesOrBest(claim.text)) ? { ...claim, firstPersonSource: true } : claim));
}

/**
 * The claims of a scan from the extraction reply: the check that nothing in them
 * is missing from the text (lib/claim-grounding.ts groundClaims), sentence coverage
 * (guaranteeFactCoverage, which refuses an extraction with no fact claim before
 * any context call is made), then claim context (addClaimContext), then the
 * own-link mark (markOwnLinks), then the first-person source mark
 * (markFirstPersonSources).
 */
async function claimsOfText(input: string, provider: ExtractionProvider, concurrency?: number, cap?: number): Promise<Claim[]> {
  try {
    // AI-tool leftovers (citation codes, invisible characters) are not the writer's words: no model and no sentence sees them.
    const text = stripAiMarkup(input);
    const listed = listedForms(sourceListOf(blocksOf(text)).map((block) => plainLine(block.text)));
    const extracted = (await provider.extractClaims(text)).filter((c) => isCitationClaim(c) || !(isBareLink(c.text) || isInventedLabel(text, c.text) || isListedSource(listed, c.text)));
    const fromAddress = readFromAddresses(text, extracted.flatMap((c) => (isCitationClaim(c) ? [] : [c.text])));
    const stated = extracted.filter((c) => isCitationClaim(c) || !fromAddress.has(c.text));
    const facts = (list: Claim[]): number => list.filter((c) => c.type === 'fact').length;
    const grounded = groundClaims(text, stated, sentencesOf(text).map((s) => s.text)).filter((c) => !isNamedSourceOnly(text, c));
    const own = inWritersWords(text, mergeRepeatedCitations(grounded));
    // A reply whose facts were read out of addresses is no failed extraction.
    const dropped = facts(extracted) - facts(stated);
    const covered = facts(own) === 0 && dropped > 0 ? sentencesInstead(text, own, dropped) : guaranteeFactCoverage(text, own);
    // With a cap, the claims the scan will check: the pick looks at citation, re-check and importance only, none of which the steps below change.
    const checked = cap === undefined ? undefined : new Set(rankEligibleClaims(covered).slice(0, cap).map((c) => covered.indexOf(c)));
    return markSourceSentences(text, markFirstPersonSources(text, markOwnLinks(text, await addClaimContext(text, covered, provider, checked, concurrency))));
  } finally {
    forgetTexts();
  }
}

type ExtractionProvider = Pick<LLMProvider, 'extractClaims' | 'extractContext'>;

/** Makes the claims of a text, asking `provider` what a model must answer. `cap`: how many of them the scan checks; without it, all. */
export type ClaimReader = (text: string, provider: ExtractionProvider, cap?: number) => Promise<Claim[]>;

/** Finds what the local rules find in a text. */
export type RuleReader = (text: string, ruleNames?: string[]) => Promise<Finding[]>;

const claimsHere: ClaimReader = (text, provider, cap) => claimsOfText(text, provider, undefined, cap);
const rulesHere: RuleReader = async (text, ruleNames) => findRules(text, ruleNames);
let readClaims = claimsHere;
let readRules = rulesHere;

/**
 * Have the texts of every scan in this process read by `reader`; undefined goes back to
 * reading them here. A server that must go on answering while a text is read sets one that
 * works in another thread, with claimsOrQuestions and findRules.
 */
export function setTextReader(reader?: { claims: ClaimReader; rules: RuleReader }): void {
  readClaims = reader?.claims ?? claimsHere;
  readRules = reader?.rules ?? rulesHere;
}

/** What a context call asks, as LLMProvider.extractContext takes it. `key` tells the calls of one text apart. */
export interface ContextQuestion { key: string; text: string; claims: Array<{ id: string; text: string }> }

/** What the model has answered so far about one text. */
export interface Answers {
  claims?: Claim[];
  /** By ContextQuestion.key; null for a call that failed. */
  contexts: Record<string, unknown>;
}

/**
 * One step in making the claims of `text` where no model can be asked: the claims, when
 * `answers` holds all that is needed, else what to ask next. It starts from the beginning
 * each time, so nothing is kept between two steps: there are at most five, the last with
 * the claims. `asksContext` says whether the provider has extractContext, `cap` how many
 * claims the scan checks (ClaimReader).
 */
export async function claimsOrQuestions(
  text: string,
  answers: Answers,
  asksContext: boolean,
  cap?: number,
): Promise<{ claims: Claim[] } | { extract: string } | { contexts: ContextQuestion[] }> {
  let extract: string | undefined;
  const contexts: ContextQuestion[] = [];
  const asked = new Map<string, number>();
  const never = new Promise<never>(() => {});
  const made = claimsOfText(text, {
    extractClaims: async (clean) => {
      if (answers.claims !== undefined) return answers.claims;
      extract = clean;
      return never;
    },
    ...(asksContext ? {
      extractContext: async (part: string, claims: ReadonlyArray<{ id: string; text: string }>) => {
        // The same call may be made a second time, after it failed.
        const same = `${part.length} ${claims.map((c) => c.id).join(' ')}`;
        const nth = (asked.get(same) ?? 0) + 1;
        asked.set(same, nth);
        const key = `${nth} ${same}`;
        if (!Object.hasOwn(answers.contexts, key)) {
          contexts.push({ key, text: part, claims: [...claims] });
          return never;
        }
        const answer = answers.contexts[key];
        if (answer === null) throw new Error('context call failed');
        return answer;
      },
    } : {}),
  }, Infinity, cap).then((claims) => ({ claims }));
  // Nothing in claimsOfText waits for anything but the two calls above: once it has come to rest, all it asks is known.
  const rest = new Promise<undefined>((resolve) => { setImmediate(() => resolve(undefined)); });
  const done = await Promise.race([made, rest]);
  if (done !== undefined) return done;
  forgetTexts();
  return extract !== undefined ? { extract } : { contexts };
}

/**
 * Record, for each claim, the input sentence(s) it was extracted from (matched by
 * sentenceIndexesOfClaimWithFallback) with the sentences next to each, for the self-copy guard
 * (lib/self-copy.ts). Set by code only. A claim matched to no sentence gets none,
 * so no source can be called a copy for it.
 */
/** A claim as returned to callers: sourceSentences is internal to verification (the self-copy guard) and is not returned. */
export function publicClaims(claims: Claim[]): Claim[] {
  return claims.map((c) => {
    if (!('sourceSentences' in c)) return c;
    // Key by key, so that the sentences are not gathered to be left out.
    return Object.fromEntries(Object.keys(c).filter((key) => key !== 'sourceSentences').map((key) => [key, c[key as keyof Claim]])) as unknown as Claim;
  });
}

export function markSourceSentences(text: string, claims: Claim[]): Claim[] {
  const { sentences } = layoutOf(text);
  const places = relatedIn(sentences);
  places.read(claims.map((claim) => claim.text));
  const probes = probesOf(sentences);
  return claims.map((claim) => {
    const at = places.placesOrBest(claim.text);
    return at.length === 0 ? claim : withSourceSentences(claim, at, probes);
  });
}

/** The per-claim callback, given each claim as callers may see it (publicClaims): a stream sends that object as it is. */
function publicCallback(callback: ScanClaimCallback | undefined): ScanClaimCallback | undefined {
  return callback && ((claim, ...rest) => callback(publicClaims([claim])[0]!, ...rest));
}

/**
 * guaranteeClaimPerSentence for a scan: an extraction with no fact claim, on a
 * text that has a sentence to check, is a failed extraction (ExtractionError
 * `no_fact_claims`), not a scan of free re-checks. Every sentence would be an
 * unbilled re-check, so a reply of no claims (or of opinions only) would buy a
 * free check of the whole text. A text with no sentence to check ("Thanks!")
 * and no claim is still an empty scan.
 */
export function guaranteeFactCoverage(text: string, extracted: Claim[]): Claim[] {
  const claims = guaranteeClaimPerSentence(text, extracted);
  if (!extracted.some((c) => c.type === 'fact') && claims.some((c) => c.coverageRecheck === true)) {
    throw new ExtractionError('no_fact_claims');
  }
  return claims;
}

// ─────────────────────────────────────────────────────────────────────────────

/**
 * Pick the claims to verify: citation claims first, then facts of importance
 * >= 2, most important first, at most `cap` of them (rankEligibleClaims). An invalid cap falls back to DEFAULT_VERIFY_CAP.
 */
export function filterClaimsForVerification(claims: Claim[], cap: number = DEFAULT_VERIFY_CAP): Claim[] {
  return rankEligibleClaims(claims).slice(0, resolveVerifyCap(cap));
}

/** Rule findings for the scanned text (local pattern rules, no provider call). */
export function findRules(text: string, ruleNames?: string[]): Finding[] {
  return ruleNames ? runRules(text, ruleNames) : runAllRules(text);
}

/** `{ evidenceCoverage }` when the independent search ran, else nothing (the field stays absent). */
function withEvidenceCoverage(verifications: Record<string, VerificationResult>): { evidenceCoverage?: EvidenceCoverage } {
  const evidenceCoverage = buildEvidenceCoverage(verifications);
  return evidenceCoverage ? { evidenceCoverage } : {};
}

/** Count of verifications that ran into a provider/API error instead of a verdict. */
function countVerificationErrors(verifications: Record<string, VerificationResult>): number {
  return Object.values(verifications).filter((v) => v.apiError).length;
}

export async function scan(
  text: string,
  providerName?: string,
  minConfidence?: number,
  ruleNames?: string[],
  onProgress?: ScanProgressCallback,
  onClaimVerified?: ScanClaimCallback,
  pipelineConfig?: PipelineConfig,
  options?: ScanOptions,
): Promise<ScanResult> {
  const { extractionProvider, verifier } = resolveScanProviders(providerName, pipelineConfig, { grounding: options?.grounding });

  onProgress?.('Extracting claims...');
  const verifyCap = resolveVerifyCap(options?.verifyCap);
  let claims = await readClaims(text, extractionProvider, options?.mode === 'full' ? undefined : verifyCap);

  if (options?.mode === 'full') {
    return runFullVerification(claims, verifier, {
      provider: extractionProvider.name, text, minConfidence, ruleNames, onProgress, onClaim: onClaimVerified,
      evidence: options?.evidence,
      independentEvidence: options?.independentEvidence,
      doi: options?.doi,
    });
  }

  const rankedEligible = rankEligibleClaims(claims);
  const toVerify = rankedEligible.slice(0, verifyCap);
  const verification = buildVerificationSummary(rankedEligible, toVerify, verifyCap);
  rankedEligible.length = 0;
  // As they are returned: only the claims that are checked keep their source sentences while the checks run.
  claims = publicClaims(claims);
  // Before the checks: a text that cannot be read costs nothing.
  const ruleFindings = await readRules(text, ruleNames);
  const { verifications } = await runVerification(toVerify, verifier, { onProgress, onClaimVerified: publicCallback(onClaimVerified), evidence: options?.evidence, independentEvidence: options?.independentEvidence, doi: options?.doi });

  onProgress?.('Generating report...');
  const overallRisk = calculateRisk(verifications);
  const complianceReport = generateComplianceReport(toVerify, verifications, overallRisk, minConfidence);
  const verificationErrors = countVerificationErrors(verifications);

  return {
    input: text.substring(0, 200),
    ...inputFingerprint(text),
    provider: extractionProvider.name,
    claims,
    verifications,
    overallRisk,
    complianceReport,
    ruleFindings,
    verificationErrors,
    degraded: verificationErrors > 0,
    verification,
    ...withEvidenceCoverage(verifications),
  };
}

// --- Full scan ---

/**
 * Extract the claims a full scan would check and price it, without verifying.
 * Makes one extraction call, plus one context call per paragraph that has a
 * claim that leans on its paragraph (addClaimContext), and no verify or grounding call.
 *
 * @example
 *   const est = await extractForFullScan(text, 'gemini');
 *   // est.units === Math.ceil(factClaimsThatAreNotCoverageRechecks / 8)
 *
 * A coverage re-check (Claim.coverageRecheck) is verified with the other fact
 * claims but is never billed, so it does not count toward the units quoted.
 */
export async function extractForFullScan(
  text: string,
  providerName?: string,
  pipelineConfig?: PipelineConfig,
): Promise<FullScanEstimate> {
  const extractionProvider = resolveExtractionProvider(providerName, pipelineConfig);
  const claims = await readClaims(text, extractionProvider);
  const { facts, notCheckable } = partitionForFullScan(claims);
  return {
    claims,
    factClaims: facts.length,
    notCheckable: notCheckable.length,
    // Every fact claim, coverage re-checks included: a re-check is never billed, but it
    // counts at admission as if billable (the quote, the claim-cap hold, the monthly
    // scan check), so a text cannot buy unbounded free checks; its unit is refunded.
    units: unitsForFullScan(facts.length),
  };
}

/**
 * Verify every fact claim in `claims` (typically from extractForFullScan), with
 * no second extraction, so the run checks exactly the claims the estimate priced.
 * Opinions and interpretations are reported as not checkable, never verified.
 */
export async function verifyFullScan(
  claims: Claim[],
  opts: VerifyFullScanOptions = {},
): Promise<FullScanResult> {
  const verifier = resolveVerifier(opts.providerName, opts.pipelineConfig, { grounding: opts.grounding });
  return runFullVerification(claims, verifier, { ...opts, provider: verifier.provider.name });
}

interface FullVerificationContext {
  provider: string;
  text?: string;
  minConfidence?: number;
  ruleNames?: string[];
  onProgress?: ScanProgressCallback;
  onClaim?: ScanClaimCallback;
  signal?: AbortSignal;
  concurrency?: number;
  evidence?: EvidenceOptions;
  independentEvidence?: IndependentEvidenceOptions;
  doi?: DoiCheckOptions | false;
  keep?: (verdict: VerificationResult) => VerificationResult;
}

/** The full-scan core shared by scan(mode 'full') and verifyFullScan. */
async function runFullVerification(
  claims: Claim[],
  verifier: Verifier,
  context: FullVerificationContext,
): Promise<FullScanResult> {
  const partition = partitionForFullScan(claims);
  const ruleFindings = context.text !== undefined ? await readRules(context.text, context.ruleNames) : [];
  const run = await runVerification(partition.facts, verifier, {
    onProgress: context.onProgress,
    onClaimVerified: publicCallback(context.onClaim),
    signal: context.signal,
    concurrency: context.concurrency,
    flagExhaustedRetries: true,
    evidence: context.evidence,
    independentEvidence: context.independentEvidence,
    doi: context.doi,
    keep: context.keep,
  });

  context.onProgress?.('Generating report...');
  const overallRisk = calculateRisk(run.verifications);
  const complianceReport = generateComplianceReport(run.attempted, run.verifications, overallRisk, context.minConfidence);
  const verification = buildFullVerificationSummary(partition, run.results);
  // Positional, like the summary: an id-keyed count would lose a failure behind a duplicate id.
  // Only provider errors count; an unserved claim without one (unverified, no source) was checked.
  const verificationErrors = run.results.filter((r) => r?.apiError === true).length;

  return {
    input: context.text?.substring(0, 200) ?? '',
    ...(context.text !== undefined ? inputFingerprint(context.text) : {}),
    provider: context.provider,
    claims: publicClaims(claims),
    verifications: run.verifications,
    overallRisk,
    complianceReport,
    ruleFindings,
    verificationErrors,
    degraded: verificationErrors > 0,
    verification,
    notAttemptedClaimIds: verification.uncheckedClaimIds,
    ...withEvidenceCoverage(run.verifications),
  };
}

// --- Batch scanning ---

export interface BatchScanResult {
  directory: string;
  glob: string | null;
  filesScanned: number;
  filesSkipped: number;
  /** Files counted in filesSkipped because claim extraction failed: nothing in them was checked. */
  extractionFailures: Array<{ file: string; reason: ExtractionErrorReason }>;
  /** Pictures, PDFs and other files that hold no plain text, counted in filesSkipped. */
  notText?: string[];
  /** Files that could not be read as text, counted in filesSkipped: nothing in them was checked, so a gate does not pass. */
  notRead?: string[];
  results: Array<{ file: string; result: ScanResult }>;
  summary: BatchSummary;
}

export interface BatchSummary {
  totalClaims: number;
  totalVerifications: number;
  riskCounts: Record<AnalysisState['overallRisk'], number>;
  highestRisk: AnalysisState['overallRisk'];
  euTierCounts: { unacceptable: number; high: number; limited: number; minimal: number };
}

/**
 * Recursively collect files from a directory.
 */
function collectFiles(dir: string, globPattern: string | null): string[] {
  const files: string[] = [];
  const matcher = globPattern ? globToRegex(globPattern) : null;

  function walk(current: string) {
    const entries = readdirSync(current, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = join(current, entry.name);
      if (entry.isDirectory()) {
        // Skip hidden dirs and node_modules
        if (!entry.name.startsWith('.') && entry.name !== 'node_modules') {
          walk(fullPath);
        }
      } else if (entry.isFile()) {
        if (matcher) {
          if (matcher.test(entry.name)) files.push(fullPath);
        } else {
          files.push(fullPath);
        }
      }
    }
  }

  walk(dir);
  return files.sort();
}

/**
 * Convert a simple glob pattern (e.g. "*.py", "*.txt") to a RegExp.
 * Supports * and ? wildcards.
 */
function globToRegex(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`, 'i');
}

/**
 * Scan all files in a directory, optionally filtered by glob.
 */
export async function batchScan(
  dir: string,
  providerName?: string,
  minConfidence?: number,
  globPattern?: string,
  ruleNames?: string[],
): Promise<BatchScanResult> {
  const files = collectFiles(dir, globPattern || null);
  const results: Array<{ file: string; result: ScanResult }> = [];
  const extractionFailures: BatchScanResult['extractionFailures'] = [];
  const notText: string[] = [];
  const notRead: string[] = [];
  let filesSkipped = 0;

  for (const file of files) {
    try {
      const bytes = readFileSync(file);
      const kind = kindOf(file, bytes);
      if (kind !== 'text') {
        filesSkipped++;
        (kind === 'other' ? notText : notRead).push(relative(dir, file));
        continue;
      }
      const text = bytes.toString('utf-8').trim();
      if (!text) {
        filesSkipped++;
        continue;
      }
      // A local batch: the user's own FAULTLINE_GROUNDING, else exactly the call it was before.
      const result = groundingFromEnv() === 'parallel'
        ? await scan(text, providerName, minConfidence, ruleNames, undefined, undefined, undefined, { grounding: 'parallel' })
        : await scan(text, providerName, minConfidence, ruleNames);
      results.push({ file: relative(dir, file), result });
    } catch (err) {
      filesSkipped++;
      if (isExtractionError(err)) extractionFailures.push({ file: relative(dir, file), reason: err.reason });
      else notRead.push(relative(dir, file));
    }
  }

  const summary = aggregateResults(results.map(r => r.result));

  return {
    directory: dir,
    glob: globPattern || null,
    filesScanned: results.length,
    filesSkipped,
    extractionFailures,
    ...(notText.length > 0 ? { notText } : {}),
    ...(notRead.length > 0 ? { notRead } : {}),
    results,
    summary,
  };
}

function aggregateResults(results: ScanResult[]): BatchSummary {
  const riskCounts: Record<AnalysisState['overallRisk'], number> = {
    low: 0,
    medium: 0,
    high: 0,
    critical: 0,
  };

  const euTierCounts = { unacceptable: 0, high: 0, limited: 0, minimal: 0 };
  let totalClaims = 0;
  let totalVerifications = 0;

  for (const r of results) {
    totalClaims += r.claims.length;
    totalVerifications += Object.keys(r.verifications).length;
    riskCounts[r.overallRisk]++;

    const eu = r.complianceReport.euRiskSummary;
    euTierCounts.unacceptable += eu.unacceptable;
    euTierCounts.high += eu.high;
    euTierCounts.limited += eu.limited;
    euTierCounts.minimal += eu.minimal;
  }

  const riskOrder: AnalysisState['overallRisk'][] = ['critical', 'high', 'medium', 'low'];
  const highestRisk = riskOrder.find(r => riskCounts[r] > 0) || 'low';

  return { totalClaims, totalVerifications, riskCounts, highestRisk, euTierCounts };
}
