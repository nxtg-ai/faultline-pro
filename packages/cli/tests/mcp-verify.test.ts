// @vitest-environment node
// Validates: N-1.18.11.7.35 (verify_claims MCP server ships as a bin inside @nxtg/faultline)
// Port of packages/mcp/tests/verify.test.ts against the in-package copy (cli/mcp/verify.ts).
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, existsSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { verifyClaims, autoDetectProvider, isGrounded, AUDIT_OFF_REASON, NO_KEY_MESSAGE, hasNoKey } from '../cli/mcp/verify.js';
import { calculateRisk } from '../lib/overall-risk.js';
import { notCheckableVerdict } from '../lib/verdict-guard.js';
import type { ScanResult } from '../cli/scan.js';
import { ExtractionError } from '../providers/extraction-error.js';

/** Build a ScanResult the way the engine does, for mapping tests. */
function scanResult(over: Partial<ScanResult> = {}): ScanResult {
  return {
    input: 'text',
    provider: 'mock',
    claims: [
      { id: 'c1', text: 'Claim one', type: 'fact', importance: 5 },
      { id: 'c2', text: 'Claim two', type: 'fact', importance: 3 },
    ],
    verifications: {
      c1: { claimId: 'c1', status: 'supported', explanation: 'ok', sources: [] },
      c2: { claimId: 'c2', status: 'contradicted', explanation: 'no', sources: [] },
    },
    overallRisk: 'medium',
    complianceReport: {} as ScanResult['complianceReport'],
    ruleFindings: [],
    verificationErrors: 0,
    degraded: false,
    ...over,
  };
}

let auditRoot: string;

