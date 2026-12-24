/** lib/occurrences.ts gives the answers of a comparison one by one, and the scan's matching stays quick with it. */
// Validates: NEXUS N-234 follow-up, GoPMO 1.18.11.41
import { describe, it, expect } from 'vitest';
import * as fc from 'fast-check';
import type { Claim } from '../types';
import { distinct, highest, occurrencesOf, Places, sharedWords } from '../lib/occurrences';
import { groundClaims } from '../lib/claim-grounding';
import { holdsOwnLink, withoutAddresses, withoutLinks, withoutUrls } from '../lib/claim-context';
import { guaranteeClaimPerSentence, markSourceSentences, publicClaims, sentenceIndexesOfClaim, sentenceIndexesOfClaimWithFallback, splitSentences } from '../cli/scan';

const short = fc.string({ unit: fc.constantFrom('a', 'b', ' ', 'é', '\u{1F600}'), maxLength: 8 });
const claim = (id: string, text: string, type: Claim['type'] = 'fact', importance = 4): Claim => ({ id, text, type, importance });
const byNumber = (list: number[]): number[] => [...list].sort((a, b) => a - b);

describe('occurrencesOf', () => {
  it('finds the patterns a text includes, each once', () => {
    fc.assert(fc.property(fc.uniqueArray(short, { maxLength: 12 }), fc.array(fc.string({ unit: fc.constantFrom('a', 'b', ' ', 'é', '\u{1F600}'), maxLength: 30 }), { minLength: 1, maxLength: 4 }), (patterns, texts) => {
      const find = occurrencesOf(patterns);
      for (const text of texts) expect(byNumber(find(text))).toEqual(patterns.flatMap((p, i) => (text.includes(p) ? [i] : [])));
    }), { numRuns: 500 });
  });

  it('finds a pattern inside another, and one at the end of another', () => {
    const find = occurrencesOf(['', 'he', 'she', 'his', 'hers', 'ushers!']);
    expect(byNumber(find('ushers'))).toEqual([0, 1, 2, 4]);
    expect(find('x')).toEqual([0]);
  });
});

describe('distinct, sharedWords and highest', () => {
  it('numbers values by first appearance and knows every place', () => {
    expect(distinct(['b', 'a', 'b'])).toEqual({ values: ['b', 'a'], numberOf: [0, 1, 0], places: [[0, 2], [1]] });
  });

  it('counts the words each set shares, and starts again for the next claim', () => {
    const shared = sharedWords([new Set(['port', 'crane']), new Set(['crane']), new Set(['ship'])]);
    expect([...shared(['port', 'crane'])]).toEqual([2, 1, 0]);
    expect([...shared(['ship'])]).toEqual([0, 0, 1]);
  });

  it('knows the highest count and whether it stands alone', () => {
    expect(highest(Int32Array.from([1, 3, 2, 3]))).toEqual({ count: 3, at: 1, alone: false });
    expect(highest(Int32Array.from([1, 3, 2, 3]), (i) => i !== 1)).toEqual({ count: 3, at: 3, alone: true });
    expect(highest(Int32Array.from([0, 0]))).toEqual({ count: 0, at: -1, alone: false });
  });
});

describe('Places', () => {
  it('holds the marked numbers in order', () => {
    fc.assert(fc.property(fc.uniqueArray(fc.nat(99)), (numbers) => {
      const places = Places.of(numbers, 100);
      expect(places.map((n) => n)).toEqual(byNumber(numbers));
      expect(places.length).toBe(numbers.length);
      expect(places.first).toBe(numbers.length === 0 ? -1 : Math.min(...numbers));
      expect(places.some((n) => n === 31)).toBe(numbers.includes(31));
      expect(places.equals(Places.of([...numbers].reverse(), 100))).toBe(true);
    }));
    expect(Places.of([1, 40], 100).equals(Places.of([1, 41], 100))).toBe(false);
  });
});

