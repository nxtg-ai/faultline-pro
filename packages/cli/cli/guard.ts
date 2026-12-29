/**
 * `faultline guard` — pipe agent output in, get a verdict out.
 *
 *   claude -p "..." | npx @nxtg/faultline guard --fail-on contradicted
 *
 * Mount 2 of the Agent-Outputs Guard. Same pipeline as `scan`, shaped for the
 * place agent output actually flows through: a pipe, a CI step, a Stop hook.
 *
 * GATE POLICY — the two halves matter and pull in opposite directions:
 *
 *   Without --fail-on, guard is ADVISORY and always exits 0. A checker that
 *   blocks by default gets uninstalled the first time it is wrong, and then it
 *   protects nothing.
 *
 *   With --fail-on, the gate FAILS CLOSED on a degraded scan. This mirrors
 *   `degradedGateFailure()` in index.ts: if transient provider errors left
 *   claims unchecked, exiting 0 would pass a possibly-fabricated claim off as
 *   clean — the exact failure this tool exists to prevent. Opting in to a gate
 *   means opting in to "unchecked is not the same as fine".
 */

import { noticeOf } from './practice.js';
import type { ScanResult } from './scan.js';
import { toClaimVerdict, hasVerdict, isProviderUnchecked, type Verdict, type ClaimVerdict } from './verdict.js';
import { auditTrail, type AuditTrail } from './audit-trail.js';

/**
 * What a `--fail-on` value gates against: `contradicted` or `unverified`, the
 * API's status words. `refuted` and `unsupported`, the words before the verdict
 * vocabulary matched the API, are kept as aliases so existing CI configs keep
 * working: `refuted` is `contradicted`, `unsupported` is `unverified`.
 */
export type FailOn = 'contradicted' | 'unverified' | 'refuted' | 'unsupported';

export const FAIL_ON_VALUES: readonly FailOn[] = ['contradicted', 'unverified', 'refuted', 'unsupported'];

/** The old --fail-on words and the word each now means. */
export const FAIL_ON_ALIASES: Readonly<Record<'refuted' | 'unsupported', 'contradicted' | 'unverified'>> = {
  refuted: 'contradicted',
  unsupported: 'unverified',
};

/** The gate a --fail-on value means: an alias resolves to its new word. */
export function canonicalFailOn(value: FailOn): 'contradicted' | 'unverified' {
  return value === 'refuted' || value === 'unsupported' ? FAIL_ON_ALIASES[value] : value;
}

/**
 * Which verdicts each gate level trips on.
 *
 * `unverified` is the STRICTER setting: it trips on CONTRADICTED *and* on
 * claims that were checked without finding support (including MIXED, where
 * part of the evidence contradicts). It is a superset of `contradicted`, not an
 * alternative to it — a caller asking to fail on unverified certainly wants to
 * fail on outright contradiction too. Only a claim with a verdict trips a gate
 * (hasVerdict): a not-checkable claim reads UNVERIFIED but never trips it.
 */
const GATE_VERDICTS: Record<'contradicted' | 'unverified', readonly Verdict[]> = {
  contradicted: ['CONTRADICTED'],
  unverified: ['CONTRADICTED', 'UNVERIFIED', 'MIXED'],
};

export function isFailOn(value: string): value is FailOn {
  return (FAIL_ON_VALUES as readonly string[]).includes(value);
}

export interface GuardClaim extends ClaimVerdict {
  importance: number;
  /** The engine's own verdict word (supported, contradicted, mixed, unverified, skipped), or null when no check ran (no record, or apiError). */
  status: string | null;
  /** Who checked it and when, and what each source said when read. */
  audit: AuditTrail;
}

export interface GuardReport {
  /** Set when the practice provider made this up: printed first. */
  notice?: string;
  provider: string;
  overallRisk: string;
  claims: GuardClaim[];
  claimsTotal: number;
  /** Claims whose verification did not run. */
  uncheckedCount: number;
  /** True when any claim went unchecked — the scan is not a clean bill of health. */
  degraded: boolean;
  /** Verdicts that tripped the configured gate. Empty when no gate is set. */
  tripped: GuardClaim[];
  /** Why the gate failed, when it did. */
  failureReason?: 'degraded' | 'verdict';
  exitCode: number;
}

