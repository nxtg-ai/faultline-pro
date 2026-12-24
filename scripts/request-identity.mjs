#!/usr/bin/env node
// Validates: context-fields pre-registration, "G0 and the Air Canada judge-only items, by request identity"
// (docs/research/2026-11-25-context-fields/PREREG.md)
/**
 * Request identity: for each claim, build the exact outgoing search request and
 * judge request through one checkout's engine code, with a transport that sends
 * nothing (scripts/lib/request-capture.mjs), and record the SHA-256 of each.
 * Comparing the files of two checkouts shows whether they would send the same
 * bytes for every claim. No model or search API is called and nothing is spent.
 *
 *   npx tsx scripts/request-identity.mjs capture --claims <jsonl> --out <jsonl>
 *        [--engine-root <checkout>] [--grounding parallel|google] [--parallel-mode advanced|basic|fast|turbo]
 *   npx tsx scripts/request-identity.mjs compare <a.jsonl> <b.jsonl>
 *
 * Claims file: one JSON object per line. `claim` (the G0 gold format,
 * docs/research/accuracy-g0-harness.md) or `text` is the claim; `id` names it,
 * else the 0-based line number does, as in scripts/accuracy-g0.mjs. Each claim is
 * built as the admin verify route builds it: {id, text, type: 'fact', importance: 3}.
 * An optional `context` object is passed through (for checking the change itself).
 *
 * Output: one line per claim, {id, grounding, searchSha, judgeSha}. On the google
 * path there is a searchAgainSha too: the same search in other words, sent when the
 * first brings no page. For a checkout whose google path is one call that searches
 * and judges, both search hashes are null.
 *
 * Run it with the same environment for both arms: the Gemini model id is read from
 * FAULTLINE_GEMINI_MODEL when the engine loads and is part of the judge request.
 * The run prints the engine root it loaded and that model.
 *
 * Compare: every id must be in both files once, with the same grounding, a
 * judgeSha on both sides (a searchSha too on the parallel path) and equal hashes.
 * On the google path a search hash on one side only is a difference.
 * Anything else is a mismatch. Exit 0 only when every claim matches and there
 * is at least one; exit 1 on any mismatch; exit 2 on a usage or input error.
 */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { captureClaimRequests, loadEngine } from './lib/request-capture.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const GROUNDINGS = new Set(['parallel', 'google']);
const PARALLEL_MODES = new Set(['advanced', 'basic', 'fast', 'turbo']);

/** Claims from a JSONL file: G0 rows ({claim, label}) or {id, text}. */
export function loadClaims(file) {
  const seen = new Set();
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line, n) => {
      const row = JSON.parse(line);
      const text = typeof row.claim === 'string' ? row.claim : row.text;
      if (typeof text !== 'string' || text.trim() === '') throw new Error(`line ${n + 1}: no claim text`);
      const id = row.id === undefined || row.id === null ? String(n) : String(row.id);
      if (seen.has(id)) throw new Error(`line ${n + 1}: id ${id} repeats`);
      seen.add(id);
      return {
        id,
        text,
        type: 'fact',
        importance: 3,
        ...(row.context && typeof row.context === 'object' ? { context: row.context } : {}),
      };
    });
}

/** Capture every claim's request hashes, one line each, in order. */
export async function captureFile({ claimsFile, out, engineRoot = REPO_ROOT, grounding = 'parallel', parallelMode = 'advanced', log = console.log }) {
  if (!GROUNDINGS.has(grounding)) throw new Error('--grounding must be parallel or google');
  if (!PARALLEL_MODES.has(parallelMode)) throw new Error('--parallel-mode must be advanced, basic, fast or turbo');
  const claims = loadClaims(claimsFile);
  const engine = await loadEngine(engineRoot);
  log(`engine root: ${engine.root}`);
  log(`gemini model (FAULTLINE_GEMINI_MODEL): ${process.env.FAULTLINE_GEMINI_MODEL || '(engine default)'}; grounding ${grounding}${grounding === 'parallel' ? ` (${parallelMode})` : ''}`);
  writeFileSync(out, '');
  for (const claim of claims) {
    const r = await captureClaimRequests(engine, claim, { grounding, parallelMode });
    appendFileSync(out, `${JSON.stringify({ id: claim.id, grounding, searchSha: r.searchSha, ...(grounding === 'google' ? { searchAgainSha: r.searchAgainSha } : {}), judgeSha: r.judgeSha })}\n`);
  }
  log(`captured ${claims.length} claims -> ${out}`);
  return claims.length;
}

