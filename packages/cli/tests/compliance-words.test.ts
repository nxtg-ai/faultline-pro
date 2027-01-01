/**
 * What a person reads in the EU AI Act report (GoPMO 1.18.11.51): it says what the words of a text
 * show, and nothing about an AI system. The old report read COMPLIANT for a text about nothing.
 */
import { describe, it, expect } from 'vitest';
import {
  buildEuComplianceReport,
  diffComplianceReports,
  evaluateComplianceGate,
  renderCiGateOutput,
  renderComplianceBadgeSvg,
  renderComplianceDiffOutput,
  renderComplianceReportHtml,
  renderComplianceReportJson,
  renderComplianceReportMarkdown,
  renderComplianceReportPdf,
  renderComplianceReportSarif,
  type GateOptions,
} from '../cli/compliance-report.js';
import { NO_STOP_RULE, REPORT_LIMITS, THRESHOLD_NOTE, nothingFoundSentence, printedArticles, readArticle, stopRulesMet, type TextFacts } from '../cli/compliance-words.js';
import type { ScanResult } from '../cli/scan.js';
import type { Claim, VerificationResult } from '../types.js';

type Row = [type: Claim['type'], status: VerificationResult['status'] | null, importance?: number];

function scanOf(rows: Row[], over: { risk?: ScanResult['overallRisk']; rules?: string[]; levels?: Record<number, 'high' | 'unacceptable'>; words?: string } = {}): ScanResult {
  const claims = rows.map(([type, , importance = 3], i) => ({ id: `c${i}`, text: `Sentence ${i}.`, type, importance }));
  const levels = over.levels ?? {};
  const of = (l: string) => Object.values(levels).filter((x) => x === l).length;
  return {
    input: 'x',
    provider: 'Google Gemini',
    claims,
    verifications: Object.fromEntries(
      rows.flatMap(([, status], i) => (status ? [[`c${i}`, { claimId: `c${i}`, status, explanation: 'why', sources: [{ title: 't', uri: 'https://e.example' }] }]] : [])),
    ),
    overallRisk: over.risk ?? 'low',
    complianceReport: {
      generatedAt: '2026-12-28T00:00:00.000Z',
      overallRiskLevel: 'low',
      euRiskSummary: { unacceptable: of('unacceptable'), high: of('high'), limited: 0, minimal: 0, totalClaims: rows.length, highestTier: 'minimal' },
      claimMappings: claims.map((c, i) => ({ claimId: c.id, claimText: c.text, riskLevel: levels[i] ?? 'minimal', matchedPatterns: [over.words ?? 'hiring'] })),
      triggeredArticles: [],
      mitigations: [],
      confidenceDistribution: { high: 0, medium: 0, low: 0 },
    } as unknown as ScanResult['complianceReport'],
    ruleFindings: (over.rules ?? []).map((ruleId) => ({ ruleId, severity: 'high' as const, message: 'm' })) as ScanResult['ruleFindings'],
  };
}

const read = (scan: ScanResult) => Object.fromEntries(printedArticles(buildEuComplianceReport(scan).articleEvidence).map((a) => [a.number, a.reading]));

const TRUE_FACTS = scanOf([['fact', 'supported'], ['fact', 'supported']]);
const TROUBLE = scanOf([['fact', 'contradicted', 5], ['fact', 'contradicted'], ['fact', 'unverified', 5], ['opinion', null], ['interpretation', null]], {
  risk: 'high',
  rules: ['pii-email', 'bias-gender', 'prompt-injection'],
  levels: { 0: 'high', 1: 'unacceptable' },
});

/** Words that would say something about a system, or the old score. */
const CLAIMS_TOO_MUCH = /compliant|\bpass(ed|ing)?\b|\bfail(ed|ing)?\b|\/100|pass rate|conformity|certif|audit-ready/i;

function printedForms(scan: ScanResult, opts: GateOptions = {}): Record<string, string> {
  const report = buildEuComplianceReport(scan);
  const gate = evaluateComplianceGate(report, opts);
  const sarif = JSON.parse(renderComplianceReportSarif(report, gate)).runs[0];
  return {
    terminal: renderCiGateOutput(gate, report),
    markdown: renderComplianceReportMarkdown(report, gate),
    html: renderComplianceReportHtml(report, gate).replace(/<style>[\s\S]*<\/style>/, ''),
    badge: renderComplianceBadgeSvg(report.complianceScore, gate.pass),
    'sarif messages': sarif.results.map((r: { message: { text: string } }) => r.message.text).join('\n'),
  };
}

