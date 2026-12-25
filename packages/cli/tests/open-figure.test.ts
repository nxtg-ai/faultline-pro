// GoPMO 1.18.11.7.162: "over 11 million" is not supported by 1.4 billion, though it is true word for word.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const generateContent = vi.fn();
vi.mock('@google/genai', () => ({ GoogleGenAI: class { models = { generateContent }; } }));

import { farOpenFigure, OPEN_FIGURE_NOTE, openFigureAnswerOf, openFigurePrompt } from '../lib/open-figure';
import { retrieveThenVerify } from '../cli/verify-runner';
import { askOpenFigure } from '../services/geminiService';
import { captureUsage } from '../lib/usage-sink';
import { isBillableVerdict } from '../lib/verdict-guard';
import type { Claim, VerificationResult } from '../types';

describe('which supported claims are looked at again', () => {
  it.each<[string, string, string]>([
    ['over, 127 times too low, the claim\'s own figure repeated', 'Over 11 million cubic yards of silt were moved.', 'Sources give 1.4 billion cubic yards, which supports "over 11 million cubic yards".'],
    ['fewer than, 20 times too high', 'Fewer than 2,000 ships called at the port.', 'The register lists 100 ships for the year.'],
    ['money', 'The port cost more than $5 million.', 'The final bill was $90 million.'],
    ['a share', 'More than 5% of crews agreed.', 'The survey gives 71% of crews.'],
    ['exactly three times', 'More than 100 ships called.', 'The register lists 300 ships.'],
  ])('%s', (_name, text, why) => expect(farOpenFigure(text, why)).toBe(true));

  it.each<[string, string, string]>([
    ['a fair round figure', 'More than 100 ships called at the port.', 'The register lists 142 ships.'],
    ['just under three times', 'More than 100 ships called.', 'The register lists 299 ships.'],
    ['another unit', 'Over 11 million cubic yards of silt were moved.', 'About 900 million cubic feet of silt were moved.'],
    ['percentage points are not percent', 'Unemployment rose by more than 2 percentage points.', 'It rose from 30% to 33%.'],
    ['another thing counted', 'Over 40 ships called in May.', 'The port has 900 workers.'],
    ['no open word', '40 ships called in May.', 'The register lists 520 ships.'],
    ['two open figures', 'Over 40 ships and more than 10 ferries called.', 'The register lists 520 ships.'],
    ['a year', 'Over 40 ships called in 2024.', 'The 2024 register confirms it.'],
    ['no figure in the explanation', 'Over 40 ships called in May.', 'The register confirms it.'],
    ['nothing to compare with', 'Over 0 ships called.', '40 ships called.'],
  ])('not %s', (_name, text, why) => expect(farOpenFigure(text, why)).toBe(false));

  it('reads a very long text of figures in linear time', () => {
    const t = Date.now();
    farOpenFigure('over 1 '.repeat(20_000), 'over 1 '.repeat(20_000));
    farOpenFigure('over 1 ship', '9 ship '.repeat(20_000));
    expect(Date.now() - t).toBeLessThan(2_000);
  });
});

describe('the verdict is the judge\'s, never the pattern\'s', () => {
  const run = async (text: string, explanation: string, answer: () => Promise<'yes' | 'no'>, status: VerificationResult['status'] = 'supported', extra: Partial<Claim> = {}) => {
    const asked: string[] = [];
    const provider = {
      name: 'judge', modelId: 'judge-model',
      verifyClaimGrounded: async () => ({ claimId: 'c1', status, explanation, sources: [] }),
      askSameSubject: async () => 'yes',
      askOpenFigure: async (_c: Claim, why: string) => { asked.push(why); return answer(); },
    };
    const claim: Claim = { id: 'c1', text, type: 'fact', importance: 3, ...extra };
    const result = await retrieveThenVerify(claim, provider as never, 'gemini', { name: 'fixture-search', retrieve: async () => [{ title: 't', uri: 'https://example.org/a', snippet: 'x' }] } as never);
    return { result, asked };
  };
  const SILT = ['Over 11 million cubic yards of silt were moved.', 'Sources give 1.4 billion cubic yards of silt.'] as const;

  // Each was called false by a rule that only compared numbers.
  it.each([
    ['The company paid more than $2 million in fines.', 'The company, which had revenue of $4.5 billion, paid more than $2 million in fines.'],
    ['More than 100 ships called at the port in May.', 'The register shows more than 100 ships in May, out of 5,200 ships in the year.'],
    ['Less than 50% of voters turned out.', 'Turnout was below 50%, down 3% on 2019.'],
    ['No more than 5 people live there.', 'The hamlet lies near a city of 80,000 people.'],
  ])('a true claim beside another number stays supported: %s', async (text, why) => {
    const { result, asked } = await run(text, why, async () => 'yes');
    expect(asked).toEqual([why]);
    expect(result).toMatchObject({ status: 'supported', explanation: why });
  });

  it('no: contradicted, and the reader is told why', async () => {
    const { result } = await run(...SILT, async () => 'no');
    expect(result).toMatchObject({ status: 'contradicted', explanation: `${SILT[1]} ${OPEN_FIGURE_NOTE}` });
  });

  it('no answer: not checked, not billed', async () => {
    const { result } = await run(...SILT, async () => { throw new Error('503'); });
    expect(result).toMatchObject({ status: 'unverified', apiError: true });
    expect(isBillableVerdict(result)).toBe(false);
  });

  it('never asked about another verdict, a cited work or a figure that is near', async () => {
    for (const s of ['contradicted', 'mixed', 'unverified'] as const) expect((await run(...SILT, async () => 'no', s)).asked).toEqual([]);
    expect((await run(...SILT, async () => 'no', 'supported', { citation: { title: 'x' } })).asked).toEqual([]);
    expect((await run('Over 11 million cubic yards of silt were moved.', 'It was 11.4 million cubic yards.', async () => 'no')).asked).toEqual([]);
  });

  describe('on Gemini', () => {
    beforeEach(() => generateContent.mockReset());
    const reply = (text: string) => ({ text, candidates: [{ finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 300, candidatesTokenCount: 30 } });
    const claim: Claim = { id: 'c1', text: SILT[0], type: 'fact', importance: 3 };

    it('one call held to yes or no, with its cost recorded', async () => {
      generateContent.mockResolvedValue(reply('{"claimCounts":"silt","evidenceFigure":"1.4 billion","fair":"no"}'));
      const { result, legs } = await captureUsage(() => askOpenFigure(claim, SILT[1], 'k'));
      expect(result).toBe('no');
      expect(generateContent.mock.calls[0]![0].config.responseSchema.properties.fair.enum).toEqual(['yes', 'no']);
      expect(String(generateContent.mock.calls[0]![0].contents)).toBe(openFigurePrompt(SILT[0], SILT[1]));
      expect(legs).toEqual([expect.objectContaining({ callType: 'open-figure:gemini', inputTokens: 300, outputTokens: 30 })]);
    });

    it('any other reply is no answer', async () => {
      generateContent.mockResolvedValue(reply('{"fair":"perhaps"}'));
      await expect(askOpenFigure(claim, SILT[1], 'k')).rejects.toThrow('gave no answer');
      for (const r of [{ fair: 1 }, {}, null, 'no', []]) expect(openFigureAnswerOf(r)).toBeUndefined();
      expect(openFigureAnswerOf([{ fair: 'yes' }])).toBe('yes');
    });
  });
});
