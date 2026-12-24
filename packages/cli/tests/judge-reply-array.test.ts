// NEXUS: judge reply wrapped in a one-element array (the reply could not be read)
//
// The Gemini judge in JSON mode (finishReason STOP) sometimes returned its
// verdict wrapped in a one-element array, about 3 in 100 judge replies:
//   [{"status":"supported","explanation":"..."}]
// readVerdictReply rejected every array, so the claim came back unchecked as
// "the provider's reply could not be read". Two fixes, each tested here:
//   1. the reader takes a one-element array whose element is a verdict as that
//      verdict, and nothing else that is an array;
//   2. the JSON-mode judge call sends a responseSchema for an object, declaring
//      every field the reader uses (structured output drops undeclared fields).
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Claim } from '../types';

const sdk = vi.hoisted(() => ({
  requests: [] as Array<Record<string, any>>,
  text: '',
  // Per model: a thrown error, else the reply text.
  throwOn: {} as Record<string, Error>,
}));
vi.mock('@google/genai', () => ({
  GoogleGenAI: class {
    models = {
      generateContent: async (req: Record<string, any>) => {
        sdk.requests.push(req);
        const err = sdk.throwOn[req.model];
        if (err) throw err;
        return searchThenJudge({
          text: sdk.text,
          usageMetadata: {},
          candidates: [{ finishReason: 'STOP', groundingMetadata: { groundingChunks: [{ web: { title: 'Source', uri: 'https://example.org/a' } }] } }],
        })(req);
      },
    };
  },
}));

import { requestKind, searchThenJudge } from './gemini-search-judge';
import { readVerdictReply, SOURCES_ADDRESS_KEY } from '../providers/verdict-reply';
import { verifyClaimGrounded, verifyClaim } from '../services/geminiService';
import { createOpenAIProvider } from '../providers/openai_provider';
import { createClaudeProvider } from '../providers/claude_provider';
import { createPerplexityProvider } from '../providers/perplexity_provider';

const CLAIM: Claim = { id: 'c1', text: 'The Eiffel Tower is in Paris.', type: 'fact', importance: 3 };
const SOURCES = [{ title: 'Source', uri: 'https://example.org/a', snippet: 'The Eiffel Tower is in Paris, France.' }];

/** The captured shape: JSON mode, finishReason STOP, the verdict object inside a one-element array. */
const ARRAY_REPLY = '[{"status":"supported","explanation":"The sources place the tower in Paris."}]';
const ARRAY_REPLY_WITH_KEY = '[{"status":"supported","sourcesAddressClaim":true,"explanation":"The sources place the tower in Paris."}]';
const ARRAY_REPLY_NOT_ADDRESSED = '[{"status":"contradicted","sourcesAddressClaim":false,"explanation":"No source is about the tower."}]';

/** Arrays that are still not a verdict. */
const UNREADABLE_ARRAYS = [
  '[]',
  '[{"status":"supported","explanation":"a"},{"status":"contradicted","explanation":"b"}]',
  '[[{"status":"supported","explanation":"nested"}]]',
  '[[[{"status":"supported","explanation":"nested twice"}]]]',
  '["supported"]',
  '[null]',
  '[7]',
  '[{"explanation":"no status"}]',
  '[{"status":"likely","explanation":"not a prompt status"}]',
];

const mockFetch = vi.fn();

