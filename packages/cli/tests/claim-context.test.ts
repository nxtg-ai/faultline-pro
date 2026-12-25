/**
 * Claim context fields: the code check that keeps a field only when it is an
 * exact substring of the claim's own paragraph, the claim-to-paragraph mapping,
 * and the search terms and judge block built from the fields.
 * Fixtures are synthetic.
 */
// Validates: context-fields pre-registration, items 1, 2 and 5 (docs/research/2026-11-25-context-fields/PREREG.md)
import { describe, it, expect } from 'vitest';
import {
  CONTEXT_FIELDS, checkContextFields, contextJudgeBlock, contextSearchTerms, contextShapeOf, normaliseForMatch,
} from '../lib/claim-context';
import { addClaimContext, checkExtractedContext, claimParagraph, guaranteeClaimPerSentence, sentenceIndexesOfClaim, sentenceIndexesOfClaimWithFallback, splitSentences } from '../cli/scan';
import { parseExtractedClaims, ExtractionError } from '../providers/extraction-error';
import type { Claim } from '../types';

const PARA = 'Among mid-size logistics firms surveyed in 2025, the fastest adopters of route software saw costs fall. Their “fuel” spend dropped 12% against the prior year’s level.';

describe('normaliseForMatch', () => {
  it('reads curly quotes and apostrophes as straight ones and collapses whitespace', () => {
    expect(normaliseForMatch('“fuel”  spend\n\tthe year’s')).toBe('"fuel" spend the year\'s');
    expect(normaliseForMatch('  a b  ')).toBe('a b');
  });
  it('keeps case and other characters', () => {
    expect(normaliseForMatch('Fastest-Adopters')).toBe('Fastest-Adopters');
  });
});

describe('checkContextFields', () => {
  it('keeps a field that is an exact substring of the paragraph', () => {
    expect(checkContextFields({ subject: 'the fastest adopters of route software' }, PARA))
      .toEqual({ subject: 'the fastest adopters of route software' });
  });

  it('keeps every field that is found and drops every one that is not', () => {
    const out = checkContextFields({
      subject: 'the fastest adopters of route software',
      scope: 'mid-size logistics firms surveyed in 2025',
      time: 'during the last decade',
      baseline: "the prior year's level",
    }, PARA);
    expect(out).toEqual({
      subject: 'the fastest adopters of route software',
      scope: 'mid-size logistics firms surveyed in 2025',
      baseline: "the prior year's level",
    });
    expect(out).not.toHaveProperty('time');
  });

  it('drops invented text', () => {
    expect(checkContextFields({ subject: 'large retail chains' }, PARA)).toBeUndefined();
  });

  it('drops a near miss: one character off, a changed case, a word added or a word dropped', () => {
    expect(checkContextFields({ subject: 'the fastest adopter of route software' }, PARA)).toBeUndefined();
    expect(checkContextFields({ subject: 'The fastest adopters of route software' }, PARA)).toBeUndefined();
    expect(checkContextFields({ subject: 'the fastest early adopters of route software' }, PARA)).toBeUndefined();
    expect(checkContextFields({ scope: 'mid-size firms surveyed in 2025' }, PARA)).toBeUndefined();
  });

  it('drops empty, blank and non-string values', () => {
    expect(checkContextFields({ subject: '' }, PARA)).toBeUndefined();
    expect(checkContextFields({ subject: '   \n ' }, PARA)).toBeUndefined();
    expect(checkContextFields({ subject: 12 }, PARA)).toBeUndefined();
    expect(checkContextFields({ subject: ['the fastest adopters'] }, PARA)).toBeUndefined();
    expect(checkContextFields({ subject: null }, PARA)).toBeUndefined();
  });

  it('drops unknown keys and a context that is not an object', () => {
    expect(checkContextFields({ speaker: 'the fastest adopters' }, PARA)).toBeUndefined();
    expect(checkContextFields('the fastest adopters', PARA)).toBeUndefined();
    expect(checkContextFields(['the fastest adopters'], PARA)).toBeUndefined();
    expect(checkContextFields(null, PARA)).toBeUndefined();
    expect(checkContextFields(undefined, PARA)).toBeUndefined();
  });

  it('finds nothing in an empty paragraph', () => {
    expect(checkContextFields({ subject: 'a' }, '')).toBeUndefined();
    expect(checkContextFields({ subject: 'a' }, '   ')).toBeUndefined();
  });

  it('matches across quote styles in both directions', () => {
    // Paragraph curly, field straight.
    expect(checkContextFields({ baseline: "the prior year's level" }, PARA)).toEqual({ baseline: "the prior year's level" });
    expect(checkContextFields({ subject: 'Their "fuel" spend' }, PARA)).toEqual({ subject: 'Their "fuel" spend' });
    // Paragraph straight, field curly.
    const straight = 'Their "fuel" spend dropped against the prior year\'s level.';
    expect(checkContextFields({ subject: 'Their “fuel” spend', baseline: 'the prior year’s level' }, straight))
      .toEqual({ subject: 'Their “fuel” spend', baseline: 'the prior year’s level' });
  });

  it('matches across whitespace differences and keeps the value with its whitespace collapsed', () => {
    const wrapped = 'Among mid-size\n  logistics firms surveyed in 2025, costs fell.';
    expect(checkContextFields({ scope: 'mid-size logistics   firms' }, wrapped)).toEqual({ scope: 'mid-size logistics firms' });
  });

  it('a quote mark is not a wildcard: a different character in its place is a miss', () => {
    expect(checkContextFields({ baseline: 'the prior years level' }, PARA)).toBeUndefined();
    expect(checkContextFields({ baseline: 'the prior year-s level' }, PARA)).toBeUndefined();
  });
});

