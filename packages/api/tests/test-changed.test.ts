// Validates: GoPMO 1.18.11.37 (a push runs the tests its change can break, and everything when that cannot be told)
/**
 * scripts/test-changed.mjs chooses the tests a push runs. A test it misses is a fault that reaches
 * main unseen, so these check what it chooses in small made-up repos and in this one.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { AREAS, buildGraph, choose, isTest, onlyOwnVersionsDiffer } from '../../../scripts/test-changed.mjs';

type Repo = Record<string, string>;
interface Choice { everything: boolean; tests: string[]; why: string[] }

const ROOT = join(__dirname, '../../..');
const SCRIPT = join(ROOT, 'scripts/test-changed.mjs');

/** The choice for a change to `files` in a made-up repo. A changed file the repo lacks is deleted. */
function chooseIn(repo: Repo, ...files: string[]): Choice {
  const graph = buildGraph([...new Set([...Object.keys(repo), ...files])], (f: string) => repo[f]);
  return choose(files.map((file) => ({ file, deleted: !(file in repo) })), graph);
}

/** Two packages and their tests. The api reaches the engine by package name and by path. */
const REPO: Repo = {
  'packages/cli/cli/engine.ts': `import { price } from '../lib/price.js'; export const run = () => price;`,
  'packages/cli/lib/price.ts': `export const price = 1;`,
  'packages/cli/lib/alone.ts': `export const alone = 1;`,
  'packages/cli/tests/price.test.ts': `import { price } from '@/lib/price';`,
  'packages/cli/tests/alone.test.ts': `import { alone } from '../lib/alone';`,
  'packages/api/src/server.ts': `import { run } from '@nxtg/faultline/cli/engine.js'; export { run };`,
  'packages/api/tests/server.test.ts': `import { run } from '../src/server.js';`,
  'packages/api/tests/late.test.ts': `it('x', async () => { await import('../src/server.js'); });`,
  'packages/api/tests/mocked.test.ts': `vi.mock('@nxtg/faultline/lib/price.js', () => ({}));`,
  'packages/api/tests/by-path.test.ts': `import { run } from '../../cli/cli/engine.js';`,
  'packages/api/tests/other.test.ts': `it('x', () => {});`,
  'README.md': '# readme',
  'docs/notes.md': 'notes',
};

describe('imports', () => {
  it('follows a change through other files and into the packages that import it by name or by path', () => {
    const choice = chooseIn(REPO, 'packages/cli/lib/price.ts');
    expect(choice.everything).toBe(false);
    expect(choice.tests).toEqual([
      'packages/api/tests/by-path.test.ts', 'packages/api/tests/late.test.ts', 'packages/api/tests/mocked.test.ts',
      'packages/api/tests/server.test.ts', 'packages/cli/tests/price.test.ts',
    ]);
  });

  it('leaves out the tests the change cannot reach', () => {
    expect(chooseIn(REPO, 'packages/cli/lib/alone.ts').tests).toEqual(['packages/cli/tests/alone.test.ts']);
  });

  it('a changed test runs itself', () => {
    expect(chooseIn(REPO, 'packages/api/tests/other.test.ts').tests).toEqual(['packages/api/tests/other.test.ts']);
  });
});

