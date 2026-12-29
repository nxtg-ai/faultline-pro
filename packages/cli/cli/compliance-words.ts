/**
 * What a person reads in the EU AI Act report (GoPMO 1.18.11.51).
 *
 * The report sorts the sentences of one text by the words in them. It never
 * looks at an AI system. So it says what the words show, and "not assessed"
 * wherever a text can show nothing: whether a company keeps logs, trains on
 * clean data or has a person in charge is not in the text.
 *
 * The fields a machine reads (`status`, `complianceScore`, `annexIIIChecklist`)
 * and the rules of the gate are the old ones, until 0.14.0. Nothing in
 * this file changes an exit code.
 */
import type { CiGateResult, EuAiActComplianceReport, EuArticleEvidence } from './compliance-report.js';

export type Reading = 'not assessed' | 'evidence found' | 'partial evidence' | 'gap';

export const REPORT_LIMITS =
  'This report sorts the sentences of one text by the words in them. It does not assess an AI system.';

/** What the scan found in the text, as counts. */
export interface TextFacts {
  claims: number;
  contradicted: number;
  supported: number;
  /** Claims that read unverified or mixed. */
  open: number;
  /** Those of them with high importance. */
  importantOpen: number;
  mixed: number;
  interpretations: number;
  opinions: number;
  prohibitedWords: number;
  highRiskWords: number;
  personalData: number;
  bias: number;
  injection: number;
  emotion: number;
  synthetic: number;
  biometric: number;
  /** Fewer than 70 % of the explanations and sources that all claims together could have. */
  fewExplained: boolean;
  /** The check ran on a model of a provider, not on the practice provider. */
  realProvider: boolean;
}

const count = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

const CONTRADICTED = ['claim is contradicted by its sources', 'claims are contradicted by their sources'] as const;
const PROHIBITED = ['claim holds words of a practice the Act prohibits', 'claims hold words of practices the Act prohibits'] as const;
const HIGH_RISK = ['claim holds words of a high-risk area of Annex III', 'claims hold words of high-risk areas of Annex III'] as const;
/** The rule fires on commands and also on odd spaces and look-alike letters, so it is not called an attack. */
const INJECTION = ['finding of the rule for commands and odd characters', 'findings of the rule for commands and odd characters'] as const;
const BIAS = ['sign of bias', 'signs of bias'] as const;
const PERSONAL = ['sign of personal data', 'signs of personal data'] as const;
const OPINIONS = ['sentence is an opinion', 'sentences are opinions'] as const;
const INTERPRETATIONS = ['sentence is an interpretation', 'sentences are interpretations'] as const;
const IMPORTANT_OPEN = ['important claim is not settled', 'important claims are not settled'] as const;

/** The article number at the start of an article's name, or 0. */
export function articleNumber(article: string): number {
  return Number(/^Article (\d+)/.exec(article)?.[1] ?? 0);
}

/**
 * The word for an article and what was found in the text. Only Articles 5, 6,
 * 15 and 50 (with the old number 52) can get a word other than "not assessed".
 * "evidence found" is not given by any rule today: no rule finds proof that a
 * duty is met.
 */
export function readArticle(article: string, f: TextFacts): { reading: Reading; hints: string[] } {
  const hints: string[] = [];
  const hint = (n: number, one: string, many?: string) => {
    if (n > 0) hints.push(count(n, one, many));
  };
  const contradicted = () => hint(f.contradicted, ...CONTRADICTED);
  let reading: Reading = 'not assessed';

  switch (articleNumber(article)) {
    case 5:
      hint(f.prohibitedWords, ...PROHIBITED);
      if (f.prohibitedWords > 0) reading = 'gap';
      break;
    case 6:
      hint(f.highRiskWords, ...HIGH_RISK);
      if (f.highRiskWords > 0) reading = 'partial evidence';
      break;
    case 9:
      contradicted();
      hint(f.personalData, ...PERSONAL);
      hint(f.bias, ...BIAS);
      hint(f.injection, ...INJECTION);
      break;
    case 10:
      contradicted();
      hint(f.bias, ...BIAS);
      hint(f.personalData, ...PERSONAL);
      break;
    case 14:
      hint(f.interpretations, ...INTERPRETATIONS);
      hint(f.mixed, 'claim has sources that disagree', 'claims have sources that disagree');
      break;
    case 15:
      contradicted();
      hint(f.importantOpen, ...IMPORTANT_OPEN);
      hint(f.injection, ...INJECTION);
      if (mostlyWrong(f)) reading = 'gap';
      else if (f.contradicted > 0 || f.injection > 0) reading = 'partial evidence';
      break;
    case 50:
      hint(f.opinions, ...OPINIONS);
      if (f.opinions > 0) reading = 'partial evidence';
      break;
    case 52:
      hint(f.emotion, 'sign of reading emotions', 'signs of reading emotions');
      hint(f.biometric, 'claim holds words of biometric sorting', 'claims hold words of biometric sorting');
      hint(f.synthetic, 'sign of made-up media', 'signs of made-up media');
      if (f.emotion + f.biometric + f.synthetic > 0) reading = 'partial evidence';
      break;
  }
  return { reading, hints };
}

