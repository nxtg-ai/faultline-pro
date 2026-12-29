#!/usr/bin/env node
// Validates: context-fields pre-registration, "Context cases" and "Runs"
// (docs/research/2026-11-25-context-fields/PREREG.md)
/**
 * Context-case runner: for each case and each run, extract claims from the
 * case's text through the checkout's own extraction, find the claims mapped to
 * the case's sentence, and judge only those through the checkout's own verify
 * path, with whatever context its extraction returned (none on main).
 *
 *   npx tsx scripts/context-fields-study.mjs --cases <jsonl> --out <jsonl>
 *        [--engine-root <checkout>] [--arm <label>] [--runs 3] [--cpm 15]
 *        [--grounding parallel|google] [--provider gemini|mock] [--resume]
 *
 * Case rows: {id, paragraph, sentence, acceptable_verdicts, supported_only_from_hosts?}.
 * `paragraph` is the whole text given to extraction (it may hold several
 * paragraphs); `sentence` is the target sentence, as it appears in that text.
 *
 * Per run:
 *   1. extraction: extractForFullScan(paragraph), the scan's extraction with its
 *      sentence coverage (guaranteeClaimPerSentence) and, on the change, the
 *      context call and the context check. A
 *      failed extraction is recorded and judges nothing. The context call is not
 *      paced separately.
 *   2. mapping: the sentence's index among splitSentences(paragraph); the claims
 *      mapped to it by guaranteeClaimPerSentence's tests (scripts/lib/sentence-map.mjs,
 *      the same code on both arms).
 *   3. judging: each mapped fact claim through runVerification on the verifier
 *      the scan resolves (grounding parallel by default: one Parallel search, then
 *      the Gemini judge). With FAULTLINE_RETRIEVAL_CACHE_DIR set, the search goes
 *      through the shared retrieval cache (providers/parallel_search_cache.ts).
 *
 * One JSONL row per case and run: arm, case id, run index, extraction outcome
 * (parse failure, error reason, claims returned by the model, claims after the
 * coverage step, coverage rechecks, extraction model), target sentence index,
 * every mapped claim (text, context, type, verdict status, not-checkable,
 * not-checked reason, supporting source hosts, judge model, judge fallback),
 * `abstained` and why (no mapped fact claim, or every judged one not
 * checkable), and the acceptable set copied from the case. The run verdict is
 * scored from these rows, not here.
 *
 * Pacing: model calls (one extraction, then one judge call per mapped claim) are
 * spaced to stay under --cpm calls a minute (default 15). Keys come from the
 * environment only (GEMINI_API_KEY, PARALLEL_API_KEY) and are never printed.
 * Imports only modules that exist on main, so it runs against either checkout.
 *
 * Exit: 0 done; 2 usage, input or missing key.
 */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { measurementRefusal } from './lib/measurement-guard.mjs';
import { sentenceIndexesOfClaim, targetSentenceIndex } from './lib/sentence-map.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXTRACTION_PROVIDER = 'context-study-extraction';

/** Case rows from a JSONL file, checked field by field. */
export function loadCases(file) {
  const seen = new Set();
  return readFileSync(file, 'utf8').split('\n').filter((l) => l.trim() !== '').map((line, n) => {
    const row = JSON.parse(line);
    const where = `line ${n + 1}`;
    if (typeof row.id !== 'string' || row.id === '') throw new Error(`${where}: id must be a non-empty string`);
    if (seen.has(row.id)) throw new Error(`${where}: id ${row.id} repeats`);
    seen.add(row.id);
    if (typeof row.paragraph !== 'string' || row.paragraph.trim() === '') throw new Error(`${where}: paragraph missing`);
    if (typeof row.sentence !== 'string' || row.sentence.trim() === '') throw new Error(`${where}: sentence missing`);
    if (!Array.isArray(row.acceptable_verdicts) || row.acceptable_verdicts.length === 0) throw new Error(`${where}: acceptable_verdicts must be a non-empty list`);
    if (row.supported_only_from_hosts !== undefined && !Array.isArray(row.supported_only_from_hosts)) throw new Error(`${where}: supported_only_from_hosts must be a list`);
    return row;
  });
}