describe('contextShapeOf', () => {
  it('keeps only the four fields as non-empty strings', () => {
    expect(contextShapeOf({ subject: 'x', scope: ' ', time: 3, baseline: 'y', other: 'z' })).toEqual({ subject: 'x', baseline: 'y' });
    expect(contextShapeOf({})).toBeUndefined();
    expect(contextShapeOf('x')).toBeUndefined();
    expect(contextShapeOf([{ subject: 'x' }])).toBeUndefined();
  });
  it('lists the fields in the pre-registered order', () => {
    expect(CONTEXT_FIELDS).toEqual(['subject', 'scope', 'time', 'baseline']);
  });
});

describe('contextSearchTerms and contextJudgeBlock', () => {
  const claim = (context?: Claim['context']): Claim => ({ id: 'c1', text: 'Their fuel spend dropped 12% in 2025.', type: 'fact', importance: 3, ...(context ? { context } : {}) });

  it('are empty for a claim with no context', () => {
    expect(contextSearchTerms(claim())).toBe('');
    expect(contextJudgeBlock(claim(), '    ')).toBe('');
    expect(contextJudgeBlock(claim(), '    ')).toBe('');
    expect(contextJudgeBlock(claim({}), '    ')).toBe('');
  });

  it('search terms leave out a field the claim text already contains, ignoring case, and repeat none', () => {
    const c = claim({ subject: 'the fastest adopters', time: 'In 2025', scope: 'mid-size firms', baseline: 'The fastest adopters' });
    expect(contextSearchTerms(c)).toBe('the fastest adopters mid-size firms');
  });

  it('the judge block names each set field and the different-subject rule', () => {
    const block = contextJudgeBlock(claim({ subject: 'the fastest adopters', baseline: 'the prior year' }), '  ');
    expect(block.startsWith('\n\n  CONTEXT RULE:')).toBe(true);
    expect(block).toContain('\n  - Subject: the fastest adopters');
    expect(block).toContain('\n  - Baseline: the prior year');
    expect(block).not.toContain('Scope:');
    expect(block).toContain('Evidence about a different subject, scope, time or baseline neither supports nor contradicts the claim.');
    expect(block).not.toContain('When you search');
  });

  // The judge has no search tool, so its block says nothing of searching: the terms go into the search request
  // (tests/search-first.test.ts), only those the claim text lacks, and none when it lacks none.
  it('the search terms are only what the claim text lacks, empty when it lacks none, and never in the judge block as a search hint', () => {
    expect(contextSearchTerms(claim({ subject: 'the fastest adopters' }))).toBe('the fastest adopters');
    expect(contextSearchTerms(claim({ time: '2025' }))).toBe('');
    for (const context of [{ subject: 'the fastest adopters' }, { time: '2025' }]) {
      const block = contextJudgeBlock(claim(context), '');
      expect(block).toContain('CONTEXT RULE');
      expect(block).not.toMatch(/when you search/i);
    }
  });
});

