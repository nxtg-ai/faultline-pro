#!/usr/bin/env node
/**
 * Runs the tests a change can break, and says which and why.
 *
 *   node scripts/test-changed.mjs                    the change on this branch, committed or not
 *   node scripts/test-changed.mjs --dry-run          print the choice, run nothing
 *   node scripts/test-changed.mjs --base HEAD        only what is not committed yet
 *   node scripts/test-changed.mjs --range A..B       the files changed between two commits
 *   node scripts/test-changed.mjs --dry-run --json   the choice as JSON
 *
 * How it chooses (docs/testing.md has the long version):
 *   1. The changed files are the difference with the merge base of HEAD and origin/main.
 *   2. Every script in the repo is parsed. A test is chosen when it reaches a changed file through
 *      imports, across packages, or when it, or code it reaches, names the file or a folder it lists.
 *   3. A change in billing, keys or judging adds every test that reaches any file of that area.
 *   4. When the script cannot tell, it runs everything.
 *
 * It uses its own import graph because `vitest related` sees imports only. It does not see a test
 * that reads a README or starts a program.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

// Git starts a hook with its own folder in GIT_DIR and friends. Tests that make a small repository
// would then write to this one, so the names are dropped; every git call here says which folder it means.
for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_PREFIX', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY']) delete process.env[name];

const MAX_WORKERS = 4;
/** One line to the terminal: file names and counts, nothing a customer sent. */
const say = (line) => process.stdout.write(`${line}\n`);
const P = path.posix;

// ── What each kind of file means ─────────────────────────────────────────────

/** The folders the root vitest.config.ts lists as projects. */
export const TEST_PROJECTS = ['packages/cli', 'packages/web', 'packages/api', 'packages/mcp', 'infra/telemetry-worker'];

/** Our own packages, by the name other packages import them under. */
const PACKAGES = {
  '@nxtg/faultline': 'packages/cli',
  '@nxtg/faultline-api': 'packages/api',
  '@nxtg/faultline-mcp': 'packages/mcp',
  '@nxtg/faultline-web': 'packages/web',
};

const CODE = /\.[cm]?[jt]sx?$/;
const TEST = /\.(test|spec)\.[cm]?[jt]sx?$/;

/** A change here can alter how every test runs. */
const RUNS_EVERYTHING = [
  /(^|\/)package-lock\.json$/,
  /(^|\/)package\.json$/,
  /(^|\/)tsconfig[^/]*\.json$/,
  /(^|\/)(vitest|vite)\.[^/]*$/,
  /(^|\/)tests\/setup\.[cm]?[jt]sx?$/,
  /^\.asif-ci$/,
  /^scripts\/test-changed\.mjs$/,
];

/** Files that are only ever read, never run by a test. Anything else that is not code is unknown. */
const DATA =
  /(\.(md|txt|json|jsonl|ya?ml|toml|html|css|csv|pdf|png|svg|map|py|typed|go|mod|sum|tf|sh)|(^|\/)(Dockerfile|LICENSE|GNUmakefile|speak|\.gitignore|\.gitleaksignore|\.semgrepignore|\.npmignore|\.dockerignore))$/;

/** Prose. When no test names it, no test needs it, wherever it lives. */
const PROSE = /(\.(md|txt|pdf)|(^|\/)LICENSE)$/;

/**
 * Billing, keys and judging: a mistake here costs a customer money, opens a key, or prints a wrong
 * verdict. A change to any file below runs every test that reaches any file of the same area.
 */