describe('claims matched to sentences', () => {
  it('the opening of a claim or of a sentence relates the two, and so does a whole sentence with no more denials', () => {
    const sentences = splitSentences('The harbour moved 5 cranes. It is true. Lind built the gate in 2019 and it stands.');
    expect(sentenceIndexesOfClaim(sentences, 'The harbour moved 5 cranes')).toEqual([0]);
    expect(sentenceIndexesOfClaim(sentences, 'Some say it is true')).toEqual([1]);
    expect(sentenceIndexesOfClaim(sentences, 'Lind built the gate')).toEqual([2]);
    expect(sentenceIndexesOfClaim(sentences, '...')).toEqual([]);
  });

  it('a claim looked up twice gives a list of its own each time', () => {
    const sentences = splitSentences('The harbour moved 5 cranes. It fell in May.');
    sentenceIndexesOfClaim(sentences, 'It fell in May.').push(99);
    expect(sentenceIndexesOfClaim(sentences, 'It fell in May.')).toEqual([1]);
  });

  it('a reworded claim goes to the one sentence that holds most of its words, to none when two hold as many', () => {
    const sentences = splitSentences('Old cranes lifted heavy granite blocks. Boats left early.');
    expect(sentenceIndexesOfClaimWithFallback(sentences, 'Blocks of heavy granite: cranes lifted them')).toEqual([0]);
    const twice = splitSentences('Old cranes lifted heavy granite blocks. New cranes lifted heavy granite blocks.');
    expect(sentenceIndexesOfClaimWithFallback(twice, 'Blocks of heavy granite: cranes lifted them')).toEqual([]);
  });

  it('a re-check takes the importance of the first claim that begins like its sentence', () => {
    const text = 'The harbour moved 5 cranes in May. The gate is old.';
    const out = guaranteeClaimPerSentence(text, [claim('a', 'The gate', 'opinion', 5), claim('b', 'The harbour moved 5', 'fact', 1), claim('c', 'The harbour', 'fact', 5)]);
    expect(out.slice(3).map((c) => [c.text, c.importance, c.coverageRecheck])).toEqual([['The harbour moved 5 cranes in May.', 2, true], ['The gate is old.', 5, true]]);
  });

  it('two claims make up a sentence only when both are facts', () => {
    const text = 'Cranes rose in May and boats fell in June.';
    const parts = (second: Claim['type']): Claim[] => [claim('a', 'Cranes rose in May.'), claim('b', 'Boats fell in June.', second)];
    expect(guaranteeClaimPerSentence(text, parts('fact'))).toHaveLength(2);
    expect(guaranteeClaimPerSentence(text, parts('opinion'))).toHaveLength(3);
  });

  // Up to 16 are held as a list, more are gathered when asked for.
  it.each([2, 16, 17, 40])('a claim that stands %i times has a source sentence for each, and a change to them never reaches another claim', (times) => {
    const [a, b] = markSourceSentences(`${'It fell in May. '.repeat(times)}Boats left.`, [claim('a', 'It fell in May.'), claim('b', 'It fell in May.')]);
    const all = Array.from({ length: times }, (_, i) => ({ sentence: 'It fell in May.', neighbours: [...(i > 0 ? ['It fell in May.'] : []), i < times - 1 ? 'It fell in May.' : 'Boats left.'] }));
    expect(a!.sourceSentences).toEqual(all);
    a!.sourceSentences!.pop();
    expect(b!.sourceSentences).toEqual(all);
    expect({ ...b! }.sourceSentences).toEqual(all);
    expect(JSON.parse(JSON.stringify(b))).toEqual({ ...claim('b', 'It fell in May.'), sourceSentences: all });
  });

  it('a claim as callers see it has no source sentences, and its other fields in their order', () => {
    const [a] = markSourceSentences('It fell in May.', [{ ...claim('a', 'It fell in May.'), ownLink: true }]);
    expect(JSON.stringify(publicClaims([a!]))).toBe('[{"id":"a","text":"It fell in May.","type":"fact","importance":4,"ownLink":true}]');
  });
});

describe('texts read the short way or in pieces', () => {
  it('an address is taken out wherever one stands, and a text without one stays as it is', () => {
    for (const plain of ['It fell 5%.', 'Port. Harbour. ', 'a: b [c] (d) www http', '']) {
      expect([withoutUrls(plain), withoutAddresses(plain), withoutLinks(plain), holdsOwnLink(plain)]).toEqual([plain, plain, plain, false]);
    }
    expect(withoutUrls('See HTTPS://e.co/a now')).toBe('See   now');
    expect(withoutLinks('[Port](x) rose')).toBe('Port rose');
    expect(withoutAddresses('See e.co/ab now', true)).toBe('See e.co now');
    expect(withoutUrls('gone](x) now')).toBe('gone  now');
    expect(holdsOwnLink('at www.e.co')).toBe(true);
  });

  it('a claim with a name the text does not have becomes its sentence, also far into one long line', () => {
    const line = Array.from({ length: 300 }, (_, i) => `Crane ${i} moved granite to the harbour of port ${i}.`);
    const text = line.join(' ');
    const [grounded] = groundClaims(text, [claim('a', 'Zanzibar crane 287 moved granite to port 287.')], line);
    expect(grounded).toEqual(claim('a', line[287]!));
    // A sentence in another script is found by the platform's own rules.
    const russian = 'Москва приняла триста кораблей.';
    const [other] = groundClaims(`${text} ${russian}`, [claim('b', 'Москва приняла триста кораблей Acme')], line);
    expect(other).toEqual(claim('b', russian));
  });
});
