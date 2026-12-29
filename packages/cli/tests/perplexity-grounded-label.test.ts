/**
 * A Perplexity run searches the web on every call and returns the pages it
 * used, so no surface may tell its reader that the verdicts carry no evidence.
 * OpenAI and Claude answer from the model's own knowledge on these paths and
 * must keep the warning.
 */
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { main } from '../cli/index';
import { startupNotice } from '../cli/mcp/server';

const NO_EVIDENCE = /NOT GROUNDED|does not retrieve sources|no evidence/i;

describe('MCP start message', () => {
  it('calls a Perplexity server grounded', () => {
    const notice = startupNotice({ PERPLEXITY_API_KEY: 'test' });
    expect(notice).toContain('provider: perplexity (grounded)');
    expect(notice).not.toMatch(NO_EVIDENCE);
  });

  it.each([['openai', 'OPENAI_API_KEY'], ['claude', 'ANTHROPIC_API_KEY']])('still warns for %s', (name, key) => {
    const notice = startupNotice({ [key]: 'test' });
    expect(notice).toContain(`provider: ${name} (NOT GROUNDED)`);
  });
});

describe('guard warning', () => {
  const stdin = Object.getOwnPropertyDescriptor(process, 'stdin')!;
  let written: string;

  beforeEach(() => {
    vi.stubEnv('FAULTLINE_API_KEY', '');
    vi.stubEnv('PERPLEXITY_API_KEY', 'test');
    vi.stubEnv('OPENAI_API_KEY', 'test');
    // Nothing leaves the machine: the warning is written before the first call.
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline test'); }));
    written = '';
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      written += String(chunk);
      return true;
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    Object.defineProperty(process, 'stdin', { configurable: true, value: Readable.from(['The bridge opened in 1932.']) });
  });

  afterEach(() => {
    Object.defineProperty(process, 'stdin', stdin);
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('does not tell a Perplexity user that the verdicts carry no evidence', async () => {
    const { output } = await main(['guard', '--provider', 'perplexity']);
    // The run got past the warning and as far as the provider call.
    expect(fetch).toHaveBeenCalled();
    expect(output).toContain('verification could not run');
    expect(written).not.toMatch(NO_EVIDENCE);
  });

  it.each([['Google Gemini', false], ['OpenAI', true]])('hosted: speaks about the provider that ran (%s)', async (ran, warned) => {
    vi.stubEnv('FAULTLINE_API_KEY', 'k');
    const reply = { claims: [], verifications: {}, overallRisk: 'low', provider: ran };
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(reply), { status: 200, headers: { 'content-type': 'application/json' } })));
    await main(['guard', '--provider', 'openai']);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(NO_EVIDENCE.test(written)).toBe(warned);
  });

  it('still tells an OpenAI user', async () => {
    await main(['guard', '--provider', 'openai']);
    expect(written).toContain('provider "openai" does not retrieve sources');
  });
});
