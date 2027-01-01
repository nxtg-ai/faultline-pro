/**
 * The scripts of .github/actions/faultline-scan, run as GitHub runs them (GoPMO 1.18.11.51).
 * Before, messages of the command went into the result file: it could not be read, the count was 0
 * and the threshold always passed.
 */
import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const ACTION = resolve(__dirname, '../../../.github/actions/faultline-scan');
let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'repo-action-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

/** Runs one script with its own `faultline` on the path, so that the result is ours to choose. */
function run(script: string, env: Record<string, string>, faultline?: string): { code: number | null; said: string; out: Record<string, string> } {
  const bin = join(dir, 'bin');
  mkdirSync(bin, { recursive: true });
  const cli = resolve(__dirname, '../bin/faultline.js');
  writeFileSync(join(bin, 'faultline'), faultline ?? `#!/usr/bin/env bash\nexec node ${cli} "$@"\n`, { mode: 0o755 });
  const output = join(dir, 'output');
  writeFileSync(output, '');
  const r = spawnSync('bash', [join(ACTION, script)], {
    cwd: dir, encoding: 'utf8',
    env: { PATH: `${bin}:${process.env.PATH}`, HOME: dir, ACTION_PATH: ACTION, RUNNER_TEMP: dir, GITHUB_OUTPUT: output, INPUT_TEMPLATES: '', INPUT_DIR: '', INPUT_INPUT: '', INPUT_PROVIDER: 'mock', INPUT_OUTPUT_FORMAT: 'sarif', INPUT_MIN_CONFIDENCE: '0.0', INPUT_RULES: '', INPUT_PROJECT_NAME: '', INPUT_THRESHOLD: '', INPUT_STRICT: 'false', INPUT_COMPLIANCE_SARIF: 'false', ...env },
  });
  return { code: r.status, said: r.stdout + r.stderr, out: Object.fromEntries(readFileSync(output, 'utf8').split('\n').filter(Boolean).map((l) => l.split(/=(.*)/s).slice(0, 2) as [string, string])) };
}

const scanJson = (status: string): string => JSON.stringify({ provider: 'x', overallRisk: status === 'supported' ? 'low' : 'high', claims: [{ id: 'c1', text: 'It rose.', type: 'fact', importance: 3 }], verifications: { c1: { claimId: 'c1', status, explanation: 'why', sources: [] } }, ruleFindings: [], complianceReport: { generatedAt: '2026-01-01T00:00:00.000Z', overallRiskLevel: 'low', euRiskSummary: { unacceptable: 0, high: 0, limited: 0, minimal: 1, totalClaims: 1, highestTier: 'minimal' }, claimMappings: [], triggeredArticles: [], mitigations: [] } });

describe('scan.sh', () => {
  it('counts what the real command finds, for a text and for a folder, with its messages kept apart', () => {
    writeFileSync(join(dir, 'a.txt'), 'The sky is blue. Mail me at someone@example.com.');
    const one = run('scan.sh', { INPUT_INPUT: 'a.txt' });
    expect(one.code, one.said).toBe(0);
    expect(Number(one.out.findings_count)).toBeGreaterThan(0);
    expect(one.out.one_text).toBe('one');
    expect(JSON.parse(readFileSync(one.out.report_path!, 'utf8')).version).toBe('2.1.0');
    const folder = run('scan.sh', { INPUT_DIR: '.' });
    expect(folder.code, folder.said).toBe(0);
    expect(folder.out.one_text).toBe('many');
    expect(Number(folder.out.findings_count)).toBeGreaterThan(0);
  }, 30_000); // Starts the command three times.

  it('a contradicted claim is high, also when the command talks beside it', () => {
    const talks = `#!/usr/bin/env bash\necho "a message" >&2\ncat <<'X'\n${scanJson('contradicted')}\nX\n`;
    const r = run('scan.sh', { INPUT_INPUT: 'a.txt', INPUT_OUTPUT_FORMAT: 'json' }, talks);
    expect(r.code, r.said).toBe(0);
    expect(r.out).toMatchObject({ findings_count: '1', critical_count: '0', high_count: '1' });
  });

  it('a result nobody can read fails the step and is never 0 findings', () => {
    const r = run('scan.sh', { INPUT_INPUT: 'a.txt' }, '#!/usr/bin/env bash\necho "Error: no key"\nexit 1\n');
    expect(r.code).toBe(1);
    expect(r.said).toContain('Nothing was checked');
    expect(r.said).toContain('Error: no key');
    expect(r.out.findings_count).toBeUndefined();
  });
});

describe('word-check.sh', () => {
  const check = (json: string | undefined, env: Record<string, string> = {}) => {
    if (json !== undefined) writeFileSync(join(dir, 's.json'), json);
    return run('word-check.sh', { SCAN_JSON: join(dir, 's.json'), ONE_TEXT: 'one', ...env });
  };

  it('names the stop rule, or says that none was met and what that does not mean', () => {
    const stop = check(scanJson('contradicted'));
    expect(stop.code).toBe(1);
    expect(stop.out['compliance-status']).toBe('fail');
    expect(stop.said).toMatch(/::error::.*a stop rule is met\. .*overall risk of the text is high/);
    const none = check(scanJson('supported'));
    expect(none.code, none.said).toBe(0);
    expect(none.out['compliance-status']).toBe('pass');
    expect(none.said).toContain('does not say that a system meets the Act');
  }, 30_000); // Starts the command twice.

  it('a check that could not run is not called a stop rule', () => {
    for (const r of [check('not json'), check(undefined, { ONE_TEXT: 'many' })]) {
      expect(r.code).toBe(1);
      expect(r.said).toContain('it could not run');
      expect(r.said).not.toContain('a stop rule is met');
    }
  }, 30_000);
});