// These tests inject a scan and often name no provider. With no key and no
// provider a local call is refused (see 'no key' below), so they opt into the
// mock provider explicitly, the way a user asking for a demo would.
const KEY_VARS = ['FAULTLINE_PROVIDER', 'GEMINI_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'PERPLEXITY_API_KEY'];
const savedKeys: Record<string, string | undefined> = {};

beforeEach(() => {
  auditRoot = mkdtempSync(join(tmpdir(), 'fl-mcp-'));
  process.env.FAULTLINE_HISTORY_DIR = auditRoot;
  delete process.env.FAULTLINE_MCP_NO_HISTORY;
  for (const k of KEY_VARS) savedKeys[k] = process.env[k];
  process.env.FAULTLINE_PROVIDER = 'mock';
});

afterEach(() => {
  rmSync(auditRoot, { recursive: true, force: true });
  delete process.env.FAULTLINE_HISTORY_DIR;
  delete process.env.FAULTLINE_MCP_NO_HISTORY;
  for (const k of KEY_VARS) {
    if (savedKeys[k] === undefined) delete process.env[k];
    else process.env[k] = savedKeys[k];
  }
});

describe('verifyClaims — input handling', () => {
  it('rejects empty text rather than scanning nothing', async () => {
    await expect(verifyClaims({ text: '   ' }, { scanFn: async () => scanResult() })).rejects.toThrow(
      /non-empty/i,
    );
  });
});

describe('verifyClaims — failed extraction', () => {
  it('rejects with the ExtractionError (no verdicts, no audit record) so the tool reports a failure', async () => {
    const failure = new ExtractionError('invalid_output', new SyntaxError('Unterminated string in JSON'));
    const err = await verifyClaims(
      { text: 'The Eiffel Tower is in Paris. It opened in 1889.', provider: 'mock' },
      { scanFn: async () => { throw failure; }, transport: { mode: 'local' } },
    ).catch((e: unknown) => e);

    expect(err).toBe(failure);
    expect((err as ExtractionError).message).toMatch(/^Claim extraction failed/);
    expect((err as ExtractionError).message).not.toContain('Unterminated');
    expect(readdirSync(auditRoot, { recursive: true })).toEqual([]);
  });
});

describe('verifyClaims — mapping', () => {
  it('maps each claim to its verdict', async () => {
    const out = await verifyClaims({ text: 'x' }, { scanFn: async () => scanResult() });
    expect(out.claims.map((c) => c.verdict)).toEqual(['SUPPORTED', 'CONTRADICTED']);
    expect(out.claims_total).toBe(2);
    expect(out.degraded).toBe(false);
  });

  it('orders claims most-important-first', async () => {
    const out = await verifyClaims(
      { text: 'x' },
      {
        scanFn: async () =>
          scanResult({
            claims: [
              { id: 'c1', text: 'minor', type: 'fact', importance: 1 },
              { id: 'c2', text: 'major', type: 'fact', importance: 5 },
            ],
          }),
      },
    );
    expect(out.claims[0].claim).toBe('major');
  });

  it('truncates to max_claims but reports the true total', async () => {
    const out = await verifyClaims({ text: 'x', max_claims: 1 }, { scanFn: async () => scanResult() });
    expect(out.claims).toHaveLength(1);
    expect(out.claims_total).toBe(2);
    expect(out.truncated).toBe(true);
  });

  it('does not mark truncated when max_claims exceeds the claim count', async () => {
    const out = await verifyClaims({ text: 'x', max_claims: 99 }, { scanFn: async () => scanResult() });
    expect(out.truncated).toBe(false);
  });
});

describe('verifyClaims — degradation signal', () => {
  it('reports degraded when the engine flags it', async () => {
    const out = await verifyClaims({ text: 'x' }, { scanFn: async () =>
      scanResult({
        verifications: {
          c1: { claimId: 'c1', status: 'supported', explanation: 'ok', sources: [] },
          c2: {
            claimId: 'c2',
            status: 'unverified',
            explanation: 'quota',
            sources: [],
            apiError: true,
          },
        },
        verificationErrors: 1,
        degraded: true,
      }) },
    );
    expect(out.degraded).toBe(true);
    expect(out.unchecked_count).toBe(1);
    expect(out.summary).toMatch(/DEGRADED/);
    expect(out.summary).toMatch(/not a clean bill of health/i);
  });

  it('counts unchecked claims across ALL claims, not just the truncated page', async () => {
    // The critical property: narrowing the view with max_claims must not hide
    // that other claims went unchecked. A caller trusting a truncated, clean-
    // looking page would ship unverified assertions.
    const out = await verifyClaims({ text: 'x', max_claims: 1 }, { scanFn: async () =>
      scanResult({
        verifications: {
          c1: { claimId: 'c1', status: 'supported', explanation: 'ok', sources: [] },
          c2: {
            claimId: 'c2',
            status: 'unverified',
            explanation: 'quota',
            sources: [],
            apiError: true,
          },
        },
        verificationErrors: 1,
        degraded: true,
      }) },
    );
    // The unchecked claim is returned too, beyond max_claims (GoPMO 1.18.11.7.144):
    // a capped reply must show WHICH claim went unchecked, not only how many.
    expect(out.claims.map((c) => [c.claim, c.verdict])).toEqual([['Claim one', 'SUPPORTED'], ['Claim two', 'UNCHECKED']]);
    expect(out.unchecked_count).toBe(1);
    expect(out.degraded).toBe(true);
  });

  it('treats a missing verification record as degradation', async () => {
    const out = await verifyClaims({ text: 'x' }, { scanFn: async () =>
      scanResult({ verifications: {}, degraded: false, verificationErrors: 0 }) },
    );
    expect(out.degraded).toBe(true);
    expect(out.unchecked_count).toBe(2);
  });
});

describe('verifyClaims — audit evidence', () => {
  it('writes a real audit record and returns a ref that resolves to it', async () => {
    const out = await verifyClaims({ text: 'x' }, { scanFn: async () => scanResult() });
    expect(out.audit_ref).toMatch(/^fl_[0-9a-f]{16}$/);
    expect(out.audit_path).toBeDefined();
    expect(existsSync(out.audit_path!)).toBe(true);

    const record = JSON.parse(readFileSync(out.audit_path!, 'utf-8'));
    expect(record.id).toBe(out.audit_ref);
    expect(record.source).toBe('mcp:verify_claims');
    expect(record.scanResult.claims).toHaveLength(2);
  });

  it('omits audit_ref rather than returning a dangling id when persistence is off', async () => {
    process.env.FAULTLINE_MCP_NO_HISTORY = '1';
    const out = await verifyClaims({ text: 'x' }, { scanFn: async () => scanResult() });
    expect(out.audit_ref).toBeUndefined();
    expect(out.audit_skipped).toMatch(/FAULTLINE_MCP_NO_HISTORY/);
  });
});

describe('grounding — verdicts without evidence must not read as evidence', () => {
  it('recognises gemini as grounded in both flag and display form', () => {
    expect(isGrounded('gemini')).toBe(true);
    expect(isGrounded('Google Gemini')).toBe(true);
  });

  it('recognises perplexity, which searches the web on every call and returns its citations', () => {
    expect(isGrounded('perplexity')).toBe(true);
    expect(isGrounded('Perplexity')).toBe(true);
  });

  it('does not claim grounding for providers that judge from model knowledge', () => {
    for (const p of ['openai', 'OpenAI', 'claude', 'mock']) {
      expect(isGrounded(p)).toBe(false);
    }
  });

  it('treats an unnamed provider as grounded — both transports default to gemini', () => {
    expect(isGrounded()).toBe(true);
    expect(isGrounded('')).toBe(true);
  });

  it('flags an ungrounded scan loudly in the summary', async () => {
    const out = await verifyClaims({ text: 'x', provider: 'openai' }, { scanFn: async () =>
      scanResult({ provider: 'OpenAI' }) },
    );
    expect(out.grounded).toBe(false);
    expect(out.summary).toMatch(/NOT GROUNDED/);
    expect(out.summary).toMatch(/no evidence/i);
  });

  it('a Perplexity scan is not called ungrounded, in the field or in the summary', async () => {
    const out = await verifyClaims({ text: 'x', provider: 'perplexity' }, { scanFn: async () =>
      scanResult({ provider: 'Perplexity' }) },
    );
    expect(out.grounded).toBe(true);
    expect(out.summary).not.toMatch(/NOT GROUNDED/);
    expect(out.summary).not.toMatch(/model knowledge/);
  });

  it('hosted: reads the provider that ran, not the one that was named', async () => {
    // Below Enterprise the API runs Gemini whatever provider the caller names.
    const reply = scanResult({ provider: 'Google Gemini', verifications: { c1: { claimId: 'c1', status: 'supported', explanation: 'ok', sources: [{ title: 'S', uri: 'https://s.example' }] } } });
    const out = await verifyClaims({ text: 'x', provider: 'openai' }, {
      transport: { mode: 'hosted', apiUrl: 'https://api.example', apiKey: 'k' },
      fetchImpl: (async () => new Response(JSON.stringify(reply), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch,
      audit: false,
    });
    expect(out.provider).toBe('Google Gemini');
    expect(out.grounded).toBe(true);
    expect(out.summary).not.toMatch(/NOT GROUNDED/);
  });

  it('counts real verdicts that carry no source URL', async () => {
    const out = await verifyClaims({ text: 'x', provider: 'gemini' }, { scanFn: async () =>
      scanResult({ provider: 'Google Gemini', verifications: {
        c1: { claimId: 'c1', status: 'supported', explanation: 'ok', sources: [{ title: 'S', uri: 'https://s.example' }] },
        c2: { claimId: 'c2', status: 'contradicted', explanation: 'no', sources: [] },
      } }) },
    );
    expect(out.grounded).toBe(true);
    expect(out.unsourced_count).toBe(1);
    expect(out.summary).toMatch(/no supporting source URL/);
  });

  // GoPMO 1.18.11.36: with an own key the newer Gemini models often answered without searching, and the reply still said grounded.
  const NO_SEARCH = { status: 'unverified' as const, explanation: 'no source', sources: [], noSourceAbstain: true as const, provenance: { provider: 'gemini', model: 'm', verifiedAt: 't', retriever: 'gemini-grounding' } };
  const scanWith = (over: Record<string, unknown>, provider = 'Google Gemini') => verifyClaims({ text: 'x', provider: provider === 'mock' ? 'mock' : 'gemini' }, { scanFn: async () =>
    scanResult({ provider, verifications: { c1: { claimId: 'c1', ...NO_SEARCH, ...over }, c2: { claimId: 'c2', ...NO_SEARCH } } as never }) });

  it('Gemini that answered without searching is not grounded, and the summary says so', async () => {
    const out = await scanWith({});
    expect(out.grounded).toBe(false);
    expect(out.summary).toMatch(/NOT GROUNDED: no search came back/);
    expect(out.summary).not.toMatch(/Set GEMINI_API_KEY/);
  });

  it.each<[string, Record<string, unknown>]>([
    ['a page', { sources: [{ title: 'S', uri: 'https://s.example' }] }],
    ['that a search ran, when nothing it found could count', { searched: true }],
    ['the queries of a search, on a reply without that mark', { webSearchQueries: ['harbour office 2019'] }],
    ['a retriever that always searches', { provenance: { provider: 'gemini', model: 'm', verifiedAt: 't', retriever: 'parallel-search' } }],
  ])('grounded when one claim names %s', async (_name, over) => {
    expect((await scanWith(over)).grounded).toBe(true);
  });

  it.each(['gemini', 'openai'])('%s: a claim its DOI confirmed has a page to open, so nothing is warned of; one without a page still is', async (provider) => {
    const doi = { status: 'supported' as const, explanation: 'registered', sources: [{ title: 'S', uri: 'https://doi.org/10.1/x' }], provenance: { provider, model: 'm', verifiedAt: 't', retriever: 'doi-resolver' } };
    const run = (c2: Record<string, unknown>) => verifyClaims({ text: 'x', provider }, { scanFn: async () => scanResult({ provider, verifications: { c1: { claimId: 'c1', ...doi }, c2: { claimId: 'c2', ...c2 } } as never }) });
    const pages = await run(doi);
    expect(pages.grounded).toBe(false);
    expect(pages.summary).not.toMatch(/NOT GROUNDED/);
    expect((await run({ status: 'unverified', explanation: 'none', sources: [] })).summary).toMatch(/NOT GROUNDED/);
  });

  it('one failed claim does not hide that the others rest on no search', async () => {
    const memory = { status: 'supported' as const, explanation: 'known', sources: [] };
    const run = (c2: Record<string, unknown>) => verifyClaims({ text: 'x', provider: 'openai' }, { scanFn: async () => scanResult({ provider: 'OpenAI', degraded: true, verifications: { c1: { claimId: 'c1', ...memory }, c2: { claimId: 'c2', ...c2 } } as never }) });
    const partly = await run({ status: 'unverified', explanation: 'failed', sources: [], apiError: true });
    expect(partly.summary).toMatch(/DEGRADED/);
    expect(partly.summary).toMatch(/NOT GROUNDED/);
    const all = await verifyClaims({ text: 'x', provider: 'openai' }, { scanFn: async () => scanResult({ provider: 'OpenAI', degraded: true, verifications: {
      c1: { claimId: 'c1', status: 'unverified', explanation: 'failed', sources: [], apiError: true }, c2: { claimId: 'c2', status: 'unverified', explanation: 'failed', sources: [], apiError: true } } }) });
    expect(all.summary).toMatch(/DEGRADED/);
    expect(all.summary).not.toMatch(/NOT GROUNDED/);
  });

  it('one DOI looked up in a register is no web search', async () => {
    const out = await scanWith({ sources: [{ title: 'S', uri: 'https://doi.org/10.1/x' }], provenance: { provider: 'gemini', model: 'm', verifiedAt: 't', retriever: 'doi-resolver' } });
    expect(out.grounded).toBe(false);
  });

  it('a scan whose every search failed, and the mock provider, are not grounded', async () => {
    expect((await verifyClaims({ text: 'x', provider: 'gemini' }, { scanFn: async () => scanResult({ provider: 'Google Gemini', degraded: true, verifications: {
      c1: { claimId: 'c1', status: 'unverified', explanation: 'failed', sources: [], apiError: true }, c2: { claimId: 'c2', status: 'unverified', explanation: 'failed', sources: [], apiError: true },
    } }) })).grounded).toBe(false);
    expect((await scanWith({ sources: [{ title: 'S', uri: 'https://s.example' }] }, 'mock')).grounded).toBe(false);
  });

  it('does not count UNCHECKED claims as unsourced verdicts', async () => {
    const out = await verifyClaims({ text: 'x', provider: 'gemini' }, { scanFn: async () =>
      scanResult({
        verifications: {
          c1: {
            claimId: 'c1',
            status: 'supported',
            explanation: 'ok',
            sources: [{ title: 'S', uri: 'https://s.example' }],
          },
          c2: {
            claimId: 'c2',
            status: 'unverified',
            explanation: 'quota',
            sources: [],
            apiError: true,
          },
        },
        degraded: true,
        verificationErrors: 1,
      }) },
    );
    expect(out.unsourced_count).toBe(0);
  });
});

describe('risk_score — no reading without evidence', () => {
  it('returns null when not one claim received a real verdict', async () => {
    // Reproduces the live invalid-key run: the engine bands a fully-degraded
    // scan as "low" because nothing was contradicted. Emitting that number
    // would report "safe" on the basis of nothing having been checked.
    const out = await verifyClaims({ text: 'x' }, { scanFn: async () =>
      scanResult({
        overallRisk: 'low',
        verifications: {
          c1: { claimId: 'c1', status: 'unverified', explanation: 'e', sources: [], apiError: true },
          c2: { claimId: 'c2', status: 'unverified', explanation: 'e', sources: [], apiError: true },
        },
        verificationErrors: 2,
        degraded: true,
      }) },
    );
    expect(out.risk_score).toBeNull();
    expect(out.summary).toMatch(/risk UNKNOWN/);
    expect(out.summary).not.toMatch(/risk LOW/);
  });

  it('still reports a score when at least one claim was really checked', async () => {
    const out = await verifyClaims({ text: 'x' }, { scanFn: async () =>
      scanResult({
        overallRisk: 'high',
        verifications: {
          c1: { claimId: 'c1', status: 'supported', explanation: 'ok', sources: [] },
          c2: { claimId: 'c2', status: 'unverified', explanation: 'e', sources: [], apiError: true },
        },
        verificationErrors: 1,
        degraded: true,
      }) },
    );
    expect(out.risk_score).toBe(75);
    expect(out.degraded).toBe(true);
  });

  it('treats an all-skipped scan as having no risk reading', async () => {
    const out = await verifyClaims({ text: 'x' }, { scanFn: async () =>
      scanResult({
        overallRisk: 'low',
        verifications: {
          c1: { claimId: 'c1', status: 'skipped', explanation: 'opinion', sources: [] },
          c2: { claimId: 'c2', status: 'skipped', explanation: 'opinion', sources: [] },
        },
      }) },
    );
    expect(out.risk_score).toBeNull();
  });
});

describe('transport mode', () => {
  /** A fetch stub that records the request and returns a scan result. */
  function stubFetch(result = scanResult({ provider: 'Google Gemini' })) {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const impl = (async (url: string, init: RequestInit) => {
      calls.push({ url, body: JSON.parse(init.body as string) });
      return {
        ok: true,
        status: 200,
        json: async () => result,
        text: async () => '',
      };
    }) as unknown as typeof fetch;
    return { impl, calls };
  }

  it('reports local mode and does not touch the network', async () => {
    const { impl, calls } = stubFetch();
    const out = await verifyClaims(
      { text: 'x', provider: 'gemini' },
      { scanFn: async () => scanResult(), fetchImpl: impl, transport: { mode: 'local' } },
    );
    expect(out.mode).toBe('local');
    expect(calls).toHaveLength(0);
  });

  it('reports hosted mode and posts to the API', async () => {
    const { impl, calls } = stubFetch();
    const out = await verifyClaims(
      { text: 'check this' },
      {
        fetchImpl: impl,
        transport: { mode: 'hosted', apiUrl: 'https://x.test', apiKey: 'k' },
      },
    );
    expect(out.mode).toBe('hosted');
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://x.test/scan');
  });

  it('omits the provider in hosted mode so the server default applies', async () => {
    // Hosted holds server-side provider keys; forcing a local autodetect here
    // would send 'mock' to a server perfectly able to run grounded gemini.
    const { impl, calls } = stubFetch();
    await verifyClaims(
      { text: 'x' },
      { fetchImpl: impl, transport: { mode: 'hosted', apiUrl: 'https://x.test', apiKey: 'k' } },
    );
    expect(calls[0].body).toEqual({ text: 'x' });
  });

  it('still honours an explicitly requested provider in hosted mode', async () => {
    const { impl, calls } = stubFetch();
    await verifyClaims(
      { text: 'x', provider: 'claude' },
      { fetchImpl: impl, transport: { mode: 'hosted', apiUrl: 'https://x.test', apiKey: 'k' } },
    );
    expect(calls[0].body).toEqual({ text: 'x', provider: 'claude' });
  });

  it('surfaces a hosted rejection as an error, never as a clean result', async () => {
    const impl = (async () => ({
      ok: false,
      status: 401,
      json: async () => ({}),
      text: async () => '{"error":"Unauthorized"}',
    })) as unknown as typeof fetch;

    await expect(
      verifyClaims(
        { text: 'x' },
        { fetchImpl: impl, transport: { mode: 'hosted', apiUrl: 'https://x.test', apiKey: 'bad' } },
      ),
    ).rejects.toThrow(/401/);
  });
});

describe('autoDetectProvider', () => {
  it('honours an explicit FAULTLINE_PROVIDER first', () => {
    expect(autoDetectProvider({ FAULTLINE_PROVIDER: 'claude', GEMINI_API_KEY: 'k' })).toBe('claude');
  });

  it('follows the CLI precedence order', () => {
    expect(autoDetectProvider({ GEMINI_API_KEY: 'k', OPENAI_API_KEY: 'k' })).toBe('gemini');
    expect(autoDetectProvider({ OPENAI_API_KEY: 'k', ANTHROPIC_API_KEY: 'k' })).toBe('openai');
    expect(autoDetectProvider({ ANTHROPIC_API_KEY: 'k' })).toBe('claude');
    expect(autoDetectProvider({ PERPLEXITY_API_KEY: 'k' })).toBe('perplexity');
  });

  it('falls back to mock when no key is present', () => {
    expect(autoDetectProvider({})).toBe('mock');
  });
});

describe('verifyClaims — an unverified claim is never read as low risk', () => {
  // Validates: the engine's overall risk rule through the MCP verify_claims path.
  it('runs the real engine on the mock provider (every verdict unverified) and reports high', async () => {
    const { scan } = await import('../cli/scan.js');
    const out = await verifyClaims(
      { text: 'The Eiffel Tower is in Paris. Water boils at 100 degrees Celsius at sea level.', provider: 'mock' },
      { scanFn: scan, transport: { mode: 'local' } },
    );
    expect(out.claims.length).toBeGreaterThan(0);
    expect(out.claims.every((c) => c.verdict === 'UNVERIFIED')).toBe(true);
    expect(out.overall_risk).toBe('high');
  });
});

describe('hosted results: billing and audit', () => {
  const billing = { billedClaims: 1, unbilled: [{ claimId: 'c2', reason: 'no_source' }] };
  function hostedFetch(result: object) {
    return (async () => ({ ok: true, status: 200, json: async () => result, text: async () => '' })) as unknown as typeof fetch;
  }
  const hosted = { mode: 'hosted' as const, apiUrl: 'https://x.test', apiKey: 'k' };

  it('passes the API billing field through unchanged', async () => {
    const out = await verifyClaims({ text: 'check this' }, { fetchImpl: hostedFetch({ ...scanResult(), billing }), transport: hosted });
    expect(out.billing).toEqual(billing);
    expect(out.overall_risk).toBe('medium');
  });

  it('has no billing field when the scan result carries none (a local scan)', async () => {
    const out = await verifyClaims({ text: 'x', provider: 'mock' }, { scanFn: async () => scanResult(), transport: { mode: 'local' } });
    expect('billing' in out).toBe(false);
  });

  it('audit: false writes no record and says why', async () => {
    const out = await verifyClaims(
      { text: 'check this' },
      { fetchImpl: hostedFetch(scanResult()), transport: hosted, audit: false },
    );
    expect(out.audit_ref).toBeUndefined();
    expect(out.audit_path).toBeUndefined();
    expect(out.audit_skipped).toBe(AUDIT_OFF_REASON);
    expect(readdirSync(auditRoot)).toEqual([]);
  });

  it('writes the audit record by default', async () => {
    const out = await verifyClaims({ text: 'check this' }, { fetchImpl: hostedFetch(scanResult()), transport: hosted });
    expect(out.audit_ref).toMatch(/^fl_/);
    expect(existsSync(out.audit_path!)).toBe(true);
  });
});

describe('verifyClaims — no key', () => {
  function clearKeys(): void {
    for (const k of KEY_VARS) delete process.env[k];
  }

  it('refuses a local call with no key and no provider, and never scans', async () => {
    clearKeys();
    let scanned = false;
    const call = verifyClaims(
      { text: 'The Eiffel Tower in Paris was completed in 1889.' },
      { scanFn: async () => { scanned = true; return scanResult(); }, transport: { mode: 'local' } },
    );
    await expect(call).rejects.toThrow(NO_KEY_MESSAGE);
    expect(scanned).toBe(false);
  });

  it('names FAULTLINE_API_KEY first, then a provider key, and the mock opt-in', () => {
    expect(NO_KEY_MESSAGE).toMatch(/^no key: nothing was verified\./);
    const hosted = NO_KEY_MESSAGE.indexOf('FAULTLINE_API_KEY');
    const local = NO_KEY_MESSAGE.indexOf('GEMINI_API_KEY');
    expect(hosted).toBeGreaterThanOrEqual(0);
    expect(local).toBeGreaterThan(hosted);
    expect(NO_KEY_MESSAGE).toMatch(/SYNTHETIC/);
  });

  it('hasNoKey is true only when no provider key and no FAULTLINE_PROVIDER are set', () => {
    expect(hasNoKey({})).toBe(true);
    expect(hasNoKey({ GEMINI_API_KEY: 'g' })).toBe(false);
    expect(hasNoKey({ OPENAI_API_KEY: 'o' })).toBe(false);
    expect(hasNoKey({ FAULTLINE_PROVIDER: 'mock' })).toBe(false);
  });

  it('runs mock when the caller names it, and says SYNTHETIC in the result itself', async () => {
    clearKeys();
    const out = await verifyClaims(
      { text: 'x', provider: 'mock' },
      { scanFn: async () => scanResult(), transport: { mode: 'local' } },
    );
    expect(out.claims.length).toBeGreaterThan(0);
    expect(out.summary).toMatch(/^SYNTHETIC: the "mock" provider checked nothing/);
    expect(out.summary).not.toMatch(/model knowledge/);
  });

  it('a real provider never gets the SYNTHETIC label', async () => {
    const out = await verifyClaims(
      { text: 'x', provider: 'gemini' },
      { scanFn: async () => scanResult({ provider: 'Google Gemini' }), transport: { mode: 'local' } },
    );
    expect(out.summary).not.toMatch(/SYNTHETIC/);
  });
});

// GoPMO 1.18.11.7.19: a not-checkable claim is no verdict, so a scan of only
// such claims has no risk reading ("no reading without evidence").
describe('verifyClaims — not-checkable claims give no risk reading', () => {
  const DOC = 'This report covers three models.';
  const run = async (verifications: ScanResult['verifications'], claims: ScanResult['claims']) =>
    verifyClaims({ text: 'x' }, {
      audit: false,
      transport: { mode: 'local' },
      scanFn: async () => ({
        input: 'x', provider: 'gemini', claims, verifications,
        overallRisk: calculateRisk(verifications),
      }) as unknown as ScanResult,
    });

  it('all not checkable: risk_score null and risk UNKNOWN, not LOW', async () => {
    const nc = notCheckableVerdict({ claimId: 'd1', status: 'contradicted', explanation: 'e', sources: [{ title: 't', uri: 'https://t.example' }] });
    expect(calculateRisk({ d1: nc })).toBe('low');
    const out = await run({ d1: nc }, [{ id: 'd1', text: DOC, type: 'fact', importance: 3 }]);
    expect(out.claims).toHaveLength(1);
    expect(out.claims[0]).toMatchObject({ verdict: 'UNVERIFIED', unchecked_reason: 'not_verifiable' });
    expect(out.risk_score).toBeNull();
    expect(out.summary).toMatch(/risk UNKNOWN/);
    expect(out.summary).not.toMatch(/risk LOW/);
    expect(out.degraded).toBe(false);
  });

  it('beside one real verdict: the score is that verdict\'s reading', async () => {
    const nc = notCheckableVerdict({ claimId: 'd1', status: 'contradicted', explanation: 'e', sources: [] });
    const verifications = {
      d1: nc,
      w1: { claimId: 'w1', status: 'supported' as const, explanation: 'ok', sources: [{ title: 's', uri: 'https://s.example' }] },
    };
    const out = await run(verifications, [
      { id: 'd1', text: DOC, type: 'fact', importance: 3 },
      { id: 'w1', text: 'The Eiffel Tower is in Paris.', type: 'fact', importance: 3 },
    ]);
    expect(out.claims).toHaveLength(2);
    expect(out.risk_score).toBe(15);
    expect(out.summary).toMatch(/risk LOW/);
  });
});

// Validates: GoPMO 1.18.11.7.144 (a capped MCP reply never hides an unchecked or re-checked claim)
describe('verifyClaims — max_claims never hides an unchecked or re-checked claim', () => {
  const four = (verifications: ScanResult['verifications'], extra: Partial<ScanResult> = {}): ScanResult => scanResult({
    claims: [
      { id: 'c1', text: 'Top claim', type: 'fact', importance: 9 },
      { id: 'c2', text: 'Second claim', type: 'fact', importance: 7 },
      { id: 'c3', text: 'Low claim that errored', type: 'fact', importance: 2 },
      { id: 's4', text: 'Re-checked sentence', type: 'fact', importance: 2, coverageRecheck: true },
    ],
    verifications,
    ...extra,
  });
  const ok = (id: string) => ({ claimId: id, status: 'supported' as const, explanation: 'ok', sources: [{ uri: `https://src.example/${id}`, title: id }] });

  it('returns an errored claim and a re-check past the limit, and still caps the verdicts', async () => {
    const out = await verifyClaims({ text: 'x', max_claims: 1 }, { scanFn: async () => four({
      c1: ok('c1'),
      c2: ok('c2'),
      c3: { claimId: 'c3', status: 'unverified', explanation: 'provider error', sources: [], apiError: true },
      s4: { ...ok('s4'), coverageRecheck: true },
    }, { degraded: true }) });
    expect(out.claims.map((c) => c.claim)).toEqual(['Top claim', 'Low claim that errored', 'Re-checked sentence']);
    expect(out.claims[1].verdict).toBe('UNCHECKED');
    expect(out.claims[2]).toMatchObject({ verdict: 'SUPPORTED', coverage_recheck: true });
    expect(out.claims[0]).not.toHaveProperty('coverage_recheck');
    // Second claim got a verdict and was left out by the limit.
    expect(out.truncated).toBe(true);
    expect(out.claims_total).toBe(4);
    expect(out.unchecked_count).toBe(1);
  });

  it('returns a claim with no verification record past the limit', async () => {
    const out = await verifyClaims({ text: 'x', max_claims: 2 }, { scanFn: async () => four({
      c1: ok('c1'),
      c2: ok('c2'),
      s4: { ...ok('s4'), coverageRecheck: true },
    }) });
    expect(out.claims.map((c) => [c.claim, c.verdict])).toEqual([
      ['Top claim', 'SUPPORTED'], ['Second claim', 'SUPPORTED'], ['Low claim that errored', 'UNCHECKED'], ['Re-checked sentence', 'SUPPORTED'],
    ]);
    expect(out.truncated).toBe(false);
  });

  it('marks a re-check from the verdict flag alone', async () => {
    const base = four({ c1: ok('c1'), c2: ok('c2'), c3: ok('c3'), s4: { ...ok('s4'), coverageRecheck: true } });
    base.claims = base.claims.map((c) => ({ ...c, coverageRecheck: undefined }));
    const out = await verifyClaims({ text: 'x', max_claims: 1 }, { scanFn: async () => base });
    expect(out.claims.map((c) => c.claim)).toEqual(['Top claim', 'Re-checked sentence']);
    expect(out.claims[1].coverage_recheck).toBe(true);
    expect(out.truncated).toBe(true);
  });

  it('without max_claims every claim is returned once', async () => {
    const out = await verifyClaims({ text: 'x' }, { scanFn: async () => four({ c1: ok('c1'), c2: ok('c2'), c3: ok('c3'), s4: { ...ok('s4'), coverageRecheck: true } }) });
    expect(out.claims).toHaveLength(4);
    expect(new Set(out.claims.map((c) => c.claim)).size).toBe(4);
    expect(out.truncated).toBe(false);
  });
});

// The billing event (docs/billing-event.md): billed = recorded = shown. max_claims is the
// scan's verify limit, so the engine verifies only the claims the reply can show (H5 b).
describe('max_claims is the scan\'s verify limit', () => {
  function capturingFetch(result: object, bodies: string[]) {
    return (async (_url: unknown, init?: { body?: unknown }) => {
      bodies.push(String(init?.body ?? ''));
      return { ok: true, status: 200, json: async () => result, text: async () => '' };
    }) as unknown as typeof fetch;
  }
  const hosted = { mode: 'hosted' as const, apiUrl: 'https://x.test', apiKey: 'k' };

  it('hosted: POST /scan carries maxClaims, so the API verifies and bills only what the reply shows', async () => {
    const bodies: string[] = [];
    await verifyClaims({ text: 'check this', max_claims: 2 }, { fetchImpl: capturingFetch(scanResult(), bodies), transport: hosted, audit: false });
    expect(bodies.map((b) => JSON.parse(b))).toEqual([{ text: 'check this', maxClaims: 2 }]);
  });

  // H3: POST /scan's schema takes maxClaims up to 1000; a larger max_claims got a 400 and a tool error.
  it('hosted: a max_claims above POST /scan\'s maximum is sent as that maximum (1000)', async () => {
    const bodies: string[] = [];
    await verifyClaims({ text: 'check this', max_claims: 1001 }, { fetchImpl: capturingFetch(scanResult(), bodies), transport: hosted, audit: false });
    await verifyClaims({ text: 'check this', max_claims: 1000 }, { fetchImpl: capturingFetch(scanResult(), bodies), transport: hosted, audit: false });
    expect(bodies.map((b) => JSON.parse(b))).toEqual([{ text: 'check this', maxClaims: 1000 }, { text: 'check this', maxClaims: 1000 }]);
  });

  it('hosted: without max_claims no limit is sent (the plan cap applies)', async () => {
    const bodies: string[] = [];
    await verifyClaims({ text: 'check this' }, { fetchImpl: capturingFetch(scanResult(), bodies), transport: hosted, audit: false });
    expect(bodies.map((b) => JSON.parse(b))).toEqual([{ text: 'check this' }]);
  });

  it('local: the engine gets the limit as its verify cap, never above its default', async () => {
    const seen: unknown[] = [];
    const scanFn = (async (...args: unknown[]) => { seen.push(args[7]); return scanResult(); }) as never;
    await verifyClaims({ text: 'x', provider: 'mock', max_claims: 2 }, { scanFn, transport: { mode: 'local' }, audit: false });
    await verifyClaims({ text: 'x', provider: 'mock', max_claims: 50 }, { scanFn, transport: { mode: 'local' }, audit: false });
    await verifyClaims({ text: 'x', provider: 'mock' }, { scanFn, transport: { mode: 'local' }, audit: false });
    expect(seen).toEqual([{ verifyCap: 2 }, { verifyCap: 8 }, undefined]);
  });
});