describe('files read as data', () => {
  const withTest = (body: string, extra: Repo = {}) => ({ ...REPO, ...extra, 'packages/api/tests/reads.test.ts': body });

  it.each([
    ['join with a folder constant', `readFileSync(join(ROOT, 'README.md'))`, 'README.md'],
    ['a path split over arguments', `readFileSync(resolve(ROOT, 'docs', 'notes.md'))`, 'docs/notes.md'],
    ['__dirname and dots', `readFileSync(join(__dirname, '../../..', 'docs/notes.md'))`, 'docs/notes.md'],
    ['a path inside a command', `execSync(\`cat docs/notes.md | wc -l\`)`, 'docs/notes.md'],
    ['a folder that is listed', `for (const f of readdirSync(join(ROOT, 'docs'))) check(f);`, 'docs/notes.md'],
  ])('chooses a test that reads the file: %s', (_name, body, file) => {
    expect(chooseIn(withTest(body), file).tests).toEqual(['packages/api/tests/reads.test.ts']);
  });

  it.each([
    ['a folder relative to the test', `const PKG = join(__dirname, '..'); walk(PKG); readdirSync(PKG);`],
    ['every file git knows', `execFileSync('git', ['ls-files'])`],
    ['a whole package that npm packs', `execFileSync('npm', ['pack', '--json'], { cwd: PKG })`],
  ])('chooses a test that reads %s', (_name, body) => {
    const repo = { ...REPO, 'packages/cli/tests/reads.test.ts': body };
    expect(chooseIn(repo, 'packages/cli/lib/alone.ts').tests).toEqual(['packages/cli/tests/alone.test.ts', 'packages/cli/tests/reads.test.ts']);
  });

  it('chooses a test that starts a program, when something the program imports changes', () => {
    const repo = withTest(`spawn(process.execPath, [join(PKG, 'bin', 'tool.js')])`, {
      'packages/cli/bin/tool.js': `import '../lib/alone.ts';`,
    });
    expect(chooseIn(repo, 'packages/cli/lib/alone.ts').tests).toContain('packages/api/tests/reads.test.ts');
  });

  it('chooses the tests of the code that reads the file', () => {
    const repo = { ...REPO, 'packages/cli/lib/alone.ts': `readFileSync(new URL('../data/table.json', import.meta.url))`, 'packages/cli/data/table.json': '{}' };
    expect(chooseIn(repo, 'packages/cli/data/table.json').tests).toEqual(['packages/cli/tests/alone.test.ts']);
  });

  it('prose that no test names needs no test', () => {
    const choice = chooseIn(REPO, 'docs/notes.md');
    expect(choice).toMatchObject({ everything: false, tests: [] });
    expect(choice.why).toEqual(['docs/notes.md: no test reads it']);
  });
});

describe('everything, when it cannot tell', () => {
  it.each([
    ['the lock file', 'package-lock.json'],
    ['a package manifest', 'packages/cli/package.json'],
    ['a TypeScript config', 'packages/api/tsconfig.json'],
    ['a vitest config', 'packages/api/vitest.config.ts'],
    ['the setup file of a package', 'packages/cli/tests/setup.ts'],
    ['the push command', '.asif-ci'],
    ['the chooser itself', 'scripts/test-changed.mjs'],
    ['a kind of file it does not know', 'packages/cli/lib/model.onnx'],
    ['code in a tested package that no test leads to', 'packages/cli/lib/orphan.ts'],
    ['data in a tested package that no test leads to', 'packages/cli/data/orphan.json'],
  ])('%s', (_name, file) => {
    const choice = chooseIn({ ...REPO, [file]: '' }, 'packages/cli/lib/alone.ts', file);
    expect(choice.everything).toBe(true);
    expect(choice.tests).toEqual(Object.keys(REPO).filter(isTest));
    expect(choice.why[0]).toContain(file);
  });

  it('a deleted source file that nothing names any more', () => {
    expect(chooseIn(REPO, 'packages/cli/lib/gone.ts').everything).toBe(true);
  });

  it('a deleted source file that is still imported chooses the tests that will miss it', () => {
    const { 'packages/cli/lib/price.ts': _gone, ...repo } = REPO;
    const choice = chooseIn(repo, 'packages/cli/lib/price.ts');
    expect(choice.everything).toBe(false);
    expect(choice.tests).toContain('packages/api/tests/server.test.ts');
  });

  it('a source file that imports a path that is not there', () => {
    const choice = chooseIn({ ...REPO, 'packages/cli/lib/alone.ts': `import './nowhere.js';` }, 'README.md');
    expect(choice.everything).toBe(true);
    expect(choice.why[0]).toContain('./nowhere.js');
  });

  it('a manifest or lock whose only change is our own version is read like any other file', () => {
    const lock = (cli: string, dep: string) => JSON.stringify({
      name: 'w', packages: { '': { name: 'w' }, 'packages/cli': { version: cli }, 'node_modules/zod': { version: dep } },
    });
    expect(onlyOwnVersionsDiffer(lock('1.0.0', '4.0.0'), lock('1.0.1', '4.0.0'))).toBe(true);
    expect(onlyOwnVersionsDiffer(lock('1.0.0', '4.0.0'), lock('1.0.1', '4.0.1'))).toBe(false);
    expect(onlyOwnVersionsDiffer('{"version":"1.0.0"}', '{"version":"1.0.1"}')).toBe(true);
    expect(onlyOwnVersionsDiffer('{"version":"1.0.0"}', '{"version":"1.0.1","type":"module"}')).toBe(false);
    expect(onlyOwnVersionsDiffer('', '{"version":"1.0.1"}')).toBe(false);

    const graph = buildGraph(Object.keys(REPO), (f: string) => REPO[f]);
    expect(choose([{ file: 'package-lock.json', deleted: false, versionOnly: true }], graph)).toMatchObject({ everything: false, tests: [] });
  });
});

