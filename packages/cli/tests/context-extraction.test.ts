/**
 * Extraction asks every provider for the optional context object, and a scan
 * keeps only the fields its paragraph check passes. Claim text, coverage and
 * the verify cap are the same with context as without it. No network call is
 * made: the Gemini SDK and fetch are stubbed, and scan() runs on a registered
 * fixture provider. Fixtures are synthetic.
 */
// Validates: context-fields pre-registration, items 1 to 3 (docs/research/2026-11-25-context-fields/PREREG.md)
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import type { Claim } from '../types';

const sdk = vi.hoisted(() => ({ requests: [] as any[], text: '[]' }));
vi.mock('@google/genai', () => ({
  GoogleGenAI: class {
    models = {
      generateContent: async (req: any) => {
        sdk.requests.push(req);
        return { text: sdk.text, candidates: [{ finishReason: 'STOP' }], usageMetadata: {} };
      },
    };
  },
}));

import { extractClaims } from '../services/geminiService';
import { CONTEXT_EXTRACTION_RULE, GEMINI_CONTEXT_SCHEMA } from '../lib/claim-context';
import { createOpenAIProvider } from '../providers/openai_provider';
import { createClaudeProvider } from '../providers/claude_provider';
import { createPerplexityProvider } from '../providers/perplexity_provider';
import { registerProvider } from '../providers/registry';
import { scan, extractForFullScan } from '../cli/scan';

beforeEach(() => { sdk.requests = []; });

describe('the extraction request asks for context', () => {
  it('gemini: the response schema has the context object and the prompt has the rule', async () => {
    sdk.text = JSON.stringify([{ id: 'c1', text: 'Their spend rose 7%.', type: 'fact', importance: 3, context: { subject: 'the regional councils', other: 'x' } }]);
    const claims = await extractClaims('The regional councils cut staff. Their spend rose 7%.', 'k');
    const req = sdk.requests[0];
    const item = req.config.responseSchema.items;
    expect(item.properties.context).toEqual(GEMINI_CONTEXT_SCHEMA);
    expect(item.required).toEqual(['id', 'text', 'type', 'importance']);
    expect(req.contents.parts[0].text).toContain(CONTEXT_EXTRACTION_RULE);
    // The provider returns the shape-checked object; the paragraph check runs in the scan.
    expect(claims[0].context).toEqual({ subject: 'the regional councils' });
    expect(claims[0].text).toBe('Their spend rose 7%.');
  });

  it('openai, claude and perplexity: the prompt has the same rule', async () => {
    const reply = '{"claims":[]}';
    const fetchMock = vi.fn(async (url: string) => ({
      ok: true, status: 200, statusText: 'OK',
      json: async () => (String(url).includes('anthropic')
        ? { content: [{ type: 'text', text: '[]' }], usage: {} }
        : { choices: [{ message: { content: reply } }], usage: {} }),
    }));
    vi.stubGlobal('fetch', fetchMock);
    try {
      await createOpenAIProvider('k').extractClaims('Some text to split.');
      await createClaudeProvider('k').extractClaims('Some text to split.');
      await createPerplexityProvider('k').extractClaims('Some text to split.');
    } finally {
      vi.unstubAllGlobals();
    }
    expect(fetchMock).toHaveBeenCalledTimes(3);
    for (const call of fetchMock.mock.calls) {
      const body = JSON.parse((call as any)[1].body);
      const content = body.messages[0].content;
      const text = typeof content === 'string' ? content : content.find((c: any) => typeof c.text === 'string').text;
      expect(text).toContain(CONTEXT_EXTRACTION_RULE);
    }
  });
});

