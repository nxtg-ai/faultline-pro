// GoPMO 1.18.11.7.162: "over 11 million" is not supported by 1.4 billion, though it is true word for word.
import { describe, expect, it } from 'vitest';
import { openFigureGap, openFigureVerdict } from '../lib/open-figure';
import { retrieveThenVerify } from '../cli/verify-runner';
import type { VerificationResult } from '../types';

const verdict = (explanation: string, status: VerificationResult['status'] = 'supported'): VerificationResult => ({ claimId: 'c1', status, explanation, sources: [] });
const status = (text: string, explanation: string): string => openFigureVerdict({ text }, verdict(explanation)).status;

describe('a supported claim with an open figure far from the one found', () => {
  it.each<[string, string, string]>([
    ['over, 127 times too low', 'Over 11 million cubic yards of silt were moved.', 'Sources give 1.4 billion cubic yards (0.26 cubic miles) of silt.'],
    ['fewer than, 20 times too high', 'Fewer than 2,000 ships called at the port.', 'The register lists 100 ships for the year.'],
    ['money', 'The port cost more than $5 million.', 'The final bill was $90 million.'],
    ['a share', 'More than 5% of crews agreed.', 'The survey gives 71% of crews.'],
  ])('%s: contradicted, and the reader is told by how much', (_name, text, why) => {
    const r = openFigureVerdict({ text }, verdict(why));
    expect(r.status).toBe('contradicted');
    expect(r.explanation).toMatch(/The figure in the text is about \d+ times too (low|high)\.$/);
  });

  it('three to ten times off: mixed', () => {
    expect(status('More than 100 ships called at the port.', 'The register lists 450 ships.')).toBe('mixed');
  });

  it.each<[string, string, string]>([
    ['a fair round figure', 'More than 100 ships called at the port.', 'The register lists 142 ships.'],
    ['the same figure beside a far one', 'Over 40 ships called in May.', 'The register lists 43 ships in May and 520 ships for the year.'],
    ['another unit', 'Over 11 million cubic yards of silt were moved.', 'About 900 million cubic feet of silt were moved.'],
    ['another thing counted', 'Over 40 ships called in May.', 'The port has 900 workers.'],
    ['no open word', '40 ships called in May.', 'The register lists 520 ships.'],
    ['two open figures', 'Over 40 ships and more than 10 ferries called.', 'The register lists 520 ships.'],
    ['a year', 'Over 40 ships called in 2024.', 'The 2024 register confirms it.'],
    ['no figure in the explanation', 'Over 40 ships called in May.', 'The register confirms it.'],
  ])('%s: still supported', (_name, text, why) => {
    expect(status(text, why)).toBe('supported');
  });

  it('only a supported verdict changes, and never a cited work', () => {
    const why = 'Sources give 1.4 billion cubic yards.';
    for (const s of ['contradicted', 'mixed', 'unverified'] as const) expect(openFigureVerdict({ text: 'Over 11 million cubic yards.' }, verdict(why, s)).status).toBe(s);
    expect(openFigureVerdict({ text: 'Over 11 million cubic yards.', citation: { title: 'x' } }, verdict(why)).status).toBe('supported');
  });

  it('reads a very long text of figures in linear time', () => {
    const long = 'over 1 '.repeat(20_000);
    const t = Date.now();
    openFigureGap(long, long);
    expect(Date.now() - t).toBeLessThan(2_000);
  });

  it('on the verify path: the changed verdict is asked about like any other contradicted one', async () => {
    const asked: string[] = [];
    const provider = {
      name: 'judge', modelId: 'judge-model',
      verifyClaimGrounded: async () => verdict('Sources give 1.4 billion cubic yards of silt.'),
      askSameSubject: async (_c: unknown, why: string) => { asked.push(why); return 'yes'; },
    };
    const r = await retrieveThenVerify({ id: 'c1', text: 'Over 11 million cubic yards of silt were moved.', type: 'fact', importance: 3 }, provider as never, 'gemini', { name: 'fixture-search', retrieve: async () => [{ title: 't', uri: 'https://example.org/a', snippet: 'x' }] } as never);
    expect(r.status).toBe('contradicted');
    expect(asked).toEqual([expect.stringContaining('127 times too low')]);
  });

  it('a figure of 0 or none compares with nothing', () => {
    expect(openFigureGap('Over 0 ships called.', '40 ships called.')).toBeUndefined();
    expect(openFigureGap('Ships called.', '40 ships called.')).toBeUndefined();
  });
});