describe('this repo', () => {
  let files: string[];
  let graph: ReturnType<typeof buildGraph>;
  const chosen = (...changed: string[]): string[] => {
    const choice: Choice = choose(changed.map((file) => ({ file })), graph);
    expect(choice.everything, choice.why[0]).toBe(false);
    return choice.tests;
  };

  beforeAll(() => {
    files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard'], { cwd: ROOT, encoding: 'utf8' })
      .split('\n').filter((f) => f && existsSync(join(ROOT, f)));
    graph = buildGraph(files, (f: string) => readFileSync(join(ROOT, f), 'utf8'));
    // Starts git and parses every script in the repo.
  }, 30_000);

  it('every import of ours leads to a file', () => {
    expect(graph.tests.length).toBeGreaterThan(300);
    expect(graph.unresolved).toEqual([]);
  });

  it('every pattern of billing, keys and judging still names a file', () => {
    for (const [area, patterns] of Object.entries(AREAS)) {
      for (const pattern of patterns as RegExp[]) expect(files.some((f) => pattern.test(f)), `${area}: ${pattern}`).toBe(true);
    }
  });

  it.each([
    ['billing', 'scripts/consensus-cost/rates.ts', 'packages/api/tests/claim-meter-routes.test.ts'],
    ['billing', 'packages/cli/lib/usage-sink.ts', 'packages/api/tests/usage-cap.test.ts'],
    ['keys', 'packages/api/src/store/keys.ts', 'packages/api/tests/key-rotation.test.ts'],
    ['keys', 'packages/cli/cli/keys-client.ts', 'packages/api/tests/keystore-persistence.test.ts'],
    ['judging', 'packages/cli/providers/verdict-reply.ts', 'packages/cli/tests/judge-reply-array.test.ts'],
    ['judging', 'packages/cli/evidence/doi.ts', 'packages/api/tests/admin-verify-claims.test.ts'],
  ])('a change in %s (%s) runs that whole part (%s)', (area, file, test) => {
    const tests = chosen(file);
    expect(tests).toContain(test);
    const part = files.filter((f) => (AREAS as Record<string, RegExp[]>)[area].some((p) => p.test(f)))
      .flatMap((f) => [...graph.dependents(f)] as string[]).filter(isTest);
    expect(new Set(part).size).toBeGreaterThan(20);
    expect([...new Set(part)].filter((t) => !tests.includes(t))).toEqual([]);
  });

  it('a README, a changelog and a workflow choose the tests that read them', () => {
    expect(chosen('README.md')).toContain('packages/api/tests/release-prep.test.ts');
    expect(chosen('CHANGELOG.md')).toContain('packages/api/tests/release-prep-v040.test.ts');
    expect(chosen('.github/workflows/fly-ops.yml')).toContain('packages/api/tests/fly-ops-gemini-models.test.ts');
  });

  it('a small change stays small', () => {
    const tests = chosen('CHANGELOG.md', 'docs/usage-cap.md');
    expect(tests.length).toBeLessThan(graph.tests.length / 10);
  });
});

