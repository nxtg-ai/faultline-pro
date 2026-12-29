/**
 * Options of the command (GoPMO 1.18.11.54). In 0.12.6 `--fail-on=low` and `--failon low` were ignored
 * without a word: the gate always passed.
 */
import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { isMessage, main } from '../cli/index.js';
import { parseArgs } from '../cli/options.js';
import { PRACTICE_NOTICE } from '../cli/local-scan.js';
import { loadConfig } from '../cli/config.js';
import { CLI_VERSION } from '../cli/version.js';

const ROOT = resolve(__dirname, '../../..');
const CLI = resolve(__dirname, '../bin/faultline.js');

describe('an option is read as it is written, or the command does not run', () => {
  it.each([
    [['--fail-on', 'low'], { 'fail-on': 'low' }],
    [['--fail-on=low'], { 'fail-on': 'low' }],
    [['--project-name=A=B c'], { 'project-name': 'A=B c' }],
    [['--input', '-', '--ci'], { input: '-', ci: 'true' }],
    [['--ci=true', '--strict=false'], { ci: 'true' }],
    [['--threshold', '-5'], { threshold: '-5' }],
    // As before 0.13.1: a value after a switch, and an empty value, which is an option not given.
    [['--ci', 'true', '--strict', 'false'], { ci: 'true' }],
    [['--output', '', '--ci'], { ci: 'true' }],
    [['--threshold', '80%'], { threshold: '80%' }],
  ])('%j', (args, flags) => {
    const command = args.join().includes('fail-on') ? 'scan' : 'compliance-report';
    expect(parseArgs([command, ...args])).toEqual({ command, flags });
  });

  it.each([
    [['scan', '--failon', 'low'], /no option --failon\. Did you mean --fail-on\?/],
    [['scan', '--fail_on=low'], /no option --fail_on\. Did you mean --fail-on\?/],
    [['scan', '-i', 'a.txt'], /no option -i\./],
    [['scan', '--verbose', '--input', 'a.txt'], /no option --verbose\./],
    [['scan', '--input', 'a.txt', '--fail-on'], /--fail-on needs a value/],
    [['scan', '--fail-on', '--sarif'], /--fail-on needs a value/],
    [['compliance-report', '--input', 'a', '--ci', '--threshold', 'x'], /--threshold takes a number, not "x"/],
    [['keys', 'prune', '--confirm', '--days', 'ninety'], /--days takes a number/],
    [['guard', '--json=yes'], /--json takes no value/],
    [['scan', 'a.txt'], /"a\.txt" is not expected here/],
    [['weakest', '--fail-on', 'high'], /no option --fail-on/],
  ])('%j stops with exit code 2 and says why', async (args, words) => {
    const { exitCode, output } = await main(args);
    expect(exitCode).toBe(2);
    expect(output).toMatch(words);
    expect(output).toContain('Nothing was run');
    expect(isMessage(output)).toBe(true);
  });

  it('an empty --fail-on is no gate, as the published action writes it, and that is said', () => {
    for (const args of [['guard', '--fail-on', ''], ['guard', '--fail-on='], ['guard', '--fail-on', 'contradicted', '--fail-on', '']]) expect(parseArgs(args).problem).toMatch(/--fail-on is empty/);
    for (const list of [',', ' , ', ',,']) expect(parseArgs(['scan', '--dir', 'd', '--rules', list]).problem).toMatch(/--rules names no rule/);
    expect(parseArgs(['scan', '--input', 'a', '--fail-on', ''])).toEqual({ command: 'scan', flags: { input: 'a' }, noGate: 'none' });
    expect(parseArgs(['scan', '--input', 'a', '--fail-on='])).toEqual({ command: 'scan', flags: { input: 'a' }, noGate: 'no-level' });
  });

  it('a word that every object knows is no command', async () => {
    expect((await main(['constructor', '--x'])).output).toMatch(/^Unknown command: constructor/);
  });

  it('words that belong to a command are let through', () => {
    for (const args of [['keys', 'prune', '--days', '90', '--confirm'], ['keys', 'rotate', 'k-1', '--api-key', 'x'], ['plugin', 'install', 'p'], ['stream', 'some text'], ['templates', 'list'], ['govern', 'check', '--json']]) {
      expect(parseArgs(args).problem, args.join(' ')).toBeUndefined();
    }
  });

  it('--help after a command shows that command', async () => {
    for (const args of [['scan', '--help'], ['guard', '-h'], ['compliance-report', '--ci', '--help']]) {
      const { exitCode, output } = await main(args);
      expect(exitCode).toBe(0);
      expect(output.split('\n')[0]).toBe(`faultline ${args[0]}`);
      expect(output).toContain('Options: --');
    }
  });

  it('a provider that does not exist is said so', async () => {
    const { exitCode, output } = await main(['scan', '--input', 'x', '--provider', 'bogus']);
    expect(exitCode).toBe(2);
    expect(output).toMatch(/no provider "bogus".*gemini/);
    expect(output).not.toContain('GEMINI_API_KEY');
  });
});

