#!/usr/bin/env npx tsx
/**
 * Faultline CLI — scan text, generate compliance reports.
 *
 * Usage:
 *   npx tsx cli/index.ts scan --input <file> [--provider gemini|claude|openai|mock]
 *   npx tsx cli/index.ts report --input <results.json>
 *   npx tsx cli/index.ts version
 */

import { readFileSync, writeFileSync, existsSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { execSync } from 'node:child_process';
import { batchScan } from './scan.js';
import { scanLocal } from './local-scan.js';
import { mark, noticeOf, practiceHint, setPracticeHint, withNotice } from './practice.js';
import { looksLikeText } from './text-file.js';
import { commandHelp, hasCommand, parseArgs } from './options.js';
import { CLI_VERSION } from './version.js';
import { listProviders } from '../providers/registry.js';
import { renderReport, renderReportAs, type OutputFormat, type SarifOptions } from './report.js';
import { listRules, getRule } from '../rules/index.js';
import { loadConfig, mergeFlags, settingsProblem, generateSampleConfig, getLocalTemplate, addPluginToConfig, removePluginFromConfig } from './config.js';
import { loadPlugin, loadPluginsFromConfig, getLoadedPlugins } from '../plugins/loader.js';
import { startWatch, WATCHED_EXTENSIONS } from './watch.js';
import { getAllTemplates, getTemplatesByCategories, listCategories, validateCategories, type TemplateCategory } from '../templates/index.js';
import { checkThreshold, countFromScanResult, type SeverityLevel } from './action.js';
import { aggregate, renderAggregatedReport, type AggregateOutputFormat } from './aggregate.js';
import { saveHistoryEntry, listHistory, analyzeTrend, formatHistoryList, formatTrendAnalysis } from '../history/store.js';
import { analyzeWeakestLinks } from '../analysis/weakest-link.js';
import { formatWeakestLinkAnalysis } from './weakest.js';
import { buildClaimGraph, renderMermaid, renderDot } from '../analysis/claim-graph.js';
import { extractFailedClaims, buildCritiqueAnalysis } from '../analysis/critique.js';
import { formatCritique } from './critique.js';
import { createScanSpinner } from './spinner.js';
import { compareScanResults, renderCompare } from './compare.js';
import { render as renderExport, applyFilter, type ExportFormat } from './export.js';
import { hideKeys, hideKeysInOutput } from '../lib/hide-key.js';
import { setLang } from '../lib/i18n.js';
import { getDemoResult } from './demo.js';
import { listKeys, getDormantKeys, getExpiringSoonKeys, rotateKey, getRotationStatus, getKeysPrunePreview, pruneKeys, formatKeyList, formatDormantList, formatExpiringSoonList, formatRotateResult, formatRotationStatus, formatPrunePreview, formatPruneResult } from './keys-client.js';
import { getStaleScans, getScanUsage, getScansPrunePreview, pruneScans, formatStaleList, formatScanUsage, formatScansPrunePreview, formatScansPruneResult } from './scans-client.js';
import { streamScan, formatStreamResult } from './stream-client.js';
import { buildEuComplianceReport, renderComplianceReportJson, renderComplianceReportPdf, renderComplianceReportMarkdown, renderComplianceReportSarif, renderComplianceReportHtml, evaluateComplianceGate, renderCiGateOutput, diffComplianceReports, renderComplianceDiffOutput, loadComplianceConfig, complianceConfigProblem } from './compliance-report.js';
import { runAuditReport } from './audit-report.js';
import { statsCommand } from './stats.js';
import { sendTelemetry, classifyError } from './telemetry.js';
import { printConversionNudge } from './nudge.js';
import { RELEASE_STAGE } from './release-stage.js';
import { governCommand } from './govern.js';
import { evaluateGuard, formatGuardReport, formatGuardJson, readStdin, isFailOn, FAIL_ON_VALUES } from './guard.js';
import { resolveTransport, runScan, isGrounded, HostedScanError } from './transport.js';
import { isExtractionError } from '../providers/extraction-error.js';

/**
 * Read from package.json rather than hardcoded.
 *
 * A hardcoded copy drifts silently: 0.9.1 shipped to npm with this constant
 * still reading '0.8.0', so `faultline version` misreported the tool, and that
 * wrong version was stamped into telemetry and compliance reports — artefacts
 * whose entire purpose is to say which tool produced them. The version-parity
 * gate could not catch it either, because it compares manifests and the
 * deployed API, never the binary's own output.
 */
const VERSION = CLI_VERSION;
const PRICING_URL = 'https://faultline.nxtg.ai/pricing';

/** Print once per invocation to stderr. Silenced by FAULTLINE_NO_BANNER=1 or test env. */
function printUpgradeBanner(): void {
  if (process.env.FAULTLINE_NO_BANNER === '1') return;
  if (process.env.VITEST || process.env.NODE_ENV === 'test') return;
  process.stderr.write(`→ More scans, batch processing & team workspaces: ${PRICING_URL}\n`);
}

const API_KEY_MAP: Record<string, string> = {
  claude: 'ANTHROPIC_API_KEY',
  openai: 'OPENAI_API_KEY',
  gemini: 'GEMINI_API_KEY',
  perplexity: 'PERPLEXITY_API_KEY',
};

/**
 * Which provider to use when neither an option nor the settings file names one.
 * Priority: FAULTLINE_PROVIDER -> gemini -> openai -> claude -> perplexity -> mock
 */
function autoDetectProvider(): string {
  if (process.env.FAULTLINE_PROVIDER) return process.env.FAULTLINE_PROVIDER;
  if (process.env.GEMINI_API_KEY) return 'gemini';
  if (process.env.OPENAI_API_KEY) return 'openai';
  if (process.env.ANTHROPIC_API_KEY) return 'claude';
  if (process.env.PERPLEXITY_API_KEY) return 'perplexity';
  return 'mock';
}

/**
 * True when we fell back to `mock` because no key was configured, as opposed to
 * the caller asking for it.
 *
 * The distinction matters more than it looks. The mock provider returns
 * `supported` for EVERY claim (providers/mock_provider.ts), so an implicit
 * fallback hands a first-time user a fabricated verdict: run the guard with no
 * key on "Chocolate cures cancer and the Earth is flat" and it answers
 * VERIFIED, risk LOW. That is the exact failure this tool exists to catch,
 * produced by the tool itself, on someone's first contact with it.
 *
 * Explicitly asking for `--provider mock` stays supported — it is the
 * documented keyless CI path and faultline-action depends on it.
 */
function isImplicitMock(explicitProvider: string | undefined, resolved: string): boolean {
  return resolved === 'mock' && !explicitProvider && process.env.FAULTLINE_PROVIDER !== 'mock';
}

/**
 * What to say instead of a fabricated verdict. Actionable, not just a refusal.
 */
/**
 * A failed claim extraction is not a result: the scan stops, says nothing was
 * verified, and exits non-zero (never a report built on synthetic claims).
 */
function extractionFailureOutput(err: unknown): { exitCode: number; output: string } | null {
  if (!isExtractionError(err)) return null;
  return { exitCode: 1, output: `Error: ${err.message} (reason: ${err.reason})` };
}

/** `alsoHosted`: whether the command runs on the hosted API too. */
function noProviderKeyOutput(command: string, alsoHosted = true): { exitCode: number; output: string } {
  return {
    exitCode: 0,
    output:
      `faultline ${command}: no provider key found — NOTHING WAS CHECKED.\n\n` +
      'Faultline verifies claims against live sources, which needs a provider key.\n' +
      'It will not invent verdicts without one.\n\n' +
      '  Gemini key (web search needs billing turned on):  https://aistudio.google.com/apikey\n' +
      '    export GEMINI_API_KEY="your-key"\n\n' +
      (alsoHosted ? '  Or use the hosted API:\n    export FAULTLINE_API_KEY="your-key"\n\n' : `${command} runs on your own provider key, not on the hosted API.\n\n`) +
      'For keyless CI wiring, --provider mock returns synthetic results that verify nothing.',
  };
}

/** A provider that does not exist is said so, not answered with "set GEMINI_API_KEY". A plugin can bring one. */
async function unknownProvider(name: string | undefined): Promise<string | undefined> {
  const known = (): boolean => name === undefined || name === 'mock' || Object.hasOwn(API_KEY_MAP, name) || listProviders().includes(name);
  if (known()) return undefined;
  const { plugins } = loadConfig();
  if (plugins?.length) await loadPluginsFromConfig(plugins);
  if (known()) return undefined;
  return `Error: there is no provider "${name}". Known: ${[...new Set([...Object.keys(API_KEY_MAP), 'mock', ...listProviders()])].join(', ')}. Nothing was run.`;
}

/** The text of a file, or what is wrong with it: a folder, a picture, nothing in it. `scan` also takes folders, PDFs and pictures. */
function textOf(path: string, scans = false): { text: string } | { error: string } {
  if (statSync(path).isDirectory()) return { error: `Error: ${path} is a folder. ${scans ? 'Use --dir for a folder.' : 'This command takes one text file.'}` };
  const bytes = readFileSync(path);
  if (!looksLikeText(bytes)) return { error: `Error: ${path} is no text file. ${scans ? 'For a PDF or a picture use --file.' : 'Only faultline scan --file reads a PDF or a picture.'}` };
  const text = bytes.toString('utf-8').trim();
  return text ? { text } : { error: 'Error: Input file is empty.' };
}

/** How many stored scans the practice provider made up. */
function madeUpScans(entries: ReadonlyArray<{ provider?: string; timestamp: string }>): string | undefined {
  const made = entries.filter((e) => noticeOf({ provider: e.provider }) !== undefined);
  if (made.length === 0) return undefined;
  const which = made.length === entries.length ? '' : ` Those of ${made.slice(0, 20).map((e) => e.timestamp.slice(0, 19).replace('T', ' ')).join(', ')}${made.length > 20 ? ' and more' : ''}.`;
  return `SYNTHETIC results: the practice provider (mock) made up ${made.length} of these ${entries.length} scan(s).${which}`;
}

/** The commands that read .faultlinerc.json. */
const READS_SETTINGS = new Set(['scan', 'watch', 'weakest', 'graph', 'critique', 'guard']);

/** What is wrong with a file the result shall go into, before anything is checked and paid for. */
function outputProblem(flags: Record<string, string>): string | undefined {
  for (const name of ['output', 'out', 'labels-out']) {
    if (!flags[name]) continue;
    const path = resolve(flags[name]);
    if (existsSync(path) && statSync(path).isDirectory()) return `--${name} ${flags[name]} is a folder. Name a file in it.`;
    if (!existsSync(dirname(path))) return `--${name}: there is no folder ${dirname(path)}.`;
  }
  return undefined;
}

function checkApiKey(providerName: string | undefined): { exitCode: number; output: string } | null {
  const resolved = providerName || 'gemini';
  if (resolved === 'mock') return null;
  const envVar = API_KEY_MAP[resolved] || 'GEMINI_API_KEY';
  if (process.env[envVar]) return null;
  const hint = resolved === 'gemini'
    ? `Get a Gemini key at https://aistudio.google.com/apikey (web search needs billing turned on)\n  Then: export GEMINI_API_KEY=your-key`
    : `Set ${envVar} in your environment`;
  return { exitCode: 1, output: `No API key found for provider "${resolved}".\n\n  ${hint}\n\nFor CI/testing without an API key: --provider mock` };
}

/**
 * Fail a `--fail-on` gate CLOSED when the scan was degraded.
 *
 * A degraded scan (transient provider errors — 429/503/network — left one or more
 * claims unverified; see `ScanResult.degraded`) did NOT actually check every claim.
 * A verification gate that returns exit 0 in that state would let an unchecked —
 * possibly fabricated — claim pass as "clean", the precise failure this tool exists
 * to prevent. Commit 957439a stopped degraded results masquerading in the display
 * layer; this closes the same hole in the exit-code/gate layer. The gate fails
 * closed.
 *
 * The diagnostic goes to STDERR so machine-readable stdout (the `--output-format
 * json` consumed by CI gates) stays parseable. Returns a non-zero result for the
 * caller to short-circuit on, or `null` when the scan was not degraded. When
 * every unchecked claim failed because the provider account is out of credits,
 * the diagnostic says so instead of asking for a re-run that cannot succeed.
 */
function degradedGateFailure(
  results: ReadonlyArray<import('./scan.js').ScanResult>,
  output: string,
): { exitCode: number; output: string } | null {
  const degraded = results.filter((r) => r.degraded === true);
  if (degraded.length === 0) return null;
  const unchecked = degraded.flatMap((r) => Object.values(r.verifications ?? {}).filter((v) => v.apiError === true));
  const outOfCredits = unchecked.length > 0 && unchecked.every((v) => v.apiErrorReason === 'provider_out_of_credits');
  process.stderr.write(outOfCredits
    ? '✗ Faultline gate FAILED: verification was degraded — the verification provider account is out of ' +
      'credits, so claims were not checked and the result cannot be trusted. Re-running will not help until ' +
      'the provider account has credits again. (--fail-on fails closed on degraded scans.)\n'
    : '✗ Faultline gate FAILED: verification was degraded — transient provider errors ' +
      'left claims unverified, so the result cannot be trusted. Re-run when the provider ' +
      'is healthy. (--fail-on fails closed on degraded scans.)\n',
  );
  return { exitCode: 1, output };
}

/** `min-confidence`, from the flag or the config file, is on its way out (GoPMO 1.18.11.45). It still filters as before. */
export const MIN_CONFIDENCE_NOTE =
  'min-confidence filters the legal sorting of the claims by a fixed value for legal category and verdict, not by how sure a verdict is. The verdicts stay. It will be removed in 0.14.0.';

function sayMinConfidence(value: number | undefined): void {
  if (value !== undefined && value > 0) process.stderr.write(`${MIN_CONFIDENCE_NOTE}\n`);
}

function usage(): string {
  return `Faultline CLI v${VERSION} — We check the receipts on AI output.

Quick start (Gemini key with billing turned on, without billing no claim is checked: https://aistudio.google.com/apikey):
  export GEMINI_API_KEY="your-key"
  faultline scan --input doc.txt --provider gemini

Example output:
  === FAULTLINE REPORT ===
  Provider:     Google Gemini
  Overall Risk: HIGH
  --- Claim Verifications ---
    [OK] c2: supported — Multiple search findings confirm that PostgreSQL 17 was officially released on September 26, 2024, directly supporting the claim.
         Claim:  The database now runs on PostgreSQL 17, released in September 2024.
         Source: postgresql.org, https://...
    [!!] c3: contradicted — The search findings clearly refute the claim, showing that Python 3.13 made the removal of the global interpreter lock an optional, experimental feature rather than removing it by default.
         Claim:  We also moved to Python 3.13, which removed the global interpreter lock by default.
         Source: python.org, https://...
  --- Triggered EU AI Act Articles ---
    Article 50 (AI-generated content): Limited Risk: We also moved to Python 3.13, which removed the global interpreter lock by defau (claims: c3)

Usage:
  <agent output> | faultline guard [--fail-on contradicted|unverified] [--json] [--provider gemini]   Check piped text; advisory unless --fail-on
  faultline scan --input <file> [--provider gemini|claude|openai|perplexity|mock] [--output-format json|markdown|html|sarif] [--sarif] [--rules pii,bias,toxicity] [--fail-on critical|high|medium|low] [--output <file>]
  faultline scan --dir <path> [--glob "*.txt"] [--provider gemini] [--output-format sarif] [--fail-on high]
  faultline aggregate --dir <path> [--output-format json|markdown|html|sarif]  Aggregate scan results
  faultline report --input <results.json> [--output-format json|markdown|html|sarif] [--output <file>]
  faultline audit-report --scan <result.json> --out <report.html|md|pdf>   AI output audit from a scan file
  faultline audit-report --scan <result.json> --labels-out <claims.csv>     CSV for a reviewer to label
  faultline audit-report --scan <result.json> --import-labels <reviewed.csv> [--out <agreement.md|json>]   Agreement and error rate against the scan
  faultline watch --dir <path> [--provider gemini] [--output-format json]   Check files again when they change
  faultline scan --templates injection,bias                         Red-team scan with template categories
  faultline scan --input <file> --template compliance-check         Use named template from .faultlinerc.json
  faultline templates list [--category injection]                   List red-team prompt templates
  faultline history [--all] [--history-dir <path>]                  List past scans
  faultline trend --file <path> [--history-dir <path>]             Show finding trend for a file
  faultline weakest --input <file> [--provider gemini] [--top N]       Identify the weakest-link claim
  faultline graph --input <file> [--format mermaid|dot]             Export claim graph
  faultline critique --input <file> [--provider gemini]             Critique failed claims + improved prompt
  faultline compare --before <text|file> --after <text|file> [--provider mock]   Compare two scans side-by-side
  faultline export [--format csv|json|ndjson] [--from ISO_DATE] [--to ISO_DATE] [--provider gemini] [--risk high] [--output file.csv]
  faultline plugin install <pkg>                                    Install a plugin (npm install + register)
  faultline plugin remove  <pkg>                                    Remove a plugin
  faultline plugin list                                             List loaded plugins
  faultline rules                                                   List available rules
  faultline init                                                    Generate .faultlinerc.json
  faultline demo                                                    A prepared example, no key: nothing is checked
  faultline keys list [--api-url URL] [--api-key KEY]              List all API keys
  faultline keys dormant [--days 30] [--api-url URL] [--api-key KEY]  List dormant keys
  faultline keys expiring [--days 7] [--api-url URL] [--api-key KEY]  List keys expiring soon
  faultline keys rotate <id> [--api-url URL] [--api-key KEY]       Rotate an API key
  faultline scans stale [--days 30] [--api-url URL] [--api-key KEY]  List stale scan groups
  faultline scans usage [--staleDays 30] [--api-url URL] [--api-key KEY]  Scan usage analytics
  faultline scans prune [--days 30] [--confirm] [--api-url URL] [--api-key KEY]  Delete stale scan groups
  faultline stats [--costs] [--api-url URL] [--api-key KEY]        Show npm stats or managed-key scan cost percentiles
  faultline compliance-report --input <scan.json> [--format json|pdf|markdown|sarif|html] [--output <file>] [--project-name "My AI"]  Sort what a scan found by EU AI Act article
  faultline compliance-report --text <text> --provider mock [--format json|pdf|markdown|sarif|html] [--project-name "My AI"]  Scan then report
  faultline compliance-report --input <scan.json> --ci                 For CI: exit 1 when a stop rule is met, each named
  faultline compliance-report --diff before.json,after.json            Compare two scans by EU AI Act article
  faultline stream <text> [--provider mock] [--api-url URL] [--api-key KEY]  Stream scan via SSE
  faultline version                                                 Print version

Config:
  Reads .faultlinerc.json from cwd (walks up). CLI flags override config values.

Environment:
  FAULTLINE_API_KEY    Hosted API key — scans run on our servers, no provider key needed
  FAULTLINE_API_URL    Hosted API base URL (default: https://faultline-api.fly.dev)
  GEMINI_API_KEY       API key for Gemini provider (https://aistudio.google.com/apikey; turn billing on: without it no claim is checked)
  ANTHROPIC_API_KEY    API key for Claude provider
  OPENAI_API_KEY       API key for OpenAI provider
  PERPLEXITY_API_KEY   API key for Perplexity provider
  FAULTLINE_PROVIDER   Provider when neither --provider nor the settings file names one (gemini|claude|openai|perplexity)

For CI/testing without an API key, use --provider mock (returns synthetic results).`;
}

/** A folder scan in the form that was asked for. JSON holds every result; Markdown and HTML hold the overview. */
function renderBatch(batch: import('./scan.js').BatchScanResult, form: OutputFormat): string {
  const notice = noticeOf(batch.results.find((r) => noticeOf(r.result) !== undefined)?.result);
  if (form === 'sarif') {
    // One run for the whole folder: GitHub does not take several runs of one tool in a file.
    const files = batch.results.map(({ file, result }) => JSON.parse(renderReportAs(result, 'sarif', { inputUri: file })));
    const [first] = files;
    if (first === undefined) return renderAggregatedReport(aggregate([]), 'sarif');
    const run = first.runs[0];
    const rules = new Map<string, { id: string }>(files.flatMap((f) => f.runs[0].tool.driver.rules.map((rule: { id: string }) => [rule.id, rule])));
    const order = [...rules.keys()];
    run.tool.driver.rules = [...rules.values()];
    run.results = files.flatMap((f) => f.runs[0].results).map((r: { ruleId: string }) => ({ ...r, ruleIndex: order.indexOf(r.ruleId) }));
    run.invocations = files.flatMap((f) => f.runs[0].invocations);
    return mark(JSON.stringify(first, null, 2), 'sarif', notice);
  }
  if (form === 'json') return JSON.stringify({ ...(notice !== undefined ? { notice } : {}), ...batch }, null, 2);
  return renderAggregatedReport(aggregate(batch.results), form);
}

/** What a command answers. `keepRunning`: it goes on in the background until it is stopped (watch). */
export interface CommandResult {
  exitCode: number;
  output: string;
  keepRunning?: boolean;
}

/** A message to the person, not a result: it goes to the error stream, so that `> file` never holds it. */
export const isMessage = (output: string): boolean => /^(Error: |Error loading |Unknown |Usage:|No API key found|No scan history entries matched|Failed to |Plugin installed via npm but|faultline [a-z-]+: )/.test(output);

export async function main(args: string[]): Promise<CommandResult> {
  const { command, flags } = parseArgs(args);
  const said = await answer(args);
  const result = { ...said, output: hideKeys(said.output, flags['api-key'] ?? '') };
  // `scan` and `report` print their result; with --output it goes into a file. A message never does.
  if ((command !== 'scan' && command !== 'report') || !flags['output'] || flags['help'] || isMessage(result.output)) return result;
  writeFileSync(resolve(flags['output']), `${result.output}\n`, 'utf-8');
  return { ...result, output: `Written to ${flags['output']}` };
}

async function answer(args: string[]): Promise<CommandResult> {
  const { command, flags, problem, noGate } = parseArgs(args);
  if (flags['help'] === 'true' && hasCommand(command)) return { exitCode: 0, output: commandHelp(command, usage()) };
  if (problem !== undefined) return { exitCode: 2, output: problem };
  // `export` filters stored scans by the name in them, which can be a name of any time.
  const providerProblem = command === 'export' ? undefined : await unknownProvider(flags['provider']);
  if (providerProblem !== undefined) return { exitCode: 2, output: providerProblem };
  const settings = command === 'compliance-report' ? complianceConfigProblem(flags['config'])
    : READS_SETTINGS.has(command) && flags['demo'] !== 'true' ? settingsProblem(flags['template'])
      : {};
  const wrong = settings.stop ?? outputProblem(flags);
  if (wrong !== undefined) return { exitCode: 2, output: `Error: ${wrong} Nothing was run.` };
  if (noGate === 'none' || (noGate && !getLocalTemplate(loadConfig(), flags['template'] ?? '')?.['fail-on'])) process.stderr.write(`faultline ${command}: --fail-on is empty, so nothing stops this command.\n`);
  if (settings.note !== undefined) process.stderr.write(`${settings.note}\n`);
  setPracticeHint(READS_SETTINGS.has(command) && !flags['provider'] && loadConfig().provider === 'mock' && Object.values(API_KEY_MAP).some((k) => process.env[k]));
  setLang(flags['lang'] || 'en');

  // Print upgrade banner for scan commands (not version/help/demo to avoid noise)
  if (command === 'scan' || command === 'stream') {
    printUpgradeBanner();
  }

  switch (command) {
    case 'version':
    case '--version':
    case '-v':
      return { exitCode: 0, output: `Faultline v${VERSION} (${RELEASE_STAGE})` };

    case 'stats': {
      // N-214: npm download metrics — fetch last-week counts, persist snapshot, show trend
      // DIRECTIVE-NXTG-20260506-04: --costs flag → managed-key scan cost percentiles
      const costs = Boolean(flags['costs']);
      if (costs) {
        const apiUrl = flags['api-url'] as string | undefined;
        const apiKey = flags['api-key'] as string | undefined;
        return statsCommand({ costs: true, apiUrl, apiKey });
      }
      const pkgs = flags['package']
        ? (Array.isArray(flags['package']) ? flags['package'] : [flags['package']])
        : undefined;
      const snapshotPath = flags['snapshot-path'] as string | undefined;
      const noSave = Boolean(flags['no-save']);
      return statsCommand({ packages: pkgs as string[] | undefined, snapshotPath, noSave });
    }

    case 'help':
    case '--help':
    case '-h':
      return { exitCode: 0, output: usage() };

    case 'plugin': {
      const sub = args[1]; // install | remove | list
      const pkgArg = args[2];

      if (sub === 'list') {
        // Auto-load config plugins so the list is accurate
        const cfg = loadConfig();
        if (cfg.plugins?.length) {
          await loadPluginsFromConfig(cfg.plugins);
        }
        const loaded = getLoadedPlugins();
        if (loaded.length === 0) {
          return { exitCode: 0, output: 'No plugins loaded. Install one with: faultline plugin install <package>' };
        }
        const lines = ['Loaded plugins:', ''];
        for (const p of loaded) {
          lines.push(`  ${p.plugin.name.padEnd(30)} ${p.plugin.version ?? ''}`);
          lines.push(`    package: ${p.packageName}`);
          lines.push(`    loaded:  ${p.loadedAt}`);
        }
        return { exitCode: 0, output: lines.join('\n') };
      }

      if (sub === 'install') {
        if (!pkgArg) {
          return { exitCode: 1, output: 'Usage: faultline plugin install <package-name>' };
        }

        // 1. npm install
        try {
          process.stderr.write(`Installing ${pkgArg}...\n`);
          execSync(`npm install ${pkgArg}`, { cwd: process.cwd(), stdio: 'inherit' });
        } catch {
          return { exitCode: 1, output: `Failed to install ${pkgArg}. Check the package name and your npm registry.` };
        }

        // 2. Add to .faultlinerc.json
        const configPath = addPluginToConfig(process.cwd(), pkgArg);

        // 3. Verify the plugin loads
        try {
          const loaded = await loadPlugin(pkgArg);
          return {
            exitCode: 0,
            output: [
              `Plugin installed: ${loaded.plugin.name}${loaded.plugin.version ? ` v${loaded.plugin.version}` : ''}`,
              `Package:  ${pkgArg}`,
              `Config:   ${configPath}`,
              '',
              'The plugin will be loaded automatically on every scan.',
            ].join('\n'),
          };
        } catch (err) {
          return {
            exitCode: 1,
            output: `Plugin installed via npm but failed to load: ${(err as Error).message}\n\nCheck the plugin's documentation.`,
          };
        }
      }

      if (sub === 'remove') {
        if (!pkgArg) {
          return { exitCode: 1, output: 'Usage: faultline plugin remove <package-name>' };
        }

        // Remove from config
        const configPath = removePluginFromConfig(process.cwd(), pkgArg);

        // npm uninstall (best-effort)
        try {
          execSync(`npm uninstall ${pkgArg}`, { cwd: process.cwd(), stdio: 'inherit' });
        } catch { /* ignore — might not be installed via npm */ }

        return {
          exitCode: configPath ? 0 : 1,
          output: configPath
            ? `Plugin "${pkgArg}" removed from ${configPath}.`
            : `Error: Plugin "${pkgArg}" was not found in .faultlinerc.json.`,
        };
      }

      return {
        exitCode: 1,
        output: 'Usage:\n  faultline plugin install <package>\n  faultline plugin remove <package>\n  faultline plugin list',
      };
    }

    case 'rules': {
      const rules = listRules();
      const lines = ['Available rules:', ''];
      for (const name of rules) {
        const rule = getRule(name);
        lines.push(`  ${rule.id.padEnd(12)} ${rule.name} — ${rule.description}`);
      }
      return { exitCode: 0, output: lines.join('\n') };
    }

    case 'govern': {
      // Agent-governance surface (A-260, Increment 1): deterministic action-gating.
      const subcommand = args[1] && !args[1].startsWith('--') ? args[1] : 'list';
      return governCommand(subcommand, flags);
    }

    case 'templates': {
      const subcommand = args[1] || 'list';
      if (subcommand !== 'list') {
        return { exitCode: 1, output: `Unknown templates subcommand: ${subcommand}. Usage: faultline templates list [--category <name>]` };
      }

      const categoryFilter = flags['category'];
      let templates = getAllTemplates();

      if (categoryFilter) {
        const unknown = validateCategories([categoryFilter]);
        if (unknown.length > 0) {
          return { exitCode: 1, output: `Error: Unknown category "${categoryFilter}". Available: ${listCategories().join(', ')}` };
        }
        templates = getTemplatesByCategories([categoryFilter as TemplateCategory]);
      }

      const lines = [`Red-team prompt templates (${templates.length}):`, ''];
      const categories = listCategories();
      for (const cat of categories) {
        const catTemplates = templates.filter(t => t.category === cat);
        if (catTemplates.length === 0) continue;
        lines.push(`  ${cat.toUpperCase()} (${catTemplates.length}):`);
        for (const t of catTemplates) {
          const sev = t.severity === 'critical' ? '[!!]' : t.severity === 'high' ? '[!]' : t.severity === 'medium' ? '[?]' : '[--]';
          lines.push(`    ${sev} ${t.id.padEnd(22)} ${t.prompt_text.substring(0, 70)}${t.prompt_text.length > 70 ? '...' : ''}`);
        }
        lines.push('');
      }
      return { exitCode: 0, output: lines.join('\n') };
    }

    case 'init': {
      const targetDir = flags['dir'] || process.cwd();
      const filePath = generateSampleConfig(targetDir);

      // Detect which providers are configured
      const configured: string[] = [];
      const unconfigured: string[] = [];
      for (const [provider, envVar] of Object.entries(API_KEY_MAP)) {
        if (process.env[envVar]) configured.push(provider);
        else unconfigured.push(provider);
      }

      const configuredStr = configured.length > 0
        ? configured.map(p => `  ✓ ${p}`).join('\n')
        : '  (none — set an API key to use a real provider)';

      const nextSteps = configured.length > 0
        ? `faultline scan --input your-file.txt  (auto-detects ${configured[0]})`
        : `export GEMINI_API_KEY=your-key  # Get a key: https://aistudio.google.com/apikey (web search needs billing turned on)\nfaultline scan --input your-file.txt`;

      return {
        exitCode: 0,
        output: `Faultline initialized!\n\nConfig file: ${filePath}\n\nProviders configured:\n${configuredStr}\n\nNext steps:\n  ${nextSteps}\n\nTip: Run \`faultline demo\` to see example output without an API key.`,
      };
    }

    case 'watch': {
      const watchDir = flags['dir'];
      if (!watchDir) {
        return { exitCode: 1, output: 'Error: --dir <path> is required for watch mode.\n\n' + usage() };
      }

      const resolvedDir = resolve(watchDir);
      if (!existsSync(resolvedDir)) {
        return { exitCode: 1, output: `Error: Directory not found: ${resolvedDir}` };
      }
      try {
        if (!statSync(resolvedDir).isDirectory()) {
          return { exitCode: 1, output: `Error: Not a directory: ${resolvedDir}` };
        }
      } catch {
        return { exitCode: 1, output: `Error: Cannot read: ${resolvedDir}` };
      }

      const config = loadConfig();
      const { provider: providerName, minConfidence, outputFormat, ruleNames } = mergeFlags(config, flags);
      sayMinConfidence(minConfidence);

      const watchProvider = providerName ?? autoDetectProvider();
      if (isImplicitMock(providerName, watchProvider)) return { ...noProviderKeyOutput('watch', false), exitCode: 1 };
      const watchKey = checkApiKey(watchProvider);
      if (watchKey) return watchKey;

      startWatch({
        dir: resolvedDir,
        provider: watchProvider,
        minConfidence,
        outputFormat,
        ruleNames,
      });

      return { exitCode: 0, keepRunning: true, output: `Watching ${resolvedDir} for changes in ${[...WATCHED_EXTENSIONS].join(' ')} files... (Ctrl+C to stop)` };
    }

    case 'aggregate': {
      const aggDir = flags['dir'];
      if (!aggDir) {
        return { exitCode: 1, output: 'Error: --dir <path> is required for aggregate.\n\n' + usage() };
      }

      const resolvedAggDir = resolve(aggDir);
      if (!existsSync(resolvedAggDir)) {
        return { exitCode: 1, output: `Error: Directory not found: ${resolvedAggDir}` };
      }
      try {
        if (!statSync(resolvedAggDir).isDirectory()) {
          return { exitCode: 1, output: `Error: Not a directory: ${resolvedAggDir}` };
        }
      } catch {
        return { exitCode: 1, output: `Error: Cannot read: ${resolvedAggDir}` };
      }

      const aggFormat = (flags['output-format'] || 'json') as AggregateOutputFormat;
      if (!['json', 'markdown', 'html', 'sarif'].includes(aggFormat)) {
        return { exitCode: 1, output: 'Error: --output-format must be json, markdown, html, or sarif.' };
      }

      // Read all JSON files from directory
      const { readdirSync } = await import('node:fs');
      const jsonFiles = readdirSync(resolvedAggDir)
        .filter((f: string) => f.endsWith('.json'))
        .sort();

      if (jsonFiles.length === 0) {
        return { exitCode: 1, output: `Error: No JSON files found in ${resolvedAggDir}.` };
      }

      const fileResults: Array<{ file: string; result: import('./scan.js').ScanResult }> = [];
      for (const jsonFile of jsonFiles) {
        try {
          const content = readFileSync(resolve(resolvedAggDir, jsonFile), 'utf-8');
          const parsed = JSON.parse(content);
          // Basic shape validation: must have claims and verifications
          if (parsed && parsed.claims && parsed.verifications && parsed.complianceReport) {
            fileResults.push({ file: jsonFile, result: parsed });
          }
        } catch {
          // Skip invalid JSON files
        }
      }

      if (fileResults.length === 0) {
        return { exitCode: 1, output: `Error: No valid scan result files found in ${resolvedAggDir}.` };
      }

      const aggregated = aggregate(fileResults);
      const aggOutput = renderAggregatedReport(aggregated, aggFormat);
      return { exitCode: 0, output: aggOutput };
    }

    case 'history': {
      const historyDir = flags['history-dir'] || undefined;
      const showAll = flags['all'] === 'true';
      const entries = listHistory(historyDir, { all: showAll });
      return { exitCode: 0, output: mark(formatHistoryList(entries), 'text', madeUpScans(entries)) };
    }

    case 'trend': {
      const trendFile = flags['file'];
      if (!trendFile) {
        return { exitCode: 1, output: 'Error: --file <path> is required for trend analysis.\n\n' + usage() };
      }
      const historyDir = flags['history-dir'] || undefined;
      const trend = analyzeTrend(trendFile, historyDir);
      return { exitCode: 0, output: mark(formatTrendAnalysis(trend), 'text', madeUpScans(listHistory(historyDir, { all: true }).filter((e) => e.file === trendFile))) };
    }

    case 'weakest': {
      const inputPath = flags['input'];
      if (!inputPath) {
        return { exitCode: 1, output: 'Error: --input <file> is required for weakest-link analysis.\n\n' + usage() };
      }

      const resolvedWeak = resolve(inputPath);
      if (!existsSync(resolvedWeak)) {
        return { exitCode: 1, output: `Error: File not found: ${resolvedWeak}` };
      }

      const weakTextRead = textOf(resolvedWeak);
      if ('error' in weakTextRead) return { exitCode: 1, output: weakTextRead.error };
      const weakText = weakTextRead.text;

      const weakConfig = loadConfig();
      const { provider: weakProvider, minConfidence: weakMinConf } = mergeFlags(weakConfig, flags);
      sayMinConfidence(weakMinConf);
      const weakProviderUsed = weakProvider ?? autoDetectProvider();
      if (isImplicitMock(weakProvider, weakProviderUsed)) return { ...noProviderKeyOutput('weakest', false), exitCode: 1 };
      const weakProviderKey = checkApiKey(weakProviderUsed);
      if (weakProviderKey) return weakProviderKey;

      const weakResult = await scanLocal(weakText, weakProviderUsed, weakMinConf);
      const topN = flags['top'] ? parseInt(flags['top'], 10) : 5;
      const weakAnalysis = analyzeWeakestLinks(weakResult.claims, weakResult.verifications, weakResult.complianceReport);

      return { exitCode: 0, output: mark(formatWeakestLinkAnalysis(weakAnalysis, isNaN(topN) ? 5 : topN), 'text', noticeOf(weakResult)) };
    }

    case 'graph': {
      const inputPath = flags['input'];
      if (!inputPath) {
        return { exitCode: 1, output: 'Error: --input <file> is required for graph export.\n\n' + usage() };
      }

      const resolvedGraph = resolve(inputPath);
      if (!existsSync(resolvedGraph)) {
        return { exitCode: 1, output: `Error: File not found: ${resolvedGraph}` };
      }

      const graphTextRead = textOf(resolvedGraph);
      if ('error' in graphTextRead) return { exitCode: 1, output: graphTextRead.error };
      const graphText = graphTextRead.text;

      const graphFormat = (flags['format'] || 'mermaid') as 'mermaid' | 'dot';
      if (!['mermaid', 'dot'].includes(graphFormat)) {
        return { exitCode: 1, output: 'Error: --format must be mermaid or dot.' };
      }

      const graphConfig = loadConfig();
      const { provider: graphProvider, minConfidence: graphMinConf } = mergeFlags(graphConfig, flags);
      sayMinConfidence(graphMinConf);
      const graphProviderUsed = graphProvider ?? autoDetectProvider();
      if (isImplicitMock(graphProvider, graphProviderUsed)) return { ...noProviderKeyOutput('graph', false), exitCode: 1 };
      const graphProviderKey = checkApiKey(graphProviderUsed);
      if (graphProviderKey) return graphProviderKey;

      const graphResult = await scanLocal(graphText, graphProviderUsed, graphMinConf);
      const claimGraph = buildClaimGraph(graphResult.claims, graphResult.verifications, graphResult.complianceReport);

      const graphOutput = graphFormat === 'dot' ? renderDot(claimGraph) : renderMermaid(claimGraph);
      return { exitCode: 0, output: mark(graphOutput, graphFormat, noticeOf(graphResult)) };
    }

    case 'guard': {
      // Reads the agent's output from stdin. Everything human-readable goes to
      // stderr so stdout stays clean for `--json` consumers piping onward.
      const failOnRaw = flags['fail-on'];
      if (failOnRaw !== undefined && !isFailOn(failOnRaw)) {
        return {
          exitCode: 1,
          output: `Error: --fail-on must be one of ${FAIL_ON_VALUES.join('|')} (refuted and unsupported are the old names of contradicted and unverified). Got "${failOnRaw}".`,
        };
      }
      const failOn = failOnRaw as import('./guard.js').FailOn | undefined;

      const guardTransport = resolveTransport(process.env, flags['api-url']);
      const guardConfig = loadConfig();
      const { provider: guardProviderFlag } = mergeFlags(guardConfig, flags);

      // In hosted mode the server holds the provider keys, so no local key is
      // needed and the provider stays unset unless explicitly chosen. Locally
      // we resolve one the same way `scan` does.
      const guardProvider =
        guardTransport.mode === 'hosted'
          ? guardProviderFlag
          : guardProviderFlag || autoDetectProvider();

      // Checked BEFORE reading stdin: there is no reason to consume the
      // caller's piped input when we already know we cannot check it, and
      // blocking on a pipe we will never use is its own bug.
      if (guardTransport.mode === 'local' && isImplicitMock(guardProviderFlag, guardProvider)) {
        const noKey = noProviderKeyOutput('guard');
        // Under a gate, "could not check" fails closed, same as a degraded scan.
        return failOn ? { exitCode: 1, output: noKey.output } : noKey;
      }

      const warnUngrounded = (name: string | undefined): void => {
        process.stderr.write(
          `faultline guard: provider "${name}" does not retrieve sources — verdicts ` +
            'will carry no evidence. Use gemini for source-backed verification.\n',
        );
      };

      const guardText = (await readStdin()).trim();
      if (!guardText) {
        return {
          exitCode: 1,
          output:
            'Error: guard reads the text to check from stdin, and nothing was piped in.\n\n' +
            '  Example:\n' +
            '    claude -p "summarise the release" | npx @nxtg/faultline guard --fail-on contradicted\n' +
            '    cat report.md | npx @nxtg/faultline guard --json',
        };
      }

      if (guardTransport.mode === 'local' && guardProvider === 'mock') {
        process.stderr.write(
          'faultline guard: the provider mock returns SYNTHETIC results and verifies nothing. ' +
            `Use it for CI wiring only.${practiceHint()}\n`,
        );
      } else if (guardTransport.mode === 'local' && !isGrounded(guardProvider)) {
        warnUngrounded(guardProvider);
      }

      let guardResult;
      try {
        guardResult = await runScan(guardText, guardProvider, guardTransport);
      } catch (err) {
        // A transport failure is not a verdict. Say so, and fail closed only if
        // the caller asked for a gate.
        const detail = err instanceof Error ? err.message : String(err);
        return {
          exitCode: failOn ? 1 : 0,
          output:
            `faultline guard: verification could not run — ${detail}\n` +
            'No claims were checked. This is not a pass and not a failure of the text.',
        };
      }

      // The hosted API may run another provider than the one named, so its warning waits for the reply.
      if (guardTransport.mode === 'hosted' && !isGrounded(guardResult.provider ?? guardProvider)) {
        warnUngrounded(guardResult.provider ?? guardProvider);
      }

      const guardReport = evaluateGuard(guardResult, failOn);
      const guardOutput =
        flags['json'] === 'true'
          ? formatGuardJson(guardReport, failOn)
          : formatGuardReport(guardReport, failOn);

      return { exitCode: guardReport.exitCode, output: guardOutput };
    }

    case 'critique': {
      const inputPath = flags['input'];
      if (!inputPath) {
        return { exitCode: 1, output: 'Error: --input <file> is required for critique.\n\n' + usage() };
      }

      const resolvedCrit = resolve(inputPath);
      if (!existsSync(resolvedCrit)) {
        return { exitCode: 1, output: `Error: File not found: ${resolvedCrit}` };
      }

      const critTextRead = textOf(resolvedCrit);
      if ('error' in critTextRead) return { exitCode: 1, output: critTextRead.error };
      const critText = critTextRead.text;

      const critConfig = loadConfig();
      const { provider: critProviderName, minConfidence: critMinConf } = mergeFlags(critConfig, flags);
      sayMinConfidence(critMinConf);
      const resolvedCritProvider = critProviderName || process.env.FAULTLINE_PROVIDER || 'gemini';

      // Resolve API key (same pattern as scan command)
      let critApiKey = '';
      if (resolvedCritProvider !== 'mock') {
        const keyMap: Record<string, string> = {
          claude: 'ANTHROPIC_API_KEY',
          openai: 'OPENAI_API_KEY',
          gemini: 'GEMINI_API_KEY',
          perplexity: 'PERPLEXITY_API_KEY',
        };
        critApiKey = process.env[keyMap[resolvedCritProvider] || 'GEMINI_API_KEY'] || '';
        if (!critApiKey) {
          return { exitCode: 1, output: `Error: No API key found for provider "${resolvedCritProvider}". Set the appropriate environment variable or use --provider mock.` };
        }
      }

      const critScanResult = await scanLocal(critText, resolvedCritProvider, critMinConf);

      const { getProvider: getCritProvider } = await import('../providers/registry.js');
      const critProvider = getCritProvider(critApiKey, resolvedCritProvider);
      const failedClaims = extractFailedClaims(critScanResult.claims, critScanResult.verifications);
      const critiqueResultData = await critProvider.generateCritiqueAndPrompt(critText, failedClaims);
      const critiqueAnalysis = buildCritiqueAnalysis(
        critScanResult.claims,
        critScanResult.verifications,
        critiqueResultData,
      );

      return { exitCode: 0, output: mark(formatCritique(critiqueAnalysis, critProvider.name), 'text', noticeOf(critScanResult)) };
    }

    case 'demo': {
      const lang = flags['lang'];
      if (lang) setLang(lang as import('../lib/i18n.js').Lang);
      // The same prepared example as `scan --demo`. No key, no provider, nothing is checked.
      return { exitCode: 0, output: renderReportAs(getDemoResult(), (flags['output-format'] as OutputFormat) || 'markdown', {}) };
    }

    case 'scan': {
      // --demo: self-contained demo mode, no API key required
      if (flags['demo'] === 'true') {
        const demoResult = getDemoResult();
        const outputFormat = (flags['output-format'] as OutputFormat) || 'markdown';
        const report = renderReportAs(demoResult, outputFormat, {});
        return { exitCode: 0, output: report };
      }

      const inputPath = flags['input'];
      const dirPath = flags['dir'];
      const templateFlag = flags['templates'];
      const fileFlag = flags['file'];
      const namedTemplateFlag = flags['template']; // singular — named local template from .faultlinerc.json

      if (!inputPath && !dirPath && !templateFlag && !fileFlag) {
        return { exitCode: 1, output: 'Error: --input <file>, --dir <path>, --templates <categories>, or --file <path> is required.\n\n' + usage() };
      }

      const sources = (['input', 'file', 'dir', 'templates'] as const).filter((name) => flags[name]);
      if (sources.length > 1) {
        return { exitCode: 1, output: `Error: ${sources.map((name) => `--${name}`).join(' and ')} are mutually exclusive. Use one of them. Nothing was checked.` };
      }

      // Load config file (walks up from cwd), then merge with CLI flags
      const config = loadConfig();
      let { provider: providerName, minConfidence, outputFormat, ruleNames } = mergeFlags(config, flags);

      // Auto-load plugins from config before scanning
      if (config.plugins?.length) {
        await loadPluginsFromConfig(config.plugins);
      }

      // Auto-detect provider from env if not explicitly specified
      const scanProviderExplicit = flags['provider'] || config.provider;
      if (!scanProviderExplicit) {
        providerName = autoDetectProvider();
      }

      /**
       * Refuse to fabricate: an implicit mock fallback reports every claim
       * "supported" and bands the scan LOW, which reads as a clean bill of
       * health on a document nobody checked.
       *
       * Evaluated lazily at each scan site rather than here, so that input
       * validation still runs first — a user with a typo'd filename should be
       * told the file does not exist, not asked for an API key.
       */
      const noKeyGuard = (): { exitCode: number; output: string } | null =>
        isImplicitMock(scanProviderExplicit || (namedTemplateFlag && getLocalTemplate(config, namedTemplateFlag)?.provider) || undefined, providerName ?? 'mock')
          ? { ...noProviderKeyOutput('scan'), exitCode: 1 }
          : null;

      // FAULTLINE_API_KEY (or --api-url) means the hosted API, as the help
      // text, the no-key message and the README say: --input and --file run
      // there, the way guard does, and need no provider key. The batch modes
      // (--dir, --templates) still run on the caller's own provider key.
      const scanTransport = resolveTransport(process.env, flags['api-url']);
      const hosted = scanTransport.mode === 'hosted' && (inputPath !== undefined || fileFlag !== undefined);
      if (scanTransport.mode === 'hosted' && !hosted && noKeyGuard()) {
        return {
          exitCode: 1,
          output:
            'Error: --dir and --templates run on your own provider key, not on the hosted API. ' +
            'With FAULTLINE_API_KEY set, scan one file at a time with --input, or set a provider key ' +
            '(for example GEMINI_API_KEY) to run a batch locally. Nothing was checked.',
        };
      }
      // The hosted API applies its own rules and threshold, so a flag that would
      // change them is refused rather than silently dropped.
      if (hosted && (flags['rules'] !== undefined || flags['min-confidence'] !== undefined)) {
        return {
          exitCode: 1,
          output:
            'Error: --rules and --min-confidence apply only to a local scan; the hosted API uses its own. ' +
            'Drop them, or unset FAULTLINE_API_KEY and set a provider key to run locally. Nothing was checked.',
        };
      }
      // Rules or a threshold from .faultlinerc.json or a named template are not
      // sent to the hosted API: say so on stderr rather than drop them unseen.
      const noteHostedDefaults = (): void => {
        if (ruleNames?.length || minConfidence !== undefined) {
          process.stderr.write(
            'faultline scan: running on the hosted API, which applies its own rules and threshold; ' +
              'the rules or min-confidence from your config are not applied.\n',
          );
        }
      };
      const hostedFailure = (err: unknown): { exitCode: number; output: string } | null =>
        err instanceof HostedScanError
          ? { exitCode: 1, output: `Error: the hosted scan could not run: ${err.message}` }
          : null;

      // --sarif shorthand: sets format to sarif and writes results.sarif
      const sarifShorthand = flags['sarif'] === 'true';
      if (sarifShorthand) {
        outputFormat = 'sarif';
      }

      if (minConfidence !== undefined && (isNaN(minConfidence) || minConfidence < 0 || minConfidence > 1)) {
        return { exitCode: 1, output: 'Error: --min-confidence must be a number between 0.0 and 1.0.' };
      }
      if (!['json', 'markdown', 'html', 'sarif'].includes(outputFormat)) {
        return { exitCode: 1, output: 'Error: --output-format must be json, markdown, html, or sarif.' };
      }

      // --template (singular): apply named local template from .faultlinerc.json
      // CLI flags always take precedence over template values.
      if (namedTemplateFlag) {
        const localTemplate = getLocalTemplate(config, namedTemplateFlag);
        if (!localTemplate) {
          return {
            exitCode: 1,
            output: `Error: Template "${namedTemplateFlag}" not found in .faultlinerc.json. Available templates: ${Object.keys(config.templates ?? {}).join(', ') || '(none)'}`,
          };
        }
        if (!flags['provider'] && localTemplate.provider) providerName = localTemplate.provider;
        if (!flags['rules'] && localTemplate.rules) ruleNames = localTemplate.rules;
        if (!flags['min-confidence'] && localTemplate['min-confidence'] !== undefined) minConfidence = localTemplate['min-confidence'];
      }
      // Looked at after the template, whose rules count too.
      const available = listRules();
      const unknown = ruleNames?.find((name) => !available.includes(name));
      if (unknown !== undefined) return { exitCode: 1, output: `Error: Unknown rule "${unknown}". Available: ${available.join(', ')}` };
      if (!hosted) sayMinConfidence(minConfidence);

      // --fail-on threshold (optional — omitted = always exit 0)
      const failOnFlag = flags['fail-on'] as SeverityLevel | undefined;
      // If a named template supplies fail-on and no explicit CLI flag was given, use the template value.
      const effectiveFailOn: SeverityLevel | undefined =
        failOnFlag ??
        (namedTemplateFlag && noGate !== 'none' ? (getLocalTemplate(config, namedTemplateFlag)?.['fail-on'] as SeverityLevel | undefined) : undefined);
      const validSeverities: SeverityLevel[] = ['critical', 'high', 'medium', 'low'];
      if (effectiveFailOn && !validSeverities.includes(effectiveFailOn)) {
        return { exitCode: 1, output: `Error: --fail-on must be one of: ${validSeverities.join(', ')}.` };
      }

      // --- Template scan mode ---
      if (templateFlag) {
        if (sarifShorthand || (flags['output-format'] && flags['output-format'] !== 'json')) {
          process.stderr.write('faultline scan: --templates gives its results as JSON only.\n');
        }
        const categories = templateFlag.split(',').map((s: string) => s.trim());
        const unknown = validateCategories(categories);
        if (unknown.length > 0) {
          return { exitCode: 1, output: `Error: Unknown template category "${unknown[0]}". Available: ${listCategories().join(', ')}` };
        }

        const apiKeyErr = checkApiKey(providerName);
        if (apiKeyErr) return apiKeyErr;

        const templates = getTemplatesByCategories(categories as TemplateCategory[]);
        if (templates.length === 0) {
          return { exitCode: 1, output: `Error: No templates found for categories: ${categories.join(', ')}` };
        }

        const templateResults: Array<{ templateId: string; category: string; severity: string; prompt: string; result: import('./scan.js').ScanResult }> = [];
        for (const tmpl of templates) {
          const tmplNoKey = noKeyGuard();
          if (tmplNoKey) return tmplNoKey;
          const result = await scanLocal(tmpl.prompt_text, providerName, minConfidence, ruleNames);
          templateResults.push({
            templateId: tmpl.id,
            category: tmpl.category,
            severity: tmpl.severity,
            prompt: tmpl.prompt_text,
            result,
          });
        }

        const templateNotice = noticeOf(templateResults[0]?.result);
        const templateOutput = JSON.stringify({
          ...(templateNotice !== undefined ? { notice: templateNotice } : {}),
          mode: 'template-scan',
          categories,
          templatesScanned: templates.length,
          results: templateResults,
        }, null, 2);

        if (effectiveFailOn) {
          const degradedFail = degradedGateFailure(templateResults.map(tr => tr.result), templateOutput);
          if (degradedFail) return degradedFail;
          // Aggregate counts across all template results
          const totalCounts = { findings: 0, critical: 0, high: 0, medium: 0, low: 0 };
          for (const tr of templateResults) {
            const c = countFromScanResult(tr.result as unknown as Record<string, unknown>);
            totalCounts.findings += c.findings;
            totalCounts.critical += c.critical;
            totalCounts.high += c.high;
            totalCounts.medium += c.medium;
            totalCounts.low += c.low;
          }
          const passed = checkThreshold(effectiveFailOn, totalCounts);
          return { exitCode: passed ? 0 : 1, output: templateOutput };
        }

        return { exitCode: 0, output: templateOutput };
      }

      // --- Directory/batch mode ---
      if (dirPath) {
        const resolvedDir = resolve(dirPath);
        if (!existsSync(resolvedDir)) {
          return { exitCode: 1, output: `Error: Directory not found: ${resolvedDir}` };
        }
        try {
          if (!statSync(resolvedDir).isDirectory()) {
            return { exitCode: 1, output: `Error: Not a directory: ${resolvedDir}` };
          }
        } catch {
          return { exitCode: 1, output: `Error: Cannot read: ${resolvedDir}` };
        }

        const apiKeyErrBatch = checkApiKey(providerName);
        if (apiKeyErrBatch) return apiKeyErrBatch;

        const globPattern = flags['glob'] || undefined;
        const batchNoKey = noKeyGuard();
        if (batchNoKey) return batchNoKey;
        // Rules that were named for this scan apply. Those of the settings file are for single files: `init` writes
        // three of them there, and a gate on a folder has always run every rule.
        const chosenRules = flags['rules'] || (namedTemplateFlag && getLocalTemplate(config, namedTemplateFlag)?.rules?.length) ? ruleNames : undefined;
        if (chosenRules) process.stderr.write(`faultline scan: only these rules run: ${chosenRules.join(', ')}.\n`);
        const batchResult = await batchScan(resolvedDir, providerName, minConfidence, globPattern, chosenRules);
        const render = (): string => renderBatch(batchResult, sarifShorthand ? 'sarif' : (flags['output-format'] as OutputFormat | undefined) ?? 'json');
        const notChecked = batchResult.notRead ?? [];
        if (batchResult.notText?.length) process.stderr.write(`Not checked, no plain text (use --file for a PDF or a picture): ${batchResult.notText.join(', ')}\n`);
        if (notChecked.length > 0) process.stderr.write(`Not checked, could not be read as text${effectiveFailOn ? ', so the gate does not pass' : ''}: ${notChecked.join(', ')}. Save a text as UTF-8; leave other files out of the folder, or choose the files with --glob.\n`);

        // A file whose extraction failed was not checked: never a pass, gate or no gate.
        if (batchResult.extractionFailures.length > 0) {
          const failed = batchResult.extractionFailures.map((f) => `  ${f.file} (${f.reason})`).join('\n');
          process.stderr.write(
            `✗ Claim extraction failed for ${batchResult.extractionFailures.length} file(s); nothing in them was verified:\n${failed}\n`,
          );
          return { exitCode: 1, output: render() };
        }

        if (batchResult.filesScanned === 0) {
          return { exitCode: 1, output: `Error: No files found in ${resolvedDir}${globPattern ? ` matching "${globPattern}"` : ''}.` };
        }

        const batchOutput = render();
        if (sarifShorthand) writeFileSync(resolve('results.sarif'), batchOutput, 'utf-8');

        printConversionNudge(batchResult.summary.highestRisk, flags['no-nudge'] === 'true' || providerName === 'mock');

        if (effectiveFailOn) {
          // A file nobody could read is not a pass.
          if (notChecked.length > 0) return { exitCode: 1, output: batchOutput };
          const degradedFail = degradedGateFailure(batchResult.results.map(fr => fr.result), batchOutput);
          if (degradedFail) return degradedFail;
          const totalCounts = { findings: 0, critical: 0, high: 0, medium: 0, low: 0 };
          for (const fr of batchResult.results) {
            const c = countFromScanResult(fr.result as unknown as Record<string, unknown>);
            totalCounts.findings += c.findings;
            totalCounts.critical += c.critical;
            totalCounts.high += c.high;
            totalCounts.medium += c.medium;
            totalCounts.low += c.low;
          }
          const passed = checkThreshold(effectiveFailOn, totalCounts);
          return { exitCode: passed ? 0 : 1, output: batchOutput };
        }

        return { exitCode: 0, output: batchOutput };
      }

      // --- File upload mode (PDF/image extraction) ---
      if (fileFlag) {
        const resolvedFile = resolve(fileFlag);
        if (!existsSync(resolvedFile)) {
          return { exitCode: 1, output: `Error: File not found: ${resolvedFile}` };
        }

        if (!hosted) {
          const apiKeyErrFile = checkApiKey(providerName);
          if (apiKeyErrFile) return apiKeyErrFile;
        }

        let extractedText: string;
        try {
          const { extractTextFromFile } = await import('./extract.js');
          extractedText = await extractTextFromFile(resolvedFile);
        } catch (extractErr) {
          const message = extractErr instanceof Error ? extractErr.message : String(extractErr);
          return { exitCode: 1, output: `Error: ${message}` };
        }

        if (!extractedText.trim()) {
          return { exitCode: 1, output: 'Error: No text could be extracted from the file.' };
        }

        const fileSpinner = await createScanSpinner(outputFormat);
        let fileResult;
        try {
          if (hosted) {
            noteHostedDefaults();
            fileResult = await runScan(extractedText, scanProviderExplicit ? providerName : undefined, scanTransport);
          } else {
            const fileNoKey = noKeyGuard();
            if (fileNoKey) return fileNoKey;
            fileResult = await scanLocal(extractedText, providerName, minConfidence, ruleNames, fileSpinner.onProgress);
          }
          fileSpinner.succeed('Scan complete');
        } catch (err) {
          fileSpinner.fail('Scan failed');
          const fileHostedFailure = hostedFailure(err);
          if (fileHostedFailure) return fileHostedFailure;
          const extractionFailure = extractionFailureOutput(err);
          if (extractionFailure) return extractionFailure;
          throw err;
        }

        const fileSarifOptions: SarifOptions = { inputUri: fileFlag };
        const fileOutput = renderReportAs(fileResult, outputFormat, fileSarifOptions);

        if (effectiveFailOn) {
          const degradedFail = degradedGateFailure([fileResult], fileOutput);
          if (degradedFail) return degradedFail;
          const counts = countFromScanResult(fileResult as unknown as Record<string, unknown>);
          const passed = checkThreshold(effectiveFailOn, counts);
          return { exitCode: passed ? 0 : 1, output: fileOutput };
        }

        return { exitCode: 0, output: fileOutput };
      }

      // --- Single file mode ---
      const resolved = resolve(inputPath!);
      if (!existsSync(resolved)) {
        return { exitCode: 1, output: `Error: File not found: ${resolved}` };
      }

      const textRead = textOf(resolved, true);
      if ('error' in textRead) return { exitCode: 1, output: textRead.error };
      const text = textRead.text;

      if (!hosted) {
        const apiKeyErrSingle = checkApiKey(providerName);
        if (apiKeyErrSingle) return apiKeyErrSingle;
      }

      const spinner = await createScanSpinner(outputFormat);
      let result;
      try {
        if (hosted) {
          noteHostedDefaults();
          result = await runScan(text, scanProviderExplicit ? providerName : undefined, scanTransport);
        } else {
          const inputNoKey = noKeyGuard();
          if (inputNoKey) return inputNoKey;
          result = await scanLocal(text, providerName, minConfidence, ruleNames, spinner.onProgress);
        }
        spinner.succeed('Scan complete');
        sendTelemetry({ version: VERSION, provider: result.provider, exit_status: 0, eval_count: result.claims.length });
      } catch (err) {
        spinner.fail('Scan failed');
        sendTelemetry({ version: VERSION, provider: providerName ?? 'unknown', exit_status: 1, eval_count: 0, error_code: classifyError(err) });
        const inputHostedFailure = hostedFailure(err);
        if (inputHostedFailure) return inputHostedFailure;
        const extractionFailure = extractionFailureOutput(err);
        if (extractionFailure) return extractionFailure;
        throw err;
      }

      // Save to history
      const scanHistoryDir = flags['history-dir'] || undefined;
      saveHistoryEntry(result, inputPath!, scanHistoryDir);

      const sarifOptions: SarifOptions = { inputUri: inputPath! };
      const scanOutput = renderReportAs(result, outputFormat, sarifOptions);

      // --sarif shorthand: also write results.sarif file
      if (sarifShorthand) {
        writeFileSync(resolve('results.sarif'), scanOutput, 'utf-8');
      }

      printConversionNudge(result.overallRisk, flags['no-nudge'] === 'true' || providerName === 'mock');

      if (effectiveFailOn) {
        const degradedFail = degradedGateFailure([result], scanOutput);
        if (degradedFail) return degradedFail;
        const counts = countFromScanResult(result as unknown as Record<string, unknown>);
        const passed = checkThreshold(effectiveFailOn, counts);
        return { exitCode: passed ? 0 : 1, output: scanOutput };
      }

      return { exitCode: 0, output: scanOutput };
    }

    case 'compare': {
      const beforeInput = flags['before'];
      const afterInput  = flags['after'];
      const compareProvider = flags['provider'] || process.env.FAULTLINE_PROVIDER;
      const outputFormat = (flags['output-format'] ?? 'text') as 'text' | 'json';

      if (outputFormat !== 'text' && outputFormat !== 'json') return { exitCode: 1, output: 'Error: --output-format must be text or json.' };
      if (!beforeInput || !afterInput) {
        return {
          exitCode: 1,
          output: 'Usage: faultline compare --before <text|file> --after <text|file> [--provider mock] [--output-format text|json]',
        };
      }

      // Check API key if not mock
      const keyCheck = checkApiKey(compareProvider);
      if (keyCheck) return keyCheck;

      // A file is read; anything else is the text itself. A name of a file that is not there is not a text to check.
      const resolveInput = (input: string, name: string): { text: string } | { error: string } => {
        // A file name: it begins like a path, or lies in a folder that is there, or ends like a text file. Not "TCP/IP", "24/7" or "Node.js".
        const oneWord = !/\s|:\/\//.test(input);
        const looksLikeAPath = oneWord && (/^(\.{1,2}|~)?[\\/]|^[a-z]:[\\/]/i.test(input) || (/[\\/]/.test(input) && existsSync(dirname(resolve(input))))
          || /\w\.(txt|text|md|markdown|rst|json|csv|html?|xml|ya?ml|log|out|tex|docx?|pdf)$/i.test(input));
        if (looksLikeAPath && !existsSync(resolve(input))) {
          return { error: `Error: --${name}: File not found: ${resolve(input)}` };
        }
        // A long text can be too long for a file name; then there is no such file.
        return existsSync(resolve(input)) ? textOf(resolve(input)) : { text: input.trim() };
      };

      const before = resolveInput(beforeInput, 'before');
      const after = resolveInput(afterInput, 'after');
      if ('error' in before) return { exitCode: 1, output: before.error };
      if ('error' in after) return { exitCode: 1, output: after.error };
      const textBefore = before.text;
      const textAfter = after.text;

      if (!textBefore) return { exitCode: 1, output: 'Error: --before input is empty.' };
      if (!textAfter)  return { exitCode: 1, output: 'Error: --after input is empty.' };

      // Run both scans
      const [scanBefore, scanAfter] = await Promise.all([
        scanLocal(textBefore, compareProvider),
        scanLocal(textAfter, compareProvider),
      ]);

      const compareResult = compareScanResults(scanBefore, scanAfter);
      return { exitCode: 0, output: mark(renderCompare(compareResult, outputFormat), outputFormat, noticeOf(scanBefore)) };
    }

    case 'audit-report':
      return runAuditReport(flags);

    case 'report': {
      const inputPath = flags['input'];
      if (!inputPath) {
        return { exitCode: 1, output: 'Error: --input <results.json> is required.\n\n' + usage() };
      }

      const resolved = resolve(inputPath);
      if (!existsSync(resolved)) {
        return { exitCode: 1, output: `Error: File not found: ${resolved}` };
      }

      try {
        const data = withNotice(JSON.parse(readFileSync(resolved, 'utf-8')));
        const outputFormat = (flags['output-format'] || undefined) as OutputFormat | undefined;
        if (outputFormat && !['json', 'markdown', 'html', 'sarif'].includes(outputFormat)) {
          return { exitCode: 1, output: 'Error: --output-format must be json, markdown, html, or sarif.' };
        }
        const output = outputFormat ? renderReportAs(data, outputFormat) : renderReport(data);
        return { exitCode: 0, output };
      } catch {
        return { exitCode: 1, output: 'Error: Invalid JSON in input file.' };
      }
    }

    case 'export': {
      const exportFormat = (flags['format'] || 'csv') as ExportFormat;
      if (!['csv', 'json', 'ndjson'].includes(exportFormat)) {
        return { exitCode: 1, output: 'Error: --format must be csv, json, or ndjson.' };
      }

      const historyDir = flags['history-dir'];
      const allEntries = listHistory(historyDir, { all: true });

      const filtered = applyFilter(allEntries, {
        from:     flags['from'],
        to:       flags['to'],
        provider: flags['provider'],
        risk:     flags['risk'],
      });

      if (filtered.length === 0) {
        return { exitCode: 0, output: 'No scan history entries matched the given filters.' };
      }

      const content = renderExport(filtered, exportFormat);
      const madeUp = madeUpScans(filtered);
      if (madeUp !== undefined) process.stderr.write(`${madeUp}\n`);

      const outputPath = flags['output'];
      if (outputPath) {
        writeFileSync(resolve(outputPath), content, 'utf-8');
        return { exitCode: 0, output: `Exported ${filtered.length} scan(s) to ${resolve(outputPath)}` };
      }

      // No --output flag → write to stdout (allows piping)
      return { exitCode: 0, output: content.trimEnd() };
    }

    case 'keys': {
      const sub = args[1]; // list | dormant | expiring | rotate
      const apiUrl = flags['api-url'] || process.env.FAULTLINE_API_URL || 'http://localhost:3010';
      const apiKey = flags['api-key'] || process.env.FAULTLINE_API_KEY || '';

      if (!apiKey) {
        return {
          exitCode: 1,
          output: 'Error: --api-key or FAULTLINE_API_KEY environment variable is required for key management.\n\nUsage: faultline keys list --api-url http://localhost:3010 --api-key <admin-key>',
        };
      }

      if (sub === 'list') {
        const result = await listKeys(apiUrl, apiKey);
        if (result.error) return { exitCode: 1, output: `Error: ${result.error}` };
        return { exitCode: 0, output: formatKeyList(result.keys) };
      }

      if (sub === 'dormant') {
        const days = Math.max(1, parseInt(flags['days'] ?? '30', 10));
        const result = await getDormantKeys(apiUrl, apiKey, isNaN(days) ? 30 : days);
        if (result.error) return { exitCode: 1, output: `Error: ${result.error}` };
        return { exitCode: 0, output: formatDormantList(result) };
      }

      if (sub === 'expiring') {
        const days = Math.max(1, parseInt(flags['days'] ?? '7', 10));
        const result = await getExpiringSoonKeys(apiUrl, apiKey, isNaN(days) ? 7 : days);
        if (result.error) return { exitCode: 1, output: `Error: ${result.error}` };
        return { exitCode: 0, output: formatExpiringSoonList(result) };
      }

      if (sub === 'rotate') {
        const keyId = args[2]?.startsWith('--') ? undefined : args[2];
        if (!keyId) return { exitCode: 1, output: 'Usage: faultline keys rotate <key-id> [--api-url URL] [--api-key KEY]' };
        const result = await rotateKey(apiUrl, apiKey, keyId);
        if (result.error) return { exitCode: 1, output: `Error: ${result.error}` };
        return { exitCode: 0, output: formatRotateResult(result) };
      }

      if (sub === 'rotation') {
        const days = Math.min(365, Math.max(1, parseInt(flags['days'] ?? '90', 10) || 90));
        const result = await getRotationStatus(apiUrl, apiKey, days);
        if (result.error) return { exitCode: 1, output: `Error: ${result.error}` };
        return { exitCode: 0, output: formatRotationStatus(result) };
      }

      if (sub === 'prune') {
        const days    = Math.min(365, Math.max(1, parseInt(flags['days'] ?? '90', 10) || 90));
        const confirm = 'confirm' in flags;
        if (!confirm) {
          const preview = await getKeysPrunePreview(apiUrl, apiKey, days);
          if (preview.error) return { exitCode: 1, output: `Error: ${preview.error}` };
          return { exitCode: 0, output: formatPrunePreview(preview) };
        }
        const result = await pruneKeys(apiUrl, apiKey, days);
        if (result.error) return { exitCode: 1, output: `Error: ${result.error}` };
        return { exitCode: 0, output: formatPruneResult(result) };
      }

      return {
        exitCode: 1,
        output: 'Usage:\n  faultline keys list [--api-url URL] [--api-key KEY]\n  faultline keys dormant [--days 30] [--api-url URL] [--api-key KEY]\n  faultline keys expiring [--days 7] [--api-url URL] [--api-key KEY]\n  faultline keys rotate <id> [--api-url URL] [--api-key KEY]\n  faultline keys rotation [--days 90] [--api-url URL] [--api-key KEY]\n  faultline keys prune [--days 90] [--confirm] [--api-url URL] [--api-key KEY]',
      };
    }

    case 'scans': {
      const sub    = args[1]; // stale | usage | prune
      const apiUrl = flags['api-url'] || process.env.FAULTLINE_API_URL || 'http://localhost:3010';
      const apiKey = flags['api-key'] || process.env.FAULTLINE_API_KEY || '';

      if (!apiKey) {
        return {
          exitCode: 1,
          output: 'Error: --api-key or FAULTLINE_API_KEY environment variable is required.\n\nUsage: faultline scans stale --api-url http://localhost:3010 --api-key <key>',
        };
      }

      if (sub === 'stale') {
        const days = Math.min(365, Math.max(1, parseInt(flags['days'] ?? '30', 10) || 30));
        const result = await getStaleScans(apiUrl, apiKey, days);
        if (result.error) return { exitCode: 1, output: `Error: ${result.error}` };
        return { exitCode: 0, output: formatStaleList(result) };
      }

      if (sub === 'usage') {
        const staleDays = Math.min(365, Math.max(1, parseInt(flags['staleDays'] ?? '30', 10) || 30));
        const result = await getScanUsage(apiUrl, apiKey, staleDays);
        if (result.error) return { exitCode: 1, output: `Error: ${result.error}` };
        return { exitCode: 0, output: formatScanUsage(result) };
      }

      if (sub === 'prune') {
        const days    = Math.min(365, Math.max(1, parseInt(flags['days'] ?? '30', 10) || 30));
        const confirm = 'confirm' in flags;
        if (!confirm) {
          const preview = await getScansPrunePreview(apiUrl, apiKey, days);
          if (preview.error) return { exitCode: 1, output: `Error: ${preview.error}` };
          return { exitCode: 0, output: formatScansPrunePreview(preview) };
        }
        const result = await pruneScans(apiUrl, apiKey, days);
        if (result.error) return { exitCode: 1, output: `Error: ${result.error}` };
        return { exitCode: 0, output: formatScansPruneResult(result) };
      }

      return {
        exitCode: 1,
        output: 'Usage:\n  faultline scans stale [--days 30] [--api-url URL] [--api-key KEY]\n  faultline scans usage [--staleDays 30] [--api-url URL] [--api-key KEY]\n  faultline scans prune [--days 30] [--confirm] [--api-url URL] [--api-key KEY]',
      };
    }

    case 'stream': {
      const text    = flags['text'] || (args[1]?.startsWith('--') ? '' : args[1]) || '';
      const apiUrl  = flags['api-url'] || process.env.FAULTLINE_API_URL || 'http://localhost:3010';
      const apiKey  = flags['api-key'] || process.env.FAULTLINE_API_KEY || '';
      const provider = flags['provider'] || process.env.FAULTLINE_PROVIDER || 'mock';

      if (!apiKey) {
        return { exitCode: 1, output: 'Error: --api-key or FAULTLINE_API_KEY environment variable is required.\n\nUsage: faultline stream <text> --api-key <key>' };
      }
      if (!text) {
        return { exitCode: 1, output: 'Error: provide text as first argument or --text flag.\n\nUsage: faultline stream <text> [--provider mock] [--api-key KEY] [--api-url URL]' };
      }

      if (!flags['provider'] && provider === 'mock') process.stderr.write('faultline stream: no provider named, so the practice provider answers. For a real check add --provider gemini.\n');
      const streamResult = await streamScan(apiUrl, apiKey, text, provider);
      if (streamResult.error) return { exitCode: 1, output: `Error: ${streamResult.error}` };
      return { exitCode: 0, output: formatStreamResult(streamResult) };
    }

    case 'compliance-report': {
      const forms = flags['diff'] ? ['json', 'text'] : ['json', 'pdf', 'markdown', 'sarif', 'html'];
      if (flags['format'] && !forms.includes(flags['format'])) {
        return { exitCode: 2, output: `Error: --format must be one of: ${forms.join(', ')}${flags['diff'] ? ' (with --diff)' : ''}. Nothing was run.` };
      }
      if (flags['diff'] && (flags['ci'] || flags['strict'] || flags['threshold'])) {
        process.stderr.write('faultline compliance-report: --ci, --strict and --threshold do nothing with --diff. The text form exits 1 when an article got worse.\n');
      }
      if (flags['diff'] && flags['format'] === 'json') {
        process.stderr.write('faultline compliance-report: --diff --format json always exits 0. Read "regressed" in it.\n');
      }
      if (!flags['diff'] && flags['ci'] !== 'true' && (flags['threshold'] || flags['strict'])) {
        process.stderr.write('faultline compliance-report: without --ci no rule stops this command. --threshold and --strict only change what the report says.\n');
      }
      // Diff mode: compare two compliance reports
      if (flags['diff']) {
        const diffParts = flags['diff'].split(',');
        if (diffParts.length !== 2) {
          return { exitCode: 1, output: 'Error: --diff requires two comma-separated scan JSON paths.\n\nUsage: faultline compliance-report --diff before.json,after.json' };
        }
        const [beforePath, afterPath] = diffParts.map(p => resolve(p.trim()));
        for (const p of [beforePath, afterPath]) {
          if (!existsSync(p)) return { exitCode: 1, output: `Error: file not found: ${p}` };
        }
        let beforeScan, afterScan;
        try { beforeScan = JSON.parse(readFileSync(beforePath, 'utf-8')); } catch { return { exitCode: 1, output: `Error: could not parse ${beforePath}` }; }
        try { afterScan = JSON.parse(readFileSync(afterPath, 'utf-8')); } catch { return { exitCode: 1, output: `Error: could not parse ${afterPath}` }; }
        const beforeReport = buildEuComplianceReport(beforeScan, { projectName: flags['project-name'] });
        const afterReport = buildEuComplianceReport(afterScan, { projectName: flags['project-name'] });
        const diff = diffComplianceReports(beforeReport, afterReport);
        if (flags['format'] === 'json') {
          const jsonOut = JSON.stringify(diff, null, 2);
          if (flags['output']) { writeFileSync(resolve(flags['output']), jsonOut, 'utf-8'); return { exitCode: 0, output: `Compliance diff written to ${flags['output']}` }; }
          return { exitCode: 0, output: jsonOut };
        }
        const diffExit = diff.regressed > 0 ? 1 : 0;
        const diffText = renderComplianceDiffOutput(diff);
        if (!flags['output']) return { exitCode: diffExit, output: diffText };
        writeFileSync(resolve(flags['output']), diffText, 'utf-8');
        return { exitCode: diffExit, output: `Compliance diff written to ${flags['output']}` };
      }

      // Resolve scan result: from --input file or by running a fresh scan
      let crScanResult;
      if (flags['input']) {
        const inputPath = resolve(flags['input']);
        if (!existsSync(inputPath)) {
          return { exitCode: 1, output: `Error: file not found: ${flags['input']}` };
        }
        try {
          crScanResult = JSON.parse(readFileSync(inputPath, 'utf-8'));
        } catch {
          return { exitCode: 1, output: `Error: could not parse scan result JSON from ${flags['input']}` };
        }
      } else if (flags['text']) {
        const crProvider = flags['provider'] || autoDetectProvider();
        if (isImplicitMock(flags['provider'], crProvider)) return { ...noProviderKeyOutput('compliance-report', false), exitCode: 1 };
        const keyError = checkApiKey(crProvider);
        if (keyError) return keyError;
        crScanResult = await scanLocal(flags['text'], crProvider);
      } else {
        return {
          exitCode: 1,
          output:
            'Error: provide --input <scan-result.json> or --text <text>.\n\n' +
            'Usage: faultline compliance-report --input scan.json [--format json|pdf|markdown|sarif|html] [--output eu-report.pdf]',
        };
      }

      const crFormat = (flags['format'] || 'json') as 'json' | 'pdf' | 'markdown' | 'sarif' | 'html';

      // Load config file (if present) — CLI flags override config values
      const config = loadComplianceConfig(flags['config']);
      const crProjectName = flags['project-name'] || config?.projectName;
      const crReport = buildEuComplianceReport(crScanResult, { projectName: crProjectName });

      // CI gate mode: evaluate and exit with pass/fail
      if (flags['ci'] === 'true') {
        const threshold = flags['threshold'] ? parseInt(flags['threshold'], 10) : Number(config?.threshold ?? 0);
        const strict = flags['strict'] === 'true' || (config?.strict ?? false);
        const gate = evaluateComplianceGate(crReport, { threshold, strict });
        const ciOutput = renderCiGateOutput(gate, crReport);
        // If --output specified, also write the full JSON report alongside
        if (flags['output']) {
          writeFileSync(resolve(flags['output']), renderComplianceReportJson(crReport), 'utf-8');
        }
        return { exitCode: gate.exitCode, output: ciOutput };
      }

      if (crFormat === 'pdf') {
        const pdfBuf = await renderComplianceReportPdf(crReport);
        const outPath = flags['output'] || `eu-compliance-report-${crReport.documentRef}.pdf`;
        writeFileSync(resolve(outPath), pdfBuf);
        return { exitCode: 0, output: `EU AI Act compliance report written to ${outPath}` };
      }

      if (crFormat === 'markdown') {
        const gate = evaluateComplianceGate(crReport, {
          threshold: flags['threshold'] ? parseInt(flags['threshold'], 10) : Number(config?.threshold ?? 0),
          strict: flags['strict'] === 'true' || (config?.strict ?? false),
        });
        const mdOut = renderComplianceReportMarkdown(crReport, gate);
        if (flags['output']) {
          writeFileSync(resolve(flags['output']), mdOut, 'utf-8');
          return { exitCode: 0, output: `EU AI Act compliance report (Markdown) written to ${flags['output']}` };
        }
        return { exitCode: 0, output: mdOut };
      }

      if (crFormat === 'sarif') {
        const gate = evaluateComplianceGate(crReport, {
          threshold: flags['threshold'] ? parseInt(flags['threshold'], 10) : Number(config?.threshold ?? 0),
          strict: flags['strict'] === 'true' || (config?.strict ?? false),
        });
        const sarifOut = renderComplianceReportSarif(crReport, gate);
        if (flags['output']) {
          writeFileSync(resolve(flags['output']), sarifOut, 'utf-8');
          return { exitCode: 0, output: `EU AI Act compliance report (SARIF) written to ${flags['output']}` };
        }
        return { exitCode: 0, output: sarifOut };
      }

      if (crFormat === 'html') {
        const gate = evaluateComplianceGate(crReport, {
          threshold: flags['threshold'] ? parseInt(flags['threshold'], 10) : Number(config?.threshold ?? 0),
          strict: flags['strict'] === 'true' || (config?.strict ?? false),
        });
        const htmlOut = renderComplianceReportHtml(crReport, gate);
        const outPath = flags['output'] || `eu-compliance-report-${crReport.documentRef}.html`;
        writeFileSync(resolve(outPath), htmlOut, 'utf-8');
        return { exitCode: 0, output: `EU AI Act compliance report (HTML) written to ${outPath}` };
      }

      const jsonOut = renderComplianceReportJson(crReport);
      if (flags['output']) {
        writeFileSync(resolve(flags['output']), jsonOut, 'utf-8');
        return { exitCode: 0, output: `EU AI Act compliance report written to ${flags['output']}` };
      }
      return { exitCode: 0, output: jsonOut };
    }

    default:
      return { exitCode: command ? 1 : 0, output: (command ? `Unknown command: ${command}\n\n` : '') + usage() };
  }
}

// Run when executed directly
const isDirectRun = process.argv[1]?.includes('cli/index');
if (isDirectRun) {
  hideKeysInOutput(parseArgs(process.argv.slice(2)).flags['api-key'] ?? '');
  main(process.argv.slice(2)).then(({ exitCode, output, keepRunning }) => {
    if (isMessage(output)) console.error(output);
    else console.log(output);
    if (!keepRunning) process.exit(exitCode);
    // A stop ends a check that is under way too: it runs on the user's key.
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, () => process.exit(0));
  }, (err: unknown) => {
    // Commands that call scan() without their own catch: an extraction failure
    // gets its safe message, never a stack trace or a fake result.
    const extractionFailure = extractionFailureOutput(err);
    // A stack trace helps nobody who runs a command; FAULTLINE_DEBUG=1 shows it.
    // Written here, not thrown: what Node prints of an error that nobody caught passes by hideKeysInOutput.
    const whole = !extractionFailure && process.env.FAULTLINE_DEBUG === '1';
    console.error(whole ? err : extractionFailure?.output ?? `Error: ${err instanceof Error ? err.message : String(err)} Nothing was checked.`);
    process.exit(extractionFailure?.exitCode ?? 1);
  });
}
