/**
 * Self-copy guard (ruling Dx3 cfc6d505). Live render 2026-12-02: the G01 paragraph's own
 * published article was cited as evidence for its own first-person claim (SUPPORTED).
 * A copy of the text under check must neither support nor contradict; a primary source
 * that quotes one sentence verbatim must still count.
 */
import { describe, it, expect } from 'vitest';
import type { Claim, Source, VerificationResult } from '../types';
import { isCopyOfInput, partitionCopies, COPY_NOTE } from '../lib/self-copy';
import { markSourceSentences } from '../cli/scan';
import { retrieveThenVerify } from '../cli/verify-runner';
import type { LLMProvider, Retriever } from '../providers/base_provider';

const TEXT = [
  'Field notes from the Northwind fleet.',
  '',
  'Northwind runs forty coding agents across two machines. In one working session in September, agents in our fleet made the same kind of mistake 7 times. Each one cited a true number about the wrong subject.',
].join('\n');
const SENTENCE = 'In one working session in September, agents in our fleet made the same kind of mistake 7 times.';
const PREV = 'Northwind runs forty coding agents across two machines.';
const NEXT = 'Each one cited a true number about the wrong subject.';
const PROBES = [{ sentence: SENTENCE, neighbours: [PREV, NEXT] }];

const src = (title: string, excerpts: string[], uri = `https://e.example/${encodeURIComponent(title)}`): Source => ({ title, uri, excerpts });
const SELF_PAGE = src('Field notes from the Northwind fleet | Northwind blog', [`${PREV} ${SENTENCE} ${NEXT}`], 'https://northwind.example/insights/field-notes');
const PRIMARY_QUOTE = src('Northwind quarterly operations release', [`"${SENTENCE}" The figure comes from the incident log for September 14.`]);
const HALF_QUOTE = src('Agent reliability survey', ['In one working session in September, agents made errors; our own logs show 12 failures across 3 fleets.']);

describe('isCopyOfInput: sentence AND a neighbour, verbatim', () => {
  it('a page holding the source sentence and a neighbouring sentence is a copy (the self-page case)', () => {
    expect(isCopyOfInput(SELF_PAGE, PROBES)).toBe(true);
  });

  it('a primary source quoting the sentence verbatim, without the text around it, is NOT a copy', () => {
    expect(isCopyOfInput(PRIMARY_QUOTE, PROBES)).toBe(false);
  });

  it('a page quoting half the sentence with its own evidence is NOT a copy', () => {
    expect(isCopyOfInput(HALF_QUOTE, PROBES)).toBe(false);
  });

  it('normalises quotes, case, whitespace and markdown links before matching', () => {
    const curly = src('Copy', [`${PREV.toUpperCase()}   ${SENTENCE.replace('our', 'our')}\n${NEXT.replace('true', '[true](https://x.example/t)')}`]);
    expect(isCopyOfInput(curly, PROBES)).toBe(true);
  });

  it('no probes (a claim matched to no sentence) never calls anything a copy', () => {
    expect(isCopyOfInput(SELF_PAGE, undefined)).toBe(false);
    expect(isCopyOfInput(SELF_PAGE, [])).toBe(false);
  });

  it('partitionCopies keeps order and splits copies from the rest', () => {
    const { kept, copies } = partitionCopies([PRIMARY_QUOTE, SELF_PAGE, HALF_QUOTE], PROBES);
    expect(kept.map((s) => s.title)).toEqual([PRIMARY_QUOTE.title, HALF_QUOTE.title]);
    expect(copies.map((s) => s.uri)).toEqual([SELF_PAGE.uri]);
  });
});

describe('markSourceSentences', () => {
  it('records the source sentence with its neighbours, from the input text', () => {
    const [c] = markSourceSentences(TEXT, [{ id: 'c1', text: SENTENCE, type: 'fact', importance: 3 }]);
    expect(c.sourceSentences).toEqual([{ sentence: SENTENCE, neighbours: [PREV, NEXT] }]);
  });
});

describe('retrieveThenVerify with the guard', () => {
  const claim: Claim = { id: 'c1', text: SENTENCE, type: 'fact', importance: 3, sourceSentences: PROBES };
  const run = async (sources: Source[]) => {
    const seen: Source[][] = [];
    const provider = {
      modelId: 'judge-test',
      verifyClaimGrounded: async (_c: Claim, s: Source[]): Promise<VerificationResult> => {
        seen.push(s);
        return { claimId: 'c1', status: 'supported', explanation: 'The judge explanation.', sources: s };
      },
    } as unknown as LLMProvider;
    const retriever = { name: 'parallel-search', retrieve: async () => sources } as unknown as Retriever;
    const out = await retrieveThenVerify(claim, provider, 'gemini', retriever);
    return { out, seen };
  };

  it('the judge never sees the copy; the copy comes back marked and the explanation says why', async () => {
    const { out, seen } = await run([SELF_PAGE, PRIMARY_QUOTE]);
    expect(seen).toHaveLength(1);
    expect(seen[0].map((s) => s.uri)).toEqual([PRIMARY_QUOTE.uri]);
    expect(out.status).toBe('supported');
    const copy = (out.sources ?? []).find((s) => s.uri === SELF_PAGE.uri);
    expect(copy?.copyOfInput).toBe(true);
    expect(copy?.note).toBe(COPY_NOTE);
    expect(out.explanation).toMatch(/copy of the text under check/);
  });

  it('only copies found: unverified, the judge is not called, the copies are shown', async () => {
    const { out, seen } = await run([SELF_PAGE]);
    expect(seen).toHaveLength(0);
    expect(out.status).toBe('unverified');
    expect(out.explanation).toMatch(/only sources found were copies/);
    expect(out.sources?.[0].copyOfInput).toBe(true);
  });

  it('no copy among the sources: the judge sees exactly the retrieved set and nothing is added', async () => {
    const { out, seen } = await run([PRIMARY_QUOTE, HALF_QUOTE]);
    expect(seen[0]).toEqual([PRIMARY_QUOTE, HALF_QUOTE]);
    expect(out.explanation).toBe('The judge explanation.');
    expect((out.sources ?? []).some((s) => s.copyOfInput)).toBe(false);
  });
});