/** More than 30 % of the claims are contradicted. */
const mostlyWrong = (f: TextFacts): boolean => f.claims > 0 && f.contradicted / f.claims > 0.3;

/**
 * Why the old rule for an article stops the gate, in words. It names what the rule looks at and
 * nothing else that was found: who takes the cause away must see the gate open. `strict`: the
 * rule under --strict, which also stops at `partial` and `gap`.
 */
export function stopReasons(article: string, f: TextFacts, risk: string, strict: boolean): string[] {
  const why: string[] = [];
  const say = (n: number, words: readonly [string, string]) => {
    if (n > 0) why.push(count(n, ...words));
  };
  const contradicted = (when: boolean) => {
    if (when || strict) say(f.contradicted, CONTRADICTED);
  };
  switch (articleNumber(article)) {
    case 5:
      say(f.prohibitedWords, PROHIBITED);
      break;
    case 6:
      say(f.highRiskWords, HIGH_RISK);
      say(f.prohibitedWords, PROHIBITED);
      break;
    case 9:
      contradicted(f.contradicted > 2);
      if (risk === 'critical' || (strict && risk === 'high')) why.push(`the overall risk of the text is ${risk}`);
      if (strict) {
        say(f.interpretations, INTERPRETATIONS);
        say(f.personalData, PERSONAL);
        say(f.bias, BIAS);
        say(f.injection, INJECTION);
      }
      break;
    case 10:
      contradicted(f.contradicted > 2);
      say(f.bias, BIAS);
      if (strict) {
        say(f.personalData, PERSONAL);
        say(f.importantOpen, IMPORTANT_OPEN);
      }
      break;
    case 11:
      if (f.fewExplained) why.push('too few claims have an explanation and a source');
      break;
    case 12:
      why.push(f.claims === 0 ? 'the text holds no claim' : 'the scan does not say who checked it');
      break;
    case 13:
      say(f.open, ['claim is unverified or mixed', 'claims are unverified or mixed']);
      if (f.supported === 0) why.push(f.claims === 0 ? 'the text holds no claim' : 'no claim is supported');
      break;
    case 14:
      say(f.interpretations, INTERPRETATIONS);
      break;
    case 15:
      contradicted(mostlyWrong(f));
      say(f.injection, INJECTION);
      if (strict) {
        say(f.importantOpen, IMPORTANT_OPEN);
        if (f.claims === 0) why.push('the text holds no claim');
      }
      break;
    case 50:
      say(f.opinions, OPINIONS);
      break;
    case 52:
      say(f.opinions, OPINIONS);
      say(f.emotion + f.biometric + f.synthetic, ['sign of emotion reading, biometric sorting or made-up media', 'signs of emotion reading, biometric sorting or made-up media']);
      break;
    case 53:
      if (f.realProvider) why.push('the check ran on a model of a provider, which this old rule counts for every text');
      break;
  }
  return why;
}

/** Names of the articles as they stand in Regulation (EU) 2024/1689. */
const TITLES: Record<number, string> = {
  5: 'Prohibited AI practices',
  6: 'Classification rules for high-risk AI systems',
  9: 'Risk management system',
  10: 'Data and data governance',
  11: 'Technical documentation',
  12: 'Record-keeping',
  13: 'Transparency and provision of information to deployers',
  14: 'Human oversight',
  15: 'Accuracy, robustness and cybersecurity',
  50: 'Transparency obligations for providers and deployers of certain AI systems',
  53: 'Obligations for providers of general-purpose AI models',
};

export interface PrintedArticle {
  number: number;
  name: string;
  reading: Reading;
  hints: string[];
}

const RANK: Record<Reading, number> = { 'not assessed': 0, 'evidence found': 1, 'partial evidence': 2, gap: 3 };

