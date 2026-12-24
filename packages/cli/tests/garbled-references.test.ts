// NEXUS: N-237 citation claims; GoPMO 1.18.11.7.169, garbled references
/**
 * A reference whose fields the extraction model garbled. On 2026-12-24 production
 * showed "A work by Hartwell, J. and Osei, P. (2021IndexError: ) exists as cited.":
 * the model ran on inside `year` and left out the title and DOI after it, so the DOI
 * was never looked up and "a work by the World Health Organization (2024)" was
 * called supported. The `year` values below are ones the model really returned.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const sdk = vi.hoisted(() => ({
  configs: [] as Array<Record<string, any> | undefined>,
  extraction: '' as string,
  status: 'supported' as string,
  addressed: true,
}));

vi.mock('@google/genai', () => ({
  GoogleGenAI: class {
    models = {
      generateContent: async (params: { contents?: unknown; config?: Record<string, any> }) => {
        sdk.configs.push(params.config);
        if (params.config?.responseSchema?.type === 'ARRAY') return { text: sdk.extraction, candidates: [{ finishReason: 'STOP' }] };
        return { text: JSON.stringify({ status: sdk.status, explanation: 'judge words', sourcesAddressClaim: sdk.addressed }), candidates: [{ finishReason: 'STOP' }] };
      },
    };
  },
}));

import { scan } from '../cli/scan';
import { toClaimVerdict } from '../cli/verdict';
import { parseExtractedClaims } from '../providers/extraction-error';
import { completeReferences, sanitizeCitation } from '../lib/citation';
import { abstainScanWithoutSource, billableVerdictCount } from '../lib/verdict-guard';

const RAW = 'Hartwell, J. and Osei, P. (2021). Sleep debt and quarterly sales performance. Journal of Applied Focus, 12(3), 44-59. https://doi.org/10.5555/fl.2021.99887766';
const AUTHORS = 'Hartwell, J. and Osei, P.';
const claimOf = (citation: object) => parseExtractedClaims(JSON.stringify([{ id: 'c1', text: 'x', type: 'fact', importance: 3, citation }]))[0]!;

describe('the year of a citation is a year', () => {
  it.each([
    ['2021IndexError: ', '2021'], ['2021String', '2021'], ['2021Of course, t', '2021'], ['2024To ensure yo', '2024'], ['2017Nintype', '2017'],
    ['2017-01-01', '2017'], ['2017", ', '2017'], ['2021 dakota update: wait no, let us keep it strictly to rules', '2021'],
    ['2021a', '2021a'], [2021, '2021'], ['(2021)', '2021'], ['September 2021', '2021'], ['c. 1850', '1850'],
  ])('%j reads %s', (year, expected) => {
    expect(sanitizeCitation({ title: 'T', authors: 'A', year })!.year).toBe(expected);
  });

  it.each(['2021000', 'n.d.', 'IndexError', '', `${'x'.repeat(60)} 2021`])('%j is no year and is dropped', (year) => {
    expect(sanitizeCitation({ title: 'T', authors: 'A', year })).toEqual({ title: 'T', authors: 'A' });
  });

  it('a run-on of eleven thousand characters leaves nothing of itself in the claim', () => {
    expect(claimOf({ authors: AUTHORS, year: `2021 dakota update fixed string ${'ok string '.repeat(1100)}`, title: 'Sleep debt' }).text)
      .toBe('The work "Sleep debt" by Hartwell, J. and Osei, P. (2021) exists as cited.');
  });
});

describe('what the model left out is read from the reference as written', () => {
  const WHOLE = 'The work "Sleep debt and quarterly sales performance" by Hartwell, J. and Osei, P. (2021), DOI 10.5555/fl.2021.99887766 exists as cited.';

  it('the title and the DOI', () => {
    expect(claimOf({ raw: RAW, authors: AUTHORS, year: '2021IndexError: ' }).text).toBe(WHOLE);
  });

  it('the authors and the year', () => {
    expect(claimOf({ raw: RAW, title: 'Sleep debt and quarterly sales performance' }).text).toBe(WHOLE);
    expect(claimOf({ raw: RAW }).text).toBe(WHOLE);
  });

  it.each([
    ['1. Hartwell J, Osei P. Sleep debt and quarterly sales performance. J Appl Focus. 2021;12(3):44-59.', 'Hartwell J, Osei P.', 'Sleep debt and quarterly sales performance'],
    ['LeCun, Yann, et al. "Deep Learning." Nature, vol. 521, no. 7553, 2015, pp. 436-444.', 'LeCun, Yann, et al.', 'Deep Learning'],
    ['Hartwell, Jane, and Peter Osei. \u201cSleep Debt and Sales.\u201d Journal of Applied Focus, 2021, pp. 44-59.', 'Hartwell, Jane, and Peter Osei', 'Sleep Debt and Sales'],
  ])('the title in a style that puts the year last: %s', (raw, authors, title) => {
    expect(claimOf({ raw, authors, year: '2021' }).citation!.title).toBe(title);
  });

  it('a field the model gave is kept', () => {
    expect(claimOf({ raw: RAW, title: 'Sleep debt', authors: 'Hartwell, J.', year: '2020' }).citation)
      .toMatchObject({ title: 'Sleep debt', authors: 'Hartwell, J.', year: '2020' });
  });

  it('a sentence that names a study is not read as its title', () => {
    for (const raw of ['Okafor et al. found in 2019 that sales rose. Prices fell.', 'Okafor, who wrote in 2019 on sales. Prices fell.', 'Okafor. Sales rose. Prices fell.', 'Okafor (2019) found that sales rose by four percent. Prices fell.', 'Okafor (2019), sales rose by four percent.', '(Okafor, 2019)']) {
      expect(claimOf({ raw, authors: raw.includes('et al.') ? 'Okafor et al.' : 'Okafor', year: '2019' }).citation!.title, raw).toBeUndefined();
    }
  });
});

describe('a reference entry read by code', () => {
  it('a sentence before a reference is never read as its author (own trial, 2026-12-24)', () => {
    const claims = completeReferences(`Poor sleep cuts sales. ${RAW}`, [claimOf({ raw: RAW, authors: AUTHORS, year: '2021String' })]);
    expect(claims.map((c) => c.text)).toEqual([claimOf({ raw: RAW }).text]);
    expect(completeReferences(`Poor sleep cuts sales. ${RAW}`, [])).toEqual([]);
  });

  it('an entry the model left out, or gave without its DOI, carries the DOI', () => {
    const text = `References\n\n${RAW}`;
    const [added] = completeReferences(text, []);
    expect(added).toMatchObject({ coverageRecheck: true, citation: { doi: '10.5555/fl.2021.99887766' } });
    const [given] = completeReferences(text, [claimOf({ authors: AUTHORS, year: '2021' })]);
    expect(given!.citation!.doi).toBe('10.5555/fl.2021.99887766');
    expect(given!.text).toBe(claimOf({ raw: RAW }).text);
  });

  it('a line that holds two references gives neither the DOI of the other', () => {
    const two = `Roe, J. (2020). Tides and trade. Quay Press. ${RAW}`;
    for (const c of completeReferences(two, [])) expect(c.citation!.doi).toBeUndefined();
  });
});

const mockFetch = vi.fn();
const ENV = ['GEMINI_API_KEY', 'OPENAI_API_KEY', 'PARALLEL_API_KEY', 'FAULTLINE_GROUNDING', 'FAULTLINE_PARALLEL_MODE'];
let saved: Record<string, string | undefined>;
beforeEach(() => {
  saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
  process.env.GEMINI_API_KEY = 'g';
  process.env.PARALLEL_API_KEY = 'p';
  for (const k of ['OPENAI_API_KEY', 'FAULTLINE_GROUNDING', 'FAULTLINE_PARALLEL_MODE']) delete process.env[k];
  Object.assign(sdk, { configs: [], extraction: '[]', status: 'supported', addressed: true });
  mockFetch.mockReset();
  mockFetch.mockImplementation(async () => new Response(JSON.stringify({
    search_id: 's', results: [{ url: 'https://p.example/other', title: 'Other work', excerpts: ['A 2024 page by the same organisation.'] }],
  }), { status: 200 }));
  vi.stubGlobal('fetch', mockFetch);
});
afterEach(() => {
  vi.unstubAllGlobals();
  for (const k of ENV) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

const SENTENCE = 'Forty per cent of clinics use AI triage (World Health Organization, 2024), says the AI triage clinic census, doi 10.1038/nature14539.';
const run = () => scan(SENTENCE, 'gemini', undefined, undefined, undefined, undefined, undefined, { grounding: 'parallel', doi: false } as never);
const extracted = (citation: object) => JSON.stringify([
  { id: 'c1', text: SENTENCE, type: 'fact', importance: 4 },
  { id: 'c2', text: 'World Health Organization (2024)', type: 'fact', importance: 3, citation },
]);

describe('a reference with no title and no DOI', () => {
  const UNNAMED = { authors: 'World Health Organization', year: '2024To ensure yo' };

  it('is never supported: any work by those authors would support it', async () => {
    sdk.extraction = extracted(UNNAMED);
    const result = await run();
    const v = result.verifications.c2!;
    expect(result.claims.find((c) => c.id === 'c2')!.text).toBe('A work by World Health Organization (2024) exists as cited.');
    expect(v).toMatchObject({ status: 'unverified', notCheckable: true, sources: [] });
    expect(v.explanation).toContain('without a title or a DOI');
    expect(result.verifications.c1!.status).toBe('supported');
    // Not checked: no risk, no bill, and shown as not verifiable.
    expect(result.overallRisk).toBe('low');
    expect(billableVerdictCount(result.verifications)).toBe(1);
    expect(toClaimVerdict('x', v)).toMatchObject({ unchecked_reason: 'not_verifiable' });
    // A stored result reads the same.
    expect((abstainScanWithoutSource(result) as typeof result).verifications.c2).toEqual(v);
  });

  it('still reads reference not found when the search finds nothing by those authors', async () => {
    sdk.extraction = extracted(UNNAMED);
    sdk.addressed = false;
    expect((await run()).verifications.c2).toMatchObject({ status: 'unverified', referenceNotFound: true });
  });

  it('control: with a title, or with a DOI, the verdict of the judge stands', async () => {
    for (const more of [{ title: 'AI triage clinic census' }, { doi: '10.1038/nature14539' }]) {
      sdk.extraction = extracted({ ...UNNAMED, ...more });
      expect((await run()).verifications.c2!.status).toBe('supported');
    }
  });

  it('the model is asked for the reference as written before any of its fields', async () => {
    sdk.extraction = extracted(UNNAMED);
    await run();
    const citation = sdk.configs.map((c) => c?.responseSchema?.items?.properties?.citation).find(Boolean);
    expect(citation.propertyOrdering[0]).toBe('raw');
    expect([...citation.propertyOrdering].sort()).toEqual(Object.keys(citation.properties).sort());
  });
});