/** Load the engine modules the runner needs from one checkout. */
export async function loadStudyEngine(engineRoot = REPO_ROOT) {
  const mod = (rel) => import(pathToFileURL(path.join(engineRoot, 'packages', 'cli', rel)).href);
  const [scan, runner, registry, cache, usage, guard, extraction, gemini] = await Promise.all([
    mod('cli/scan.ts'), mod('cli/verify-runner.ts'), mod('providers/registry.ts'), mod('providers/parallel_search_cache.ts'),
    mod('lib/usage-sink.ts'), mod('lib/verdict-guard.ts'), mod('providers/extraction-error.ts'), mod('services/geminiService.ts'),
  ]);
  return {
    root: path.resolve(engineRoot),
    extractForFullScan: scan.extractForFullScan,
    splitSentences: scan.splitSentences,
    resolveVerifier: runner.resolveVerifier,
    runVerification: runner.runVerification,
    registerProvider: registry.registerProvider,
    getProvider: registry.getProvider,
    parallelRetrieverFromEnv: cache.parallelRetrieverFromEnv,
    captureUsage: usage.captureUsage,
    isNotCheckable: guard.isNotCheckable,
    isExtractionError: extraction.isExtractionError,
    extractionModel: gemini.GEMINI_EXTRACTION_MODEL,
    judgeModel: gemini.GEMINI_MODEL,
  };
}

