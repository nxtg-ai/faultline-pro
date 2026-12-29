/**
 * `faultline demo` and `faultline scan --demo`: one prepared example, true in
 * itself (GoPMO 1.18.11.53). The demo of 0.12.6 named sources that do not exist.
 */
import { describe, it, expect, vi } from 'vitest';
import { main } from '../cli/index.js';
import { DEMO_NOTICE, getDemoResult } from '../cli/demo.js';
import { renderReport, renderReportAs } from '../cli/report.js';
import type { ScanResult } from '../cli/scan.js';

/** Each address was opened and read before it went in. A new one is read first, then added here. */
const READ_SOURCES = [
  'https://arxiv.org/abs/2206.07682',
  'https://arxiv.org/abs/2303.08774',
  'https://arxiv.org/abs/2304.15004',
  'https://doi.org/10.1007/s10506-024-09396-9',
];

describe('the prepared example', () => {
  it('names only sources that were read', () => {
    const uris = Object.values(getDemoResult().verifications).flatMap((v) => v.sources.map((s) => s.uri));
    expect(uris).toHaveLength(6);
    expect([...new Set(uris)].sort()).toEqual(READ_SOURCES);
  });

  it('gives each claim the verdict of the example on the website', () => {
    const { claims, verifications } = getDemoResult();
    expect(claims.map((c) => [c.id, c.type, verifications[c.id]?.status])).toEqual([
      ['c1', 'fact', 'contradicted'],
      ['c2', 'fact', 'mixed'],
      ['c3', 'fact', 'unverified'],
      ['c4', 'interpretation', undefined],
      ['c5', 'fact', 'contradicted'],
    ]);
  });

  it('carries no confidence and no legal grade', () => {
    const report = getDemoResult().complianceReport;
    expect(report.claimMappings).toEqual([]);
    expect(report.triggeredArticles).toEqual([]);
    expect(report.mitigations).toEqual([]);
    expect(report.confidenceDistribution).toEqual({ high: 0, medium: 0, low: 0 });
  });
});

describe.each([[['demo']], [['scan', '--demo']]])('faultline %j', (argv) => {
  it('says on its first line that nothing was checked, and shows claims, verdicts and links', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('the demo asks nobody'));
    try {
      const { exitCode, output } = await main(argv);
      expect(exitCode).toBe(0);
      expect(output.split('\n')[0]).toBe(`> ${DEMO_NOTICE}`);
      expect(DEMO_NOTICE).toMatch(/nothing was checked just now/);
      expect(output).toContain('> GPT-4 achieved a score of 90% on the bar exam');
      for (const uri of READ_SOURCES) expect(output).toContain(`](${uri})`);
      expect(output).toContain('c4: not checked (interpretation)');
      expect(output).not.toMatch(/confidence|EU AI Act|EU Risk Tier|Article \d/i);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

describe('the other forms of the demo', () => {
  it('is headed as a report and dated as an example, in Markdown, web and plain text', async () => {
    const forms = [renderReportAs(getDemoResult(), 'markdown'), renderReportAs(getDemoResult(), 'html'), renderReport(getDemoResult())];
    for (const form of forms) {
      expect(form).not.toMatch(/Compliance Report|Generated:|T00:00:00/);
      expect(form).toContain('2026-12-24');
    }
    expect(forms[0]).toContain('# Faultline report');
    expect(forms[0]).toContain('| **Example written** | 2026-12-24 |');
  });

  it('json is valid and opens with the notice', async () => {
    const { exitCode, output } = await main(['scan', '--demo', '--output-format', 'json']);
    expect(exitCode).toBe(0);
    const parsed = JSON.parse(output);
    expect(Object.keys(parsed)[0]).toBe('notice');
    expect(parsed.claims).toHaveLength(5);
  });

  it('html, sarif and plain text carry it too', async () => {
    const { output: html } = await main(['scan', '--demo', '--output-format', 'html']);
    expect(html.indexOf(DEMO_NOTICE)).toBeGreaterThan(0);
    expect(html.indexOf(DEMO_NOTICE)).toBeLessThan(html.indexOf('<h1>'));
    expect(html).toContain('<a href="https://arxiv.org/abs/2303.08774">');
    expect(html).not.toMatch(/Confidence Distribution|EU Risk Tier/);
    const { output: sarif } = await main(['scan', '--demo', '--output-format', 'sarif']);
    expect(JSON.parse(sarif).runs[0].invocations[0].properties.notice).toBe(DEMO_NOTICE);
    expect(renderReport(getDemoResult()).split('\n')[0]).toBe(DEMO_NOTICE);
  });
});

describe('a printed report shows the claim and its pages', () => {
  const result = (over: Partial<ScanResult> = {}): ScanResult => ({ ...getDemoResult(), notice: undefined, provider: 'Google Gemini', ...over });

  it('has no notice and does not repeat the text when the scan was real', () => {
    for (const out of [renderReport(result()), renderReportAs(result(), 'markdown'), renderReportAs(result(), 'html')]) {
      expect(out).not.toContain('fixed example');
      expect(out).not.toContain('OpenAI confirmed the model has emergent reasoning abilities equivalent');
      expect(out).toContain('GPT-4 achieved a score of 90% on the bar exam');
    }
    expect(renderReport(result())).toContain('       Source: GPT-4 Technical Report, OpenAI (2023), https://arxiv.org/abs/2303.08774');
  });

  it('a source cannot break out of its link, and what is no web address is left out', () => {
    const verifications: ScanResult['verifications'] = {
      c1: {
        claimId: 'c1',
        status: 'supported',
        explanation: 'x',
        sources: [
          { title: 'a](https://evil.example) <b>', uri: 'https://ok.example/p_(1)?q="><script>' },
          { title: 'js', uri: 'javascript:alert(1)' },
          { title: 'no address', uri: '' },
        ],
      },
    };
    const md = renderReportAs(result({ verifications }), 'markdown');
    expect(md).toContain('- [a\\](https://evil.example) &lt;b>](https://ok.example/p_%281%29?q=%22%3E%3Cscript%3E)');
    const html = renderReportAs(result({ verifications }), 'html');
    expect(html).not.toMatch(/<script|javascript:|<b>/i);
    for (const out of [md, html, renderReport(result({ verifications }))]) expect(out).not.toMatch(/alert\(1\)|no address/);
  });

  it('a claim without its text or its type does not stop the report', () => {
    const odd = result({ claims: [{ id: 'c1' }, { id: 'c9' }] as unknown as ScanResult['claims'] });
    for (const out of [renderReport(odd), renderReportAs(odd, 'markdown'), renderReportAs(odd, 'html')]) {
      expect(out).toContain('contradicted');
      expect(out).not.toContain('undefined');
    }
  });

  it('a file from an old version without claims still prints', () => {
    const old = result({ claims: undefined as unknown as ScanResult['claims'] });
    expect(renderReport(old)).toContain('[!!] c1: contradicted');
    expect(renderReportAs(old, 'html')).toContain('<td>c1</td>');
  });
});
