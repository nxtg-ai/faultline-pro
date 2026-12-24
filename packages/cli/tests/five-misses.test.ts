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
import { groundCitation } from '../lib/citation';
import { dispositionOf } from '../lib/disposition';
import { stripAiMarkup } from '../lib/ai-markup';
import { hasFirstPersonWord, needsContext, ownLinkJudgeLine, withoutAddresses } from '../lib/claim-context';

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

describe('2b. a link is not a statement, and a sentence is not checked twice', () => {
  const texts = async (text: string, claims: string[]): Promise<string[]> => {
    extracted = claims.map((c, i) => fact(`c${i + 1}`, c));
    return (await scan(text, NAME)).claims.map((c) => c.text);
  };

  it('an address or a bare source name the model returns as a claim is left out', async () => {
    const said = ['Protein shapes can be predicted (https://example.com/a1).', 'The method was introduced in 2017: https://example.org/abs/1706.1'];
    expect(await texts(`${said.join(' ')}\n\nMore reading:\n- https://example.com/malaria\n- [example.com](https://example.com/b)\n- example.net/c`,
      ['Protein shapes can be predicted.', 'https://example.com/a1', 'The method was introduced in 2017.', 'https://example.org/abs/1706.1', 'https://example.com/malaria', '[example.com](https://example.com/b)', 'example.net/c']))
      .toEqual(['Protein shapes can be predicted.', 'The method was introduced in 2017.']);
  });

  it('a name that looks like a domain is not left out of the comparison', async () => {
    expect(await texts('Node.js grew 40% in 2025.', ['Grew 40% in 2025.'])).toContain('Node.js grew 40% in 2025.');
  });

  it('the own-link rule is about figures, so only a claim with one gets it', () => {
    for (const text of ['Sales rose 4%.', 'Ninety percent agreed.', 'Sales doubled.']) expect(ownLinkJudgeLine({ text, ownLink: true }, '')).toContain('cites its own source');
    expect(ownLinkJudgeLine({ text: 'The tool predicts protein shapes with atomic accuracy.', ownLink: true }, '')).toBe('');
    expect(ownLinkJudgeLine({ text: 'Sales rose 4%.' }, '')).toBe('');
  });

  it('a line that only names its source is not a cited work; a work named in a sentence is', async () => {
    const work = (title: string) => fact('c2', 'x', { citation: { title } });
    extracted = [fact('c1', 'Northwind shipped 40 vessels in 2025.'), work('Northwind Newsroom')];
    expect((await scan('Northwind shipped 40 vessels in 2025.\n\nSource: [Northwind Newsroom](https://example.com/n)', NAME)).claims.map((c) => c.text)).toEqual(['Northwind shipped 40 vessels in 2025.']);
    extracted = [work('The Slow Quay')];
    expect((await scan('In [The Slow Quay](https://example.com/q) the harbour is called the busiest in Europe.', NAME)).claims.map((c) => c.text)).toContain('The work "The Slow Quay" exists as cited.');
  });

  it('a linked statement the model returns stays a claim', async () => {
    const linked = '[Revenue grew 40% in 2025](https://example.com/r).';
    expect(await texts(linked, [linked])).toEqual([linked]);
  });

  it.each<[string, string, string[]]>([
    ['a dash', 'K2 is the second-highest mountain \u2014 it was first climbed in 1954.', ['K2 is the second-highest mountain.', 'It was first climbed in 1954.']],
    ['"and"', 'The plant opened in 1998 and it closed in 2020.', ['The plant opened in 1998.', 'It closed in 2020.']],
    ['a semicolon, three parts', 'Sales rose 4%; costs fell 2%; profit doubled.', ['Profit doubled.', 'Sales rose 4%.', 'Costs fell 2%.']],
  ])('a sentence split at %s into parts that hold every word of it is not checked again', async (_name, text, parts) => {
    expect(await texts(text, parts)).toEqual(parts);
  });

  it.each<[string, string, string[]]>([
    ['a condition', 'If rates fall, housing starts rise.', ['Rates fall.', 'Housing starts rise.']],
    ['a cause', 'The plant closed because demand fell.', ['The plant closed.', 'Demand fell.']],
    ['a choice', 'The plant closed or it was sold.', ['The plant closed.', 'It was sold.']],
    ['a changed figure', 'The plant opened in 1998 and it closed in 2020.', ['The plant opened in 1998.', 'It closed in 2021.']],
    ['a skipped part', 'Sales rose 4%; costs fell 2%; profit doubled.', ['Sales rose 4%.', 'Profit doubled.']],
    ['a denial', 'It is not so that the plant closed and it was sold.', ['The plant closed.', 'It was sold.']],
    ['"and" in front of the first part', 'And the plant closed in 2020.', ['The plant closed in 2020 early.']],
  ])('%s is still checked as written', async (_name, text, parts) => {
    expect(await texts(text, parts)).toContain(text);
  });

  it('a part typed opinion covers nothing', async () => {
    const text = 'The plant opened in 1998 and it closed in 2020.';
    extracted = [fact('c1', 'The plant opened in 1998.'), fact('c2', 'It closed in 2020.', { type: 'opinion' })];
    expect((await scan(text, NAME)).claims.map((c) => c.text)).toContain(text);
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
    ["I'm told turnover reached 5 billion dollars, but we don't agree.", 'Turnover reached 5 million dollars.'],
    ['Some of the firms expect growth in 2026.', 'A quarter of the firms expect growth in 2026.'],
    ['The retailer missed its sales target in 2023.', 'Target missed its sales in 2023.'],
    ['The company published a meta analysis in 2022.', 'Meta published an analysis in 2022.'],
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

  it('scan(): a replaced bullet is not lost, and a fact goes before an interpretation from the same sentence', async () => {
    expect(await textsOf('Quick facts about retail.\n\n- Amazon owns Whole Foods\n- Walmart leads in groceries', [fact('c1', 'Amazon owns Whole Foods Market.')])).toContain('Amazon owns Whole Foods');
    const text = 'The EU passed the AI Act in 2024 to protect rights.';
    extracted = [fact('i1', 'The European Union wanted to protect rights in 2024.', { type: 'interpretation' }), fact('c1', 'The European Union passed the AI Act in 2024.')];
    expect((await scan(text, NAME)).claims).toEqual([expect.objectContaining({ id: 'c1', type: 'fact', text })]);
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
    ['a year from the next sentence is not the work\'s', '[Fleet Report](https://e.com/a) lists ships. In May 2024 sales rose 4%.', { title: 'Fleet Report', year: '2024' }, 'The work "Fleet Report" exists as cited.'],
    ['a year at the end of a sentence is not the work\'s', '[Fleet Report](https://e.com/a) lists ships. Sales rose in 2024.', { title: 'Fleet Report', year: '2024' }, 'The work "Fleet Report" exists as cited.'],
    ['an address with brackets gives no title', 'See [here](https://example.com/Acme_(UK)_Annual_Report_2021) for more on this.', { title: 'Annual Report', year: '2021' }, undefined],
    ['MLA: last name first', 'LeCun, Yann, Yoshua Bengio, and Geoffrey Hinton. "Deep Learning." Nature, vol. 521, 2015, pp. 436-444.', { title: 'Deep Learning', authors: 'Yann LeCun, Yoshua Bengio, and Geoffrey Hinton', year: '2015' }, 'The work "Deep Learning" by Yann LeCun, Yoshua Bengio, and Geoffrey Hinton (2015) exists as cited.'],
    ['inline, last name first', 'People have two modes of thought (Kahneman, Daniel, 2011).', { authors: 'Daniel Kahneman', year: '2011' }, 'A work by Daniel Kahneman (2011) exists as cited.'],
    ['a first name the text does not give is cut', 'People have two modes of thought (Kahneman, 2011).', { authors: 'Daniel Kahneman', year: '2011' }, 'A work by Kahneman (2011) exists as cited.'],
    ['IEEE', '[1] Y. LeCun, Y. Bengio, and G. Hinton, "Deep learning," Nature, vol. 521, pp. 436-444, May 2015.', { title: 'Deep learning', authors: 'Y. LeCun, Y. Bengio, and G. Hinton', year: '2015' }, 'The work "Deep learning" by Y. LeCun, Y. Bengio, and G. Hinton (2015) exists as cited.'],
    ['Vancouver', 'LeCun Y, Bengio Y, Hinton G. Deep learning. Nature. 2015;521:436-44.', { title: 'Deep learning', authors: 'LeCun Y, Bengio Y, Hinton G', year: '2015' }, 'The work "Deep learning" by LeCun Y, Bengio Y, Hinton G (2015) exists as cited.'],
    ['an organisation', 'World Health Organization. (2023). World malaria report 2023.', { title: 'World malaria report 2023', authors: 'World Health Organization', year: '2023' }, 'The work "World malaria report 2023" by World Health Organization (2023) exists as cited.'],
    ...([
      ['Trees store carbon (Smith and Jones 2020).', 'Smith and Jones', '2020'], ['Trees store carbon (Krishnamurthy 2019).', 'Krishnamurthy', '2019'], ['Trees store carbon (Li 2021).', 'Li', '2021'],
      ['Trees (World Bank 2020) grow.', 'World Bank', '2020'], ['Trees store carbon (Smith et al 2020).', 'Smith et al', '2020'], ['王伟（2019）指出了这一点。', '王伟', '2019'],
      ['Trees store carbon (Lee, Kim, and Park 2021).', 'Lee, Kim, and Park', '2021'], ['Trees store carbon (van Dijk 2020).', 'van Dijk', '2020'], ['Trees store carbon (Smith 2020 p. 4).', 'Smith', '2020'],
      ['Vaswani et al. 2017 introduced the model.', 'Vaswani et al.', '2017'], ['Trees grow (Pollan, M 2006, 12).', 'Pollan, M', '2006'],
      ['As O\u2019Neil (2016) argues, models can harm.', "O'Neil", '2016'], ["Models can harm (O'Neil, 2016).", "O'Neil", '2016'], ["Models can harm (D'Souza 2016).", "D'Souza", '2016'],
      ["Kahneman's (2011) book changed economics.", 'Kahneman', '2011'], ["Kahneman and Tversky's (1979) paper changed economics.", 'Kahneman and Tversky', '1979'],
      ['Smith and Jones 2020 found this.', 'Smith and Jones', '2020'], ['Memory fades (Ebbinghaus [1885] 1913).', 'Ebbinghaus', '1913'], ['Trees  store\n  carbon (Smith  and\n Jones\n 2020).', 'Smith and Jones', '2020'],
    ].map(([text, authors, year]): [string, string, NonNullable<Claim['citation']>, string] => [`author and year: ${text}`, text!, { authors, year }, `A work by ${authors} (${year}) exists as cited.`])),
    ['a first name the text lacks, after a capitalised opening word', 'As Smith (2016) argues, models harm.', { authors: 'John Smith', year: '2016' }, 'A work by Smith (2016) exists as cited.'],
    ['a longer name is someone else', 'As Jones Smith (2016) argues, models harm.', { authors: 'John Smith', year: '2016' }, undefined],
    ['Harvard', 'Pollan, M 2006, The dilemma, Penguin, New York.', { title: 'The dilemma', authors: 'Pollan, M', year: '2006' }, 'The work "The dilemma" by Pollan, M (2006) exists as cited.'],
    ['Harvard, two initials together', 'Pollan, MK 2006, The dilemma, Penguin, New York.', { title: 'The dilemma', authors: 'Pollan, MK', year: '2006' }, 'The work "The dilemma" by Pollan, MK (2006) exists as cited.'],
    ['Harvard, a quoted title', "Pollan, M 2006 'The dilemma', Penguin, New York.", { title: 'The dilemma', authors: 'Pollan, M', year: '2006' }, 'The work "The dilemma" by Pollan, M (2006) exists as cited.'],
    ...['Per', 'Following', 'Yet', 'Professor'].map((word): [string, string, NonNullable<Claim['citation']>, string] => [`a first name the text lacks, after ${word}`, `${word} Smith (2016) models harm.`, { authors: 'John Smith', year: '2016' }, 'A work by Smith (2016) exists as cited.']),
    ['the first word of a longer name is someone else', 'See Smith Barney (2016) on fees.', { authors: 'John Smith', year: '2016' }, undefined],
    ['a numbered person and a year', 'Pope Leo X 1521, a Medici, died.', { authors: 'Leo', year: '1521' }, undefined],
    ['a product with a letter and a year', 'The Tesla Model S 2012, a sedan, sold well.', { authors: 'Tesla Model', year: '2012' }, undefined],
    ['a name and a year in an ordinary sentence', 'Toyota 2024 sales rose 4%.', { authors: 'Toyota', year: '2024' }, undefined],
    ['a place and a year in an ordinary sentence', 'In Paris 2024, athletes won medals.', { authors: 'Paris', year: '2024' }, undefined],
    ['an organisation is never cut to its last word', 'The World Trade Organization (2020) reports growth.', { authors: 'World Health Organization', year: '2020' }, undefined],
    ['short surnames', 'This was shown by Wu et al. (2021).', { authors: 'Wu et al.', year: '2021' }, 'A work by Wu et al. (2021) exists as cited.'],
  ])('scan(), citation: %s', async (_name, text, citation, expected) => {
    extracted = [cite(citation), fact('c1', text)];
    const r = await scan(text, NAME);
    expect(r.claims.filter((c) => c.citation).map((c) => c.text)).toEqual(expected === undefined ? [] : [expected]);
  });

  it('scan(): an invented venue is not returned', async () => {
    extracted = [cite({ title: 'Tides of Trade', authors: 'Okafor, N.', year: '2019', venue: 'Harvard Press' })];
    const r = await scan('Okafor, N. (2019). Tides of Trade.', NAME);
    expect(r.claims.find((c) => c.citation)?.citation).toEqual({ title: 'Tides of Trade', authors: 'Okafor, N.', year: '2019', raw: 'Okafor, N. (2019). Tides of Trade.' });
  });
});

describe('the text is split and cleaned without harm', () => {
  it('a list of links costs no time and is not glued to the next sentence', () => {
    const list = Array.from({ length: 400 }, (_, i) => `- [Report ${i}](https://e.com/${i})`).join('\n');
    const started = performance.now();
    expect(splitSentences(`${list}\n\nRevenue grew 40% in 2025.`).at(-1)).toBe('Revenue grew 40% in 2025.');
    isSourceLabel(`https://e.com/a${' '.repeat(5000)}word`);
    stripAiMarkup(`${' '.repeat(50_000)}x`);
    expect(performance.now() - started).toBeLessThan(4000);
  });

  it.each([['](', 25_000], ['[](', 16_000], ['[', 50_000], ['[a', 25_000], ['](a(', 12_000], ['👩\u200D', 1], ['\u200D', 50_000], ['a.', 25_000], ['As ', 16_000], ['our ', 12_000]])('hostile text %j is read in time', (piece, n) => {
    const text = piece === '👩\u200D' ? `👩${'\u200D'.repeat(50_000)}` : piece.repeat(n);
    const started = performance.now();
    const clean = stripAiMarkup(text);
    splitSentences(clean);
    needsContext(clean);
    hasFirstPersonWord(clean);
    withoutAddresses(clean);
    expect(performance.now() - started).toBeLessThan(4000);
  });

  it.each([' ', '\n', ' (', ' A', ' et', ', '])('groundCitation: a name before 45,000 characters of %j is read in time', (piece) => {
    const text = `Trees store carbon (Smith, 2020). Smith${piece.repeat(45_000 / piece.length)}agreed. "Tides`;
    const started = performance.now();
    for (const authors of ['Smith', 'Anna Smith', 'Smith, J. and Jones, K. et al.']) groundCitation({ title: 'Tides of Trade', authors, year: '2020', raw: 'Smith, 2020' }, text);
    expect(performance.now() - started).toBeLessThan(4000);
  });

  it('statements with no full stop are checked, in lists too', () => {
    expect(splitSentences('The study ran in 2024.\n\n- Aspirin prevents cancer\n- Vaccines cause autism\n- Sales doubled\n- Walmart leads in groceries')).toEqual(['The study ran in 2024.', 'Aspirin prevents cancer', 'Vaccines cause autism', 'Sales doubled', 'Walmart leads in groceries']);
    for (const t of ['World War II began in 1941', 'Shakespeare wrote Macbeth', 'The vaccine works']) expect(splitSentences(`${t}\n\nOslo is in Norway.`)).toEqual([t, 'Oslo is in Norway.']);
    expect(splitSentences('Oslo is in Norway.\n\n- Shakespeare wrote Macbeth')).toHaveLength(2);
    expect(splitSentences('Notes:\n1. Sales in the north grew\nby 5% in 2025\n2. Sales in the south fell')).toEqual(['Sales in the north grew\nby 5% in 2025', 'Sales in the south fell']);
    expect(splitSentences('The plan failed\n\nIt was dropped in May.')).toEqual(['The plan failed', 'It was dropped in May.']);
  });

  it.each([
    ['Exports in the years 2020\n- 2024 rose by 40%.', ['Exports in the years 2020\n- 2024 rose by 40%.']],
    ['Temperatures fell to\n- 40 degrees in Oslo last night.', ['Temperatures fell to\n- 40 degrees in Oslo last night.']],
    ['The index rose to\n45. Analysts cheered the news.', ['The index rose to\n45.', 'Analysts cheered the news.']],
    ['Der Vertrag endet am\n31. Dezember 2024 und wird nicht verlängert.', ['Der Vertrag endet am\n31. Dezember 2024 und wird nicht verlängert.']],
    ['1. Marchetti opened the plant for good.', ['Marchetti opened the plant for good.']],
    ['1. January 2025 the plant closed for good.', ['1. January 2025 the plant closed for good.']],
  ])('hard-wrapped text keeps its figures: %j', (text, sentences) => {
    expect(splitSentences(text)).toEqual(sentences);
  });

  it('Chinese text after an address is still there', () => {
    expect(withoutAddresses('见https://example.com/a，2024年营收增长40%。')).toContain('2024年营收增长40%');
  });

  it('a heading that asks or announces is not a statement; one that states something is', () => {
    for (const heading of ['# Generative AI at work: where things stand', '## How companies use agents', 'What leaders expect', '## Why pilots fail', '# The cloud \u2014 what it costs firms']) {
      expect(splitSentences(`${heading}\n\nRevenue grew 40% in 2025.`)).toEqual(['Revenue grew 40% in 2025.']);
    }
    for (const line of ['## Aspirin prevents strokes', '## When rates rise, demand falls', '## Costs rose: how firms reacted']) {
      expect(splitSentences(`${line}\n\nRevenue grew 40% in 2025.`)).toHaveLength(2);
    }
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
  it.each([['Our planet has one moon.', undefined], ['We all know water boils at 100 C at sea level.', 'Water boils at 100 C at sea level.']])('scan(): %s is a general fact, judged as one', async (text, claim) => {
    extracted = [fact('c1', claim ?? text)];
    const r = await scan(text, NAME);
    expect(r.verifications.c1.status).toBe('supported');
    expect(r.verifications.c1.disposition).toEqual([{ kind: 'independent_source' }]);
  });

  it.each(['We know our customers save 40%.', 'Our climate fund invested $2 billion in 2023.', 'Our climate and energy fund invested $2 billion in 2023.', 'Our brain and spine clinic treated 4,000 patients in 2024.', 'Our body of work includes 40 films.', 'Our Earth observation satellites cover 90% of land.', 'Our world tour sold 1 million tickets.', 'Our body shop repaired 400 cars.', 'We know how to build turbines and shipped 300 in 2024.', 'We now know the drug cured 30 of 40 patients in the trial.'])('scan(): %s is the writer speaking', async (text) => {
    extracted = [fact('c1', text)];
    status = 'contradicted';
    const v = (await scan(text, NAME)).verifications.c1;
    expect(v.status).toBe('unverified');
    expect(v.disposition?.map((d) => d.kind)).toEqual(['first_person', 'speaker_own_account']);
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

describe('1c. a sentence that opens with "that" or "it" is read with the sentence before it', () => {
  const TEXT = "The Harbour Institute's 2024 survey asked 420 port managers. In it, 76% said they use cranes run by software. That was up from 70% the year before.\n\nThat was a record.";
  const claims = (): Claim[] => [fact('c1', "The Harbour Institute's 2024 survey asked 420 port managers."), fact('c2', '76% said they use cranes run by software.'), fact('c3', 'That was up from 70% the year before.'), fact('c4', 'That was a record.')];
  const judged = (id: string) => seen.judged.find((c) => c.id === id)?.context;

  it('when the model finds no subject, the sentence before it is the scope, with that sentence\'s own scope', async () => {
    extracted = claims();
    context = [{ id: 'c2', subject: '420 port managers', scope: "The Harbour Institute's 2024 survey" }, { id: 'c3', time: 'the year before' }];
    await scan(TEXT, NAME);
    expect(judged('c3')).toEqual({ time: 'the year before', scope: "The Harbour Institute's 2024 survey; In it, 76% said they use cranes run by software." });
    // A new paragraph: nothing before it in its own.
    expect(judged('c4')).toBeUndefined();
  });

  it('a subject the model found is kept, and only the survey is added to it', async () => {
    extracted = claims();
    context = [{ id: 'c3', subject: 'cranes run by software' }];
    await scan(TEXT, NAME);
    expect(judged('c3')).toEqual({ subject: 'cranes run by software', scope: "The Harbour Institute's 2024 survey asked 420 port managers." });
  });

  it('a first-person sentence never gets one: the scope is not who is speaking', async () => {
    const text = 'Dana Reed ran the port. It paid me well for our work.';
    extracted = [fact('c1', 'Dana Reed ran the port.'), fact('c2', 'It paid me well for our work.')];
    context = [];
    await scan(text, NAME);
    expect(judged('c2')).toBeUndefined();
  });
});

describe('1d. a reworded claim is checked in the writer\'s words, with its context', () => {
  const TEXT = "The Harbour Institute's 2024 survey asked 420 port managers. In it, 76% said they use cranes run by software. That was up from 70% the year before. Ninety-one percent said the cranes pay for themselves.";
  const SCOPE = "The Harbour Institute's 2024 survey";
  const texts = async (text: string, claims: Claim[]): Promise<string[]> => {
    extracted = claims;
    return (await scan(text, NAME)).claims.map((c) => c.text);
  };

  it('a claim that only rewords its sentence becomes that sentence: checked once, with the survey it belongs to', async () => {
    context = [{ id: 'c4', subject: 'port managers', scope: SCOPE }];
    expect(await texts(TEXT, [fact('c1', "The Harbour Institute's 2024 survey asked 420 port managers."), fact('c2', '76% of managers said they use cranes run by software.'), fact('c3', 'That was up from 70% the year before.'), fact('c4', 'Ninety-one percent of port managers said the cranes pay for themselves.')]))
      .toEqual(["The Harbour Institute's 2024 survey asked 420 port managers.", 'In it, 76% said they use cranes run by software.', 'That was up from 70% the year before.', 'Ninety-one percent said the cranes pay for themselves.']);
    expect(seen.judged).toHaveLength(4);
    expect(seen.judged.find((c) => c.id === 'c4')?.context).toEqual({ subject: 'port managers', scope: SCOPE });
  });

  it('a claim no sentence can be told for still goes to the context call of its paragraph', async () => {
    const reworded = 'The share of managers with cranes run by software was up from 70% the year before.';
    context = [{ id: 'c1', scope: SCOPE }];
    await texts(TEXT, [fact('c1', reworded)]);
    expect(seen.context).toContain(reworded);
    expect(seen.judged.find((c) => c.id === 'c1')?.context).toEqual({ scope: SCOPE });
  });

  it('two paragraphs that fit a reworded claim equally well give it no context', async () => {
    const reworded = 'The managers said software cranes save money.';
    await texts('Software cranes, the managers said, will save them money.\n\nMoney, the managers said: software cranes save it.', [fact('c1', reworded)]);
    expect(seen.context).not.toContain(reworded);
  });

  it('a changed figure is put right by the writer\'s sentence', async () => {
    expect(await texts('The port must report a spill to the agency within 90 hours.', [fact('c1', 'The port must report a spill to the agency within 90 days.')]))
      .toEqual(['The port must report a spill to the agency within 90 hours.']);
  });

  it('two claims from one sentence both stay, and the sentence is checked as written', async () => {
    const text = 'The port of Oslo handled 40 ships and lost 3 cranes in the storm.';
    const parts = ['The port of Oslo handled 40 ships.', 'The port of Oslo lost 3 cranes in the storm.'];
    expect(await texts(text, parts.map((p, i) => fact(`c${i}`, p)))).toEqual([...parts, text]);
  });

  it('a claim that names who a pronoun means stays, with its sentence beside it', async () => {
    const text = 'Dana Reed joined the port in 2019. She built the first software crane there.';
    expect(await texts(text, [fact('c1', 'Dana Reed joined the port in 2019.'), fact('c2', 'Dana Reed built the first crane at the port.')]))
      .toEqual(['Dana Reed joined the port in 2019.', 'Dana Reed built the first crane at the port.', 'She built the first software crane there.']);
  });

  it('a claim that holds only a small part of a long sentence stays, with the sentence beside it', async () => {
    const text = 'The port handled 40 ships in May, opened a second terminal in June, hired ninety crane drivers and closed its old warehouse near the river.';
    expect(await texts(text, [fact('c1', 'The port hired ninety crane drivers.')])).toEqual(['The port hired ninety crane drivers.', text]);
  });

  it('a claim taken from an opinion keeps its own words', async () => {
    const claim = 'The new cranes are lovely to look at.';
    expect(await texts('The port opened in 1998. I think the new cranes are lovely to look at.', [fact('c1', 'The port opened in 1998.'), fact('c2', claim)])).toContain(claim);
  });
});

describe('1f. a finding keeps the survey or report it belongs to', () => {
  const SURVEY = "The Harbour Institute's 2024 survey";
  const INTRO = `${SURVEY} asked 420 port managers.`;
  const judge = async (text: string, claims: string[], fields: unknown): Promise<Map<string, Claim['context']>> => {
    extracted = claims.map((c, i) => fact(`c${i + 1}`, c));
    context = fields;
    await scan(text, NAME);
    return new Map(seen.judged.map((c) => [c.text, c.context]));
  };

  it('a list after a blank line belongs to the paragraph that opens it', async () => {
    const got = await judge(`${INTRO}\n\n- Most of them use it for cranes.\n- Only 12 percent have seen harm from it.`,
      [INTRO, 'Most of them use it for cranes.', 'Only 12 percent have seen harm from it.'], [{ id: 'c3', scope: SURVEY }]);
    expect(got.get('Only 12 percent have seen harm from it.')).toEqual({ scope: SURVEY });
    // The call gave nothing for this one: the sentence before it says what "it" is about.
    expect(got.get('Most of them use it for cranes.')).toEqual({ scope: INTRO });
  });

  it('a heading and a new paragraph still end what a sentence may lean on', async () => {
    const got = await judge(`${INTRO}\n\n## Costs\n\nIt fell in May.`, [INTRO, 'It fell in May.'], [{ id: 'c2', scope: SURVEY }]);
    expect(got.get('It fell in May.')).toBeUndefined();
  });

  it('a subject that only repeats the claim is no context; the sentences before it are, one after the other', async () => {
    const got = await judge(`${INTRO} The report covered nine ports. It was run by Lind Research.`,
      [INTRO, 'The report covered nine ports.', 'It was run by Lind Research.'], [{ id: 'c2', subject: 'The report' }, { id: 'c3', subject: 'It' }]);
    expect(got.get('The report covered nine ports.')).toEqual({ scope: INTRO });
    expect(got.get('It was run by Lind Research.')).toEqual({ scope: `${INTRO}; The report covered nine ports.` });
  });

  it('a sentence that names what its own "it" means gets no other sentence as its scope', async () => {
    const hill = 'Dana Reed and Ann Lind reached the top on 29 May.';
    const k2 = 'K2 is the second-highest mountain \u2014 it was first climbed in 1954.';
    const got = await judge(`${hill} ${k2}`, [hill, k2], []);
    expect(got.get(k2)).toBeUndefined();
  });

  it('a subject that only points is no context; what the sentence before was about is carried on', async () => {
    const [a, b, c] = ['Dana Reed worked on the frame of the Liberty Arch.', 'That arch was dedicated in 1886.', 'It stands in Oslo Harbour.'] as const;
    const got = await judge(`${a} ${b} ${c}`, [a, b, c], [{ id: 'c2', subject: 'the Liberty Arch' }, { id: 'c3', subject: 'That arch' }]);
    expect(got.get(b)).toEqual({ subject: 'the Liberty Arch' });
    expect(got.get(c)).toEqual({ scope: `the Liberty Arch; ${b}` });
  });

  it('a comparison or a figure in a paragraph about a named report is asked about, though it holds no pronoun', async () => {
    const claim = 'Rotterdam had the lowest average delay of any port.';
    const got = await judge(`${INTRO} ${claim}`, [INTRO, claim], [{ id: 'c2', scope: SURVEY }]);
    expect(seen.context).toEqual([claim]);
    expect(got.get(claim)).toEqual({ scope: SURVEY });
  });

  it('a figure that points back keeps the report named before it, also when the call gives only a subject', async () => {
    const report = "Lind Research's Cost of Waiting Report 2024 put the average delay at 48 hours.";
    const rise = 'That was a 10% rise over the year before.';
    const got = await judge(`${report} ${rise}`, [report, rise], [{ id: 'c2', subject: 'the average delay' }]);
    expect(got.get(rise)).toEqual({ subject: 'the average delay', scope: "Lind Research's Cost of Waiting Report 2024" });
    // No report, or nothing found: the subject is enough, and the sentence before it is not pushed in.
    const plain = await judge('The Harbour Bridge was dedicated in 1886. It stands 90 metres tall.', ['The Harbour Bridge was dedicated in 1886.', 'It stands 90 metres tall.'], [{ id: 'c2', subject: 'The Harbour Bridge' }]);
    expect(plain.get('It stands 90 metres tall.')).toEqual({ subject: 'The Harbour Bridge' });
    // A report named only after the sentence is not what it points back to.
    const after = await judge(`Delays grew. That was a 10% rise. ${report}`, ['Delays grew.', 'That was a 10% rise.', report], [{ id: 'c2', subject: 'Delays' }]);
    expect(after.get('That was a 10% rise.')).toEqual({ subject: 'Delays' });
  });

  it('a claim keeps who said it: "As Lind argues, ..." is not checked as a plain fact', async () => {
    for (const [sentence, claim] of [
      ['As Lind (2011) argues, ports rely on two kinds of trade.', 'Ports rely on two kinds of trade.'],
      ['According to Okafor and Lind (2021), night work doubles mooring errors.', 'Night work doubles mooring errors.'],
      ['In a 2023 study by Lind Research, night work doubled mooring errors.', 'Night work doubled mooring errors.'],
    ] as const) {
      extracted = [fact('c1', claim)];
      expect((await scan(sentence, NAME)).claims.map((c) => c.text)).toEqual([sentence]);
    }
    // Not an attribution: the condition is said by no claim, so the sentence is checked beside it.
    extracted = [fact('c1', 'Ports rely on trade.')];
    expect((await scan('As demand falls, ports rely on trade.', NAME)).claims.map((c) => c.text)).toEqual(['Ports rely on trade.', 'As demand falls, ports rely on trade.']);
  });

  it('a subject is named by a source that holds all its words, in any order', () => {
    const named = (subject: string, snippet: string) => dispositionOf({ ...fact('c1', 'It rose 10%.'), context: { subject } }, { claimId: 'c1', status: 'supported', explanation: '', sources: [{ title: 't', uri: 'https://e.org', snippet }] })!.map((d) => d.kind);
    expect(named("Lind's Cost of Waiting Report 2024", 'The 2024 Cost of Waiting Report by Lind found ...')).toEqual(['independent_source']);
    expect(named('Brazil is the largest producer of coffee, followed by Vietnam', 'Brazil and Vietnam grow 53%.')).toEqual(['independent_source']);
    expect(named('Dana Reed', 'A page about someone called Reed.')).toEqual(['subject_not_named_in_sources', 'independent_source']);
  });

  it('a plain statement there, or a comparison in a paragraph that names no report, is not', async () => {
    await judge(`${INTRO} Rotterdam lies in the Netherlands.`, [INTRO, 'Rotterdam lies in the Netherlands.'], []);
    await judge('Oslo is a port. Rotterdam had the lowest average delay of any port.', ['Oslo is a port.', 'Rotterdam had the lowest average delay of any port.'], []);
    expect(seen.context).toEqual([]);
  });
});

describe('4b. a reference-list entry is one claim, whatever the model leaves out', () => {
  const LIST = 'Ports lose time to weather.\n\nReferences\nOkafor, N., & Lind, T. (2019). Weather and Waiting at Sea. Harbour Press.\nOpen Port Group (2015). How long do ships wait? Port Studies, 4(2), 88-104.\n3. Reyes, M. (2020a). The Slow Quay. Journal of Applied Moorings, 14(2).';
  const run = async (claims: Claim[], text = LIST): Promise<string[]> => {
    extracted = [fact('c1', 'Ports lose time to weather.'), ...claims];
    return (await scan(text, NAME)).claims.map((c) => c.text);
  };
  const ALL = [
    'Ports lose time to weather.',
    'The work "Weather and Waiting at Sea" by Okafor, N., & Lind, T. (2019) exists as cited.',
    'The work "How long do ships wait?" by Open Port Group (2015) exists as cited.',
    'The work "The Slow Quay" by Reyes, M. (2020a) exists as cited.',
  ];

  it('a missing title or author comes from the entry itself, and no piece of the entry is checked alone', async () => {
    expect(await run([
      fact('c2', 'x', { citation: { authors: 'Okafor, N., & Lind, T.', year: '2019' } }),
      fact('c3', 'x', { citation: { title: 'How long do ships wait?', year: '2015' } }),
      fact('c4', 'x', { citation: { authors: 'Reyes, M.', year: '2020a', raw: 'Reyes, M. (2020a).' } }),
    ])).toEqual(ALL);
  });

  it('an entry the model left out is checked as a work, unbilled', async () => {
    extracted = [fact('c1', 'Ports lose time to weather.')];
    const r = await scan(LIST, NAME);
    expect(r.claims.map((c) => c.text)).toEqual(ALL);
    expect(r.claims.slice(1).every((c) => c.coverageRecheck === true && c.citation !== undefined)).toBe(true);
    expect(new Set(r.claims.map((c) => c.id)).size).toBe(4);
  });

  it('a sentence of the text is never taken for an entry', async () => {
    for (const text of ['Okafor (2019). The port closed in May.', 'In May (2019). The port closed again.', 'Weather was bad (2019). The port of Oslo closed.']) {
      extracted = [];
      extracted = [fact('c1', text.split('. ')[1]!)];
      expect((await scan(text, NAME)).claims.some((c) => c.citation !== undefined)).toBe(false);
    }
  });

  it('a claim that leaves out only a cited author and year holds its sentence', async () => {
    const cited = fact('c2', 'x', { citation: { authors: 'Okafor et al.', year: '2019' } });
    expect(await run([cited], 'Ports lose time to weather (Okafor et al., 2019).')).toEqual(['Ports lose time to weather.', 'A work by Okafor et al. (2019) exists as cited.']);
    // Nobody checks the work: the sentence is checked with it.
    expect(await run([], 'Ports lose time to weather (Okafor et al., 2019).')).toContain('Ports lose time to weather (Okafor et al., 2019).');
    // The bracket is part of what is said here.
    expect(await run([], 'Ports lose time to weather (up from 4% in 2019).')).toContain('Ports lose time to weather (up from 4% in 2019).');
  });
});

describe('1e. a claim that only says who "it" is does not double its sentence', () => {
  const run = async (text: string, claims: string[]): Promise<string[]> => {
    extracted = claims.map((c, i) => fact(`c${i + 1}`, c));
    return (await scan(text, NAME)).claims.map((c) => c.text);
  };
  const FIRST = 'The Harbour Bridge was completed in 1932.';

  it.each([
    ['It is located in Sydney.', 'The Harbour Bridge is located in Sydney.'],
    ['Its deck carries eight lanes.', "The Harbour Bridge's deck carries eight lanes."],
    ['The city paid for it in 1988.', 'The city paid for the Harbour Bridge in 1988.'],
    ['That bridge is the widest of its kind.', 'The Harbour Bridge is the widest of its kind.'],
  ])('%s', async (sentence, claim) => {
    expect(await run(`${FIRST} ${sentence}`, [FIRST, claim])).toEqual([FIRST, claim]);
  });

  it.each([
    ['a changed figure', 'It carries eight lanes.', 'The Harbour Bridge carries six lanes.'],
    ['a dropped word', 'It is not located in Oslo.', 'The Harbour Bridge is located in Oslo.'],
    ['an added statement', 'It is located in Sydney.', 'The Harbour Bridge was completed in 1932 and paid for by the city and is located in Sydney.'],
  ])('%s: the sentence is still checked as written', async (_name, sentence, claim) => {
    expect(await run(`${FIRST} ${sentence}`, [FIRST, claim])).toContain(sentence);
  });
});

describe('second review, 2026-12-24: every input it broke', () => {
  const texts = async (text: string, claims: Array<string | Claim>): Promise<string[]> => {
    extracted = claims.map((c, i) => (typeof c === 'string' ? fact(`c${i + 1}`, c) : c));
    return (await scan(text, NAME)).claims.map((c) => c.text);
  };
  const contextOf = (text: string) => seen.judged.find((c) => c.text === text)?.context;

  it.each([
    ['The bridge opened to traffic (March 1932).', 'The bridge opened to traffic.'],
    ['Output rose 5% (Germany 2019; it fell 8% in 2020).', 'Output rose 5%.'],
    ['The merger closed (May 2019, after regulators fined both firms $40 million).', 'The merger closed.'],
    ['The treaty was signed (Paris, 2019).', 'The treaty was signed.'],
  ])('a fact in brackets is not dropped: %s', async (sentence, claim) => {
    expect(await texts(sentence, [claim])).toContain(sentence);
  });

  it('a claim that names who "it" is keeps the name, also across a paragraph or a heading', async () => {
    const named = 'The Harbour Bridge is located in Sydney.';
    expect(await texts('The Harbour Bridge was completed in 1932.\n\nIt is located in Sydney.', ['The Harbour Bridge was completed in 1932.', named])).toEqual(['The Harbour Bridge was completed in 1932.', named]);
    expect(await texts('# Marie Curie\n\nShe won the Nobel Prize in Physics in 1903.', ['Marie Curie won the Nobel Prize in Physics in 1903.'])).toEqual(['Marie Curie won the Nobel Prize in Physics in 1903.']);
  });

  it('a name from far away does not stand for "it": the sentence is checked too', async () => {
    const filler = Array.from({ length: 30 }, (_, i) => `Ferry ${i + 10} left the quay before noon.`);
    const text = ['Oslo Harbour opened in 1932.', ...filler, 'It is located in Sydney.'].join(' ');
    expect(await texts(text, ['Oslo Harbour opened in 1932.', ...filler, 'Oslo Harbour is located in Sydney.'])).toContain('It is located in Sydney.');
  });

  it('a report is not pushed onto a sentence about something else, nor the wrong one onto a later finding', async () => {
    const s = "The Harbour Institute's 2024 survey asked 420 managers.";
    context = [{ id: 'c3', subject: 'The Golden Gate Bridge' }];
    await texts(`${s} The Golden Gate Bridge opened in 1937. It is 2.7 km long.`, [s, 'The Golden Gate Bridge opened in 1937.', 'It is 2.7 km long.']);
    expect(contextOf('It is 2.7 km long.')).toEqual({ subject: 'The Golden Gate Bridge' });
    context = [{ id: 'c3', subject: 'adoption' }];
    const d = "Deloitte's 2023 survey put adoption at 40%.";
    await texts(`${d} A later poll by Gallup found 55%. That was up from 30% in 2021.`, [d, 'A later poll by Gallup found 55%.', 'That was up from 30% in 2021.']);
    expect(contextOf('That was up from 30% in 2021.')).toEqual({ subject: 'adoption' });
  });

  it('a sentence whose "its" is its own subject\'s gets no scope from the sentence before', async () => {
    const seahorse = 'The male seahorse carries its young for up to 45 days.';
    context = [];
    await texts(`Rome fell in 476. ${seahorse}`, ['Rome fell in 476.', seahorse]);
    expect(contextOf(seahorse)).toBeUndefined();
  });

  it.each(['Additionally, it employs 500 people.', 'In March it fell 5%.', 'Despite this, it lost 40 ships.', 'On Monday, they closed the quay.'])('an opening word is not a name: %s', async (claim) => {
    const before = 'Northwind Rail reported a record season.';
    context = [];
    await texts(`${before} ${claim}`, [before, claim]);
    expect(contextOf(claim)).toEqual({ scope: before });
  });

  it('a citation takes only its own entry', async () => {
    const list = (...lines: string[]) => `Ports lose time.\n\nReferences\n${lines.join('\n')}`;
    const cite = (authors: string, year = '2020') => fact('c2', 'x', { citation: { authors, year } });
    expect(await texts(list('Lindqvist, P. (2020). Slow harbours. Quay Press.').replace('time.', 'time (Li, 2020).'), ['Ports lose time.', cite('Li')]))
      .toEqual(expect.arrayContaining(['A work by Li (2020) exists as cited.', 'The work "Slow harbours" by Lindqvist, P. (2020) exists as cited.']));
    const kims = list('Kim, J. (2020). Tides of trade. Quay Press.', 'Kim, S. (2020). Night cranes. Quay Press.');
    const both = ['The work "Tides of trade" by Kim, J. (2020) exists as cited.', 'The work "Night cranes" by Kim, S. (2020) exists as cited.'];
    expect((await texts(kims, ['Ports lose time.', cite('Kim, S.')])).slice(1).sort()).toEqual([...both].sort());
    // "(Kim, 2020)" may be either: it gets no title.
    expect(await texts(kims, ['Ports lose time.', cite('Kim')])).toEqual(expect.arrayContaining(['A work by Kim (2020) exists as cited.', ...both]));
  });

  it.each([
    ['Reyes, M. (2020). The St. Louis fair. Quay Press.', 'The work "The St. Louis fair" by Reyes, M. (2020) exists as cited.'],
    ['Reyes, M. (2020). U.S. monetary policy rules. Quay Press.', 'The work "U.S. monetary policy rules" by Reyes, M. (2020) exists as cited.'],
    ['Reyes, M. (2020). What works? Evidence from six trials. Quay Press.', 'The work "What works? Evidence from six trials" by Reyes, M. (2020) exists as cited.'],
    ['Reyes, M. (2020). How long do ships wait? Port Studies, 4(2), 88-104.', 'The work "How long do ships wait?" by Reyes, M. (2020) exists as cited.'],
    // Where the title ends cannot be told: none is given, and no piece is checked alone.
    ['Reyes, M. (2020). The state of AI. Quay Press.', 'A work by Reyes, M. (2020) exists as cited.'],
    ['Reyes, M. (2020). What works? Quay Press.', 'A work by Reyes, M. (2020) exists as cited.'],
  ])('a title is whole or not given: %s', async (entry, claim) => {
    expect(await texts(`Ports lose time.\n\nReferences\n${entry}`, ['Ports lose time.'])).toEqual(['Ports lose time.', claim]);
  });

  it.each([
    ['Samsung shipped 226 million phones in 2023.', 'In its 2023 fiscal year, Apple sold 231 million iPhones.'],
    ['Samsung cut prices in 2023.', 'This year Apple sold 5 million Macs.'],
    ['Newton published the Principia in 1687.', 'In his 1905 paper, Einstein explained the photoelectric effect.'],
    ['OPEC cut output in 2023.', 'For their part, US producers pumped 13 million barrels a day.'],
    ['Samsung cut prices in 2023.', 'That summer the port of Oslo closed.'],
  ])('a word that points forward does not take the sentence before: %s %s', async (before, claim) => {
    context = [];
    await texts(`${before} ${claim}`, [before, claim]);
    expect(contextOf(claim)).toBeUndefined();
  });

  it.each([['In it, 76% said yes.'], ['This year it sold 5 million cranes.'], ['Its population is 5.5 million.'], ['It was run by the Lind Institute.'], ['Of these, 12 percent closed.']])('one that points back does: %s', async (claim) => {
    const before = 'Northwind Rail asked 400 ports in 2023.';
    context = [];
    await texts(`${before} ${claim}`, [before, claim]);
    expect(contextOf(claim)).toEqual({ scope: before });
  });

  it.each([
    ['Tesla published its 2023 Impact Report in May.', 'It employs 140,000 people.', 'Tesla'],
    ['Norway tops the Human Development Index.', 'Its population is 5.5 million.', 'Norway'],
  ])('a report that is only mentioned is not the scope of what follows: %s', async (before, claim, subject) => {
    context = [{ id: 'c2', subject }];
    await texts(`${before} ${claim}`, [before, claim]);
    expect(contextOf(claim)).toEqual({ subject });
  });

  it.each<[string, string, string]>([
    ['World Bank', 'World Health Organization. (2020). Global tuberculosis report. Geneva Press.', 'World Health Organization.'],
    ['International Monetary Fund', 'International Energy Agency (2020). World energy outlook. Paris Press.', 'International Energy Agency'],
    ['Smith & Lee', 'Smith, A. (2020). Slow harbours. Quay Press.', 'Smith, A.'],
    ['van Dijk', 'Van den Berg, J. (2020). Slow harbours. Quay Press.', 'Van den Berg, J.'],
  ])('a listed title is never given to another author: %s', async (cited, entry, listed) => {
    const text = `Ports lose time (${cited}, 2020).\n\nReferences\n${entry}`;
    const got = await texts(text, ['Ports lose time.', fact('c2', 'x', { citation: { authors: cited, year: '2020' } })]);
    expect(got).toContain(`A work by ${cited} (2020) exists as cited.`);
    expect(got.filter((t) => t.startsWith('The work'))).toEqual([expect.stringContaining(`by ${listed} (2020)`)]);
  });

  it.each([['Smith & Lee', 'Smith, A., & Lee, B. (2020). Slow harbours. Quay Press.'], ['World Bank', 'World Bank. (2020). Slow harbours. Quay Press.'], ['van den Berg', 'Van den Berg, J. (2020). Slow harbours. Quay Press.'], ['Alan Smith', 'Smith, A. (2020). Slow harbours. Quay Press.']])('its own title is: %s', async (cited, entry) => {
    const text = `Ports lose time (${cited}, 2020).\n\nReferences\n${entry}`;
    const got = await texts(text, ['Ports lose time.', fact('c2', 'x', { citation: { authors: cited, year: '2020' } })]);
    expect(got.filter((t) => t.includes('exists as cited'))).toHaveLength(1);
    expect(got.find((t) => t.includes('exists as cited'))).toContain('"Slow harbours"');
  });

  it('a denial does not stand for what it denies', async () => {
    expect(await texts('Vaccines are common. They cause mild fever.', ['Vaccines are common.', 'Vaccines do not cause mild fever.'])).toContain('They cause mild fever.');
  });

  it('more titles, headings and source names', async () => {
    const list = (entry: string) => `Ports lose time.\n\nReferences\n${entry}`;
    expect(await texts(list('Reyes, M. (2020). Just Say No. Penguin.'), ['Ports lose time.'])).toContain('The work "Just Say No" by Reyes, M. (2020) exists as cited.');
    expect(await texts(list('Reyes, M. (2020). Capt. Cook in Hawaii. Penguin.'), ['Ports lose time.'])).toContain('The work "Capt. Cook in Hawaii" by Reyes, M. (2020) exists as cited.');
    expect(splitSentences('What we do not know\n\nSales grew 40% in 2025.')).toEqual(['Sales grew 40% in 2025.']);
    expect(await texts('Sales grew.\n\n[Reuters Business News](https://example.com/r)', ['Sales grew.', '[Reuters Business News](https://example.com/r)'])).toEqual(['Sales grew.']);
  });

  it('a list of 1,000 short items is read in well under a second or two', async () => {
    const lines = Array.from({ length: 1000 }, (_, i) => `It moved ${i % 90} crates through gate ${i % 7} in May.`);
    extracted = lines.map((l, i) => fact(`c${i}`, l));
    const started = performance.now();
    await extractForFullScan(lines.map((l) => `- ${l}`).join('\n'), NAME);
    expect(performance.now() - started).toBeLessThan(2500);
  });

  it('a line without a comma that states something is not a heading', () => {
    for (const line of ['When rates rise demand falls', 'What leaders expect is growth']) expect(splitSentences(`${line}\n\nSales grew 40% in 2025.`)).toHaveLength(2);
  });

  it('a linked headline that states something, returned as a claim, is checked', async () => {
    expect(await texts('Sales grew.\n\n[Elon Musk Founded SpaceX](https://example.com/s)', ['Sales grew.', '[Elon Musk Founded SpaceX](https://example.com/s)'])).toHaveLength(2);
  });

  it.each([['It cost \u20ac5 million in 2020 and opened late.', 'It cost $5 million in 2020 and opened late.'], ['Growth was -4% in 2020 for the port.', 'Growth was 4% in 2020 for the port.']])('another currency or a lost minus does not cover the sentence: %s', async (sentence, claim) => {
    expect(await texts(sentence, [claim])).toContain(sentence);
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