// Each of these starts git several times and node once, as programs of their own.
describe('the command', { timeout: 30_000 }, () => {
  let dir = '';
  afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const write = (repo: Repo) => {
    for (const [file, text] of Object.entries(repo)) {
      mkdirSync(join(dir, dirname(file)), { recursive: true });
      writeFileSync(join(dir, file), text);
    }
  };
  const dryRun = (): Choice & { changes: Array<{ file: string }> } =>
    JSON.parse(execFileSync(process.execPath, [SCRIPT, '--dry-run', '--json'], { cwd: dir, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: dir } }));

  /** REPO on main, and on origin/main when asked. */
  function start(withOrigin: boolean): void {
    dir = mkdtempSync(join(tmpdir(), 'test-changed-repo-'));
    git('init', '-q', '-b', 'main', '--template=');
    write(REPO);
    git('add', '-A');
    git('commit', '-q', '-m', 'start');
    if (withOrigin) git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  }

  it('sees committed, uncommitted and new files', () => {
    start(true);
    write({ 'packages/cli/lib/alone.ts': 'export const alone = 2;' });
    git('commit', '-q', '-am', 'one');
    write({ 'docs/notes.md': 'more', 'packages/cli/tests/new.test.ts': `it('x', () => {});` });
    const choice = dryRun();
    expect(choice.changes.map((c) => c.file)).toEqual(['docs/notes.md', 'packages/cli/lib/alone.ts', 'packages/cli/tests/new.test.ts']);
    expect(choice).toMatchObject({ everything: false, tests: ['packages/cli/tests/alone.test.ts', 'packages/cli/tests/new.test.ts'] });
  });

  it('a commit undone only in the working tree is still a change', () => {
    start(true);
    write({ 'packages/cli/lib/alone.ts': 'export const alone = 2;' });
    git('commit', '-q', '-am', 'one');
    write({ 'packages/cli/lib/alone.ts': REPO['packages/cli/lib/alone.ts'] });
    expect(dryRun().tests).toEqual(['packages/cli/tests/alone.test.ts']);
  });

  it('a renamed file counts under both names', () => {
    start(true);
    git('mv', 'packages/cli/lib/alone.ts', 'packages/cli/lib/single.ts');
    write({ 'packages/cli/tests/alone.test.ts': `import { alone } from '../lib/single';` });
    const choice = dryRun();
    expect(choice.changes.map((c) => c.file)).toContain('packages/cli/lib/alone.ts');
    expect(choice.everything).toBe(true);
  });

  it('runs everything when there is no origin/main to compare with', () => {
    start(false);
    const choice = dryRun();
    expect(choice.everything).toBe(true);
    expect(choice.why[0]).toContain('the choice itself failed');
  });

  it('runs nothing when nothing differs from origin/main', () => {
    start(true);
    expect(dryRun()).toMatchObject({ changes: [], everything: false, tests: [] });
  });

  it('started by a git hook, which hands over its own folder, it reads the folder it stands in', () => {
    start(true);
    write({ 'packages/cli/lib/verdict-guard.ts': 'export const changed = 1;' });
    const other = mkdtempSync(join(tmpdir(), 'test-changed-other-'));
    try {
      const run = (env: Record<string, string>) => JSON.parse(execFileSync(process.execPath, [SCRIPT, '--dry-run', '--json'], { cwd: dir, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: dir, ...env } }));
      expect(run({ GIT_DIR: other, GIT_WORK_TREE: other, GIT_INDEX_FILE: join(other, 'index') })).toEqual(run({}));
    } finally { rmSync(other, { recursive: true, force: true }); }
  });
});