export const AREAS = {
  billing: [
    /^packages\/api\/src\/(lib|plugins|store)\/(claim-meter|billing|cache-billing|cache-caller|scan-quota|scan-spend|payer-binding|usage-cap|verify-cap|provider-spend-cap|provider-spend|consensus-entitlement|consensus-voters|provider-entitlement|entitlements|costs|consensus-cost|usage|grounding-allowance|jsonl-tail|judge-model-count|cache)\.ts$/,
    /^packages\/api\/src\/routes\/(costs|cost-summary|usage|usage-records|cache)\.ts$/,
    /^packages\/cli\/lib\/(usage-sink|recheck-allowance)\.ts$/,
    /^packages\/cli\/cli\/verify-cap\.ts$/,
    /^packages\/cli\/providers\/call-ceilings\.ts$/,
    /^scripts\/consensus-cost\//,
    /^infra\/telemetry-worker\/src\//,
  ],
  keys: [
    /^packages\/api\/src\/(lib|plugins|store)\/(auth|keys|key-issuance|key-expiry-notifier|key-rotation-notifier|ownership|payer-binding|route-access|scan-access|scan-owners|tenants|orgs|ratelimit|rate-alerts)\.ts$/,
    /^packages\/api\/src\/routes\/(keys|tenants|orgs|rate-limits)\.ts$/,
    /^packages\/cli\/cli\/(keys-client|provider-keys|transport)\.ts$/,
  ],
  judging: [
    /^packages\/cli\/(providers|consensus|evidence|analysis|services|rules|compliance)\//,
    /^packages\/cli\/lib\/(citation|overall-risk|verdict-guard|recheck-allowance|claim-[^/]+|open-figure|self-copy|ai-markup|disposition)\.ts$/,
    /^packages\/cli\/cli\/(scan|full-scan|local-scan|extract|verify-runner|verify-cap|verdict|grounding|aggregate|critique|weakest)\.ts$/,
    /^packages\/cli\/types\.ts$/,
    /^packages\/api\/src\/(lib|plugins)\/(evidence|grounding|extraction-failure|verify-cap|consensus-voters)\.ts$/,
    /^packages\/api\/src\/providers\//,
    /^packages\/api\/src\/routes\/(admin-verify|batch|bulk|claims|critique|deep|full-scan|scan|stream)\.ts$/,
    /^packages\/mcp\/src\//,
    /^packages\/web\/services\//,
  ],
};

// ── Reading one script ───────────────────────────────────────────────────────

const LISTS_FOLDERS = /\b(readdir|readdirSync|opendir|opendirSync|glob|globSync|cp|cpSync)\s*\(/;
/** Programs that read every file they find: `git ls-files` the repo, `npm pack` a package. */
const LISTS_REPO = /['"]ls-files['"]/;
const PACKS = /['"]npm['"],\s*\[\s*['"]pack['"]/;

/** The imports of a script, and every string in it that could be a path. */
export function readScript(file, text) {
  const imports = [];
  const strings = [];
  let computedImport = false;
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false);

  const literal = (node) => (node && ts.isStringLiteralLike(node) ? node.text : undefined);

  const visit = (node) => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      const from = literal(node.moduleSpecifier);
      if (from !== undefined) imports.push(from);
      return;
    }
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      imports.push(node.argument.literal.text);
      return;
    }
    if (ts.isCallExpression(node)) {
      const called = node.expression;
      const name = ts.isPropertyAccessExpression(called) ? called.name.text : ts.isIdentifier(called) ? called.text : '';
      if (called.kind === ts.SyntaxKind.ImportKeyword || name === 'require') {
        const from = literal(node.arguments[0]);
        if (from !== undefined) imports.push(from);
        else computedImport = true;
      } else if (name === 'join' || name === 'resolve') {
        // join(ROOT, 'packages', 'cli', 'package.json') names one file, not four things.
        let run = [];
        const flush = () => {
          if (run.length) strings.push(run.join('/'));
          run = [];
        };
        for (const [i, arg] of node.arguments.entries()) {
          const part = literal(arg);
          if (part !== undefined) run.push(part);
          else {
            flush();
            if (i === 0 && ts.isIdentifier(arg) && /^_?_?(dirname|dir)$/i.test(arg.text)) run.push('.');
            else visit(arg);
          }
        }
        flush();
        visit(called);
        return;
      }
    }
    if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      strings.push(node.text);
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { imports, strings, listsFolders: LISTS_FOLDERS.test(text), listsRepo: LISTS_REPO.test(text), packs: PACKS.test(text), computedImport };
}

