/**
 * The five kinds of miss from the 2026-12-15 founder re-test, each on new
 * wording, through the real scan() with a fixture provider (no network). Each
 * failed on the build he tested (retest-1215, de73a74), except the one marked
 * "control", which passes on both.
 */
// Validates: NEXUS N-234 follow-up, GoPMO 1.18.11.7.162 (option A, ruling Dx3 0188c66a)
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import type { Claim, Source } from '../types';
import { registerProvider } from '../providers/registry';
import { scan, extractForFullScan, splitSentences, isSourceLabel } from '../cli/scan';
import { stripAiMarkup } from '../lib/ai-markup';
import { needsContext } from '../lib/claim-context';

const NAME = 'five-misses-fixture';
let extracted: Claim[] = [];
let context: unknown = [];
let sources: Source[] = [];
let status = 'supported';
const seen = { extraction: [] as string[], context: [] as string[], judged: [] as Claim[] };
let savedKey: string | undefined;

beforeAll(() => {
  savedKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = 'fixture-unused';
  registerProvider(NAME, () => ({
    name: NAME,
    modelId: 'fixture-v1',
    extractClaims: async (text: string) => { seen.extraction.push(text); return extracted.map((c) => ({ ...c })); },
    extractContext: async (_p: string, claims: Array<{ id: string; text: string }>) => { seen.context.push(...claims.map((c) => c.text)); return context; },
    verifyClaim: async (c: Claim) => { seen.judged.push(c); return { claimId: c.id, status, explanation: 'fixture', sources: sources.map((s) => ({ ...s })) }; },
    generateCritiqueAndPrompt: async () => ({ critique: '', improvedPrompt: '' }),
  }) as never);
});
afterAll(() => { if (savedKey === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = savedKey; });
beforeEach(() => {
  extracted = []; context = []; status = 'supported';
  sources = [{ title: 'Example page', uri: 'https://example.com/a', snippet: 'Text of the example page.' }];
  seen.extraction = []; seen.context = []; seen.judged = [];
});

const fact = (id: string, text: string, extra: Partial<Claim> = {}): Claim => ({ id, text, type: 'fact', importance: 4, ...extra });

describe('1. a true share whose group is left out gets its context', () => {
  const TEXT = 'The Harbour Institute asked 420 port managers about automation. Eighty-three percent saw waiting times fall, by 12 hours on average.';

  it('scan(): the claim goes to the context call and is judged with the group that was asked', async () => {
    extracted = [fact('c1', 'The Harbour Institute asked 420 port managers about automation.'), fact('c2', 'Eighty-three percent saw waiting times fall, by 12 hours on average.')];
    context = [{ id: 'c2', subject: '420 port managers', scope: 'The Harbour Institute' }];
    await scan(TEXT, NAME);
    expect(seen.context).toEqual(['Eighty-three percent saw waiting times fall, by 12 hours on average.']);
    expect(seen.judged.find((c) => c.id === 'c2')?.context).toEqual({ subject: '420 port managers', scope: 'The Harbour Institute' });
  });
});

describe('2. citation codes an AI tool leaves behind are never checked', () => {
  const TEXT = 'Northwind shipped 40 vessels in 2025.\n\n[Northwind Fleet Register](https://example.com/fleet) genui{"citation":{"ref":"turn9view1"}}';

  it('scan(): no claim holds the code or the bare source line, and no model sees the code', async () => {
    extracted = [fact('c1', 'Northwind shipped 40 vessels in 2025.')];
    const r = await scan(TEXT, NAME);
    expect(r.claims.map((c) => c.text)).toEqual(['Northwind shipped 40 vessels in 2025.']);
    expect(seen.extraction).toHaveLength(1);
    expect(seen.extraction[0]).not.toMatch(/[-]|genui|turn9/);
  });

  it('extractForFullScan(): the same, so the code is never priced', async () => {
    extracted = [fact('c1', 'Northwind shipped 40 vessels in 2025.')];
    const e = await extractForFullScan(TEXT, NAME);
    expect(e.claims).toHaveLength(1);
    expect(e.units).toBe(1);
  });

  it('a linked statement is still a sentence to check; a linked name is not', () => {
    expect(splitSentences('[Northwind Fleet Register 2025](https://example.com/f)')).toEqual([]);
    expect(splitSentences('Source: [Northwind Fleet Register](https://example.com/f)')).toEqual([]);
    expect(splitSentences('[Northwind shipped 40 vessels](https://example.com/f)')).toHaveLength(1);
    expect(isSourceLabel('Northwind Fleet Register')).toBe(false);
  });
});

describe('3. a sentence the writer says about themselves is labelled so', () => {
  it('scan(): unverified, with first_person and speaker_own_account', async () => {
    extracted = [fact('c1', 'We run 14 kilns in our workshop.')];
    const r = await scan('We run 14 kilns in our workshop.', NAME);
    expect(r.verifications.c1.status).toBe('unverified');
    expect(r.verifications.c1.disposition?.map((d) => d.kind)).toEqual(['first_person', 'speaker_own_account']);
  });

  it('scan(): an ordinary supported claim says it rests on an independent source', async () => {
    extracted = [fact('c1', 'Northwind shipped 40 vessels in 2025.')];
    const r = await scan('Northwind shipped 40 vessels in 2025.', NAME);
    expect(r.verifications.c1.status).toBe('supported');
    expect(r.verifications.c1.disposition).toEqual([{ kind: 'independent_source' }]);
  });
});

describe('4. nothing is checked that the text does not say', () => {
  const TEXT = 'The Coastal Trust sent [1,900 letters to nine harbour offices](https://example.org/reports/2025/we-wrote-to-nine-harbours-and-few-replied) and most went unanswered.';

  it('scan(): a citation the model read out of a link address, with a made-up year, is dropped', async () => {
    extracted = [
      fact('c1', 'The Coastal Trust sent 1,900 letters to nine harbour offices and most went unanswered.'),
      fact('c2', 'The work "We wrote to nine harbours and few replied" (2024ɵrdateunknow) exists as cited.', {
        citation: { title: 'We wrote to nine harbours and few replied', year: '2024ɵrdateunknow', venue: 'Coastal Trust' },
      }),
    ];
    status = 'contradicted';
    const r = await scan(TEXT, NAME);
    expect(r.claims.some((c) => c.citation !== undefined || /exists as cited|2024/.test(c.text))).toBe(false);
    expect(r.claims.some((c) => c.id === 'c1')).toBe(true);
  });

  it('control, scan(): a reference the text really gives is still one citation claim', async () => {
    const ref = 'Okafor, N. and Lind, P. (2019). Tidal schedules for small harbours. Journal of Port Studies, 12, 44-61.';
    extracted = [fact('c1', 'The work "Tidal schedules for small harbours" by Okafor, N. and Lind, P. (2019) exists as cited.', { citation: { title: 'Tidal schedules for small harbours', authors: 'Okafor, N. and Lind, P.', year: '2019', raw: ref } })];
    const r = await scan(ref, NAME);
    expect(r.claims.map((c) => c.text)).toEqual(['The work "Tidal schedules for small harbours" by Okafor, N. and Lind, P. (2019) exists as cited.']);
  });

  const textsOf = async (text: string, claims: Claim[]): Promise<string[]> => { extracted = claims; return (await scan(text, NAME)).claims.map((c) => c.text); };

  it('scan(): a claim with an added name, figure or address becomes the sentence as written', async () => {
    const text = 'The new pier opened in spring and carries 600 passengers a day.';
    expect(await textsOf(text, [fact('c1', 'The Riverton pier opened in spring 2023 and carries 600 passengers a day.')])).toEqual([text]);
    expect(await textsOf(text, [fact('c1', 'The new pier carries 600 passengers a day (https://example.com/pier).')])).toEqual([text]);
    // A second claim from the same sentence is good: the sentence is then an unbilled re-check, not a second billed claim.
    extracted = [fact('c1', 'The Riverton pier opened in spring 2023.'), fact('c2', 'The new pier carries 600 passengers a day.')];
    const r = await scan(text, NAME);
    expect(r.claims.map((c) => c.text)).toEqual(['The new pier carries 600 passengers a day.', text]);
    expect(r.claims[1].coverageRecheck).toBe(true);
  });

  it.each([
    ['The company was founded in 2003 and has 5 plants.', 'Tesla was founded in 2003.'],
    ['It opened in 1937.', 'Alcatraz opened in 1937.'],
    ['Most of the firms expect growth in 2026.', 'Ninety percent of the firms expect growth in 2026.'],
    ['Turnover reached 5 billion dollars in 2024.', 'Turnover reached 5 million dollars in 2024.'],
  ])('scan(): an invented first word, share or size never reaches the judge: %s', async (text, claim) => {
    expect(await textsOf(text, [fact('c1', claim)])).toEqual([text]);
    expect(seen.judged.map((c) => c.text)).toEqual([text]);
  });

  it.each([
    ['The EU passed the AI Act in 2024.', 'The European Union passed the AI Act in 2024.'],
    ['The US economy grew in 2024.', 'The U.S. economy grew in 2024.'],
    ['It hired one thousand people in 2021.', 'It hired 1,000 people in 2021.'],
    ['World War II ended in 1945.', 'World War 2 ended in 1945.'],
    ['Sales reached $4.2 million in May.', 'Sales reached $4.2M in May.'],
  ])('scan(): an ordinary rewording loses no statement and fails no scan: %s', async (text, claim) => {
    const got = await textsOf(text, [fact('c1', claim)]);
    expect(got.length).toBeGreaterThan(0);
    expect(got.every((t) => t === text || t === claim)).toBe(true);
    expect(got).toContain(text);
  });

  it.each([
    ['Её офис открыт в Москве, а завод построен в Казани.', 'Офис открыт в городе Москва.'],
    ['تأسست الشركة عام ٢٠٠٣ في عمان.', 'تأسست الشركة عام 2003 في عمان.'],
    ['कंपनी की स्थापना २००३ में दिल्ली में हुई।', 'कंपनी की स्थापना 2003 में दिल्ली में हुई।'],
  ])('scan(): a claim in another script is kept: %s', async (text, claim) => {
    expect(await textsOf(text, [fact('c1', claim)])).toEqual([claim]);
  });

  it('scan(): an invented figure in another script becomes the sentence as written', async () => {
    expect(await textsOf('Её офис открыт в Москве. Завод построен в Казани.', [fact('c1', 'Её офис открыт в Москве в 1999 году.')])).toEqual(['Её офис открыт в Москве.']);
  });

  const cite = (citation: NonNullable<Claim['citation']>): Claim => fact('c9', 'x', { citation });
  it.each<[string, string, NonNullable<Claim['citation']>, string | undefined]>([
    ['invented co-authors are cut, the named one stays', 'Attention made this possible (Vaswani et al., 2017).', { authors: 'Vaswani, A., Imaginary, B., Madeup, C. et al.', year: '2017' }, 'A work by Vaswani et al. (2017) exists as cited.'],
    ['a newspaper read from the address', 'The new tariff took effect in 2025 ([source](https://www.nytimes.com/2025/tariff.html)).', { authors: 'The New York Times', year: '2025' }, undefined],
    ['a title from an address without http', 'Few replied, see example.com/reports/2025/we-wrote-to-nine-harbours for more.', { title: 'We wrote to nine harbours', year: '2025' }, undefined],
    ['a title from an address with a bracket in it', 'Few replied, see https://example.com/a(we-wrote-to-nine-harbours-2025) for more.', { title: 'We wrote to nine harbours', year: '2025' }, undefined],
    ['a domain is not a title', 'Few replied: [nature.com](https://www.nature.com/articles/171737a0).', { title: 'nature.com' }, undefined],
    ['the words of a linked sentence are not a title', 'It sent [1,900 letters to nine offices](https://example.org/a) in May.', { title: '1,900 letters to nine offices' }, undefined],
    ['a year from elsewhere in the text', `"Tides of Trade" is a good book. ${'It covers harbours. '.repeat(14)}The port opened in 1931.`, { title: 'Tides of Trade', year: '1931' }, 'The work "Tides of Trade" exists as cited.'],
    ['short surnames', 'This was shown by Wu et al. (2021).', { authors: 'Wu et al.', year: '2021' }, 'A work by Wu et al. (2021) exists as cited.'],
  ])('scan(), citation: %s', async (_name, text, citation, expected) => {
    extracted = [cite(citation), fact('c1', text)];
    const r = await scan(text, NAME);
    expect(r.claims.filter((c) => c.citation).map((c) => c.text)).toEqual(expected === undefined ? [] : [expected]);
  });

  it('scan(): an invented venue is not returned', async () => {
    extracted = [cite({ title: 'Tides of Trade', authors: 'Okafor, N.', year: '2019', venue: 'Harvard Press' })];
    const r = await scan('Okafor, N. (2019). Tides of Trade.', NAME);
    expect(r.claims.find((c) => c.citation)?.citation).toEqual({ title: 'Tides of Trade', authors: 'Okafor, N.', year: '2019' });
  });
});

describe('the text is split and cleaned without harm', () => {
  it('a list of links costs no time and is not glued to the next sentence', () => {
    const list = Array.from({ length: 400 }, (_, i) => `- [Report ${i}](https://e.com/${i})`).join('\n');
    const started = performance.now();
    expect(splitSentences(`${list}\n\nRevenue grew 40% in 2025.`).at(-1)).toBe('Revenue grew 40% in 2025.');
    isSourceLabel(`https://e.com/a${' '.repeat(5000)}word`);
    stripAiMarkup(`${' '.repeat(50_000)}x`);
    expect(performance.now() - started).toBeLessThan(1500);
  });

  it('headings, list items and blank lines end a sentence; headings are not checked', () => {
    expect(splitSentences('# Key findings\nRevenue grew 40% in 2025.\n\nOutlook for the region\n\nIt opened in 2017: https://e.org/abs/1\n\nMore reading:\n- https://e.org/a\n- [e.org](https://e.org/b)\n1. Founded by two engineers\n2. Supply chain visibility\n\nSales\nrose in May.')).toEqual([
      'Revenue grew 40% in 2025.', 'It opened in 2017: https://e.org/abs/1', 'Founded by two engineers', 'Sales\nrose in May.',
    ]);
    expect(splitSentences('[Apple Acquires Beats for $9 Billion](https://e.com/x)')).toHaveLength(1);
  });

  it('stripAiMarkup removes codes and nothing a reader sees', () => {
    const [O, C, S] = ['', '', ''];
    expect(stripAiMarkup(`Costs fell ${O}cite${S}turn0search0 last year.`)).toBe('Costs fell last year.');
    expect(stripAiMarkup(`Costs fell cite${S}turn0search0.`)).toBe('Costs fell.');
    expect(stripAiMarkup('A genui{"a":{"b":"}"}} We cut costs {{x}} here.')).toBe('A We cut costs {{x}} here.');
    expect(stripAiMarkup(`${O}product_entity${S}["turn0product1","Kindle"]${C} sells well.`)).toBe('Kindle sells well.');
    for (const t of ['می‌شود', 'क्‍ष', '👩‍🔬 works', 'I cite turning points.', 'A plain text.']) expect(stripAiMarkup(t)).toBe(t);
    expect(stripAiMarkup('Nor‌gay')).toBe('Norgay');
  });
});

describe('labels say only what is so', () => {
  it.each([['Our planet has one moon.', undefined], ['We know water boils at 100 C at sea level.', 'Water boils at 100 C at sea level.']])('scan(): %s is a general fact, judged as one', async (text, claim) => {
    extracted = [fact('c1', claim ?? text)];
    const r = await scan(text, NAME);
    expect(r.verifications.c1.status).toBe('supported');
    expect(r.verifications.c1.disposition).toEqual([{ kind: 'independent_source' }]);
  });

  it('scan(): "we know our customers ..." is still the writer speaking', async () => {
    extracted = [fact('c1', 'We know our customers save 40%.')];
    expect((await scan('We know our customers save 40%.', NAME)).verifications.c1.status).toBe('unverified');
  });

  it('scan(): a source with no page text never gives subject_not_named_in_sources', async () => {
    sources = [{ title: 'wikipedia.org', uri: 'https://vertexaisearch.example/1' }];
    extracted = [fact('c1', 'It opened in 1937.')];
    context = [{ id: 'c1', subject: 'Golden Gate Bridge' }];
    const r = await scan('Golden Gate Bridge is long. It opened in 1937.', NAME);
    expect(r.claims.find((c) => c.id === 'c1')?.context?.subject).toBe('Golden Gate Bridge');
    expect(r.verifications.c1.disposition).toEqual([{ kind: 'independent_source' }]);
  });

  it('scan(): the per-claim callback never carries the engine\'s own fields', async () => {
    extracted = [fact('c1', 'It opened in 1937.')];
    const got: Claim[] = [];
    await scan('It opened in 1937.', NAME, undefined, undefined, undefined, (c) => { got.push(c); });
    expect(got).toHaveLength(1);
    expect(got[0]).not.toHaveProperty('sourceSentences');
  });
});

describe('1b. every way a sentence leaves its subject to the paragraph', () => {
  it.each(['She won the Nobel Prize in 1903.', 'Her book sold 2 million copies.', 'He also designed the frame.', 'Opened in 1937, spanning 2.7 km.', 'Stands about 330 metres tall.', 'Was the tallest tower until 1930.', 'The bridge opened in 1937.', 'Three in four expect growth.'])('needsContext: %s', (t) => {
    expect(needsContext(t)).toBe(true);
  });
  it.each(['Marie Curie won the Nobel Prize in 1903.', 'The Golden Gate Bridge opened in 1937.', 'Revenue grew 40% in 2025.', 'Half Moon Bay has a harbour.', 'United Airlines carried 160 million people.'])('no call for: %s', (t) => {
    expect(needsContext(t)).toBe(false);
  });
});

describe('5. a finding of one named survey is judged as that survey\'s', () => {
  it('scan(): "the surveyed firms" gets the survey and the group from its paragraph', async () => {
    const text = 'A June 2025 Delmar Institute paper surveyed 610 bakeries. More than half of the surveyed firms had already raised prices.';
    extracted = [fact('c1', 'A June 2025 Delmar Institute paper surveyed 610 bakeries.'), fact('c2', 'More than half of the surveyed firms had already raised prices.')];
    context = [{ id: 'c2', subject: '610 bakeries', scope: 'A June 2025 Delmar Institute paper' }];
    const r = await scan(text, NAME);
    expect(seen.context).toContain('More than half of the surveyed firms had already raised prices.');
    expect(r.claims.find((c) => c.id === 'c2')?.context).toEqual({ subject: '610 bakeries', scope: 'A June 2025 Delmar Institute paper' });
    // The fixture's source names neither, and the label says so.
    expect(r.verifications.c2.disposition?.map((d) => d.kind)).toEqual(['subject_not_named_in_sources', 'independent_source']);
  });
});
