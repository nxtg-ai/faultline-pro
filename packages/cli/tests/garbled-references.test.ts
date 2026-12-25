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

import { guaranteeClaimPerSentence, scan } from '../cli/scan';
import { toClaimVerdict } from '../cli/verdict';
import { parseExtractedClaims } from '../providers/extraction-error';
import { mergeRepeatedCitations, sanitizeCitation } from '../lib/citation';
import { abstainScanWithoutSource, billableVerdictCount } from '../lib/verdict-guard';

const RAW = 'Hartwell, J. and Osei, P. (2021). Sleep debt and quarterly sales performance. Journal of Applied Focus, 12(3), 44-59. https://doi.org/10.5555/fl.2021.99887766';
const AUTHORS = 'Hartwell, J. and Osei, P.';
const claimOf = (citation: object) => parseExtractedClaims(JSON.stringify([{ id: 'c1', text: 'x', type: 'fact', importance: 3, citation }]))[0]!;

describe('the year of a citation is a year', () => {
  it.each([
    ['2021IndexError: ', '2021'], ['2021String', '2021'], ['2021Of course, t', '2021'], ['2024To ensure yo', '2024'], ['2017Nintype', '2017'],
    ['2017-01-01', '2017'], ['2017", ', '2017'], ['2021 dakota update: wait no, let us keep it strictly to rules', '2021'],
    ['2021a', '2021a'], [2021, '2021'], ['(2021)', '2021'], ['September 2021', '2021'], ['c. 1850', '1850'], ['1998-2005', '1998-2005'], ['1967/1992', '1967/1992'],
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

describe('what the model leaves out is never guessed from the reference', () => {
  it('a reference that prints no title gets none: its journal is not its title', () => {
    for (const raw of [
      'Abbott, B. P., et al. (2016). Physical Review Letters, 116(6), 061102. https://doi.org/10.1103/PhysRevLett.116.061102',
      'Abbott, B. P. Phys. Rev. Lett. 2016, 116, 061102. doi:10.1103/PhysRevLett.116.061102',
    ]) {
      const claim = claimOf({ raw, title: null, authors: 'Abbott, B. P.', year: '2016' });
      expect(claim.citation!.title).toBeUndefined();
      expect(claim.text).toBe('A work by Abbott, B. P. (2016), DOI 10.1103/physrevlett.116.061102 exists as cited.');
    }
  });

  it.each([
    ['Vaswani et al., 2017', 'Vaswani et al.', 'A work by Vaswani et al. (2017) exists as cited.'],
    ['LeCun, Bengio and Hinton (2017)', 'LeCun, Bengio and Hinton', 'A work by LeCun, Bengio and Hinton (2017) exists as cited.'],
    ['Marlowe v. Trident Coastal Airways', 'Marlowe v. Trident Coastal Airways', 'The work "Marlowe v. Trident Coastal Airways" (2017) exists as cited.'],
    ['In re Gault', 'In re Gault', 'The work "In re Gault" (2017) exists as cited.'],
    ['Data Protection Act 2018', 'Data Protection Act 2018', 'The work "Data Protection Act 2018" (2017) exists as cited.'],
    ['Vaswani et al.', 'Vaswani et al.', 'A work by Vaswani et al. (2017) exists as cited.'],
    ['Magna Carta', 'Magna Carta', 'The work "Magna Carta" (2017) exists as cited.'],
    ['Obama', 'Barack Obama', 'The work "Obama" by Barack Obama (2017) exists as cited.'],
    ['1984', 'Orwell, G.', 'The work "1984" by Orwell, G. (2017) exists as cited.'],
  ])('a title that only repeats the authors is no title: %s by %s', (title, authors, text) => {
    expect(claimOf({ title, authors, year: '2017' }).text).toBe(text);
  });

  it.each(['https://arxiv.org/abs/1706.03762', '[nature.com](https://www.nature.com/articles/171737a0)', 'nature.com', 'www.who.int/malaria'])(
    'an address is no title: %s', (title) => {
      expect(claimOf({ raw: title, title }).citation).toBeUndefined();
      expect(claimOf({ title, authors: 'World Health Organization', year: '2024' }).citation).toEqual({ authors: 'World Health Organization', year: '2024' });
    });

  it('a title printed as a link is its text', () => {
    expect(claimOf({ title: '[Attention Is All You Need](https://arxiv.org/abs/1706.03762)', authors: 'Vaswani et al.', year: '2017' }).text)
      .toBe('The work "Attention Is All You Need" by Vaswani et al. (2017) exists as cited.');
  });

  it.each(['Silence', 'Node.js', 'Node.js in practice', 'St. Louis', 'U.S. trade', 'E.T.'])('%s is a title', (title) => {
    expect(claimOf({ title }).citation).toEqual({ title });
  });

  it('authors are not made from a title', () => {
    expect(claimOf({ raw: 'Interpersonal skills. (2019). Harbour Press.', title: 'Interpersonal skills', year: '2019' }).citation!.authors).toBeUndefined();
  });

  it('a DOI written in the reference is used, as before', () => {
    expect(claimOf({ raw: RAW, title: 'Sleep debt and quarterly sales performance', authors: AUTHORS, year: '2021IndexError: ' }).text)
      .toBe('The work "Sleep debt and quarterly sales performance" by Hartwell, J. and Osei, P. (2021), DOI 10.5555/fl.2021.99887766 exists as cited.');
  });
});

describe('a reference whose date is no year stays a reference', () => {
  it.each(['n.d.', 'in press', 'forthcoming'])('%j', (year) => {
    expect(claimOf({ authors: 'World Health Organization', year }).text).toBe('A work by World Health Organization exists as cited.');
    expect(claimOf({ authors: 'Roe, J.', year, doi: '10.1038/nature14539' }).citation).toEqual({ authors: 'Roe, J.', doi: '10.1038/nature14539' });
  });

  it('without raw, its own line is still read as the reference and not as statements', () => {
    const line = 'World Health Organization. (n.d.). AI triage in small clinics. Geneva Press.';
    const cited = claimOf({ title: 'AI triage in small clinics', authors: 'World Health Organization', year: 'n.d.' });
    expect(guaranteeClaimPerSentence(`Clinics use AI triage.\n\nReferences\n${line}`, [cited]).filter((c) => c.coverageRecheck).map((c) => c.text)).toEqual(['Clinics use AI triage.']);
    // A body sentence that only names the work is still checked.
    const body = 'World Health Organization says AI triage in small clinics saves an hour a day.';
    expect(guaranteeClaimPerSentence(body, [cited]).some((c) => c.text === body)).toBe(true);
  });

  it('a name with no date, title or DOI is still no reference', () => {
    expect(claimOf({ authors: 'Roe, J.' }).citation).toBeUndefined();
  });
});

describe('an in-text citation of a work that has its own claim', () => {
  const work = (title: string, authors: string, year = '2020') => claimOf({ title, authors, year });
  const merged = (cited: object, ...works: Array<ReturnType<typeof claimOf>>) => mergeRepeatedCitations([claimOf(cited), ...works]).length === works.length;

  it.each([['Reyes et al.', 'Reyes, M., Lind, T., & Roe, J.'], ['Smith & Lee', 'Smith, A., & Lee, B.'], ['World Bank', 'World Bank.'], ['Alan Smith', 'Smith, A.'], ['Kim', 'Kim, J.'], ['Kuhn', 'Kuhn, Thomas S.'], ['Thomas Kuhn', 'Kuhn, Thomas S.'], ['LeCun et al.', 'LeCun, Yann, et al.']])(
    '%s adds nothing to a work by %s', (cited, authors) => {
      expect(merged({ authors: cited, year: '2020' }, work('Slow harbours', authors))).toBe(true);
    });

  it.each([['World Bank', 'World Health Organization'], ['Smith & Lee', 'Smith, A.'], ['Smith', 'Smith, A., & Lee, B.'], ['Reyes et al.', 'Reyes, M.'], ['Kim, S.', 'Kim, J.'], ['Kuhn, R.', 'Kuhn, Thomas S.'], ['Jane Kim', 'Kim, John.'], ['Smith', 'Smith, Jones, and Lee'], ['Smith & Lee', 'Smith, A., Lee, B., & Kim, C.'], ['Li', 'Lindqvist, P.']])(
    '%s is kept beside a work by %s', (cited, authors) => {
      expect(merged({ authors: cited, year: '2020' }, work('Slow harbours', authors))).toBe(false);
    });

  it('undated, it is kept: "in press" and "n.d." are not one date', () => {
    expect(merged({ authors: 'Reyes', year: 'in press' }, work('Slow harbours', 'Reyes, M.', 'n.d.'))).toBe(false);
  });

  it('a list of two names is not one person', () => {
    expect(merged({ authors: ['Smith', 'Jones'], year: '2020' }, work('Slow harbours', 'Smith, J.'))).toBe(false);
  });

  it('a work returned twice is checked once, with its DOI', () => {
    const entry = { raw: 'Kahneman, D. (2011). Thinking, fast and slow. https://doi.org/10.5555/tfs.1', title: 'Thinking, fast and slow.', authors: 'Kahneman, D.', year: '2011' };
    const short = { raw: 'Kahneman (2011)', title: 'Thinking, Fast and Slow', authors: 'Kahneman', year: '2011' };
    for (const claims of [[entry, short], [short, entry], [entry, entry]]) expect(mergeRepeatedCitations(claims.map(claimOf)).map((c) => c.citation!.doi)).toEqual(['10.5555/tfs.1']);
    for (const other of [{ ...short, year: '2012', raw: 'Kahneman (2012)' }, { ...short, title: 'Noise' }, { ...short, authors: 'Kahn', raw: 'Kahn (2011)' }, { ...short, doi: '10.5555/other' }]) {
      expect(mergeRepeatedCitations([entry, other].map(claimOf))).toHaveLength(2);
    }
  });

  it.each([
    ['C How to Program', 'Deitel, P. (2015). C How to Program. Pearson.', 'C++ How to Program', 'Deitel (2015)'],
    ['World economic outlook', 'IMF. (2015, April). World economic outlook.', 'World economic outlook', 'IMF. (2015, October). World economic outlook.'],
    ['World economic outlook', 'IMF. (2015, April). World economic outlook.', 'World economic outlook', '(IMF, 2015, October)'],
  ])('two works that only look alike are both checked: %s, %s and %s, %s', (t1, r1, t2, r2) => {
    const authors = r1.startsWith('IMF') ? ['IMF', 'IMF'] : ['Deitel, P.', 'Deitel'];
    expect(mergeRepeatedCitations([claimOf({ raw: r1, title: t1, authors: authors[0], year: '2015' }), claimOf({ raw: r2, title: t2, authors: authors[1], year: '2015' })])).toHaveLength(2);
    expect(mergeRepeatedCitations([claimOf({ raw: r1, title: t1, authors: authors[0], year: '2015' }), claimOf({ raw: '(IMF, 2015, October)', title: null, authors: 'IMF', year: '2015' })])).toHaveLength(2);
  });

  it('is kept when it fits two works, gives another year, or has a DOI of its own', () => {
    expect(merged({ authors: 'Kim', year: '2020' }, work('Tides of trade', 'Kim, J.'), work('Night cranes', 'Kim, S.'))).toBe(false);
    expect(merged({ authors: 'Kim', year: '2019' }, work('Tides of trade', 'Kim, J.'))).toBe(false);
    expect(merged({ authors: 'Kim', year: '2020', doi: '10.5555/fake.9' }, work('Tides of trade', 'Kim, J.'))).toBe(false);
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

  it('undated, it is not supported either', async () => {
    sdk.extraction = extracted({ ...UNNAMED, year: 'n.d.' });
    // This text does not call it undated, so it is no citation of the writer's; its sentence is checked.
    expect((await run()).verifications.c2).toBeUndefined();
    const undated = await scan('Clinics use AI triage (World Health Organization, n.d.).', 'gemini', undefined, undefined, undefined, undefined, undefined, { grounding: 'parallel', doi: false } as never);
    expect(undated.verifications.c2).toMatchObject({ status: 'unverified', notCheckable: true });
  });

  it('a supported reply with no usable source keeps its own reason', async () => {
    sdk.extraction = extracted(UNNAMED);
    mockFetch.mockImplementation(async () => new Response(JSON.stringify({ search_id: 's', results: [{ url: 'javascript:x', title: 't', excerpts: ['e'] }] }), { status: 200 }));
    expect((await run()).verifications.c2!.notCheckable).toBeUndefined();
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

  it('the model is asked for the reference as written first, and must give its title or null', async () => {
    sdk.extraction = extracted(UNNAMED);
    await run();
    const citation = sdk.configs.map((c) => c?.responseSchema?.items?.properties?.citation).find(Boolean);
    expect(citation.propertyOrdering[0]).toBe('raw');
    expect(citation.required).toEqual(['raw', 'title']);
    expect(citation.properties.title.nullable).toBe(true);
    expect([...citation.propertyOrdering].sort()).toEqual(Object.keys(citation.properties).sort());
  });
});

it('a whole scan: the in-text citation goes, the work and every sentence stay', async () => {
  const entry = 'Kuhn, Thomas S. (1962). The Structure of Scientific Revolutions. University of Chicago Press.';
  sdk.extraction = JSON.stringify([
    { id: 'c1', text: 'Science moves in jumps.', type: 'fact', importance: 4 },
    { id: 'c2', text: 'x', type: 'fact', importance: 3, citation: { raw: '(Kuhn, 1962)', title: null, authors: 'Kuhn', year: '1962' } },
    { id: 'c3', text: 'x', type: 'fact', importance: 3, citation: { raw: entry, title: 'The Structure of Scientific Revolutions', authors: 'Kuhn, Thomas S.', year: '1962' } },
  ]);
  const text = `Science moves in jumps (Kuhn, 1962). Funding doubled in 1970.\n\nReferences\n${entry}`;
  const result = await scan(text, 'gemini', undefined, undefined, undefined, undefined, undefined, { grounding: 'parallel', doi: false } as never);
  expect(result.claims.map((c) => c.text)).toEqual([
    'Science moves in jumps.',
    'The work "The Structure of Scientific Revolutions" by Kuhn, Thomas S. (1962) exists as cited.',
    'Funding doubled in 1970.',
  ]);
});