describe('claim to paragraph mapping', () => {
  const P1 = 'Northwind Rail reported a record winter season across its coastal routes.';
  const P2 = 'Their ticket revenue rose 9% against the previous winter. Most of the growth came from weekend travel.';
  const TWO = `${P1}\n\n${P2}`;

  it('maps a claim to the paragraph of the sentence it holds', () => {
    expect(claimParagraph(TWO, 'Their ticket revenue rose 9% against the previous winter.')).toBe(P2);
    expect(claimParagraph(TWO, 'Northwind Rail reported a record winter season across its coastal routes.')).toBe(P1);
  });

  it('a single-paragraph input: a mapped claim gets the paragraph, a reworded one by its words, one that shares nothing gets none', () => {
    expect(claimParagraph(PARA, 'Their “fuel” spend dropped 12% against the prior year’s level.')).toBe(PARA);
    expect(claimParagraph(PARA, 'A rewritten claim that matches no sentence.')).toBeUndefined();
    const out = checkExtractedContext(PARA, [{ id: 'c1', text: 'The fastest adopters cut fuel spend by 12%.', type: 'fact', importance: 3, context: { subject: 'the fastest adopters of route software' } }]);
    // Reworded past any sentence, but its words are in this paragraph (2026-12-24: a reworded share lost its survey and was judged by others').
    expect(out[0].context).toEqual({ subject: 'the fastest adopters of route software' });
  });

  it('a claim related to no sentence of a multi-paragraph input has no paragraph', () => {
    expect(claimParagraph(TWO, 'Northwind Rail ticket revenue rose 9%.')).toBeUndefined();
  });

  it('a claim related to sentences in two paragraphs has no paragraph', () => {
    const repeated = `${P2}\n\n${P2}`;
    expect(claimParagraph(repeated, 'Their ticket revenue rose 9% against the previous winter.')).toBeUndefined();
  });

  it('keeps a field from any paragraph of the text, and drops one the text does not hold', () => {
    const claim: Claim = { id: 'c1', text: 'Their ticket revenue rose 9% against the previous winter.', type: 'fact', importance: 3 };
    const out = checkExtractedContext(TWO, [{ ...claim, context: { subject: 'Northwind Rail', scope: 'Southwind Ferries', baseline: 'the previous winter' } }]);
    expect(out[0].context).toEqual({ subject: 'Northwind Rail', baseline: 'the previous winter' });
    expect(out[0].text).toBe(claim.text);
  });

  it('a heading or a bold name copied without its marks is in the text; a mark is never kept', () => {
    const claim: Claim = { id: 'c1', text: 'Twelve keepers lived there.', type: 'fact', importance: 3 };
    const text = '## The *Lind Lighthouse*\n\nThe tower was raised in **1861**.\n\nTwelve keepers lived there.';
    expect(checkExtractedContext(text, [{ ...claim, context: { subject: 'The Lind Lighthouse', time: '**1861**' } }])[0].context).toEqual({ subject: 'The Lind Lighthouse', time: '1861' });
    expect(checkExtractedContext(text, [{ ...claim, context: { subject: 'The Reed Lighthouse' } }])[0]).not.toHaveProperty('context');
  });

  it('a mark that is part of a name stays: C#, E*TRADE', () => {
    const claim: Claim = { id: 'c1', text: 'It was released in 2000.', type: 'fact', importance: 3 };
    for (const name of ['C#', 'E*TRADE', 'snake_case']) expect(checkExtractedContext(`## **${name}**\n\nIt was released in 2000.`, [{ ...claim, context: { subject: name } }])[0].context).toEqual({ subject: name });
    expect(checkExtractedContext('C was released first.', [{ ...claim, context: { subject: 'C#' } }])[0]).not.toHaveProperty('context');
  });

  it('a time with another year than the claim\'s own is dropped; one with the same year or for a claim without a year stays', () => {
    const text = 'Results 2023\n\nOutput rose 41% in 2024, the best since May 2024. Sales fell.';
    const time = (claimText: string, value: string) => checkExtractedContext(text, [{ id: 'c1', text: claimText, type: 'fact', importance: 3, context: { time: value } }])[0].context;
    expect(time('Output rose 41% in 2024.', '2023')).toBeUndefined();
    expect(time('Output rose 41% in 2024.', 'May 2024')).toEqual({ time: 'May 2024' });
    expect(time('Sales fell.', '2023')).toEqual({ time: '2023' });
  });

  it('a value that spans our own cut in a long text is not the customer\'s', () => {
    const claim: Claim = { id: 'c1', text: 'Sales fell.', type: 'fact', importance: 3, context: { subject: 'Northwind [...] Mills' } };
    expect(checkExtractedContext('Northwind [...] Mills', [claim])[0]).not.toHaveProperty('context');
  });

  it('keeps a field from the claim\'s own paragraph', () => {
    const out = checkExtractedContext(TWO, [{ id: 'c2', text: 'Most of the growth came from weekend travel.', type: 'fact', importance: 3, context: { subject: 'Their ticket revenue' } }]);
    expect(out[0].context).toEqual({ subject: 'Their ticket revenue' });
  });

  it('a claim reworded past any sentence keeps what the text holds', () => {
    const out = checkExtractedContext(TWO, [{ id: 'c3', text: 'Ticket revenue rose 9%.', type: 'fact', importance: 3, context: { subject: 'Northwind Rail', time: 'in the 2025 season' } }]);
    expect(out[0].context).toEqual({ subject: 'Northwind Rail' });
  });

  it('leaves claims without context, and every claim\'s text, id and order, unchanged', () => {
    const claims: Claim[] = [
      { id: 'a', text: 'Their ticket revenue rose 9% against the previous winter.', type: 'fact', importance: 4 },
      { id: 'b', text: 'Most of the growth came from weekend travel.', type: 'fact', importance: 2, context: { subject: 'invented text' } },
    ];
    const out = checkExtractedContext(TWO, claims);
    expect(out[0]).toBe(claims[0]);
    expect(out.map((c) => [c.id, c.text, c.importance])).toEqual([['a', claims[0].text, 4], ['b', claims[1].text, 2]]);
    expect(out[1]).not.toHaveProperty('context');
  });

  it('agrees with guaranteeClaimPerSentence: a sentence it adds no claim for has a claim mapped to it', () => {
    const text = 'The museum opened in 1931 after a long campaign. It holds more than 4,000 works on paper. Visitors rose to 210,000 last year.';
    const claims: Claim[] = [
      { id: 'c1', text: 'The museum opened in 1931 after a long campaign.', type: 'fact', importance: 3 },
      { id: 'c2', text: 'The museum holds more than 4,000 works on paper.', type: 'fact', importance: 3 },
    ];
    const sentences = splitSentences(text);
    const guaranteed = guaranteeClaimPerSentence(text, claims);
    const added = guaranteed.slice(claims.length).map((c) => c.text);
    expect(added.length).toBeGreaterThan(0);
    sentences.forEach((sentence, i) => {
      const mapped = guaranteed.filter((c) => sentenceIndexesOfClaimWithFallback(sentences, c.text).includes(i));
      expect(mapped.length).toBeGreaterThan(0);
      if (!added.includes(sentence)) expect(claims.some((c) => sentenceIndexesOfClaimWithFallback(sentences, c.text).includes(i))).toBe(true);
    });
    // "The museum holds ..." says all of "It holds ...", with the name from the sentence before: nothing is added for it (2026-12-24).
    expect(added).toEqual(['Visitors rose to 210,000 last year.']);
    expect(sentenceIndexesOfClaimWithFallback(sentences, claims[1].text)).toEqual([1]);
  });
});