beforeEach(() => {
  sdk.requests.length = 0;
  sdk.throwOn = {};
  mockFetch.mockReset();
  vi.stubGlobal('fetch', mockFetch);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('readVerdictReply: a one-element array', () => {
  it('reads the captured array shape as its one verdict', () => {
    expect(readVerdictReply(ARRAY_REPLY)).toEqual({ status: 'supported', explanation: 'The sources place the tower in Paris.' });
    expect(readVerdictReply(ARRAY_REPLY_WITH_KEY)).toEqual({ status: 'supported', explanation: 'The sources place the tower in Paris.', sourcesAddressClaim: true });
    expect(readVerdictReply(ARRAY_REPLY_NOT_ADDRESSED)).toEqual({ status: 'contradicted', explanation: 'No source is about the tower.', sourcesAddressClaim: false });
  });

  it('reads the same verdict as the bare object', () => {
    const inner = '{"status":"mixed","explanation":"Evidence both ways."}';
    expect(readVerdictReply(`[${inner}]`)).toEqual(readVerdictReply(inner));
    expect(readVerdictReply(` [ ${inner} ] `)).toEqual(readVerdictReply(inner));
  });

  it('an empty array, two elements, a nested array or a non-verdict element stays unreadable', () => {
    for (const text of UNREADABLE_ARRAYS) expect(readVerdictReply(text), text).toBeNull();
  });
});

describe('Gemini parallel judge (verifyClaimGrounded): the array reply is a verdict', () => {
  it('sources rule on: the array reply is read, not unchecked', async () => {
    sdk.text = ARRAY_REPLY_WITH_KEY;
    const r = await verifyClaimGrounded(CLAIM, SOURCES, 'k', { withExcerpts: true, sourcesRule: true });
    expect(r.status).toBe('supported');
    expect(r.apiError).toBeUndefined();
    expect(r.apiErrorReason).toBeUndefined();
    expect(r.explanation).toBe('The sources place the tower in Paris.');
  });

  it('sources rule on: an array reply saying the sources miss the claim is not checkable', async () => {
    sdk.text = ARRAY_REPLY_NOT_ADDRESSED;
    const r = await verifyClaimGrounded(CLAIM, SOURCES, 'k', { withExcerpts: true, sourcesRule: true });
    expect(r.notCheckable).toBe(true);
    expect(r.apiError).toBeUndefined();
  });

  it('consensus call (no sources rule): the array reply is a vote', async () => {
    sdk.text = ARRAY_REPLY;
    const r = await verifyClaimGrounded(CLAIM, SOURCES, 'k');
    expect(r.status).toBe('supported');
    expect(r.apiError).toBeUndefined();
  });

  it('an unreadable array is still unchecked with reason provider_unparseable', async () => {
    for (const text of UNREADABLE_ARRAYS) {
      sdk.text = text;
      const r = await verifyClaimGrounded(CLAIM, SOURCES, 'k', { sourcesRule: true });
      expect(r.apiErrorReason, text).toBe('provider_unparseable');
    }
  });
});

describe('Gemini google-grounded judge (verifyClaim): the array reply is a verdict', () => {
  it('reads the array reply through cleanJson', async () => {
    sdk.text = ARRAY_REPLY_WITH_KEY;
    const r = await verifyClaim(CLAIM, 'k');
    expect(r.status).toBe('supported');
    expect(r.apiError).toBeUndefined();
    expect(r.sources).toHaveLength(1);
  });

  it('the search carries the googleSearch tool and no response schema or JSON mode; the judge carries both and no tool', async () => {
    sdk.text = ARRAY_REPLY_WITH_KEY;
    await verifyClaim(CLAIM, 'k');
    expect(sdk.requests.map((r) => requestKind(r))).toEqual(['search', 'judge']);
    const [search, judge] = sdk.requests.map((r) => r.config ?? {});
    expect(search.tools).toEqual([{ googleSearch: {} }]);
    expect(search.responseSchema).toBeUndefined();
    expect(search.responseMimeType).toBeUndefined();
    expect(judge.tools).toBeUndefined();
    expect(judge.responseMimeType).toBe('application/json');
    expect(judge.responseSchema.type).toBe('OBJECT');
  });
});

/** Structured output drops any property the schema does not declare: keep only the declared ones. */
function project(reply: Record<string, unknown>, schema: { properties: Record<string, unknown> }): Record<string, unknown> {
  return Object.fromEntries(Object.entries(reply).filter(([k]) => k in schema.properties));
}

describe('Gemini parallel judge sends a responseSchema for one verdict object', () => {
  const STATUSES = ['supported', 'contradicted', 'mixed', 'unverified'];

  it('sources rule on: an object with status, the sources key and explanation, in the prompt order, all required', async () => {
    sdk.text = '{"status":"supported","sourcesAddressClaim":true,"explanation":"e"}';
    await verifyClaimGrounded(CLAIM, SOURCES, 'k', { withExcerpts: true, sourcesRule: true });
    const config = sdk.requests[0].config ?? {};
    expect(config.responseMimeType).toBe('application/json');
    expect(config.tools).toBeUndefined();
    const schema = config.responseSchema;
    expect(schema).toBeDefined();
    expect(schema.type).toBe('OBJECT');
    expect(Object.keys(schema.properties).sort()).toEqual(['explanation', SOURCES_ADDRESS_KEY, 'status'].sort());
    expect(schema.properties.status).toEqual({ type: 'STRING', enum: STATUSES });
    expect(schema.properties.explanation).toEqual({ type: 'STRING' });
    expect(schema.properties[SOURCES_ADDRESS_KEY]).toEqual({ type: 'BOOLEAN' });
    expect(schema.propertyOrdering).toEqual(['status', SOURCES_ADDRESS_KEY, 'explanation']);
    expect([...schema.required].sort()).toEqual(['explanation', SOURCES_ADDRESS_KEY, 'status'].sort());
  });

  it('consensus call: status and explanation only (the sources key is not asked for or read)', async () => {
    sdk.text = '{"status":"mixed","explanation":"e"}';
    await verifyClaimGrounded(CLAIM, SOURCES, 'k');
    const schema = sdk.requests[0].config?.responseSchema;
    expect(schema).toBeDefined();
    expect(Object.keys(schema.properties).sort()).toEqual(['explanation', 'status']);
    expect(schema.properties.status).toEqual({ type: 'STRING', enum: STATUSES });
    expect(schema.propertyOrdering).toEqual(['status', 'explanation']);
    expect([...schema.required].sort()).toEqual(['explanation', 'status']);
  });

  it('declares every field the reader uses: a reply cut to the declared fields reads the same', async () => {
    for (const sourcesRule of [true, false]) {
      sdk.requests.length = 0;
      sdk.text = '{"status":"mixed","explanation":"e"}';
      await verifyClaimGrounded(CLAIM, SOURCES, 'k', { sourcesRule });
      const schema = sdk.requests[0].config?.responseSchema;
      expect(schema).toBeDefined();
      for (const addressed of [true, false]) {
        const full = { status: 'contradicted', [SOURCES_ADDRESS_KEY]: addressed, explanation: 'Why.' };
        const cut = readVerdictReply(JSON.stringify(project(full, schema)));
        const whole = readVerdictReply(JSON.stringify(full));
        if (sourcesRule) expect(cut).toEqual(whole);
        // Without the sources rule the caller ignores the key, so only status and explanation must survive.
        else expect({ status: cut?.status, explanation: cut?.explanation }).toEqual({ status: whole?.status, explanation: whole?.explanation });
      }
    }
  });

  it('the rate-limit fallback request carries the same schema', async () => {
    vi.stubEnv('FAULTLINE_GEMINI_MODEL', 'judge-primary');
    vi.stubEnv('FAULTLINE_GEMINI_FALLBACK_MODEL', 'judge-fallback');
    vi.resetModules();
    try {
      const service = await import('../services/geminiService');
      sdk.throwOn['judge-primary'] = new Error('got status: 429 Too Many Requests. {"error":{"code":429,"status":"RESOURCE_EXHAUSTED"}}');
      sdk.text = ARRAY_REPLY_WITH_KEY;
      const r = await service.verifyClaimGrounded(CLAIM, SOURCES, 'k', { sourcesRule: true, rateLimitFallback: true });
      expect(sdk.requests.map((q) => q.model)).toEqual(['judge-primary', 'judge-fallback']);
      expect(sdk.requests[1].config?.responseSchema).toEqual(sdk.requests[0].config?.responseSchema);
      expect(sdk.requests[1].config?.responseSchema?.properties?.[SOURCES_ADDRESS_KEY]).toEqual({ type: 'BOOLEAN' });
      expect(r.status).toBe('supported');
      expect(r.provenance?.judgeFallback).toBe(true);
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });
});

function ok(body: unknown) {
  return { ok: true, status: 200, statusText: 'OK', json: async () => body, text: async () => JSON.stringify(body) };
}
const REPLY: Record<string, (t: string) => unknown> = {
  openai: (t) => ({ choices: [{ message: { content: t } }] }),
  claude: (t) => ({ content: [{ type: 'text', text: t }], usage: {} }),
  perplexity: (t) => ({ choices: [{ message: { content: t } }], citations: [] }),
};
const FACTORY = { openai: createOpenAIProvider, claude: createClaudeProvider, perplexity: createPerplexityProvider };

describe.each(['openai', 'claude', 'perplexity'] as const)('%s (shares the reader)', (name) => {
  it('an object reply is still a verdict', async () => {
    mockFetch.mockResolvedValueOnce(ok(REPLY[name]('{"status":"mixed","explanation":"Evidence both ways."}')));
    const r = await FACTORY[name]('k').verifyClaim(CLAIM);
    expect(r.status).toBe('mixed');
    expect(r.apiError).toBeUndefined();
  });

  it('a one-element array reply is now a verdict too', async () => {
    mockFetch.mockResolvedValueOnce(ok(REPLY[name](ARRAY_REPLY)));
    const r = await FACTORY[name]('k').verifyClaim(CLAIM);
    expect(r.status).toBe('supported');
    expect(r.apiError).toBeUndefined();
  });

  it('an unreadable array is still unchecked with reason provider_unparseable', async () => {
    for (const text of UNREADABLE_ARRAYS) {
      mockFetch.mockResolvedValueOnce(ok(REPLY[name](text)));
      const r = await FACTORY[name]('k').verifyClaim(CLAIM);
      expect(r.apiErrorReason, `${name} ${text}`).toBe('provider_unparseable');
    }
  });
});

describe.each(['openai', 'claude'] as const)('%s consensus vote (verifyClaimGrounded)', (name) => {
  it('a one-element array reply is a vote, with the shared sources', async () => {
    mockFetch.mockResolvedValueOnce(ok(REPLY[name](ARRAY_REPLY)));
    const r = await FACTORY[name]('k').verifyClaimGrounded!(CLAIM, SOURCES);
    expect(r.status).toBe('supported');
    expect(r.apiError).toBeUndefined();
    expect(r.sources).toHaveLength(1);
  });
});