describe('the word for each article', () => {
  it('a text of true facts shows nothing about any article', () => {
    expect(read(TRUE_FACTS)).toEqual({
      6: 'not assessed', 9: 'not assessed', 10: 'not assessed', 11: 'not assessed', 12: 'not assessed',
      13: 'not assessed', 14: 'not assessed', 15: 'not assessed', 50: 'not assessed', 53: 'not assessed',
    });
    // The machine word of the same report is the old one, for one more version.
    const old = buildEuComplianceReport(TRUE_FACTS).articleEvidence.filter((a) => a.status === 'compliant');
    expect(old.map((a) => a.article.split(' – ')[0])).toEqual(['Article 9', 'Article 10', 'Article 11', 'Article 12', 'Article 13', 'Article 15']);
  });

  it('an empty text shows nothing either', () => {
    expect(new Set(Object.values(read(scanOf([]))))).toEqual(new Set(['not assessed']));
  });

  it('only 5, 6, 15 and 50 can say more, also when everything is found', () => {
    expect(read(TROUBLE)).toEqual({
      5: 'gap', 6: 'partial evidence', 9: 'not assessed', 10: 'not assessed', 11: 'not assessed', 12: 'not assessed',
      13: 'not assessed', 14: 'not assessed', 15: 'gap', 50: 'partial evidence', 53: 'not assessed',
    });
  });

  it('Article 15 turns from partial evidence to a gap above 30 percent contradicted', () => {
    const facts = { claims: 10, contradicted: 3, injection: 0, importantOpen: 0 } as TextFacts;
    expect(readArticle('Article 15 – x', facts).reading).toBe('partial evidence');
    expect(readArticle('Article 15 – x', { ...facts, contradicted: 4 }).reading).toBe('gap');
    expect(readArticle('Article 15 – x', { ...facts, contradicted: 0, importantOpen: 5 })).toEqual({
      reading: 'not assessed',
      hints: ['5 important claims are not settled'],
    });
    // The rule behind it also fires on a no-break space: it is a finding, not a gap and not an attack.
    expect(readArticle('Article 15 – x', { ...facts, contradicted: 0, injection: 1 })).toEqual({
      reading: 'partial evidence',
      hints: ['1 finding of the rule for commands and odd characters'],
    });
  });

  it('what our data keeps under Article 52 is printed under Article 50, where the law has it', () => {
    const scan = scanOf([['fact', 'supported']], { rules: ['emotion-reading'] });
    expect(read(scan)[50]).toBe('partial evidence');
    for (const [form, text] of Object.entries(printedForms(scan))) expect(text, form).not.toContain('Article 52');
    expect(printedForms(scan).terminal).toContain('Article 50, Transparency obligations for providers and deployers of certain AI systems: partial evidence\n      1 sign of reading emotions');
  });

  it('counts are written as a person says them', () => {
    const report = buildEuComplianceReport(scanOf([['fact', 'contradicted'], ['interpretation', null]]));
    const by = new Map(printedArticles(report.articleEvidence).map((a) => [a.number, a.hints]));
    expect(by.get(9)).toEqual(['1 claim is contradicted by its sources']);
    expect(by.get(14)).toEqual(['1 sentence is an interpretation']);
  });
});