function readHashes(file) {
  const rows = new Map();
  const dupes = [];
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (line.trim() === '') continue;
    const row = JSON.parse(line);
    const id = String(row.id);
    if (rows.has(id)) dupes.push(id);
    rows.set(id, row);
  }
  return { rows, dupes };
}

const isHash = (v) => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);

/** Compare two capture files. Returns {matches, mismatches: [{id, why}]}. */
export function compareFiles(fileA, fileB) {
  const a = readHashes(fileA);
  const b = readHashes(fileB);
  const mismatches = [];
  for (const id of a.dupes) mismatches.push({ id, why: `repeated in ${path.basename(fileA)}` });
  for (const id of b.dupes) mismatches.push({ id, why: `repeated in ${path.basename(fileB)}` });
  let matches = 0;
  const ids = [...new Set([...a.rows.keys(), ...b.rows.keys()])];
  for (const id of ids) {
    const x = a.rows.get(id);
    const y = b.rows.get(id);
    if (!x || !y) { mismatches.push({ id, why: `missing from ${x ? path.basename(fileB) : path.basename(fileA)}` }); continue; }
    if (x.grounding !== y.grounding) { mismatches.push({ id, why: 'different grounding' }); continue; }
    if (!isHash(x.judgeSha) || !isHash(y.judgeSha)) { mismatches.push({ id, why: 'no judge request captured' }); continue; }
    if (x.grounding === 'parallel' && (!isHash(x.searchSha) || !isHash(y.searchSha))) { mismatches.push({ id, why: 'no search request captured' }); continue; }
    const why = [];
    if (x.searchSha !== y.searchSha) why.push('search request differs');
    if ((x.searchAgainSha ?? null) !== (y.searchAgainSha ?? null)) why.push('second search request differs');
    if (x.judgeSha !== y.judgeSha) why.push('judge request differs');
    if (why.length > 0) mismatches.push({ id, why: why.join(', ') });
    else matches += 1;
  }
  return { matches, mismatches };
}

function parseArgs(argv) {
  const [mode, ...rest] = argv;
  const opts = { mode, positional: [] };
  const flags = { '--claims': 'claimsFile', '--out': 'out', '--engine-root': 'engineRoot', '--grounding': 'grounding', '--parallel-mode': 'parallelMode' };
  for (let i = 0; i < rest.length; i += 1) {
    const flag = rest[i];
    if (flag in flags) {
      if (rest[i + 1] === undefined) throw new Error(`${flag} needs a value`);
      opts[flags[flag]] = rest[++i];
    } else if (flag.startsWith('--')) {
      throw new Error(`unknown option ${flag}`);
    } else {
      opts.positional.push(flag);
    }
  }
  return opts;
}

export async function main(argv = process.argv.slice(2), log = console.log) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    log(`error: ${err.message}`);
    return 2;
  }
  if (opts.mode === 'capture') {
    if (!opts.claimsFile || !opts.out) { log('usage: capture --claims <jsonl> --out <jsonl> [--engine-root <dir>] [--grounding parallel|google] [--parallel-mode <mode>]'); return 2; }
    if (!existsSync(opts.claimsFile)) { log(`error: no claims file ${opts.claimsFile}`); return 2; }
    try {
      await captureFile({ ...opts, engineRoot: opts.engineRoot ? path.resolve(opts.engineRoot) : REPO_ROOT, log });
    } catch (err) {
      log(`error: ${err.message}`);
      return 2;
    }
    return 0;
  }
  if (opts.mode === 'compare') {
    if (opts.positional.length !== 2) { log('usage: compare <a.jsonl> <b.jsonl>'); return 2; }
    for (const f of opts.positional) if (!existsSync(f)) { log(`error: no file ${f}`); return 2; }
    let result;
    try {
      result = compareFiles(opts.positional[0], opts.positional[1]);
    } catch (err) {
      log(`error: ${err.message}`);
      return 2;
    }
    for (const m of result.mismatches) log(`MISMATCH ${m.id}: ${m.why}`);
    log(`matches ${result.matches}, mismatches ${result.mismatches.length}`);
    if (result.mismatches.length > 0) return 1;
    if (result.matches === 0) { log('nothing compared: an empty comparison is not a match'); return 1; }
    log('RESULT: IDENTICAL');
    return 0;
  }
  log('usage: request-identity.mjs capture|compare ...');
  return 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().then((code) => { process.exitCode = code; });
}