/** Build the guard's view of a scan, and decide the exit code. */
export function evaluateGuard(result: ScanResult, failOn?: FailOn): GuardReport {
  const claims: GuardClaim[] = (result.claims ?? []).map((c) => {
    const v = result.verifications?.[c.id];
    return {
      ...toClaimVerdict(c.text, v),
      importance: c.importance ?? 0,
      // A check that never ran has no verdict word, whatever placeholder status it carries.
      status: v && v.apiError !== true && typeof v.status === 'string' ? v.status : null,
      audit: auditTrail(v),
    };
  });

  // A claim with an unchecked_reason has no verdict: UNCHECKED, or a not-checkable UNVERIFIED.
  const uncheckedCount = claims.filter((c) => c.unchecked_reason !== undefined).length;
  // Trust the engine's own flag first; fall back to our count so a missing
  // verification record still registers as degradation.
  const degraded = result.degraded === true || claims.some((c) => isProviderUnchecked(c.unchecked_reason));

  const gate = failOn ? GATE_VERDICTS[canonicalFailOn(failOn)] : [];
  const tripped = claims.filter((c) => hasVerdict(c) && gate.includes(c.verdict));

  let exitCode = 0;
  let failureReason: GuardReport['failureReason'];

  if (failOn) {
    if (degraded) {
      exitCode = 1;
      failureReason = 'degraded';
    } else if (tripped.length > 0) {
      exitCode = 1;
      failureReason = 'verdict';
    }
  }

  const notice = noticeOf(result);
  return {
    ...(notice !== undefined ? { notice } : {}),
    provider: result.provider,
    overallRisk: result.overallRisk,
    claims,
    claimsTotal: claims.length,
    uncheckedCount,
    degraded,
    tripped,
    failureReason,
    exitCode,
  };
}

const MARK: Record<Verdict, string> = {
  SUPPORTED: '[OK]',
  CONTRADICTED: '[!!]',
  UNVERIFIED: '[??]',
  MIXED: '[~~]',
  UNCHECKED: '[--]',
};

/**
 * The word a person reads for a claim: the engine's verdict, never "VERIFIED"
 * (a supported claim is supported by the sources found, not proven; EP4
 * Amendment 2). A claim whose check never ran reads NOT CHECKED.
 */
export function guardLabel(c: Pick<GuardClaim, 'verdict' | 'status'>): string {
  if (c.verdict === 'UNCHECKED') return 'NOT CHECKED';
  return (c.status ?? c.verdict).toUpperCase();
}

function checkedByLine(p: AuditTrail['provenance']): string | null {
  if (!p) return null;
  const via = p.retriever ? `, sources from ${p.retriever} at ${p.retrievedAt ?? p.verifiedAt}` : '';
  return `checked by ${p.provider} (${p.model}) at ${p.verifiedAt}${via}`;
}

function truncate(s: string, n: number): string {
  const flat = s.replace(/\s+/g, ' ').trim();
  return flat.length <= n ? flat : `${flat.slice(0, n - 1)}…`;
}