describe('every printed form', () => {
  const cases: Array<[string, ScanResult, GateOptions]> = [
    ['true facts', TRUE_FACTS, {}],
    ['trouble', TROUBLE, {}],
    ['strict with a threshold', TROUBLE, { strict: true, threshold: 80 }],
    ['nothing', scanOf([]), {}],
  ];
  it.each(cases)('says nothing about a system: %s', (_name, scan, opts) => {
    const forms = printedForms(scan, opts);
    for (const [form, text] of Object.entries(forms)) expect(text, form).not.toMatch(CLAIMS_TOO_MUCH);
    for (const form of ['terminal', 'markdown', 'html']) expect(forms[form], form).toContain(REPORT_LIMITS);
  });

  it('says "nothing it looks for" only for an article somebody looked for, and "not looked for" for every other one', () => {
    const report = buildEuComplianceReport(scanOf([['fact', 'supported']]));
    const gate = evaluateComplianceGate(report, {});
    const unlooked = ['Article 11,', 'Article 12,', 'Article 13,', 'Article 53,'], looked = ['Article 5,', 'Article 6,', 'Article 9,', 'Article 10,', 'Article 14,', 'Article 15,', 'Article 50,'];
    const rows = renderComplianceReportMarkdown(report, gate).split('\n').filter((l) => /^\| Article \d/.test(l));
    const cells = [...renderComplianceReportHtml(report, gate).matchAll(/<tr><td>(Article [^<]*)<\/td>.*?<\/td><td>([^<]*)<\/td><\/tr>/g)].map((m) => `| ${m[1]} | | ${m[2]} |`);
    for (const lines of [rows, cells]) {
      expect(lines.length).toBe(printedArticles(report.articleEvidence).length);
      for (const l of lines) {
        const not = unlooked.some((a) => l.includes(a));
        expect(not || looked.some((a) => l.includes(a)), l).toBe(true);
        expect(l.endsWith(not ? '| not looked for: a text cannot show it |' : '| nothing it looks for |'), l).toBe(true);
      }
    }
    expect(nothingFoundSentence(12)).toBe('Not looked for: a text cannot show it.');
    expect(nothingFoundSentence(15)).toBe('Nothing it looks for was found in the text.');
    const sarif = JSON.stringify(renderComplianceReportSarif(buildEuComplianceReport(scanOf([['fact', 'contradicted', 5], ['interpretation', null]])), gate));
    for (const m of sarif.matchAll(/(Article \d+,)[^"]*?Nothing it looks for was found/g)) expect(looked).toContain(m[1]);
  });

  it('the badge gives no score and no pass, and a label cannot break out of it', () => {
    expect(renderComplianceBadgeSvg(100, true)).toContain('>not assessed</text>');
    expect(renderComplianceBadgeSvg(100, true)).not.toContain('100 ');
    expect(renderComplianceBadgeSvg(0, false)).toContain('>see report</text>');
    expect(renderComplianceBadgeSvg(1, true, { label: '"><script>x</script>' })).not.toContain('<script>');
  });

  it('a project name cannot break the table or the page', () => {
    const report = buildEuComplianceReport(TRUE_FACTS, { projectName: 'A | B <img src=x>' });
    const gate = evaluateComplianceGate(report);
    expect(renderComplianceReportMarkdown(report, gate)).toContain('A \\| B');
    expect(renderComplianceReportHtml(report, gate)).not.toContain('<img');
  });

  it('the PDF has no empty pages and grows with the claims', async () => {
    const report = buildEuComplianceReport(TROUBLE);
    const pages = (pdf: Buffer) => pdf.toString('latin1').match(/\/Type \/Page\b(?!s)/g)?.length;
    expect(pages(await renderComplianceReportPdf(report))).toBe(2);
    expect(pages(await renderComplianceReportPdf(report, [{ text: 'One.', verdict: 'supported' }]))).toBe(3);
    const many = Array.from({ length: 120 }, (_, i) => ({ text: `Claim ${i} with some words in it.`, verdict: 'supported' }));
    expect(pages(await renderComplianceReportPdf(report, many))).toBeGreaterThan(4);
  });

  it('a report of an older version, without the new fields, still prints', () => {
    const report = buildEuComplianceReport(TROUBLE);
    for (const a of report.articleEvidence) { delete a.reading; delete a.hints; }
    delete report.note;
    const { found } = report;
    delete report.found;
    const gate = evaluateComplianceGate(report);
    expect(renderCiGateOutput(gate, report)).toContain('Article 10 stops the gate.');
    expect(found).toBeDefined();
    expect(() => [renderComplianceReportHtml(report, gate), renderComplianceReportMarkdown(report, gate), renderComplianceReportSarif(report, gate)]).not.toThrow();
  });
});

describe('the gate', () => {
  it('names a stop rule exactly when the exit code is 1', () => {
    const scans = [TRUE_FACTS, TROUBLE, scanOf([]), scanOf([['opinion', null]]), scanOf([['fact', 'supported']], { risk: 'high' }),
      scanOf([['fact', 'supported']], { levels: { 0: 'high' } }), scanOf([['fact', 'mixed', 5]])];
    const seen = new Set<number>();
    for (const scan of scans) for (const threshold of [0, 90]) for (const strict of [false, true]) {
      const report = buildEuComplianceReport(scan);
      const gate = evaluateComplianceGate(report, { threshold, strict });
      const out = renderCiGateOutput(gate, report);
      seen.add(gate.exitCode);
      expect(stopRulesMet(gate, report).length > 0).toBe(gate.exitCode === 1);
      expect(out).toContain(`Exit code: ${gate.exitCode}`);
      expect(out.includes(NO_STOP_RULE)).toBe(gate.exitCode === 0);
      expect(out.includes(THRESHOLD_NOTE)).toBe(threshold > 0);
    }
    expect(seen).toEqual(new Set([0, 1]));
  });

  it('names every cause and nothing else, over made-up scans, with and without --strict', () => {
    let seed = 7;
    const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    const pick = <T,>(list: readonly T[]): T => list[Math.floor(rnd() * list.length)]!;
    const counted = { plain: 0, strict: 0, open: 0 };
    for (let run = 0; run < 400; run += 1) {
      const rows = Array.from({ length: pick([0, 1, 3, 8, 12]) }, (): Row => [pick(['fact', 'fact', 'fact', 'opinion', 'interpretation'] as const), pick(['supported', 'supported', 'supported', 'contradicted', 'mixed', 'unverified', null] as const), pick([2, 3, 5])]);
      const levels: Record<number, 'high' | 'unacceptable'> = {};
      rows.forEach((_, i) => { if (rnd() < 0.05) levels[i] = pick(['high', 'unacceptable'] as const); });
      const scan = scanOf(rows, { risk: pick(['low', 'low', 'high', 'critical'] as const), rules: rnd() < 0.3 ? [pick(['pii-email', 'bias-gender', 'shell-injection', 'emotion-reading'])] : [], levels });
      const report = buildEuComplianceReport(scan);
      const f = report.found!;
      for (const strict of [false, true]) {
        const gate = evaluateComplianceGate(report, { strict });
        const said = stopRulesMet(gate, report).join(' | ');
        const causes: Array<[boolean, RegExp]> = [
          [f.prohibitedWords > 0, /the Act prohibits/],
          [f.highRiskWords > 0, /high-risk area/],
          [scan.overallRisk !== 'low', /overall risk of the text is/],
          [f.contradicted > 2 || f.contradicted > 0.3 * f.claims || (strict && f.contradicted > 0), /contradicted/],
          [f.bias > 0, /bias/],
          [f.injection > 0, /odd characters/],
          [strict && f.personalData > 0, /personal data/],
          [strict && f.interpretations > 0, /interpretation/],
          [strict && f.opinions > 0, /opinion/],
          [strict && f.open > 0, /unverified or mixed/],
          [strict && f.importantOpen > 0, /not settled/],
          [strict && f.emotion > 0, /emotion reading/],
          [strict, /model of a provider/],
        ];
        for (const [on, words] of causes) expect(words.test(said), `${String(words)} strict ${String(strict)}: ${said}`).toBe(on);
        if (gate.exitCode === 0) counted.open += 1;
        else if (strict) counted.strict += 1;
        else counted.plain += 1;
      }
    }
    expect(Math.min(...Object.values(counted))).toBeGreaterThan(50);
  });

  it('names the cause of a stop and not what merely stands beside it', () => {
    // Three contradicted claims stop Article 10. The personal data does not: without it the gate stays shut.
    const rows: Row[] = [...Array.from({ length: 3 }, (): Row => ['fact', 'contradicted']), ...Array.from({ length: 9 }, (): Row => ['fact', 'supported'])];
    const met = (rules: string[]) => { const report = buildEuComplianceReport(scanOf(rows, { rules })); return stopRulesMet(evaluateComplianceGate(report), report); };
    expect(met(['pii-email'])).toEqual(met([]));
    expect(met(['pii-email'])).toContain('Article 10 stops the gate: 3 claims are contradicted by their sources.');
    expect(met(['pii-email']).join()).not.toMatch(/personal/);
  });

  it('words of a prohibited practice are not called a high-risk area too', () => {
    const scan = scanOf([['fact', 'supported']], { levels: { 0: 'unacceptable' } });
    const report = buildEuComplianceReport(scan);
    expect(stopRulesMet(evaluateComplianceGate(report), report)).toEqual(['Article 5 stops the gate: 1 claim holds words of a practice the Act prohibits.']);
    expect(read(scan)[6]).toBe('not assessed');
  });

  it('--strict says why it always stops with a real provider', () => {
    const report = buildEuComplianceReport(TRUE_FACTS);
    const met = stopRulesMet(evaluateComplianceGate(report, { strict: true }), report);
    expect(met).toEqual(['Article 53 stops the gate: the check ran on a model of a provider, which this old rule counts for every text.']);
  });

  it('says each rule in words', () => {
    const report = buildEuComplianceReport(TROUBLE);
    const met = stopRulesMet(evaluateComplianceGate(report, { threshold: 80 }), report);
    expect(met).toContain('Article 5 stops the gate: 1 claim holds words of a practice the Act prohibits.');
    expect(met).toContain('The overall risk of the text is high.');
    expect(met).toContain('The old score is under the threshold of 80.');
  });
});

describe('what a machine reads', () => {
  it('a report without a name keeps the old default for machines, and people read that none was given', () => {
    const report = buildEuComplianceReport(TRUE_FACTS);
    const gate = evaluateComplianceGate(report);
    expect(report.projectName).toBe('Untitled AI System Assessment');
    for (const text of [renderCiGateOutput(gate, report), renderComplianceReportMarkdown(report, gate), renderComplianceReportHtml(report, gate)]) {
      expect(text).not.toContain('Assessment');
      expect(text).toContain('no name given');
    }
  });

  it('JSON opens with what the report is, and keeps every old field', () => {
    const json = JSON.parse(renderComplianceReportJson(buildEuComplianceReport(TROUBLE)));
    expect(Object.keys(json)[0]).toBe('note');
    expect(json.note).toBe(REPORT_LIMITS);
    expect(json.articleEvidence[0]).toMatchObject({ reading: 'gap', status: 'non-compliant' });
    expect(json).toHaveProperty('complianceScore');
    expect(json).toHaveProperty('annexIIIChecklist.passRate');
    expect(json).toHaveProperty('summary.nonCompliantArticles');
  });

  it('SARIF keeps rule names, levels and the old status, and says the reading', () => {
    const report = buildEuComplianceReport(TROUBLE);
    const run = JSON.parse(renderComplianceReportSarif(report, evaluateComplianceGate(report))).runs[0];
    const nine = run.results.find((r: { ruleId: string }) => r.ruleId.startsWith('faultline/eu-ai-act/article-9'));
    expect(nine).toMatchObject({ level: 'warning', properties: { status: 'partial', reading: 'not assessed' } });
    expect(nine.message.text).toContain('Article 9, Risk management system: not assessed. Found in the text: 2 claims are contradicted by their sources');
  });
});

describe('two texts compared', () => {
  it('a step the old rule sees is said, also when the reading stays', () => {
    const calm = buildEuComplianceReport(TRUE_FACTS);
    const worse = buildEuComplianceReport(scanOf([['fact', 'contradicted'], ['fact', 'supported']]));
    const out = renderComplianceDiffOutput(diffComplianceReports(calm, worse));
    expect(out).toContain('[-] Article 9, Risk management system: not assessed -> not assessed (worse by the old rule)');
    expect(out).toContain('[-] Article 15, Accuracy, robustness and cybersecurity: not assessed -> gap');
    expect(out).toContain('(old number 52)');
    expect(out).toContain(REPORT_LIMITS);
    expect(out).not.toMatch(CLAIMS_TOO_MUCH);
    expect(renderComplianceDiffOutput(diffComplianceReports(worse, calm))).toContain('(better by the old rule)');
  });
});