/** A pacer that spaces calls at least 60000/cpm ms apart. */
export function makePacer(cpm, { now = () => Date.now(), sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const gap = 60000 / cpm;
  let last = -Infinity;
  return async () => {
    const wait = last + gap - now();
    if (wait > 0) await sleep(wait);
    last = now();
  };
}

const hostOf = (uri) => {
  try { return new URL(uri).hostname.toLowerCase(); } catch { return null; }
};

/** Each source's host, title and first 300 characters of its excerpts (or snippet), for the right-subject check. */
export function sourceRefs(sources) {
  return (Array.isArray(sources) ? sources : []).map((s) => {
    const excerpts = Array.isArray(s?.excerpts) ? s.excerpts.filter((e) => typeof e === 'string').join(' ') : '';
    const text = excerpts || (typeof s?.snippet === 'string' ? s.snippet : '');
    return { host: hostOf(s?.uri), title: typeof s?.title === 'string' ? s.title : '', excerpt: text.slice(0, 300), ...(s?.copyOfInput === true ? { copyOfInput: true } : {}) };
  });
}

/**
 * Register the extraction wrapper: the chosen provider, with the count of
 * claims the model returned (before the coverage step) recorded per call.
 */
function registerExtraction(engine, providerName, counter) {
  engine.registerProvider(EXTRACTION_PROVIDER, (apiKey) => {
    const inner = engine.getProvider(apiKey, providerName);
    return {
      name: inner.name,
      modelId: inner.modelId,
      extractClaims: async (text, image) => {
        const claims = await inner.extractClaims(text, image);
        counter.last = Array.isArray(claims) ? claims.length : null;
        return claims;
      },
      verifyClaim: (c) => inner.verifyClaim(c),
      generateCritiqueAndPrompt: (t, f) => inner.generateCritiqueAndPrompt(t, f),
      // The context call, when the checkout's provider has one (main's has none).
      ...(typeof inner.extractContext === 'function' ? { extractContext: (p, c) => inner.extractContext(p, c) } : {}),
    };
  });
}

/** One case, one run. Returns the result row. */
export async function runCase(engine, caseRow, runIndex, { arm, grounding = 'parallel', provider = 'gemini', pace = async () => {} }) {
  const counter = { last: null };
  registerExtraction(engine, provider, counter);
  const row = {
    arm, caseId: caseRow.id, run: runIndex, engineRoot: engine.root, grounding, provider,
    acceptable_verdicts: caseRow.acceptable_verdicts,
    ...(caseRow.supported_only_from_hosts ? { supported_only_from_hosts: caseRow.supported_only_from_hosts } : {}),
  };

  // 1. Extraction.
  await pace();
  let claims;
  let extractionLegs = [];
  try {
    const { result, legs } = await engine.captureUsage(() => engine.extractForFullScan(caseRow.paragraph, EXTRACTION_PROVIDER));
    claims = result.claims;
    extractionLegs = legs;
  } catch (err) {
    const reason = engine.isExtractionError(err) ? err.reason : 'error';
    row.extraction = {
      ok: false,
      parseFailure: reason === 'invalid_output' || reason === 'output_truncated',
      errorReason: reason,
      extractedCount: null, claimsCount: 0, coverageRechecks: 0,
    };
    row.matched = [];
    row.abstained = true;
    row.abstainReason = 'extraction_failed';
    return row;
  }
  const extractionModels = [...new Set(extractionLegs.map((l) => l.model).filter(Boolean))];
  row.extraction = {
    ok: true,
    parseFailure: false,
    noClaims: counter.last === 0,
    extractedCount: counter.last,
    claimsCount: claims.length,
    coverageRechecks: claims.filter((c) => c.coverageRecheck === true).length,
    models: extractionModels,
    ...(provider === 'gemini' ? { fallbackModel: extractionModels.find((m) => m !== engine.extractionModel) ?? null } : {}),
  };

  // 2. Mapping.
  const sentences = engine.splitSentences(caseRow.paragraph);
  const target = targetSentenceIndex(sentences, caseRow.sentence);
  row.sentenceIndex = target;
  if (target < 0) {
    row.matched = [];
    row.abstained = true;
    row.abstainReason = 'sentence_not_in_split';
    return row;
  }
  const mapped = claims.filter((c) => sentenceIndexesOfClaim(sentences, c.text).includes(target));

  // 3. Judging, one mapped fact claim at a time.
  const verifier = engine.resolveVerifier(provider, undefined, { grounding });
  if (verifier.groundedRig && process.env.FAULTLINE_RETRIEVAL_CACHE_DIR) {
    verifier.groundedRig = { retriever: engine.parallelRetrieverFromEnv((process.env.PARALLEL_API_KEY ?? '').trim()) };
  }
  row.retriever = verifier.groundedRig?.retriever?.constructor?.name ?? null;
  row.matched = [];
  for (const claim of mapped) {
    const entry = {
      id: claim.id, text: claim.text, type: claim.type,
      context: claim.context ?? null,
      coverageRecheck: claim.coverageRecheck === true,
    };
    if (claim.type !== 'fact') {
      row.matched.push({ ...entry, judged: false });
      continue;
    }
    await pace();
    const { verifications } = await engine.runVerification([claim], verifier, { concurrency: 1 });
    const v = verifications[claim.id] ?? {};
    row.matched.push({
      ...entry,
      judged: true,
      status: v.status ?? null,
      notCheckable: engine.isNotCheckable(v),
      apiError: v.apiError === true,
      apiErrorReason: v.apiError === true ? (v.apiErrorReason ?? 'provider_error') : null,
      sourceHosts: (Array.isArray(v.sources) ? v.sources : []).map((s) => hostOf(s?.uri)).filter(Boolean),
      // The major test's right-subject check reads each source's title and a short
      // excerpt (STUDY_SOURCE_REFS=1). Off by default, so earlier studies' rows are unchanged.
      ...(process.env.STUDY_SOURCE_REFS === '1' ? { sourceRefs: sourceRefs(v.sources) } : {}),
      judgeModel: v.provenance?.model ?? null,
      judgeFallback: v.provenance?.judgeFallback === true,
    });
  }
  const judged = row.matched.filter((m) => m.judged);
  row.abstained = judged.length === 0 || judged.every((m) => m.notCheckable);
  row.abstainReason = judged.length === 0 ? 'no_mapped_fact_claim' : (row.abstained ? 'not_checkable' : null);
  row.judgeFallbackUsed = judged.some((m) => m.judgeFallback);
  // A judge call that did not run reads 'unverified' with apiError: it is not a verdict, so score such a run as not run.
  row.judgeApiError = judged.some((m) => m.apiError);
  return row;
}

/** Rows already in the out file, as "caseId#run" keys. */
function doneKeys(out) {
  const keys = new Set();
  if (!existsSync(out)) return keys;
  for (const line of readFileSync(out, 'utf8').split('\n')) {
    if (line.trim() === '') continue;
    const r = JSON.parse(line);
    keys.add(`${r.caseId}#${r.run}`);
  }
  return keys;
}

/** Run every case `runs` times, appending one row each. */
export async function runStudy({ engine, cases, out, runs = 3, cpm = 15, arm = 'arm', grounding = 'parallel', provider = 'gemini', resume = false, pace, log = console.log }) {
  const pacer = pace ?? makePacer(cpm);
  if (!resume) writeFileSync(out, '');
  const done = resume ? doneKeys(out) : new Set();
  let written = 0;
  for (const c of cases) {
    for (let run = 0; run < runs; run += 1) {
      if (done.has(`${c.id}#${run}`)) continue;
      const row = await runCase(engine, c, run, { arm, grounding, provider, pace: pacer });
      appendFileSync(out, `${JSON.stringify(row)}\n`);
      written += 1;
      log(`${c.id} run ${run}: ${row.abstained ? `abstained (${row.abstainReason})` : row.matched.filter((m) => m.judged).map((m) => m.status).join(',')}`);
    }
  }
  return written;
}

function parseArgs(argv) {
  const opts = { runs: '3', cpm: '15', grounding: 'parallel', provider: 'gemini', resume: false };
  const flags = { '--cases': 'cases', '--out': 'out', '--engine-root': 'engineRoot', '--arm': 'arm', '--runs': 'runs', '--cpm': 'cpm', '--grounding': 'grounding', '--provider': 'provider' };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === '--resume') { opts.resume = true; continue; }
    if (!(flag in flags)) throw new Error(`unknown option ${flag}`);
    if (argv[i + 1] === undefined) throw new Error(`${flag} needs a value`);
    opts[flags[flag]] = argv[++i];
  }
  if (!opts.cases || !opts.out) throw new Error('--cases and --out are required');
  if (!/^[1-9]\d*$/.test(opts.runs)) throw new Error('--runs must be a whole number >= 1');
  const cpm = Number(opts.cpm);
  if (!Number.isFinite(cpm) || cpm <= 0 || cpm > 60) throw new Error('--cpm must be above 0 and at most 60');
  if (!['parallel', 'google'].includes(opts.grounding)) throw new Error('--grounding must be parallel or google');
  if (!['gemini', 'mock'].includes(opts.provider)) throw new Error('--provider must be gemini or mock');
  return { ...opts, runs: Number(opts.runs), cpm };
}

