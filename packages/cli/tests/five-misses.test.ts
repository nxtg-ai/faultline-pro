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
  sources = [{ title: 'Example page', uri: 'https://example.com/a' }];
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

  it('scan(): a claim with an added name or figure is replaced by the sentence as written, unbilled', async () => {
    const text = 'The new pier opened in spring and carries 600 passengers a day.';
    extracted = [fact('c1', 'The Riverton pier opened in spring 2023 and carries 600 passengers a day.')];
    const r = await scan(text, NAME).catch((e: unknown) => e as Error);
    // Its only fact claim was invented, so nothing real was extracted: a failed extraction, never a verdict on it.
    expect(r).toBeInstanceOf(Error);
    extracted.push(fact('c2', 'The new pier carries 600 passengers a day.'));
    const ok = await scan(text, NAME);
    expect(ok.claims.map((c) => c.text)).toEqual(['The new pier carries 600 passengers a day.', text]);
    expect(ok.claims[1].coverageRecheck).toBe(true);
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
