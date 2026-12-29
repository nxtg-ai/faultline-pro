/**
 * A Parallel excerpt longer than the cap we ask for (seen: about 6,000 characters
 * against 1,500): the snippet the judge reads is chosen for the claim, not cut
 * at the head, so a passage past character 1,500 still reaches the judge
 * (emma-soul al:59d70d414731d231). Synthetic pages on example.com only.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  ParallelSearchRetriever, parseParallelResults, claimAwareSnippet, figuresOf, PARALLEL_SEARCH_CEILING,
} from '../providers/parallel_search_retriever';
import { groundedSourceLine } from '../services/geminiService';

const CAP = PARALLEL_SEARCH_CEILING.maxCharsPerResult;
const mockFetch = vi.fn();

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, statusText: 'OK', headers: { 'content-type': 'application/json' } });
}

/** Sentences that share no topic word with any claim below. */
const FILLER = [
  'The mountain trail winds past a quiet river and several old stone bridges.',
  'Visitors often stop at the lookout to watch the evening light over the valley.',
  'A small museum near the station keeps maps drawn by early surveyors.',
  'Weather on the ridge changes quickly, so walkers carry warm layers.',
];

/** Filler text of at least `chars` characters, whole sentences, deterministic. */
function filler(chars: number, offset = 0): string {
  const out: string[] = [];
  let n = 0;
  for (let i = offset; n < chars; i++) {
    const s = FILLER[i % FILLER.length];
    out.push(s);
    n += s.length + 1;
  }
  return out.join(' ');
}

/** The snippet as it was before the change: the joined excerpts, or their head and an ellipsis. */
function oldHead(excerpts: string[]): string {
  const joined = excerpts.join(' … ');
  return joined.length > CAP ? `${joined.slice(0, CAP - 1)}…` : joined;
}

const PREV = "This wasn't growth at just a handful of companies.";
const TARGET = '94% of companies that bought AI in 2025 increased their AI spend in 2026.';
const NEXT = 'Budgets for new tooling rose in the same period.';

async function retrieveOne(claim: string, excerpts: string[]) {
  mockFetch.mockResolvedValueOnce(json({ search_id: 's', results: [{ url: 'https://example.com/blog/buyers', title: 'Buyers', excerpts }] }));
  const sources = await new ParallelSearchRetriever('k').retrieve(claim);
  expect(sources).toHaveLength(1);
  return sources[0];
}