/** The key variables a real run needs and which of them are unset (names only). */
export function missingKeys(provider, grounding, env = process.env) {
  if (provider !== 'gemini') return [];
  const need = ['GEMINI_API_KEY', ...(grounding === 'parallel' ? ['PARALLEL_API_KEY'] : [])];
  return need.filter((k) => !(env[k] ?? '').trim());
}

export async function main(argv = process.argv.slice(2), log = console.log) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    log(`error: ${err.message}`);
    return 2;
  }
  if (!existsSync(opts.cases)) { log(`error: no cases file ${opts.cases}`); return 2; }
  const missing = missingKeys(opts.provider, opts.grounding);
  if (missing.length > 0) { log(`error: set ${missing.join(' and ')} in the environment`); return 2; }
  const refusal = opts.provider === 'gemini' ? measurementRefusal({ geminiKey: process.env.GEMINI_API_KEY }) : null;
  if (refusal) { log(refusal); return 2; }
  let cases;
  try {
    cases = loadCases(opts.cases);
  } catch (err) {
    log(`error: ${err.message}`);
    return 2;
  }
  const engine = await loadStudyEngine(opts.engineRoot ? path.resolve(opts.engineRoot) : REPO_ROOT);
  log(`engine root: ${engine.root}; extraction model ${engine.extractionModel}; judge model ${engine.judgeModel}; grounding ${opts.grounding}; retrieval cache ${process.env.FAULTLINE_RETRIEVAL_CACHE_DIR ? 'on' : 'off'}`);
  const { cases: _casesFile, ...runOpts } = opts;
  const written = await runStudy({ ...runOpts, engine, cases, arm: opts.arm ?? path.basename(engine.root), log });
  log(`wrote ${written} rows -> ${opts.out}`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().then((code) => { process.exitCode = code; });
}