// ── The graph ────────────────────────────────────────────────────────────────

/**
 * Who needs whom. `files` is every file of the repo (plus any the change deletes) and `read` returns
 * the text of one, or undefined when it is gone.
 *
 * Two kinds of edge. `uses` is followed on: an import, or a program named in a string. `reads` is
 * not: a test that lists a folder needs the text of each file in it, not what those files import.
 */
export function buildGraph(files, read) {
  const all = new Set(files);
  const byName = new Map();
  const folders = new Map();
  for (const file of files) {
    push(byName, P.basename(file), file);
    for (let dir = P.dirname(file); dir !== '.'; dir = P.dirname(dir)) {
      if (!folders.has(dir)) folders.set(dir, []);
      folders.get(dir).push(file);
    }
  }
  const foldersByName = new Map();
  for (const dir of folders.keys()) push(foldersByName, P.basename(dir), dir);

  const uses = new Map();
  const reads = new Map();
  const unresolved = [];

  for (const file of files) {
    if (!CODE.test(file)) continue;
    const text = read(file);
    if (text === undefined) continue;
    const script = readScript(file, text);
    const used = new Set();
    const listed = new Set();

    for (const from of script.imports) {
      const target = resolveImport(file, from, all);
      if (target) used.add(target);
      else if (target === undefined && !TEST.test(file)) unresolved.push({ file, from });
    }

    const lists = script.listsFolders || script.computedImport;
    const list = (dir) => {
      for (const inside of dir === '.' ? files : folders.get(dir) ?? []) listed.add(inside);
    };
    if (script.listsRepo) list('.');
    if (script.packs) {
      list(file.split('/').slice(0, 2).join('/'));
      for (const name of ['.gitignore', '.npmignore']) for (const target of byName.get(name) ?? []) listed.add(target);
    }
    for (const string of script.strings) {
      // '..' or '../src' in a script that lists folders: a folder relative to that script. A lone '.' is
      // not taken as one: it is nearly always a test for a dot file.
      if ((script.listsFolders || (lists && isTest(file))) && /^(\.\.|\.\.?\/.+)$/.test(string)) {
        list(P.join(P.dirname(file), string).replace(/\/$/, ''));
      }
      const direct = /^(\.\.?\/|@\/|@nxtg\/)\S*$/.test(string) ? resolveImport(file, string, all) : undefined;
      if (direct) {
        used.add(direct);
        continue;
      }
      // The name a browser saves a download under. Nothing is read.
      if (/filename=/.test(string)) continue;
      for (const token of string.split(/[\s'"`,;:()=<>|&]+/)) {
        const name = P.normalize(token).replace(/^(\.\.?\/|\/)+/, '').replace(/\/$/, '');
        if (!name || name === '.' || name === '..') continue;
        const base = P.basename(name);
        const named = byName.get(base) ?? byName.get(base.replace(/\.([cm]?)js(x?)$/, '.$1ts$2')) ?? [];
        for (const target of named) if (samePath(name, target)) used.add(target);
        if (!lists && !name.includes('/')) continue;
        for (const dir of foldersByName.get(base) ?? []) {
          if (samePath(name, dir)) list(dir);
        }
      }
    }
    used.delete(file);
    uses.set(file, used);
    reads.set(file, listed);
  }

  const usedBy = invert(uses);
  const readBy = invert(reads);
  /** Every file that needs `target`, at any distance. */
  const dependents = (target) => {
    const seen = new Set();
    const queue = [target, ...(readBy.get(target) ?? [])];
    while (queue.length) {
      const file = queue.pop();
      if (seen.has(file)) continue;
      seen.add(file);
      queue.push(...(usedBy.get(file) ?? []));
    }
    return seen;
  };
  return { files: all, tests: files.filter(isTest).filter((f) => read(f) !== undefined), uses, reads, unresolved, dependents };
}

/** True when the shorter path is the end of the longer one, compared folder by folder. */
function samePath(a, b) {
  const [short, long] = a.length < b.length ? [a, b] : [b, a];
  const tail = short.replace(/\.[cm]?[jt]sx?$/, '');
  const whole = long.replace(/\.[cm]?[jt]sx?$/, '');
  return whole === tail || whole.endsWith(`/${tail}`);
}

/** A repo path, undefined when a path of ours leads nowhere, null for somebody else's package. */
function resolveImport(from, spec, all) {
  const clean = spec.replace(/[?#].*$/, '');
  let target;
  if (/^\.\.?(\/|$)/.test(clean)) target = P.join(P.dirname(from), clean);
  else if (clean.startsWith('@/')) target = P.join(from.split('/').slice(0, 2).join('/'), clean.slice(2));
  else {
    const name = Object.keys(PACKAGES).find((n) => clean === n || clean.startsWith(`${n}/`));
    if (!name) return null;
    target = P.join(PACKAGES[name], clean.slice(name.length + 1) || 'package.json');
  }
  const stem = target.replace(/\.([cm]?)jsx?$/, '');
  const tries = [target, `${stem}.ts`, `${stem}.tsx`, `${stem}.mts`, `${stem}.cts`];
  for (const ext of ['.ts', '.tsx', '.mts', '.mjs', '.js', '.jsx', '.json', '/index.ts', '/index.tsx', '/index.js']) tries.push(target + ext);
  return tries.find((t) => all.has(t));
}

export const isTest = (file) => TEST.test(file) && TEST_PROJECTS.some((p) => file.startsWith(`${p}/`));

const push = (map, key, value) => (map.has(key) ? map.get(key).push(value) : map.set(key, [value]));

function invert(edges) {
  const out = new Map();
  for (const [from, targets] of edges) for (const to of targets) push(out, to, from);
  return out;
}

// ── The choice ───────────────────────────────────────────────────────────────

/**
 * `changes` is a list of { file, deleted, versionOnly }. Returns the tests to run, or everything,
 * with one reason a line.
 */
export function choose(changes, graph) {
  const chosen = new Set();
  const why = [];
  const everything = (reason) => ({ everything: true, tests: [...graph.tests], why: [reason] });

  if (graph.unresolved.length) {
    const { file, from } = graph.unresolved[0];
    return everything(`${file} imports '${from}', which leads to no file`);
  }

  const areas = new Set();
  for (const { file, deleted, versionOnly } of changes) {
    if (!versionOnly && RUNS_EVERYTHING.some((r) => r.test(file))) return everything(`${file} can change how every test runs`);
    if (!CODE.test(file) && !DATA.test(file)) return everything(`${file} is a kind of file this script does not know`);

    const tests = [...graph.dependents(file)].filter((f) => graph.tests.includes(f));
    for (const test of tests) chosen.add(test);
    for (const [area, patterns] of Object.entries(AREAS)) if (patterns.some((r) => r.test(file))) areas.add(area);

    if (tests.length) {
      why.push(`${file}${deleted ? ' (deleted)' : ''}: ${count(tests.length, 'test file')}`);
    } else if (isTest(file) && deleted) {
      why.push(`${file} (deleted): a test, nothing else needs it`);
    } else if (PROSE.test(file) || (DATA.test(file) && !inProject(file))) {
      why.push(`${file}: no test reads it`);
    } else if (!deleted && CODE.test(file) && !inProject(file)) {
      why.push(`${file}: no test runs it`);
    } else {
      return everything(`${file}${deleted ? ' (deleted)' : ''} is in a tested package, but no test leads to it`);
    }
  }

  for (const area of areas) {
    const part = new Set();
    for (const file of graph.files) {
      if (!AREAS[area].some((r) => r.test(file))) continue;
      for (const f of graph.dependents(file)) if (graph.tests.includes(f)) part.add(f);
    }
    const before = chosen.size;
    for (const test of part) chosen.add(test);
    why.push(`${area} changed: the full ${area} part, ${count(part.size, 'test file')}, ${chosen.size - before} of them not chosen above`);
  }
  return { everything: false, tests: [...chosen].sort(), why };
}

const inProject = (file) => TEST_PROJECTS.some((p) => file.startsWith(`${p}/`));
const count = (n, what) => `${n} ${what}${n === 1 ? '' : 's'}`;

/**
 * True when two versions of a package.json or package-lock.json differ only in the version numbers
 * of our own packages, as in a release. No dependency moves, so the file is read like any other data.
 */
export function onlyOwnVersionsDiffer(before, after) {
  const strip = (text) => {
    const json = JSON.parse(text);
    const own = (where) => where === '' || Object.values(PACKAGES).includes(where);
    if (json.packages) {
      delete json.version;
      for (const [where, pkg] of Object.entries(json.packages)) if (own(where)) delete pkg.version;
    } else delete json.version;
    return JSON.stringify(json);
  };
  try {
    return strip(before) === strip(after);
  } catch {
    return false;
  }
}

// ── Git ──────────────────────────────────────────────────────────────────────

function git(root, ...args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
}

/** The files that differ between the merge base with `base` and the working tree, or in `range`. */
function findChanges(root, base, range) {
  const list = new Map();
  const add = (out) => {
    const parts = out.split('\0').filter(Boolean);
    for (let i = 0; i < parts.length; i += 2) list.set(parts[i + 1], parts[i]);
  };
  let from;
  let to;
  if (range) {
    [from, to] = range.split('..');
    add(git(root, 'diff', '--no-renames', '--name-status', '-z', from, to));
  } else {
    from = git(root, 'merge-base', 'HEAD', base).trim();
    // Committed, then as the files are now. A file edited back after its commit is still a change.
    add(git(root, 'diff', '--no-renames', '--name-status', '-z', from, 'HEAD'));
    add(git(root, 'diff', '--no-renames', '--name-status', '-z', from));
    for (const file of git(root, 'ls-files', '--others', '--exclude-standard', '-z').split('\0').filter(Boolean)) list.set(file, 'A');
  }
  const at = (ref, file) => {
    try {
      return ref ? git(root, 'show', `${ref}:${file}`) : readFileSync(path.join(root, file), 'utf8');
    } catch {
      return '';
    }
  };
  return [...list.keys()].sort().map((file) => ({
    file,
    deleted: !existsSync(path.join(root, file)),
    versionOnly: /(^|\/)package(-lock)?\.json$/.test(file) && onlyOwnVersionsDiffer(at(from, file), at(to, file)),
  }));
}

function repoGraph(root, changes) {
  const files = new Set(git(root, 'ls-files', '--cached', '--others', '--exclude-standard', '-z').split('\0').filter(Boolean));
  for (const { file } of changes) files.add(file);
  return buildGraph([...files], (file) => {
    const full = path.join(root, file);
    return existsSync(full) && statSync(full).isFile() ? readFileSync(full, 'utf8') : undefined;
  });
}

// ── The run ──────────────────────────────────────────────────────────────────

/** The file that lets one full suite run at a time on a shared machine. Its path is never in the repo. */
function slotFile(root) {
  let slot = process.env.FAULTLINE_TEST_SLOT ?? '';
  if (!slot) {
    try {
      slot = git(root, 'config', '--get', 'faultline.testSlot').trim();
    } catch {
      // Not set.
    }
  }
  return slot && existsSync(slot) ? slot : undefined;
}

/** True when a parent process is already `flock <slot> ...`. Taking the lock again would wait for ever. */
function slotIsOurs(slot) {
  try {
    for (let pid = process.ppid; pid > 1; ) {
      const words = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
      if (P.basename(words[0]) === 'flock' && words.includes(slot)) return true;
      pid = Number(/\) \S (\d+)/.exec(readFileSync(`/proc/${pid}/stat`, 'utf8'))[1]);
    }
  } catch {
    // No /proc here, or the parent is gone.
  }
  return false;
}

/** Runs vitest and returns { code, ran, failed }. `tests` undefined means the whole suite. */
function runVitest(root, tests) {
  const out = mkdtempSync(path.join(tmpdir(), 'test-changed-'));
  const report = path.join(out, 'report.json');
  const vitest = path.join(root, 'node_modules', 'vitest', 'vitest.mjs');
  let command = [process.execPath, vitest, 'run', '--reporter=dot', '--reporter=json', `--outputFile.json=${report}`];
  const slot = tests ? undefined : slotFile(root);
  if (slot) {
    if (!slotIsOurs(slot)) {
      say('Everything runs in the slot for full suites. Waiting for it.');
      command = ['flock', slot, ...command];
    }
  } else {
    if (!tests) say(`No slot is set (FAULTLINE_TEST_SLOT, or git config faultline.testSlot), so at most ${MAX_WORKERS} workers.`);
    command.push(`--maxWorkers=${MAX_WORKERS}`, ...(tests ?? []));
  }
  try {
    const run = spawnSync(command[0], command.slice(1), { cwd: root, stdio: ['ignore', 'inherit', 'inherit'] });
    if (run.error) throw run.error;
    const results = existsSync(report) ? JSON.parse(readFileSync(report, 'utf8')).testResults : [];
    const name = (r) => path.relative(realpathSync(root), r.name).split(path.sep).join('/');
    return {
      code: run.status ?? 1,
      ran: new Set(results.map(name)),
      failed: results.filter((r) => r.status === 'failed').map((r) => {
        const first = r.assertionResults.find((a) => a.status === 'failed');
        return `${name(r)}${first ? `: ${first.fullName}` : ''}`;
      }),
    };
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

function main(argv) {
  const option = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
  const dryRun = argv.includes('--dry-run');
  const base = option('--base') ?? 'origin/main';
  const started = Date.now();
  const root = git(process.cwd(), 'rev-parse', '--show-toplevel').trim();

  let changes = [];
  let choice;
  try {
    changes = findChanges(root, base, option('--range'));
    if (changes.length) choice = choose(changes, repoGraph(root, changes));
  } catch (error) {
    choice = { everything: true, tests: undefined, why: [`the choice itself failed: ${String(error.message ?? error).split('\n')[0]}`] };
  }

  if (argv.includes('--json')) {
    say(JSON.stringify({ changes, ...(choice ?? { everything: false, tests: [], why: [] }) }, null, 2));
    if (dryRun) return 0;
  }
  if (!choice) {
    say(`Nothing differs from ${option('--range') ? 'the start of the range' : base}. No test to run.`);
    return 0;
  }

  say(`${count(changes.length, 'changed file')}:`);
  for (const line of choice.why) say(`  ${line}`);
  if (!argv.includes('--json')) for (const test of choice.everything ? [] : choice.tests) say(`    ${test}`);
  const total = choice.tests && choice.everything ? choice.tests.length : countTests(root);
  let summary = choice.everything
    ? `EVERYTHING: ${choice.why[0]}`
    : `Chosen: ${choice.tests.length} of ${count(total, 'test file')} for ${count(changes.length, 'changed file')}.`;
  say(summary);
  if (dryRun) return 0;
  if (!choice.everything && choice.tests.length === 0) return 0;

  let result = runVitest(root, choice.everything ? undefined : choice.tests);
  if (!choice.everything) {
    const missing = choice.tests.filter((t) => !result.ran.has(t));
    if (result.code === 0 && missing.length) {
      summary = `EVERYTHING: vitest did not run ${missing[0]}, which was chosen`;
      say(summary);
      result = runVitest(root, undefined);
    }
  }
  // The push hook shows only the last 20 lines, so what matters is said again here.
  say(summary);
  for (const line of result.failed.slice(0, 12)) say(`  FAILED ${line}`);
  if (result.failed.length > 12) say(`  and ${result.failed.length - 12} more files`);
  say(`${result.code === 0 ? 'Green' : 'RED'}: ${count(result.ran.size, 'test file')} in ${Math.round((Date.now() - started) / 1000)} s.`);
  return result.code;
}

const countTests = (root) => git(root, 'ls-files', '--cached', '--others', '--exclude-standard', '-z').split('\0').filter((f) => isTest(f) && existsSync(path.join(root, f))).length;

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main(process.argv.slice(2)));
}