/**
 * The number an article is printed under. The duties our data keeps under
 * "Article 52", its number in a draft of the Act, stand in Article 50 of the law.
 */
export const printedNumber = (article: string): number => {
  const n = articleNumber(article);
  return n === 52 ? 50 : n;
};

export function printedName(article: string): string {
  const n = printedNumber(article);
  return TITLES[n] ? `Article ${n}, ${TITLES[n]}` : article;
}

/** The articles whose words are looked for in the text (readArticle), each with a short list. For every other one nobody looks. */
const LOOKED_FOR: ReadonlySet<number> = new Set([5, 6, 9, 10, 14, 15, 50]);
export const NOT_LOOKED_FOR = 'not looked for: a text cannot show it';

/** The same as a sentence, for SARIF and PDF. */
export const nothingFoundSentence = (article: number): string =>
  LOOKED_FOR.has(article) ? 'Nothing it looks for was found in the text.' : 'Not looked for: a text cannot show it.';

/** What stands under "Found in the text" for an article without a hint. */
export const nothingFound = (article: number): string => (LOOKED_FOR.has(article) ? 'nothing it looks for' : NOT_LOOKED_FOR);

/** The articles as every printed form shows them, in the order of the law. */
export function printedArticles(evidence: Array<Pick<EuArticleEvidence, 'article' | 'reading' | 'hints'>>): PrintedArticle[] {
  const byNumber = new Map<number, PrintedArticle>();
  for (const ev of evidence) {
    const number = printedNumber(ev.article);
    const reading = ev.reading ?? 'not assessed';
    const hints = ev.hints ?? [];
    const seen = byNumber.get(number);
    if (!seen) byNumber.set(number, { number, name: printedName(ev.article), reading, hints: [...hints] });
    else {
      if (RANK[reading] > RANK[seen.reading]) seen.reading = reading;
      seen.hints.push(...hints);
    }
  }
  return [...byNumber.values()].sort((a, b) => a.number - b.number);
}

/** The rules of the gate that are met, in words. Empty exactly when the gate exits 0. */
export function stopRulesMet(gate: CiGateResult, report: EuAiActComplianceReport): string[] {
  const met: string[] = [];
  const found = report.found;
  // Older results do not say whether --strict was on; a stop at `partial` or `gap` shows it.
  const strict = gate.strict ?? gate.articles.some((a) => !a.pass && a.status !== 'non-compliant');
  const stopping = new Map<number, Set<string>>();
  for (const a of gate.articles.filter((x) => !x.pass)) {
    const n = printedNumber(a.article);
    const why = found ? stopReasons(a.article, found, report.overallRisk, strict) : [];
    stopping.set(n, new Set([...(stopping.get(n) ?? []), ...why]));
  }
  for (const [n, why] of [...stopping].sort(([a], [b]) => a - b)) {
    met.push(`Article ${n} stops the gate${why.size > 0 ? `: ${[...why].join('; ')}` : ''}.`);
  }
  if (report.overallRisk === 'high' || report.overallRisk === 'critical') {
    met.push(`The overall risk of the text is ${report.overallRisk}.`);
  }
  if (gate.threshold > 0 && report.complianceScore < gate.threshold) {
    met.push(`The old score is under the threshold of ${gate.threshold}.`);
  }
  // The gate looks at these words only while the risk is not high, so they would come up as a new stop once the
  // risk is mended. They are named at once. Words of a prohibited practice are in the old flag too: Article 5 has them.
  if (!stopping.has(6) && (found ? found.highRiskWords > 0 : gate.art6ConformityRequired)) {
    met.push(`The text holds words of a high-risk area of Annex III${found ? ` (${count(found.highRiskWords, 'claim')})` : ''}.`);
  }
  if (!gate.pass && met.length === 0) met.push('A line of the old Annex III checklist is open (--strict).');
  return met;
}

/** The name a report has when nobody gave one. Machines may look for it, so it stays; people read UNNAMED. */
export const DEFAULT_PROJECT = 'Untitled AI System Assessment';
const UNNAMED = 'no name given';
export const printedProject = (name: string): string => (name === DEFAULT_PROJECT ? UNNAMED : name);

export const THRESHOLD_NOTE =
  'The threshold compares an old score that says nothing about an AI system. The option will be removed in 0.14.0.';

export const NO_STOP_RULE = 'No stop rule is met. That does not say that a system meets the EU AI Act.';