describe('parseExtractedClaims and context', () => {
  const TEXT = 'Their claim of some kind holds.';
  const reply = (context: unknown) => JSON.stringify([{ id: 'c1', text: TEXT, type: 'fact', importance: 3, context }]);
  const noContextCall = { extractContext: async () => [] };

  it('a well-shaped context on the extraction reply is not kept: the scan removes it before the context call', async () => {
    const claims = parseExtractedClaims(reply({ subject: 'Their claim', time: 'y' }));
    const out = await addClaimContext(TEXT, claims, noContextCall);
    expect(out).toHaveLength(1);
    expect(out[0]).not.toHaveProperty('context');
  });

  it('a malformed context on the extraction reply never fails the extraction, and is removed', async () => {
    for (const bad of ['text', 7, null, [], { subject: 3 }, { other: 'x' }, { subject: '' }]) {
      const claims = parseExtractedClaims(reply(bad));
      expect(claims).toHaveLength(1);
      const out = await addClaimContext(TEXT, claims, noContextCall);
      expect(out[0]).not.toHaveProperty('context');
    }
  });

  it('a claim with no context gets none', () => {
    const claims = parseExtractedClaims(JSON.stringify([{ id: 'c1', text: 'A claim of some kind.', type: 'fact', importance: 3 }]));
    expect(claims[0]).not.toHaveProperty('context');
    expect(() => parseExtractedClaims('not json')).toThrow(ExtractionError);
  });
});