beforeEach(() => {
  mockFetch.mockReset();
  vi.stubGlobal('fetch', mockFetch);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('an over-cap excerpt: the snippet is chosen for the claim', () => {
  it('(i) G05 shape: the 94% sentence at about char 2,000 reaches the snippet with its neighbours', async () => {
    const before = filler(1950);
    const page = `${before} ${PREV} ${TARGET} ${NEXT} ${filler(3900, 1)}`;
    expect(page.length).toBeGreaterThan(5800);
    expect(page.indexOf(TARGET)).toBeGreaterThan(1950);
    const source = await retrieveOne('94% of existing AI buyers increased spend', [page]);
    expect(source.snippet).toContain(`${PREV} ${TARGET} ${NEXT}`);
    expect(source.snippet!.length).toBeLessThanOrEqual(CAP);
    // The full excerpt is kept as returned.
    expect(source.excerpts).toEqual([page]);
    // The judge prompt line carries the sentence.
    expect(groundedSourceLine(source, 0, true)).toContain(TARGET);
  });

  it('(i) on an on-topic page, head sentences with as many topic words do not crowd out the sentence holding the claim figure', async () => {
    // Each head sentence shares two topic words (buyer, spend) and no figure; the
    // target shares two (increased, spend) and the claim's 94.
    const onTopic = Array.from({ length: 30 }, (_, i) => `Software buyers in group ${String.fromCharCode(65 + (i % 26))} reviewed their spend again this quarter.`).join(' ');
    const page = `${onTopic} ${PREV} ${TARGET} ${NEXT} ${filler(2000)}`;
    expect(page.indexOf(TARGET)).toBeGreaterThan(CAP);
    const source = await retrieveOne('94% of existing AI buyers increased spend', [page]);
    expect(source.snippet).toContain(TARGET);
    expect(source.snippet!.length).toBeLessThanOrEqual(CAP);
  });

  it('(i) joined claim: sentences holding the claim figures come before head sentences with more topic words', async () => {
    // Same shape as the G05 page, synthetic text: the claim joins two findings;
    // the head is dense with its topic words but holds none of its figures.
    const claim = "Acme's November 5 analysis of approved purchase requests found AI's share rose from 0.4% to 2.7% in a year; 94% of existing AI buyers increased spend.";
    const head = [
      'Approved purchase requests rose across every team this year.',
      'Existing buyers found the analysis of purchase requests useful.',
      'The share of approved requests rose again for existing buyers.',
      'Buyers increased spend on approved purchase requests this year.',
      'Analysis of purchase requests found existing buyers increased spend.',
      'Acme says the share of approved requests rose for buyers.',
    ];
    const headText = Array.from({ length: 4 }, () => head.join(' ')).join(' ');
    const figureSentence = 'In that period the share of software going to AI tools moved from 0.4% to 2.7%.';
    const page = `${headText} ${filler(1450 - headText.length)} ${figureSentence} ${filler(420, 1)} ${PREV} ${TARGET} ${NEXT} ${filler(3900, 2)}`;
    expect(page.length).toBeGreaterThan(5800);
    expect(page.indexOf(figureSentence)).toBeGreaterThan(1400);
    expect(page.indexOf(TARGET)).toBeGreaterThan(1900);
    const source = await retrieveOne(claim, [page]);
    expect(source.snippet).toContain(figureSentence);
    expect(source.snippet).toContain(TARGET);
    expect(source.snippet!.length).toBeLessThanOrEqual(CAP);
  });

  it('a figure is matched whole: 0.4% is not 0 and 4, and 94 percent is 94%', () => {
    expect([...figuresOf('rose from 0.4% to 2.7%; 94 percent of 1,200 firms in 2025')]).toEqual(['0.4%', '2.7%', '94%', '1200', '2025']);
    expect(figuresOf('version G05 shipped').size).toBe(0);
  });

  it('(ii) cherry-pick guard: the same figure for the wrong years and the right years\' other figure both reach the snippet', async () => {
    // Whether the judge then refuses "supported" for this claim is checked in the
    // 13x3 live run, not here. Here: the judge is shown both sentences.
    const wrongYears = '94% of companies that bought AI in 2024 increased their AI spend in 2025.';
    const rightYears = '88% of companies that bought AI in 2025 increased their AI spend in 2026.';
    const page = `${filler(200)} ${wrongYears} ${filler(1500, 2)} ${rightYears} ${filler(2000, 3)}`;
    expect(page.indexOf(rightYears)).toBeGreaterThan(CAP);
    const source = await retrieveOne('94% of companies that bought AI in 2025 increased their AI spend in 2026', [page]);
    expect(source.snippet).toContain(wrongYears);
    expect(source.snippet).toContain(rightYears);
    expect(source.snippet!.indexOf(wrongYears)).toBeLessThan(source.snippet!.indexOf(rightYears));
    expect(source.snippet!.length).toBeLessThanOrEqual(CAP);
  });

  it('(iii) a sentence that shares only the number is not chosen over a topic sentence when the budget is short', () => {
    const uptime = 'Our platform kept 94% uptime.';
    const topic = 'Existing buyers increased their spend on analytics tools.';
    const before = 'The survey ran for six weeks.';
    const after = 'Respondents came from twelve regions.';
    const excerpts = [`${uptime} ${filler(600)} ${before} ${topic} ${after} ${filler(600, 2)}`];
    // Budget for the topic sentence and its two neighbours only.
    const group = `${before} ${topic} ${after}`;
    const snippet = claimAwareSnippet(excerpts, '94% of existing AI buyers increased spend', group.length + 5);
    expect(snippet).not.toBeNull();
    expect(snippet).toContain(topic);
    expect(snippet).not.toContain('uptime');
    // The head cut would have kept the number-only sentence and lost the topic one.
    expect(excerpts[0].slice(0, group.length + 4)).toContain('uptime');
  });

  it('two adjacent topic sentences each come with their own neighbours', () => {
    const lead = 'The survey ran for six weeks.';
    const first = 'Existing buyers increased their spend on analytics tools.';
    const second = 'Most buyers said spend on hosting stayed flat.';
    const tail = 'Respondents came from twelve regions.';
    const excerpts = [`${filler(1600)} ${lead} ${first} ${second} ${tail} ${filler(600, 2)}`];
    const snippet = claimAwareSnippet(excerpts, '94% of existing AI buyers increased spend', CAP)!;
    expect(snippet).toContain(`${lead} ${first} ${second} ${tail}`);
    expect(snippet.length).toBeLessThanOrEqual(CAP);
  });

  it('keeps contradicting figures and adds the next sentences from the head in page order, joined by an ellipsis', () => {
    const excerpts = ['Intro line about the report. Second intro line.', `${filler(1600)} Existing buyers increased spend by 40%. ${filler(300, 1)}`];
    const snippet = claimAwareSnippet(excerpts, '94% of existing AI buyers increased spend', CAP)!;
    expect(snippet).toContain('Existing buyers increased spend by 40%.');
    expect(snippet.startsWith('Intro line about the report. Second intro line. … ')).toBe(true);
    expect(snippet.length).toBeLessThanOrEqual(CAP);
  });

  it('is deterministic', () => {
    const page = `${filler(1950)} ${PREV} ${TARGET} ${NEXT} ${filler(3900, 1)}`;
    const a = claimAwareSnippet([page], '94% of existing AI buyers increased spend', CAP);
    const b = claimAwareSnippet([page], '94% of existing AI buyers increased spend', CAP);
    expect(a).not.toBeNull();
    expect(a).toBe(b);
  });

  it('falls back to the head cut when the claim has no topic word, or no sentence shares one', () => {
    const page = `${filler(2000)} ${TARGET} ${filler(2000, 1)}`;
    expect(claimAwareSnippet([page], '94% in 2025', CAP)).toBeNull();
    expect(claimAwareSnippet([page], 'Glaciers retreated sharply', CAP)).toBeNull();
    const [source] = parseParallelResults({ results: [{ url: 'https://example.com/p', title: 'P', excerpts: [page] }] }, 8, 'Glaciers retreated sharply');
    expect(source.snippet).toBe(oldHead([page]));
  });
});

describe('(iv) under the cap, or with no claim text: byte-identical to before', () => {
  it('an under-cap excerpt with claim text: the snippet and the judge prompt line are unchanged', async () => {
    const excerpts = ['Existing buyers increased spend.', 'A second short excerpt.'];
    const source = await retrieveOne('94% of existing AI buyers increased spend', excerpts);
    expect(source.snippet).toBe('Existing buyers increased spend. … A second short excerpt.');
    expect(source.snippet).toBe(oldHead(excerpts));
    expect(groundedSourceLine(source, 0, true))
      .toBe('[1] Buyers — https://example.com/blog/buyers\n    Excerpt: Existing buyers increased spend. … A second short excerpt.');
  });

  it('an over-cap excerpt with no claim text: the head cut, as before', () => {
    const page = `${filler(2000)} ${PREV} ${TARGET} ${NEXT} ${filler(3900, 1)}`;
    const [source] = parseParallelResults({ results: [{ url: 'https://example.com/p', title: 'P', excerpts: [page] }] });
    expect(source.snippet).toBe(`${page.slice(0, CAP - 1)}…`);
    expect(source.snippet).not.toContain(TARGET);
    expect(source.excerpts).toEqual([page]);
    expect(groundedSourceLine(source, 0, true)).toBe(`[1] P — https://example.com/p\n    Excerpt: ${page.slice(0, CAP - 1)}…`);
  });
});

describe('review round 1 (PR #177): the cherry-pick guard holds under a tight budget', () => {
  it('R1: every sentence holding a claim figure is taken alone before any neighbour', () => {
    const excerpts = [`${'x'.repeat(1450)}. In 2024, buyer adoption was 94%.`, 'In 2025, buyer adoption was 88%.'];
    const snippet = claimAwareSnippet(excerpts, 'In 2025, buyer adoption was 94%.', CAP)!;
    expect(snippet).toContain('In 2024, buyer adoption was 94%.');
    expect(snippet).toContain('In 2025, buyer adoption was 88%.');
    expect(snippet.length).toBeLessThanOrEqual(CAP);
  });

  it('R2: a topic sentence with a different figure ranks above figure-free topic sentences', () => {
    const excerpts = ['Buyer adoption was 94%.', ...Array(70).fill('Buyer adoption was measured.'), 'Buyer adoption was 88%.'];
    const snippet = claimAwareSnippet(excerpts, 'Buyer adoption was 94%.', CAP)!;
    expect(snippet).toContain('Buyer adoption was 94%.');
    expect(snippet).toContain('Buyer adoption was 88%.');
    expect(snippet.length).toBeLessThanOrEqual(CAP);
  });

  it('R3: a sentence ending in a closing quote or bracket is its own sentence', () => {
    const excerpts = [`“In 2024, buyer adoption was 94%.” ${'y'.repeat(1450)}.” (In 2025, buyer adoption was 88%.)`];
    const snippet = claimAwareSnippet(excerpts, 'In 2025, buyer adoption was 94%.', CAP)!;
    expect(snippet).not.toBeNull();
    expect(snippet).toContain('In 2024, buyer adoption was 94%.');
    expect(snippet).toContain('In 2025, buyer adoption was 88%.');
    expect(snippet.length).toBeLessThanOrEqual(CAP);
  });

  it('R4: a unit word is not a topic word', () => {
    expect(claimAwareSnippet(['x'.repeat(1501), 'Battery uptime was 94 percent.'], '94 percent', CAP)).toBeNull();
    expect(claimAwareSnippet(['x'.repeat(1501), 'Battery uptime was 94 pct.'], '94 pct per cent', CAP)).toBeNull();
  });

  it('R5: a bare decimal keeps its zero, and a range gives both ends with the unit', () => {
    expect([...figuresOf('share moved from .4% to 2.7%')]).toEqual(['0.4%', '2.7%']);
    expect([...figuresOf('a 5–10% rise, then 3—4 percent, then 7-9')]).toEqual(['5%', '10%', '3%', '4%', '7', '9']);
    // A range on the page matches a claim figure at either end.
    const excerpts = ['x'.repeat(1501), 'Buyer adoption rose 5–10% last year.'];
    expect(claimAwareSnippet(excerpts, 'Buyer adoption rose 10%.', CAP)).toBe('Buyer adoption rose 5–10% last year.');
  });
});

describe('confirm round (PR #177): support never hides a fitting contradiction', () => {
  const A = 'Buyer adoption was 94%.';
  const B = 'Buyer adoption was 88%.';

  it('C1: repeated copies of the supporting sentence do not hide the other figure, and are taken once', () => {
    const snippet = claimAwareSnippet([`${A} ${B}`, ...Array(70).fill(A)], A, CAP)!;
    expect(snippet).toContain(B);
    expect(snippet.split(A).length - 1).toBe(1);
    expect(snippet.length).toBeLessThanOrEqual(CAP);
  });

  it('C1: sixty distinct supporting sentences do not crowd out the other figure', () => {
    const support = Array.from({ length: 60 }, (_, n) => `Buyer adoption was 94% in region ${n + 1}.`).join(' ');
    const other = 'Buyer adoption was 88% across all regions combined.';
    const snippet = claimAwareSnippet([`${support} ${other}`], A, CAP)!;
    expect(snippet).toContain('Buyer adoption was 94% in region 1.');
    expect(snippet).toContain(other);
    expect(snippet.length).toBeLessThanOrEqual(CAP);
  });

  it('C2: a shared unit does not make an unrelated sentence a topic sentence', () => {
    const battery = 'Battery uptime fell 88 percentage points.';
    const snippet = claimAwareSnippet(['x'.repeat(1501), ...Array(70).fill('Buyer adoption rose again.'), battery], 'Buyer adoption rose 94 percentage points.', CAP);
    expect(snippet).not.toBeNull();
    expect(snippet).toContain('Buyer adoption rose again.');
    expect(snippet).not.toContain('Battery');
  });
});

describe('confirm round 2 (PR #177): every claim figure and a contradiction reach the judge', () => {
  it('a joined claim with three figures: one sentence per claim figure and one other-figure sentence, after long other-figure sentences', () => {
    const claim = "Acme's survey found buyer adoption rose from 12% to 31% while churn among buyers fell to 4%.";
    /** A topic sentence of about `chars` characters holding `figure`. */
    const long = (chars: number, figure: string, tag: string): string => {
      let body = `Acme survey buyers adoption ${tag} rose ${figure}`;
      while (body.length < chars - 1) body += ' across regional teams';
      return `${body}.`;
    };
    const others = [long(500, '55%', 'alpha'), long(200, '47%', 'beta'), long(130, '63%', 'gamma')];
    const twelves = [long(260, '12%', 'one'), long(250, '12%', 'two'), long(240, '12%', 'three'), long(230, '12%', 'four')];
    // About 150 characters each, one topic word each: too long to squeeze into what the interleave leaves.
    const thirtyOne = 'Adoption reached 31% by the end of the period, according to the follow-up notes kept by the regional office staff during the closing review.';
    const four = 'Churn was 4% in the last quarter, according to the follow-up notes kept by the regional office staff during the closing review of accounts.';
    const excerpts = [others.join(' '), twelves.join(' '), `${thirtyOne} ${four} ${filler(600)}`];
    expect(excerpts.join(' … ').length).toBeGreaterThan(CAP);
    const snippet = claimAwareSnippet(excerpts, claim, CAP)!;
    expect(snippet).not.toBeNull();
    expect(twelves.some((s) => snippet.includes(s))).toBe(true);
    expect(snippet).toContain(thirtyOne);
    expect(snippet).toContain(four);
    expect(others.some((s) => snippet.includes(s))).toBe(true);
    expect(snippet.length).toBeLessThanOrEqual(CAP);
  });
});