describe('every command line in the readmes, the guides and the help runs with the options it shows', () => {
  const FILES = ['README.md', 'packages/cli/README.md', 'packages/mcp/README.md', 'llms.txt', 'docs/ci-integration.md', 'docs/INTEGRATION.md', 'docs/CLI-TRUTH-TABLE.md', 'docs/ARCHITECTURE.md', 'docs/grounding-providers.md', 'examples/quickstart.sh', 'examples/ci-integration.yml'];
  /** `faultline <command> ...` up to a comment, a pipe or the end of the code. */
  const lines = (text: string): string[] => [...text.replace(/\\\n\s*/g, ' ').matchAll(/(?:^|[\s`|$(])(?:npx (?:-y )?@nxtg\/faultline(?:@[\w.]+)?|faultline|node packages\/cli\/bin\/faultline\.js) ([a-z][a-z-]*(?: [^`\n]*)?)/gm)].map((m) => m[1]!);
  const words = (line: string): string[] => (line.split(/\s(?:#|\||>|2>|&&|\|\||;)(?:\s|$)|\s{2,}(?=[A-Z])/)[0]!.replace(/[[\]]/g, ' ').replace(/<[^>]*>/g, 'x').match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map((w) => w.replace(/^["']|["'),.]+$/g, ''));
  const COMMANDS = new Set(['scan', 'guard', 'report', 'watch', 'critique', 'graph', 'weakest', 'compare', 'compliance-report', 'stream', 'history', 'trend', 'scans', 'keys', 'stats', 'init', 'demo', 'aggregate', 'audit-report', 'export', 'plugin', 'rules', 'templates', 'govern']);

  it.each([...FILES, 'faultline --help'])('%s', async (file) => {
    const text = file === 'faultline --help' ? (await main(['help'])).output : readFileSync(join(ROOT, file), 'utf8').replace(/\\\|/g, '|').replace(/^\| `([a-z-]+)` \| `(-[^`]*)`/gm, '`faultline $1 $2`');
    const shown = lines(text).map(words).filter(([command, second]) => COMMANDS.has(command!) && (second === undefined || second.startsWith('-') || ['keys', 'scans', 'plugin', 'templates', 'stream', 'govern'].includes(command!)));
    // The readmes and the help are full of them: none found would mean that this test looks at nothing.
    if (/README|--help|ci-integration.md|TRUTH/.test(file) && !file.includes('mcp')) expect(shown.length).toBeGreaterThan(5);
    const wrong = shown.flatMap((args) => {
      const { problem } = parseArgs(args.map((word, i) => (/^--(top|threshold|days|staleDays)$/.test(args[i - 1] ?? '') && /^[xN]$/.test(word) ? '5' : word)));
      return problem === undefined ? [] : [`${args.join(' ')} :: ${problem.split('\n')[0]}`];
    });
    expect(wrong).toEqual([]);
  });
});

describe('nothing that was not checked looks checked', () => {
  const inFolder = async (run: (dir: string) => Promise<void> | void): Promise<void> => {
    const dir = mkdtempSync(join(tmpdir(), 'options-'));
    try { await run(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
  };
  /** The command as a person runs it. */
  const cli = (dir: string, args: string[], env: Record<string, string> = {}, input = '') =>
    spawnSync(process.execPath, [CLI, ...args], { cwd: dir, encoding: 'utf8', input, env: { PATH: process.env.PATH!, HOME: dir, FAULTLINE_NO_BANNER: '1', ...env } });

  it('init writes no provider, so a key that is set is used', () => inFolder(async (dir) => {
    await main(['init', '--dir', dir]);
    expect(loadConfig(dir).provider).toBeUndefined();
    expect(readFileSync(join(dir, '.faultlinerc.json'), 'utf8')).not.toContain('mock');
  }));

  it('results of the practice provider say so first, and say when a settings file chose it over a real key', () => inFolder((dir) => {
    writeFileSync(join(dir, 'doc.txt'), 'The sky is blue.');
    const plain = cli(dir, ['scan', '--input', 'doc.txt', '--provider', 'mock', '--output-format', 'markdown']);
    expect(plain.stdout.split('\n')[0]).toBe(`> ${PRACTICE_NOTICE}`);
    expect(plain.stderr).not.toContain('Closing a deal');
    writeFileSync(join(dir, '.faultlinerc.json'), '{"provider":"mock"}');
    const chosen = JSON.parse(cli(dir, ['scan', '--input', 'doc.txt'], { GEMINI_API_KEY: 'dummy' }).stdout);
    expect(Object.keys(chosen)[0]).toBe('notice');
    expect(chosen.notice).toContain('.faultlinerc.json names it, so your API key is not used');
    const guard = JSON.parse(cli(dir, ['guard', '--provider', 'mock', '--json'], {}, 'The sky is blue.').stdout);
    expect(guard.synthetic).toBe(true);
    expect(guard.claims.map((c: { real_verdict: boolean }) => c.real_verdict)).toEqual([false]);
  }), 30_000); // Starts the command three times.

  it('a message goes to the error stream, a result to the output or into --output', () => inFolder((dir) => {
    writeFileSync(join(dir, 'doc.txt'), 'The sky is blue.');
    for (const args of [['scan', '--input', 'doc.txt'], ['weakest', '--input', 'doc.txt'], ['graph', '--input', 'doc.txt'], ['scan', '--input', '.', '--provider', 'mock']]) {
      const r = cli(dir, args);
      expect(r.status, args.join(' ')).toBe(1);
      expect(r.stdout, args.join(' ')).toBe('');
      expect(r.stderr, args.join(' ')).not.toMatch(/\n\s+at .*\(/);
    }
    const written = cli(dir, ['scan', '--input', 'doc.txt', '--provider', 'mock', '--output', 'out.json']);
    expect(written.stdout.trim()).toBe('Written to out.json');
    expect(JSON.parse(readFileSync(join(dir, 'out.json'), 'utf8')).claims).toHaveLength(1);
    const gate = cli(dir, ['scan', '--input', 'doc.txt', '--provider', 'mock', '--fail-on=low', '--output', 'gate.json']);
    expect(gate.status).toBe(1);
  }), 60_000); // Starts the command six times.

  it('a folder, a file of random bytes and a broken picture each get one plain sentence', () => inFolder((dir) => {
    writeFileSync(join(dir, 'r.txt'), Buffer.from([1, 2, 0, 255, 254, 0, 9]));
    writeFileSync(join(dir, 'b.png'), Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('broken')]));
    for (const [args, words] of [[['--input', '.'], /is a folder/], [['--input', 'r.txt'], /is no text file/], [['--file', 'b.png'], /could not be read/]] as const) {
      const r = cli(dir, ['scan', ...args, '--provider', 'mock']);
      expect(r.status).toBe(1);
      expect(r.stderr).toMatch(words);
      expect(r.stderr).not.toMatch(/\n\s+at .*\(/);
    }
  }), 60_000); // Starts the command three times and the picture reader once.

  it('the SARIF file names the version of this package', async () => inFolder(async (dir) => {
    writeFileSync(join(dir, 'doc.txt'), 'The sky is blue.');
    const { output } = await main(['scan', '--input', join(dir, 'doc.txt'), '--provider', 'mock', '--output-format', 'sarif', '--history-dir', dir]);
    expect(JSON.parse(output).runs[0].tool.driver.version).toBe(CLI_VERSION);
  }));
});

describe('watch', () => {
  it('goes on until it is stopped, and needs a key first', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'watch-'));
    const saved = { ...process.env };
    for (const k of ['GEMINI_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'PERPLEXITY_API_KEY']) delete process.env[k];
    try {
      const refused = await main(['watch', '--dir', dir]);
      expect(refused.exitCode).toBe(1);
      expect(refused.keepRunning).toBeUndefined();
      expect(refused.output).toContain('NOTHING WAS CHECKED');
      expect(refused.output).toContain('not on the hosted API');
      const started = await main(['watch', '--dir', dir, '--provider', 'mock']);
      expect(started).toMatchObject({ exitCode: 0, keepRunning: true });
      expect(started.output).toContain('.txt');
      process.emit('SIGTERM');
    } finally {
      process.env = saved;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