describe('a scan keeps only the context fields its paragraph holds', () => {
  const P1 = 'The Lakeside water board published its annual report in March.';
  const P2 = 'Their repair backlog fell by a third compared with the year before. Leak reports also dropped across the northern district.';
  const TEXT = `${P1}\n\n${P2}`;
  const base: Claim[] = [
    { id: 'c1', text: P1, type: 'fact', importance: 3 },
    { id: 'c2', text: 'Their repair backlog fell by a third compared with the year before.', type: 'fact', importance: 4 },
    { id: 'c3', text: 'Leak reports also dropped across the northern district.', type: 'fact', importance: 3 },
  ];
  const withContext: Claim[] = [
    base[0],
    // subject is only in paragraph 1: dropped. baseline is in paragraph 2: kept.
    { ...base[1], context: { subject: 'The Lakeside water board', baseline: 'the year before' } },
    // invented: dropped.
    { ...base[2], context: { time: 'in the first quarter' } },
  ];
  let extracted: Claim[] = base;
  const judged: Claim[] = [];
  let savedKey: string | undefined;

  beforeAll(() => {
    savedKey = process.env.GEMINI_API_KEY;
    process.env.GEMINI_API_KEY = 'fixture-unused';
    registerProvider('context-fixture', () => ({
      name: 'Context fixture',
      modelId: 'fixture-v1',
      extractClaims: async (): Promise<Claim[]> => extracted.map((c) => ({ ...c })),
      verifyClaim: async (c: Claim) => { judged.push(c); return { claimId: c.id, status: 'supported', explanation: 'ok', sources: [] }; },
      generateCritiqueAndPrompt: async () => ({ critique: '', improvedPrompt: '' }),
    }) as never);
  });
  afterAll(() => { if (savedKey === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = savedKey; });
  beforeEach(() => { judged.length = 0; });

  it('scan(): checked context reaches the claims and the verify call; text is unchanged', async () => {
    extracted = withContext;
    const r = await scan(TEXT, 'context-fixture');
    const byId = Object.fromEntries(r.claims.map((c) => [c.id, c]));
    expect(byId.c2.context).toEqual({ baseline: 'the year before' });
    expect(byId.c3).not.toHaveProperty('context');
    expect(byId.c1).not.toHaveProperty('context');
    expect(r.claims.map((c) => c.text)).toEqual(base.map((c) => c.text));
    expect(judged.find((c) => c.id === 'c2')?.context).toEqual({ baseline: 'the year before' });
  });

  it('claims, coverage and the verify cap are the same with context as without it', async () => {
    extracted = base;
    const plain = await scan(TEXT, 'context-fixture', undefined, undefined, undefined, undefined, undefined, { verifyCap: 2 });
    extracted = withContext;
    const ctx = await scan(TEXT, 'context-fixture', undefined, undefined, undefined, undefined, undefined, { verifyCap: 2 });
    const strip = (cs: Claim[]) => cs.map(({ context: _c, ...rest }) => rest);
    expect(strip(ctx.claims)).toEqual(plain.claims);
    expect(Object.keys(ctx.verifications)).toEqual(Object.keys(plain.verifications));
    expect(ctx.verification).toEqual(plain.verification);
  });

  it('extractForFullScan(): the same check, and the same units', async () => {
    extracted = withContext;
    const est = await extractForFullScan(TEXT, 'context-fixture');
    expect(est.claims.find((c) => c.id === 'c2')?.context).toEqual({ baseline: 'the year before' });
    expect(est.claims.find((c) => c.id === 'c3')).not.toHaveProperty('context');
    extracted = base;
    const plain = await extractForFullScan(TEXT, 'context-fixture');
    expect(est.units).toBe(plain.units);
    expect(est.factClaims).toBe(plain.factClaims);
  });

  it('a scan whose extraction returns no context sends claims with no context field', async () => {
    extracted = base;
    const r = await scan(TEXT, 'context-fixture');
    for (const c of r.claims) expect(c).not.toHaveProperty('context');
    for (const c of judged) expect(c).not.toHaveProperty('context');
  });
});

// 24 Nov mock session, gold row G01: a first-person claim ("agents in our fleet") had no subject set,
// so the judge used another author's post. The rule names first person and asks for the named speaker.
describe('context rule: first person', () => {
  it('asks extraction to set the subject for first-person claims from the speaker the paragraph names', () => {
    expect(CONTEXT_EXTRACTION_RULE).toMatch(/first person \(I, we, our, us, my\)/);
    expect(CONTEXT_EXTRACTION_RULE).toContain('copy the name of the person or organization the paragraph says is speaking');
  });
});
