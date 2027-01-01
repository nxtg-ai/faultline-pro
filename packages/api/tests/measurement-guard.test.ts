import { describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

const REPO_ROOT = path.resolve(__dirname, '../../..');
const { measurementRefusal } = await import(path.join(REPO_ROOT, 'scripts/lib/measurement-guard.mjs'));
const accuracy = await import(path.join(REPO_ROOT, 'scripts/accuracy-g0.mjs'));
const cost = await import(path.join(REPO_ROOT, 'scripts/measure-cost-per-claim.mjs'));

const fingerprint = (key: string) => createHash('sha256').update(key).digest('hex').slice(0, 12);

describe('a measurement run does not reach production', () => {
  it.each([
    'https://faultline-api.fly.dev',
    'https://faultline-api.fly.dev/',
    'http://FAULTLINE-API.fly.dev:443',
    'https://faultline-api.fly.dev.',
    'https://someone@faultline-api.fly.dev/x',
  ])('refuses the live service, however it is written: %s', (api) => {
    expect(measurementRefusal({ api }, {})).toMatch(/^REFUSED: faultline-api\.fly\.dev serves customers/);
  });

  it('lets an API on this machine through, and the live one only when the caller says so', () => {
    expect(measurementRefusal({ api: 'http://127.0.0.1:3010' }, {})).toBeNull();
    expect(measurementRefusal({ api: 'https://faultline-api.fly.dev' }, { FAULTLINE_MEASURE_PRODUCTION: '1' })).toBeNull();
    expect(measurementRefusal({ api: 'https://faultline-api.fly.dev' }, { FAULTLINE_MEASURE_PRODUCTION: '0' })).not.toBeNull();
    expect(measurementRefusal({ api: 'faultline' }, {})).toMatch(/not a web address/);
  });

  it('runs a Gemini key only when it is the one that was named, and never prints it', () => {
    const measurement = 'measurement-' + 'key';
    const production = 'production-' + 'key';
    const env = { FAULTLINE_MEASUREMENT_GEMINI_SHA12: fingerprint(measurement) };
    expect(measurementRefusal({ geminiKey: measurement }, env)).toBeNull();
    const refused = measurementRefusal({ geminiKey: production }, env);
    expect(refused).toMatch(/not the measurement key/);
    expect(refused).not.toContain(production);
    expect(refused).not.toContain(fingerprint(production));
    expect(measurementRefusal({ geminiKey: '' }, env)).toMatch(/not the measurement key/);
    expect(measurementRefusal({ geminiKey: measurement }, {})).toMatch(/set FAULTLINE_MEASUREMENT_GEMINI_SHA12/);
    expect(measurementRefusal({ geminiKey: measurement }, { FAULTLINE_MEASUREMENT_GEMINI_SHA12: 'abc' })).toMatch(/set FAULTLINE_/);
  });

  it('accuracy-g0 and measure-cost-per-claim send nothing with their default address', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('must not be called'));
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    vi.stubEnv('FAULTLINE_MEASURE_PRODUCTION', '');
    try {
      expect(await accuracy.main(['--set', 'verify-subsample'])).toBe(accuracy.EXIT.REFUSED);
      expect(await cost.main([])).toBe(cost.EXIT.USAGE);
      const said = stderr.mock.calls.map((c) => String(c[0])).join('');
      expect(said.match(/serves customers/g)).toHaveLength(2);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
      stderr.mockRestore();
      fetchSpy.mockRestore();
    }
  });

  it('every measurement script goes through the lock', () => {
    const inScripts = readdirSync(path.join(REPO_ROOT, 'scripts'))
      .filter((f) => /^(measure-|accuracy-g0\.mjs|context-fields-study|extraction-m-generate)/.test(f)).map((f) => `scripts/${f}`);
    expect(inScripts).toHaveLength(7);
    const inCli = ['scripts-extraction-cost.ts', 'scripts-extraction-m.ts', 'scripts/live-consensus-proof.ts'].map((f) => `packages/cli/${f}`);
    for (const f of [...inScripts, ...inCli]) {
      expect(readFileSync(path.join(REPO_ROOT, f), 'utf8'), f).toMatch(/measurementRefusal\(\{|FAULTLINE_MEASUREMENT_GEMINI_SHA12'\)/);
    }
  });
});