/** Render the human-readable verdict table. */
export function formatGuardReport(report: GuardReport, failOn?: FailOn): string {
  const lines: string[] = [];
  if (report.notice) lines.push(report.notice, '');
  lines.push('=== FAULTLINE GUARD ===');
  lines.push(`Provider:     ${report.provider}`);
  lines.push(`Overall Risk: ${report.overallRisk.toUpperCase()}`);
  lines.push(`Claims:       ${report.claimsTotal}`);
  lines.push('');

  if (report.claims.length === 0) {
    lines.push('  No verifiable factual claims were found in this text.');
    lines.push('');
  } else {
    for (const c of report.claims) {
      lines.push(`  ${MARK[c.verdict]} ${guardLabel(c).padEnd(12)} ${truncate(c.claim, 88)}`);
      if (c.note) lines.push(`       ${truncate(c.note, 96)}`);
      if (c.evidence_url) lines.push(`       source: ${c.evidence_url}`);
      const checked = checkedByLine(c.audit.provenance);
      if (checked) lines.push(`       ${checked}`);
      if (c.verdict === 'UNCHECKED' && c.unchecked_reason === 'provider_error') {
        lines.push('       NOT CHECKED — the provider errored. This is not a verdict.');
      }
      if (c.verdict === 'UNCHECKED' && c.unchecked_reason === 'provider_out_of_credits') {
        lines.push('       NOT CHECKED — the provider account is out of credits. Re-running will not help until it has credits. This is not a verdict.');
      }
      if (c.verdict === 'UNCHECKED' && c.unchecked_reason === 'provider_unparseable') {
        lines.push("       NOT CHECKED — the provider's reply could not be read. This is not a verdict.");
      }
      if (c.verdict === 'UNCHECKED' && c.unchecked_reason === 'output_truncated') {
        lines.push("       NOT CHECKED — the provider's reply was cut off at its output limit. This is not a verdict.");
      }
    }
    lines.push('');
  }

  if (report.degraded) {
    lines.push(
      `! DEGRADED — ${report.uncheckedCount} claim(s) could not be checked. ` +
        'Unchecked is not the same as clean; this text was not fully verified.',
    );
  }

  if (!failOn) {
    lines.push('Advisory mode — exit 0 regardless of verdicts. Use --fail-on to gate.');
  } else if (report.exitCode === 0) {
    lines.push(`✓ Gate PASSED (--fail-on ${failOn}).`);
  } else if (report.failureReason === 'degraded') {
    lines.push(
      `✗ Gate FAILED (--fail-on ${failOn}) — verification was degraded, so the result ` +
        'cannot be trusted. The gate fails closed rather than passing unchecked claims.',
    );
  } else {
    // Each count names the verdict word and, in brackets, the --fail-on word it tripped.
    const names = report.tripped.map((t) => `${guardLabel(t)} (${t.verdict.toLowerCase()})`);
    const counts = [...new Set(names)].map((v) => `${names.filter((n) => n === v).length} ${v}`);
    lines.push(`✗ Gate FAILED (--fail-on ${failOn}) — ${counts.join(', ')}.`);
  }

  return lines.join('\n');
}

/** Machine-readable form, for CI steps and hooks that parse rather than read. */
export function formatGuardJson(report: GuardReport, failOn?: FailOn): string {
  const synthetic = report.provider === 'Mock Provider';
  return JSON.stringify(
    {
      ...(synthetic ? { synthetic: true, note: 'Made up by the practice provider (mock). Nothing was checked.' } : {}),
      provider: report.provider,
      overall_risk: report.overallRisk,
      claims_total: report.claimsTotal,
      degraded: report.degraded,
      unchecked_count: report.uncheckedCount,
      fail_on: failOn ?? null,
      gate_passed: report.exitCode === 0,
      failure_reason: report.failureReason ?? null,
      claims: report.claims.map((c) => ({
        claim: c.claim,
        verdict: c.verdict,
        real_verdict: !synthetic && hasVerdict(c),
        evidence_url: c.evidence_url ?? null,
        evidence_urls: c.evidence_urls,
        note: c.note,
        unchecked_reason: c.unchecked_reason ?? null,
        status: c.status,
        provenance: c.audit.provenance,
        sources: c.audit.sources,
        independent_evidence: c.audit.independentEvidence,
      })),
    },
    null,
    2,
  );
}

/**
 * Read piped stdin.
 *
 * Resolves to '' when stdin is a TTY — that means nothing was piped, and the
 * caller should say so rather than hang waiting for input that will not come.
 */
export function readStdin(stream: NodeJS.ReadStream = process.stdin): Promise<string> {
  if (stream.isTTY) return Promise.resolve('');
  return new Promise((resolve, reject) => {
    let data = '';
    stream.setEncoding('utf-8');
    stream.on('data', (chunk) => {
      data += chunk;
    });
    stream.on('end', () => resolve(data));
    stream.on('error', reject);
  });
}
