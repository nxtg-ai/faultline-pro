import { abstainWithoutSource, guardVerdict, type BillingSummary } from '@nxtg/faultline/lib/verdict-guard.js';
import { claimsFrom, packedClaims } from '../lib/text-reader.js';
import { PackedJson } from '../lib/packed-json.js';
import { places, placesFor, type Place } from './places.js';
import { BusyError } from '../lib/extraction-failure.js';
import { factsOf, PackedResult, PackedVerdict, unpacked, type VerdictFacts } from './packed-verdicts.js';
import { appendFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { ApiErrorReason, Claim, VerificationResult } from '@nxtg/faultline/types.js';
import { RECHECK_REFUSALS, recheckRefusalText } from '@nxtg/faultline/lib/recheck-allowance.js';
import {
  partitionForFullScan,
  unitAccounting,
  type FullScanResult,
  type UnitAccounting,
} from '@nxtg/faultline/cli/scan.js';
import type { ManagedScanCostEvent } from './costs.js';
import { PROVIDER_BUDGET_EXHAUSTED, providerBudgetRefuses } from '../plugins/provider-spend-cap.js';
import { registerAcceptedWork } from '../lib/payer-binding.js';
import { getClaimMeter, isClaimLedgerUnavailable, isClaimMeterEnabled } from './claim-meter.js';
import { jobRecordScanId } from '../lib/claim-meter.js';
import { appendOnFreshLine, fsTruncate, readCompleteLines, repairFragmentTail, type LedgerAppend, type LedgerTruncate } from './jsonl-tail.js';

/**
 * full-scan-jobs.ts — estimates, jobs, the run queue and the terminal-job ledger
 * behind `/scan/full/*` ("deep scan" in product copy, GoPMO 1.18.11.3.12).
 *
 * Contract: docs/design/2026-10-13-full-scan-api.md §3–§5.
 *
 * ESTIMATES live in memory for 30 minutes. They hold the extracted claims, so a
 * job verifies exactly what the user was priced for (no second extraction).
 *
 * JOBS live in memory while the process lives. A finished one stays for an hour after its
 * owner fetched the result whole, and for 24 hours after its end when nobody came. At most
 * FAULTLINE_FULL_MAX_RUNNING run at once; the rest wait as `queued`.
 *
 * MEMORY: estimates, waiting jobs, verdicts and results are kept as compressed JSON. An
 * estimate takes a place in places.quotes, a job one in places.results for each hundred
 * facts begun, from its start until its result ends (places.ts). Only time ends either:
 * nothing promised is dropped to make room. When a result ends, the claims its owner was
 * never shown are cancelled (cancelUnseen), and once at the start of the process for the
 * jobs a restart ended (cancelAfterRestart).
 *
 * THE LEDGER (append-only JSONL on the faultline_ledgers volume, like
 * provider-spend.ts) receives one row per terminal job, so a deploy between a job
 * finishing and faultline-web settling it does not turn a served job into
 * `job_lost`. A row carries counts, units, unserved claim ids and fw's request
 * ids (Idempotency-Key, estimate id, so a replayed start after a restart still
 * returns its job): NO scan
 * result, claim text, input text or source URL is ever written (user content, and
 * Google's grounding terms forbid caching grounded output), and NO user-ref (it
 * lives in memory only while a job is active, to enforce one job per user).
 *
 * The ledger also receives SERVED MARKS: when a poll or stop returns a metered
 * job's committed verdicts to its owner, the claim ids returned are appended
 * (`kind: 'served'`, job id, key id, claim ids, time) before the response is
 * sent. A restart keeps them, so a job that reads job_lost, or a finished job
 * whose result is gone, voids only the claims its owner was never shown.
 *
 * And a STARTED LINE (`kind: 'started'`: job id, key id, time) before a job is accepted:
 * so a job that ran at a restart is known afterwards.
 *
 * TAIL RULE (N1, jsonl-tail.ts, shared with the claim meter). A line counts only
 * once its newline landed: hydration reads complete lines only, so a mark torn
 * short of its newline is never read as shown and its claim stays voidable. A
 * failed append is cut back (or, failing that, the next append spoils the fragment
 * with '#\n'), and on boot a fragment an earlier process left is cut back before
 * anything is written, so no later append ever completes a torn mark.
 *
 * Units: a fact claim is SERVED when its verdict is billable (isBillableVerdict:
 * supported, contradicted or mixed, with at least one source, a retriever the
 * engine bound, and no apiError). It is unserved when the provider failed after
 * the engine's retries (apiError, with the provider's reason), when its check
 * gave no billable verdict ('unverified', zero sources, or no engine retriever:
 * reason 'no_sourced_verdict'), or when it never
 * started ('not_attempted'). served = ceil(served / 8); refund = charged - served.
 */

type Tier = ManagedScanCostEvent['tier'];

/** How long an estimate (and its extracted claims) is held. */
export const ESTIMATE_TTL_MS = 30 * 60_000;
/** How long a finished job's result waits for its owner, from the job's end; later its id reads as `410 job_expired`. */
export const JOB_RETENTION_MS = 24 * 3_600_000;
/** How long it stays after its owner has fetched it whole. */
export const FETCHED_RETENTION_MS = 3_600_000;
/** How long started lines and served marks count, from the creation of their job: longer than any result is held. */
const MARKS_MS = 48 * 3_600_000;
/** The window of ledger rows kept in memory for the admin refund-rate report. */
export const REFUND_WINDOW_DAYS = 7;
/** A refund rate above this raises `fullScanRefunds.alert` (emma-soul condition 4). */
export const REFUND_ALERT_RATE = 0.10;

const DEFAULT_MAX_RUNNING = 8;
/** Hundreds of facts at work at the same time, in all running jobs together. */
const MAX_RUNNING_HUNDREDS = 80;
/** A job that waited this long is passed by no smaller one. */
const PASSED_MS = 10 * 60_000;
const DEFAULT_LEDGER_PATH = '/var/log/faultline/full-scan-jobs.jsonl';
const PRUNE_INTERVAL_MS = 60_000;
/** A job id stamped this far in the future is not one we issued. */
const CLOCK_SKEW_MS = 60_000;

const JOB_ID_PATTERN = /^fsj_([0-9a-z]{1,11})_[0-9a-f]{32}$/;

export type FullScanJobStatus = 'queued' | 'running' | 'done' | 'stopped' | 'failed';
export type TerminalStatus = 'done' | 'stopped' | 'failed';

/**
 * Why a fact claim was not served. The engine's error reasons, 'no_sourced_verdict'
 * (the check ran but gave no billable verdict: 'unverified', no source, or no
 * retriever the engine bound), and
 * 'not_attempted', 'provider_budget_exhausted' (the job waited in the queue
 * and the provider spend gate refused it before it started), and 'key_revoked'
 * (the job waited in the queue and its metered key was disabled, expired or
 * deleted before it started), and 'ledger_unavailable' (the claim's usage row
 * could not be written, so its verdict was never recorded or shown, and the job
 * started no further claim), and 'recheck_limit_reached' / 'recheck_not_recorded'
 * (a coverage re-check the key's free re-check allowance refused: not checked,
 * no provider call; lib/recheck-allowance.ts).
 */
export type UnservedReason = ApiErrorReason | 'no_sourced_verdict' | 'not_attempted' | typeof PROVIDER_BUDGET_EXHAUSTED | 'key_revoked' | 'ledger_unavailable'
  | 'recheck_limit_reached' | 'recheck_not_recorded';
export const UNSERVED_REASONS: readonly UnservedReason[] = [
  'rate_limited', 'provider_out_of_credits', 'provider_unavailable', 'timeout', 'provider_error', 'provider_unparseable', 'output_truncated',
  'no_sourced_verdict', 'not_attempted', PROVIDER_BUDGET_EXHAUSTED, 'key_revoked', 'ledger_unavailable',
  'recheck_limit_reached', 'recheck_not_recorded',
];

export interface UnservedClaim {
  claimId: string;
  reason: UnservedReason;
}

/** One fact claim's state in a job, in extraction order. */
export interface ClaimProgress {
  claimId: string;
  status: 'pending' | 'served' | 'unserved';
  reason?: UnservedReason;
  /** The VerificationResult as it landed (also on an apiError claim, which carries apiError). */
  verdict?: VerificationResult;
}

/** What a job works from, as it is kept until the job runs. */
export interface PackedInput {
  text: PackedJson<string>;
  /** Every extracted claim (packedClaims). */
  claims: PackedJson;
  /** Fact claim ids in extraction order. */
  factIds: PackedJson<string[]>;
}

export interface FullScanEstimate {
  estimateId: string;
  keyId: string;
  userRef: string;
  provider: string;
  createdAt: number;
  expiresAt: number;
  /** Its place in places.quotes, until it is used or ends. */
  place: Place;
  factClaims: number;
  notCheckable: number;
  units: number;
  /** The extracted claims and input; released to the job that starts from this estimate. */
  input?: PackedInput;
  /** Set once a job started from this estimate. */
  startedBy?: { idempotencyKey: string; jobId: string };
}

export interface FullScanJob {
  jobId: string;
  keyId: string;
  /** In memory only, and only while the job is queued or running. */
  userRef: string | null;
  /** Whose share its places count against (lib/person.ts). In memory only. */
  person?: string;
  estimateId: string;
  idempotencyKey: string;
  createdAt: number;
  provider: string;
  tier: Tier;
  /**
   * The provider spend gate's tier (from resolveSpendCapTier), checked again when
   * the job leaves the queue. Not `tier`: that one reads a server-key call with no
   * header as enterprise. Never part of a response or a ledger row.
   */
  spendCapTier: Tier;
  /** Why a job that never started was failed; its claims carry this reason instead of not_attempted. */
  refusedReason?: UnservedReason;
  factClaims: number;
  /** Units charged at the estimate. Never recomputed. */
  charged: number;
  /** Released when the job runs (openInput) or ends. */
  input?: PackedInput;
  /** Fact claim ids in extraction order, aligned with `verdicts`; packed while the job waits. */
  factIds: string[] | PackedJson<string[]>;
  /** Verdict per fact position; undefined until it lands. */
  verdicts: Array<PackedVerdict | VerificationResult | undefined>;
  /** Its places in places.results. */
  place: Place;
  /** When its owner first had the finished job whole. */
  fetchedAt?: number;
  status: FullScanJobStatus;
  controller: AbortController;
  result?: PackedResult | FullScanResult;
  finishedAt?: string;
  /** Set at finish: whether the terminal row reached the ledger, so a restart keeps it. */
  durable?: boolean;
  /**
   * Called once when the job reaches a terminal status. Every terminal path
   * runs through `finish`, including a job the queue finishes without running.
   */
  onTerminal?: (job: FullScanJob) => void;
  /**
   * Called with each verdict as it lands, after the verdict guard and before the
   * verdict is stored, so before any GET, stop or result can show it: the claim
   * meter writes its usage row here. When the row cannot be written it throws
   * ClaimLedgerUnavailableError: the verdict is not stored, and the job starts
   * no further claim (`ledgerUnavailable`).
   */
  onVerdict?: (job: FullScanJob, index: number, verdict: VerificationResult) => void;
  /** Set when a verdict's usage row could not be written: that verdict and every later one are never recorded. */
  ledgerUnavailable?: boolean;
  /** True when the claim meter holds a reservation for this job (a metered key with the meter on). */
  metered?: boolean;
}

/** One terminal job on disk. Counts and ids only (see the header). */
export interface FullScanLedgerRow {
  jobId: string;
  keyId: string;
  /** fw's request ids: rebuild the replay map on boot. Absent on rows written before 2026-10-13's fix. */
  idempotencyKey?: string;
  estimateId?: string;
  status: TerminalStatus;
  finishedAt: string;
  factClaims: number;
  units: UnitAccounting;
  servedClaims: number;
  /** Served claims by verdict status (supported, contradicted, mixed). */
  verdicts: Record<string, number>;
  /** Unserved claims by reason. */
  reasons: Partial<Record<UnservedReason, number>>;
  unserved: UnservedClaim[];
  /**
   * Rows written before served marks (FullScanServedRow) only: when a GET first
   * returned this job's verdicts to its owner. Such a job is never voided. No
   * row is written with it now; served claims are recorded as served marks.
   */
  resultServedAt?: string;
}

/**
 * A served mark: these committed claims of a metered job were returned to its
 * owner by a poll or stop. Appended before that response is sent. Claim ids only.
 */
export interface FullScanServedRow {
  kind: 'served';
  jobId: string;
  keyId: string;
  claimIds: string[];
  servedAt: string;
}

/** A started job as a replayed POST /scan/full answers it (in memory or reloaded from the ledger). */
export interface StartedJob {
  jobId: string;
  estimateId: string;
  units: number;
  factClaims: number;
}

/** What GET /scan/full/:jobId returns. */
export interface FullScanJobView {
  jobId: string;
  status: FullScanJobStatus;
  factClaims: number;
  /** Fact claims with a billable verdict (served). */
  checked: number;
  /**
   * Fact claims whose check ran and failed (apiError). Never-started claims and
   * claims checked without a sourced verdict ('no_sourced_verdict') are not counted.
   */
  failed: number;
  progress: ClaimProgress[];
  unserved: UnservedClaim[];
  units: UnitAccounting;
  /**
   * False for a job reloaded from the ledger after a restart, for a failed job, and
   * for a job stopped because a usage row could not be written (it keeps no result;
   * any verdicts it recorded before that are still in `progress`): no result to serve.
   */
  resultAvailable: boolean;
  /**
   * Present with `result` when it has verifications: how many of its claims
   * were billed, how many were not, and why each was not (billingSummary),
   * computed from the result as served.
   */
  billing?: BillingSummary;
  /**
   * True once the job is terminal AND its row is on the ledger, so a restart keeps
   * it. False while queued or running, and for a terminal job whose ledger write
   * failed: a restart would then answer job_lost, so fw must settle on this terminal
   * answer, not wait (codex F12-1).
   */
  durable: boolean;
  result?: FullScanResult;
}

/** The admin refund-rate report (GET /usage, `fullScanRefunds`). */
export interface FullScanRefundSummary {
  days: number;
  jobs: number;
  unitsCharged: number;
  unitsRefunded: number;
  /** unitsRefunded / unitsCharged; 0 when nothing was charged. */
  refundRate: number;
  alert: boolean;
  reasons: Record<UnservedReason, number>;
  ledgerWriteFailures: number;
  /** True while new full-scan jobs are refused after a failed ledger write (the breaker). */
  admissionClosed: boolean;
}

export type JobLookup =
  | { kind: 'job'; job: FullScanJob }
  | { kind: 'row'; row: FullScanLedgerRow }
  | { kind: 'error'; statusCode: 404 | 410; error: 'job_not_found' | 'job_lost' | 'job_expired' };

const JOB_NOT_FOUND: JobLookup = { kind: 'error', statusCode: 404, error: 'job_not_found' };
const JOB_LOST: JobLookup = { kind: 'error', statusCode: 404, error: 'job_lost' };
const JOB_EXPIRED: JobLookup = { kind: 'error', statusCode: 410, error: 'job_expired' };

// ── Config ──────────────────────────────────────────────────────────────────

function positiveIntegerEnv(name: string, fallback: number): number {
  const n = Number((process.env[name] ?? '').trim());
  return Number.isInteger(n) && n >= 1 ? n : fallback;
}

/** Process-wide ceiling on running jobs. `FAULTLINE_FULL_MAX_RUNNING`, default 8. */
export function maxRunningJobs(): number {
  return positiveIntegerEnv('FAULTLINE_FULL_MAX_RUNNING', DEFAULT_MAX_RUNNING);
}

/** When the result of a finished job ends. The two times are settings only so that a test hour can shorten them. */
function endOfResult(job: Pick<FullScanJob, 'finishedAt' | 'fetchedAt'>): number {
  const unfetched = Date.parse(job.finishedAt ?? '') + positiveIntegerEnv('FAULTLINE_FULL_RESULT_MS', JOB_RETENTION_MS);
  return job.fetchedAt === undefined ? unfetched : job.fetchedAt + positiveIntegerEnv('FAULTLINE_FULL_FETCHED_MS', FETCHED_RETENTION_MS);
}

/** Where the terminal-job ledger lives. `FAULTLINE_FULL_JOBS_LEDGER` overrides. */
export function fullScanLedgerPath(): string {
  const raw = (process.env.FAULTLINE_FULL_JOBS_LEDGER ?? '').trim();
  return raw === '' ? DEFAULT_LEDGER_PATH : raw;
}

// ── Ids ─────────────────────────────────────────────────────────────────────

const hex32 = (): string => randomUUID().replace(/-/g, '');

/** `fsj_<base36 createdAt ms>_<32 hex>`: the age of any id we issued is derivable from the id. */
export function newJobId(now: number = Date.now()): string {
  return `fsj_${now.toString(36)}_${hex32()}`;
}

/** The creation time encoded in a job id, or null when it is not an id this API issued. */
export function jobIdCreatedAt(jobId: string, now: number = Date.now()): number | null {
  const match = JOB_ID_PATTERN.exec(jobId);
  if (!match) return null;
  const createdAt = parseInt(match[1], 36);
  return Number.isSafeInteger(createdAt) && createdAt <= now + CLOCK_SKEW_MS ? createdAt : null;
}

// ── Views (pure) ────────────────────────────────────────────────────────────

const isTerminal = (status: FullScanJobStatus): status is TerminalStatus =>
  status === 'done' || status === 'stopped' || status === 'failed';

const reasonOf = (verdict: VerdictFacts): UnservedReason => verdict.apiErrorReason ?? 'provider_error';

/** The job's fact claim ids, in the order of its verdicts. */
export function factIdsOf(job: Pick<FullScanJob, 'factIds'>): string[] {
  return job.factIds instanceof PackedJson ? job.factIds.value() : job.factIds;
}

/** What the counts need of the verdict at `index`; undefined until it lands. */
export function verdictFacts(job: Pick<FullScanJob, 'verdicts'>, index: number): VerdictFacts | undefined {
  const slot = job.verdicts[index];
  if (slot === undefined) return undefined;
  return slot instanceof PackedVerdict ? slot.facts : factsOf(slot).facts;
}

/**
 * A failed job served nothing (no result reached the caller), so every fact claim
 * is unserved: its own provider reason, `provider_error` when a verdict had landed
 * before the run threw, `not_attempted` when it never started.
 */
function failedClaim(claimId: string, facts: VerdictFacts | undefined, refusedReason?: UnservedReason): Omit<ClaimProgress, 'verdict'> {
  if (facts === undefined) return { claimId, status: 'unserved', reason: refusedReason ?? 'not_attempted' };
  return { claimId, status: 'unserved', reason: facts.apiError ? reasonOf(facts) : 'provider_error' };
}

/** Each fact claim's state. A verdict may stand in it packed (`unpacked` or `jsonStream` opens it). */
function claimProgress(job: FullScanJob): ClaimProgress[] {
  return factIdsOf(job).map((claimId, i): ClaimProgress => {
    // Guarded as recorded, or here: the GET view never serves a definite verdict without an openable source.
    const slot = job.verdicts[i];
    const seen = slot === undefined ? undefined : slot instanceof PackedVerdict ? { facts: slot.facts, verdict: slot.json as unknown as VerificationResult } : factsOf(slot);
    const { facts, verdict } = seen ?? {};
    const state = ((): Omit<ClaimProgress, 'verdict'> => {
      if (job.status === 'failed') return failedClaim(claimId, facts, job.refusedReason);
      if (facts === undefined) {
        if (!isTerminal(job.status)) return { claimId, status: 'pending' };
        return { claimId, status: 'unserved', reason: job.ledgerUnavailable === true ? 'ledger_unavailable' : 'not_attempted' };
      }
      if (facts.apiError) return { claimId, status: 'unserved', reason: reasonOf(facts) };
      // A re-check the key's allowance refused was never checked: it says why.
      if (facts.recheckNotChecked !== undefined) return { claimId, status: 'unserved', reason: facts.recheckNotChecked };
      if (!facts.billable) return { claimId, status: 'unserved', reason: 'no_sourced_verdict' };
      return { claimId, status: 'served' };
    })();
    return verdict === undefined ? state : { ...state, verdict };
  });
}

const unservedOf = (progress: ClaimProgress[]): UnservedClaim[] =>
  progress.flatMap((p) => (p.status === 'unserved' && p.reason ? [{ claimId: p.claimId, reason: p.reason }] : []));

const ranAndFailed = (unserved: UnservedClaim[]): number =>
  unserved.filter((u) => u.reason !== 'not_attempted' && u.reason !== 'no_sourced_verdict'
    && u.reason !== 'recheck_limit_reached' && u.reason !== 'recheck_not_recorded').length;

/** The GET view of a job held in memory. */
export function describeJob(job: FullScanJob): FullScanJobView {
  return unpacked(packedView(job));
}

/** As describeJob, with verdicts and result packed as the job keeps them: what jsonStream writes is the same. */
export function packedView(job: FullScanJob): FullScanJobView {
  const progress = claimProgress(job);
  const served = progress.filter((p) => p.status === 'served').length;
  const unserved = unservedOf(progress);
  const result = job.result !== undefined && (job.status === 'done' || job.status === 'stopped')
    ? (job.result instanceof PackedResult ? job.result : PackedResult.of(job.result, job.verdicts, factIdsOf(job)))
    : undefined;
  return {
    jobId: job.jobId,
    status: job.status,
    factClaims: job.factClaims,
    checked: served,
    failed: ranAndFailed(unserved),
    progress,
    unserved,
    units: unitAccounting(job.charged, served),
    // A job stopped by an unwritable usage row keeps no result (runFullScanJob).
    resultAvailable: job.status !== 'failed' && job.ledgerUnavailable !== true,
    durable: job.durable === true,
    ...(result !== undefined ? { result: result.members as unknown as FullScanResult } : {}),
    ...(result?.billing !== undefined ? { billing: result.billing } : {}),
  };
}

/**
 * True when a job recorded no verdict at all because a usage row could not be
 * written (its first append failed): it has nothing to serve, so poll and stop
 * answer 503 ledger_unavailable. A job that recorded verdicts before the failure
 * still serves them.
 */
export function recordedNothing(job: FullScanJob): boolean {
  return job.ledgerUnavailable === true && job.verdicts.every((v) => v === undefined);
}

/** The same for a job reloaded from the ledger: every fact claim unserved for ledger_unavailable. */
export function rowRecordedNothing(row: FullScanLedgerRow): boolean {
  return row.factClaims > 0 && row.servedClaims === 0 && row.unserved.length === row.factClaims
    && row.unserved.every((u) => u.reason === 'ledger_unavailable');
}

/** The GET view of a job reloaded from the ledger: no result, no per-claim verdicts. */
export function describeLedgerRow(row: FullScanLedgerRow): FullScanJobView {
  return {
    jobId: row.jobId,
    status: row.status,
    factClaims: row.factClaims,
    checked: row.servedClaims,
    failed: ranAndFailed(row.unserved),
    progress: [],
    unserved: row.unserved,
    units: row.units,
    resultAvailable: false,
    durable: true,
  };
}

function tally<T>(items: T[], keyOf: (item: T) => string): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const item of items) counts[keyOf(item)] = (counts[keyOf(item)] ?? 0) + 1;
  return counts;
}

/** The ledger row for a terminal job. Built from the view, so disk and GET cannot disagree. */
export function ledgerRowFor(job: FullScanJob & { status: TerminalStatus; finishedAt: string }): FullScanLedgerRow {
  const view = packedView(job);
  const servedVerdicts = view.progress.flatMap((p, i) => (p.status === 'served' ? [verdictFacts(job, i)!] : []));
  return {
    jobId: job.jobId,
    keyId: job.keyId,
    idempotencyKey: job.idempotencyKey,
    estimateId: job.estimateId,
    status: job.status,
    finishedAt: job.finishedAt,
    factClaims: job.factClaims,
    units: view.units,
    servedClaims: view.checked,
    verdicts: tally(servedVerdicts, (facts) => facts.status),
    reasons: tally(view.unserved, (u) => u.reason) as Partial<Record<UnservedReason, number>>,
    unserved: view.unserved,
  };
}

function parseServedRow(line: string): FullScanServedRow | null {
  try {
    const row = JSON.parse(line) as Partial<FullScanServedRow>;
    const valid = row.kind === 'served' && typeof row.jobId === 'string' && typeof row.keyId === 'string'
      && Array.isArray(row.claimIds) && row.claimIds.every((id) => typeof id === 'string');
    return valid ? (row as FullScanServedRow) : null;
  } catch {
    return null;
  }
}

interface StartedLine { kind: 'started'; jobId: string; keyId: string; startedAt: string }

function parseStartedLine(line: string): StartedLine | null {
  try {
    const row = JSON.parse(line) as Partial<StartedLine>;
    return row.kind === 'started' && typeof row.jobId === 'string' && typeof row.keyId === 'string' ? (row as StartedLine) : null;
  } catch {
    return null;
  }
}

function parseLedgerRow(line: string): FullScanLedgerRow | null {
  try {
    const row = JSON.parse(line) as Partial<FullScanLedgerRow> & { kind?: unknown };
    if (row.kind !== undefined) return null;
    const valid = typeof row.jobId === 'string' && typeof row.keyId === 'string'
      && (row.status === 'done' || row.status === 'stopped' || row.status === 'failed')
      && typeof row.finishedAt === 'string' && Array.isArray(row.unserved)
      && typeof row.units === 'object' && row.units !== null;
    return valid ? (row as FullScanLedgerRow) : null;
  } catch {
    return null;
  }
}

// ── Run queue ───────────────────────────────────────────────────────────────

/** Runs one job to a terminal status. Must not reject; a rejection fails the job. */
export type FullScanJobRunner = (job: FullScanJob) => Promise<void>;

/** A queue with a ceiling on running jobs and on the facts they have together. First come, first served, but a smaller job may pass one that does not fit yet. */
class FullScanRunQueue {
  private readonly waiting: Array<{ job: FullScanJob; run: FullScanJobRunner; since: number }> = [];
  private running = 0;
  private hundreds = 0;

  constructor(
    private readonly onCrash: (job: FullScanJob) => void,
    /** Asked before a queued job starts; false finishes it unrun (see FullScanJobStore.refuseUnrun). */
    private readonly canStart: () => boolean = () => true,
    private readonly onRefused: (job: FullScanJob) => void = () => {},
  ) {}

  /**
   * The provider spend gate, asked again when a queued job would start: a job
   * admitted under the budget can wait for a slot until after it is spent.
   */
  private budgetRefuses(job: FullScanJob): boolean {
    return providerBudgetRefuses(job.spendCapTier);
  }

  enqueue(job: FullScanJob, run: FullScanJobRunner): void {
    this.waiting.push({ job, run, since: Date.now() });
    this.pump();
  }

  runningCount(): number {
    return this.running;
  }

  /** The first job that fits. One that has waited PASSED_MS is passed by none. */
  private next(): { job: FullScanJob; run: FullScanJobRunner } | undefined {
    for (let i = 0; i < this.waiting.length; i++) {
      const { job, since } = this.waiting[i];
      if (job.status !== 'queued') { this.waiting.splice(i--, 1); continue; } // stopped while waiting
      if (this.hundreds + placesFor(job.factClaims) <= MAX_RUNNING_HUNDREDS) return this.waiting.splice(i, 1)[0];
      if (Date.now() - since > PASSED_MS) return undefined;
    }
    return undefined;
  }

  private pump(): void {
    while (this.running < maxRunningJobs()) {
      const next = this.next();
      if (next === undefined) return;
      if (this.budgetRefuses(next.job)) next.job.refusedReason = PROVIDER_BUDGET_EXHAUSTED;
      if (next.job.refusedReason !== undefined || !this.canStart()) this.onRefused(next.job);
      else this.start(next.job, next.run);
    }
  }

  private start(job: FullScanJob, run: FullScanJobRunner): void {
    const hundreds = placesFor(job.factClaims);
    job.status = 'running';
    this.running += 1;
    this.hundreds += hundreds;
    run(job)
      .catch(() => this.onCrash(job))
      .finally(() => {
        this.running -= 1;
        this.hundreds -= hundreds;
        this.pump();
      });
  }
}

/** How the ledger is appended. Tests swap it to model a nearly full disk. */
const fsAppend: LedgerAppend = (path, data) => appendFileSync(path, data);
let appendLedger: LedgerAppend = fsAppend;

/**
 * Tests only: replace the ledger append (null restores the filesystem one). Used
 * to model a nearly full disk, where a one-byte write fits and a row does not,
 * which no real path in a test sandbox reproduces (/dev/full refuses both).
 */
export function setFullScanLedgerAppendForTests(fn: LedgerAppend | null): void {
  appendLedger = fn ?? fsAppend;
}

/** How the ledger is cut back after a failed append. Tests swap it to model a truncate that fails. */
let truncateLedger: LedgerTruncate = fsTruncate;

/** Tests only: replace the ledger truncate (null restores the filesystem one). */
export function setFullScanLedgerTruncateForTests(fn: LedgerTruncate | null): void {
  truncateLedger = fn ?? fsTruncate;
}

/** Size of the probe row that must reach the disk before admission reopens. */
const LEDGER_PROBE_BYTES = 8192;

function probeRow(): string {
  const head = JSON.stringify({ probe: 'ledger-writable', ts: new Date().toISOString(), pad: '' });
  return head.replace('"pad":""', `"pad":"${'0'.repeat(Math.max(0, LEDGER_PROBE_BYTES - head.length - 1))}"`) + '\n';
}

// ── Store ───────────────────────────────────────────────────────────────────

const scopeKey = (keyId: string, value: string): string => `${keyId}\u0000${value}`;

const personOfRef = (estimate: FullScanEstimate): string => scopeKey(estimate.keyId, estimate.userRef);

/** One person has a full share; at `soonest` a place comes back. Not finite: only running scans hold them. */
function tooManyOfOne(soonest: number): BusyError {
  const seconds = Number.isFinite(soonest) ? Math.max(1, Math.ceil((soonest - Date.now()) / 1000)) : 600;
  return new BusyError(seconds, 'You already have as many deep scans here as one person can. A quote ends after 30 minutes, a result one hour after you fetched it.');
}

/** Every place for `what` is taken; at `soonest` the first comes back. Not finite: only running scans hold them. */
function noPlaceFor(what: string, soonest: number): BusyError {
  const seconds = Number.isFinite(soonest) ? Math.max(1, Math.ceil((soonest - Date.now()) / 1000)) : 600;
  return new BusyError(seconds, `Every place for ${what} is taken. Try again in about ${Math.ceil(seconds / 60)} min.`);
}

function emptyReasons(): Record<UnservedReason, number> {
  return Object.fromEntries(UNSERVED_REASONS.map((r) => [r, 0])) as Record<UnservedReason, number>;
}

export interface NewEstimate {
  keyId: string;
  userRef: string;
  provider: string;
  claims: Claim[];
  text: string;
  factClaims: number;
  notCheckable: number;
  units: number;
}

class FullScanJobStore {
  private estimates = new Map<string, FullScanEstimate>();
  private jobs = new Map<string, FullScanJob>();
  /** (keyId, Idempotency-Key) → jobId, for jobs in memory and ledger rows issued under JOB_RETENTION_MS. */
  private idempotency = new Map<string, string>();
  /** (keyId, userRef) → jobId of the user's queued or running job. Memory only. */
  private activeByUser = new Map<string, string>();
  /** Terminal rows from the ledger (last REFUND_WINDOW_DAYS) plus this process's. */
  private ledgerRows = new Map<string, FullScanLedgerRow>();
  /** Jobs an earlier process started and never ended: job id → key id (started lines without a row). */
  private unfinished = new Map<string, string>();
  /** (keyId, jobId) → claim ids whose verdicts were returned to the owner (served marks on disk). */
  private served = new Map<string, Set<string>>();
  private writeFailures = 0;
  /** Jobs whose cancellation could not be written whole, with their key: tried again at each prune. */
  private readonly uncancelled = new Map<string, string>();
  /** Set when a failed append could not be cut back: the next append spoils the fragment first (jsonl-tail.ts). */
  private lineBroken = false;
  private pruneTimer: ReturnType<typeof setInterval> | null = null;
  private readonly queue = new FullScanRunQueue(
    (job) => this.finish(job, 'failed'),
    () => this.ledgerWritable(),
    (job) => this.finish(job, 'failed'),
  );
  /**
   * Open after any failed ledger write (codex F12-3, emma-soul al:d65d2e44c95f00d0):
   * new jobs get 503 and queued jobs finish unrun until a real non-empty probe
   * row reaches the disk. So the jobs exposed to a write failure are only those
   * already running when the first write failed (at most FAULTLINE_FULL_MAX_RUNNING).
   */
  private breakerOpen = false;

  constructor(now: number = Date.now()) {
    this.hydrate(now);
    this.ensurePruneTimer();
  }

  // Estimates

  /**
   * A place for an estimate, taken before its text is read. Throws BusyError when `person`
   * has a share of estimates already, or a deep scan of `facts` facts would find no place.
   */
  placeForEstimate(person: string | undefined, facts: number): Place {
    this.assertRoomForResult(person, facts);
    const place = places.quotes.take(1, person);
    if (place !== undefined) return place;
    const own = places.quotes.full(1, person) === 'share';
    const soonest = Math.min(...[...this.estimates.values()].filter((e) => e.startedBy === undefined && (!own || personOfRef(e) === person)).map((e) => e.expiresAt));
    throw own ? tooManyOfOne(soonest) : noPlaceFor('the price of a deep scan', soonest);
  }

  private assertRoomForResult(person: string | undefined, facts: number): void {
    this.prune();
    const full = places.results.full(placesFor(facts), person);
    if (full === undefined) return;
    const ends = [...this.jobs.values()].filter((job) => isTerminal(job.status) && (full === 'all' || job.person === person)).map(endOfResult);
    throw full === 'all' ? noPlaceFor('the result of a deep scan', Math.min(...ends)) : tooManyOfOne(Math.min(...ends));
  }

  /** Hold an estimate in `place` (placeForEstimate). */
  createEstimate({ claims, text, ...rest }: NewEstimate, place: Place, now: number = Date.now()): FullScanEstimate {
    const input: PackedInput = {
      text: PackedJson.of(text),
      claims: packedClaims(claims),
      factIds: PackedJson.of(partitionForFullScan(claims).facts.map((c) => c.id)),
    };
    const estimate: FullScanEstimate = { ...rest, estimateId: `fse_${hex32()}`, createdAt: now, expiresAt: now + ESTIMATE_TTL_MS, place, input };
    this.estimates.set(estimate.estimateId, estimate);
    return estimate;
  }

  /** The result ends. From here on the job is answered from its ledger row, and what its owner was never shown is not billed. */
  private forgetJob(job: FullScanJob): void {
    this.jobs.delete(job.jobId);
    job.place.free();
    this.cancelUnseen(job.jobId, job.keyId);
  }

  /**
   * Cancel the usage rows of a job's verdicts that its owner was never shown and can never
   * see now. A claim a poll or stop returned (served marks) stays billed, and a row that was
   * cancelled is not cancelled again. With the meter off nothing is written.
   */
  cancelUnseen(jobId: string, keyId: string): void {
    if (!isClaimMeterEnabled()) return;
    const scanId = jobRecordScanId(jobId);
    const shown = this.servedClaimIds(jobId, keyId);
    getClaimMeter().voidScan(keyId, scanId, new Date(), shown);
    if (getClaimMeter().openUsage(keyId, scanId, shown).length > 0) this.uncancelled.set(jobId, keyId);
    else this.uncancelled.delete(jobId);
  }

  /**
   * Once, at the start of the process: the results of every earlier job are gone. Only jobs
   * of the last 48 hours are looked at, for which every served mark was read back.
   */
  cancelAfterRestart(now: number = Date.now()): void {
    const recent = (jobId: string): boolean => now - (jobIdCreatedAt(jobId, now) ?? 0) <= MARKS_MS;
    for (const [jobId, keyId] of this.unfinished) this.cancelUnseen(jobId, keyId);
    this.unfinished.clear();
    for (const row of this.ledgerRows.values()) {
      if (recent(row.jobId) && row.resultServedAt === undefined && !this.jobs.has(row.jobId)) this.cancelUnseen(row.jobId, row.keyId);
    }
  }

  /** The estimate, or undefined when unknown or past its 30 minutes. */
  getEstimate(estimateId: string, now: number = Date.now()): FullScanEstimate | undefined {
    const estimate = this.estimates.get(estimateId);
    if (estimate && estimate.expiresAt <= now) {
      this.dropEstimate(estimate);
      return undefined;
    }
    return estimate;
  }

  private dropEstimate(estimate: FullScanEstimate): void {
    estimate.place.free();
    this.estimates.delete(estimate.estimateId);
  }

  // Jobs

  /**
   * The job a (key, Idempotency-Key) already started, from memory or, after a
   * restart, from its ledger row. A job that was running at a restart has no row,
   * so its replay finds nothing (and GET on its id answers job_lost).
   */
  jobForIdempotencyKey(keyId: string, idempotencyKey: string): StartedJob | undefined {
    const jobId = this.idempotency.get(scopeKey(keyId, idempotencyKey));
    if (jobId === undefined) return undefined;
    const job = this.jobs.get(jobId);
    if (job) return { jobId, estimateId: job.estimateId, units: job.charged, factClaims: job.factClaims };
    const row = this.ledgerRows.get(jobId);
    if (!row || row.estimateId === undefined) return undefined;
    return { jobId, estimateId: row.estimateId, units: row.units.charged, factClaims: row.factClaims };
  }

  /** True when `keyId` has a full-scan job that is queued or running. */
  hasOpenJobFor(keyId: string): boolean {
    for (const job of this.jobs.values()) {
      if (job.keyId === keyId && (job.status === 'queued' || job.status === 'running')) return true;
    }
    return false;
  }

  activeJobFor(keyId: string, userRef: string): FullScanJob | undefined {
    const jobId = this.activeByUser.get(scopeKey(keyId, userRef));
    return jobId === undefined ? undefined : this.jobs.get(jobId);
  }

  /** The places a deep scan of `facts` facts takes until its result ends. Throws BusyError when they are not there. */
  placeForJob(person: string | undefined, facts: number): Place {
    this.assertRoomForResult(person, facts);
    return places.results.take(placesFor(facts), person)!;
  }

  /** Write down that this job starts, before anything is spent on it. False: it cannot be written, and the job must not start. */
  recordStarted(jobId: string, keyId: string, now: Date = new Date()): boolean {
    const line: StartedLine = { kind: 'started', jobId, keyId, startedAt: now.toISOString() };
    return this.append(JSON.stringify(line) + '\n');
  }

  /**
   * Create a queued job from an estimate. The estimate's claims and text move to
   * the job (no second extraction), and the estimate is marked used. `place` comes from
   * placeForJob, `jobId` was written to the ledger before (recordStarted).
   */
  startJob(
    estimate: FullScanEstimate,
    opts: { jobId: string; idempotencyKey: string; tier: Tier; spendCapTier: Tier; person?: string; place: Place },
    now: number = Date.now(),
  ): FullScanJob {
    const job: FullScanJob = {
      jobId: opts.jobId,
      keyId: estimate.keyId,
      userRef: estimate.userRef,
      person: opts.person,
      estimateId: estimate.estimateId,
      idempotencyKey: opts.idempotencyKey,
      createdAt: now,
      provider: estimate.provider,
      tier: opts.tier,
      spendCapTier: opts.spendCapTier,
      factClaims: estimate.factClaims,
      charged: estimate.units,
      input: estimate.input,
      factIds: estimate.input?.factIds ?? [],
      verdicts: new Array(estimate.factClaims).fill(undefined),
      place: opts.place,
      status: 'queued',
      controller: new AbortController(),
    };
    // The job has the claims now; the estimate itself is held on, to answer estimate_used.
    estimate.input = undefined;
    estimate.place.free();
    estimate.startedBy = { idempotencyKey: opts.idempotencyKey, jobId: job.jobId };
    this.jobs.set(job.jobId, job);
    this.idempotency.set(scopeKey(job.keyId, job.idempotencyKey), job.jobId);
    this.activeByUser.set(scopeKey(job.keyId, estimate.userRef), job.jobId);
    return job;
  }

  /** The job's text and claims, for the run that starts now. The job keeps them no longer. */
  openInput(job: FullScanJob): { text: string; claims: Claim[] } {
    const input = job.input;
    job.factIds = factIdsOf(job);
    job.input = undefined;
    return input === undefined ? { text: '', claims: [] } : { text: input.text.value(), claims: claimsFrom(input.claims) };
  }

  enqueue(job: FullScanJob, run: FullScanJobRunner): void {
    this.queue.enqueue(job, run);
  }

  runningCount(): number {
    return this.queue.runningCount();
  }

  /** Record a verdict as it lands (index = position among the job's fact claims). */
  recordVerdict(job: FullScanJob, index: number, verdict: VerificationResult): void {
    if (isTerminal(job.status) || job.ledgerUnavailable === true) return;
    // Shape first, on the verdict as given: a malformed verdict (any source entry without a
    // string uri included) is stored as an unserved provider error (refunded), never as given.
    // Only a well-formed verdict then has unopenable sources dropped, and a definite verdict
    // left with none is stored as unverified.
    const claimId = factIdsOf(job)[index] ?? verdict?.claimId ?? '';
    // A re-check the key's allowance refused is not a verdict (status skipped, no provider
    // call): it is stored as the engine's fixed refusal, rebuilt from its reason alone.
    const refused = verdict?.coverageRecheck === true ? verdict.recheckNotChecked : undefined;
    const guarded = refused !== undefined && (RECHECK_REFUSALS as readonly string[]).includes(refused)
      ? { claimId, status: 'skipped' as const, explanation: recheckRefusalText(refused), sources: [], coverageRecheck: true, recheckNotChecked: refused }
      : abstainWithoutSource(guardVerdict(verdict, claimId));
    // Recorded before it is stored: a verdict whose usage row cannot be written is never shown.
    try {
      job.onVerdict?.(job, index, guarded);
    } catch (err) {
      if (!isClaimLedgerUnavailable(err)) throw err;
      job.ledgerUnavailable = true;
      job.controller.abort();
      return;
    }
    const packed = PackedVerdict.of(guarded);
    job.verdicts[index] = packed;
  }

  /**
   * Stop a job. A queued job is stopped at once; a running one starts no new claim
   * and is finished as 'stopped' by its runner when the claims in flight return.
   * A terminal job is left unchanged.
   */
  stop(job: FullScanJob): void {
    if (isTerminal(job.status)) return;
    job.controller.abort();
    if (job.status === 'queued') this.finish(job, 'stopped');
  }

  /** Move a job to a terminal status once, release its inputs and user-ref, and ledger it. */
  finish(job: FullScanJob, status: TerminalStatus, result?: FullScanResult, fromLanded = false): void {
    if (isTerminal(job.status)) return;
    job.status = status;
    job.finishedAt = new Date().toISOString();
    if (result && status !== 'failed') {
      const packed = PackedResult.of(result, job.verdicts, factIdsOf(job), fromLanded);
      job.result = packed;
    }
    if (job.userRef !== null) {
      const key = scopeKey(job.keyId, job.userRef);
      if (this.activeByUser.get(key) === job.jobId) this.activeByUser.delete(key);
      job.userRef = null;
    }
    job.input = undefined;
    if (Array.isArray(job.factIds)) job.factIds = PackedJson.of(job.factIds);
    job.durable = this.persist(ledgerRowFor(job as FullScanJob & { status: TerminalStatus; finishedAt: string }));
    const onTerminal = job.onTerminal;
    job.onTerminal = undefined;
    try {
      onTerminal?.(job);
    } catch {
      // A failing hook never changes the job's terminal status.
    }
  }

  /**
   * Record, durably, that these committed claims of a metered job are being
   * returned to its owner. Call before the response is sent: only claim ids not
   * already marked are appended, as one served mark. Returns false when the mark
   * could not be written (the caller must not return the verdicts). Only a
   * metered job can be voided, so another job needs no mark and returns true.
   */
  markClaimsServed(job: FullScanJob, claimIds: string[], now: Date = new Date()): boolean {
    if (job.metered !== true) return true;
    const key = scopeKey(job.keyId, job.jobId);
    const marked = this.served.get(key) ?? new Set<string>();
    const fresh = [...new Set(claimIds)].filter((id) => !marked.has(id));
    if (fresh.length === 0) return true;
    const row: FullScanServedRow = { kind: 'served', jobId: job.jobId, keyId: job.keyId, claimIds: fresh, servedAt: now.toISOString() };
    // The shared tail rule (jsonl-tail.ts): a failed attempt is cut back or spoiled, never
    // completed by a later append, so a mark counts only when its own newline landed.
    if (!this.append(JSON.stringify(row) + '\n')) return false;
    for (const id of fresh) marked.add(id);
    this.served.set(key, marked);
    return true;
  }

  /** The claim ids of `keyId`'s job `jobId` that a poll or stop returned to the owner (from served marks). */
  servedClaimIds(jobId: string, keyId: string): ReadonlySet<string> {
    return this.served.get(scopeKey(keyId, jobId)) ?? new Set<string>();
  }

  /**
   * Find a job for its owner. Another key's job answers exactly like an id we
   * never issued, so a job id never leaks across keys.
   */
  lookup(jobId: string, keyId: string, now: number = Date.now()): JobLookup {
    const held = this.jobs.get(jobId);
    if (held && isTerminal(held.status) && endOfResult(held) <= now) this.forgetJob(held);
    const job = this.jobs.get(jobId);
    if (job) return job.keyId === keyId ? { kind: 'job', job } : JOB_NOT_FOUND;
    const createdAt = jobIdCreatedAt(jobId, now);
    const row = this.ledgerRows.get(jobId);
    if (row && row.keyId !== keyId) return JOB_NOT_FOUND;
    if (createdAt === null) return JOB_NOT_FOUND;
    if (now - (row === undefined ? createdAt : Date.parse(row.finishedAt)) > JOB_RETENTION_MS) return JOB_EXPIRED;
    return row ? { kind: 'row', row } : JOB_LOST;
  }

  // Ledger

  /**
   * Append a terminal row, retrying once. A failed write never fails the job: the
   * row still answers GET and the refund report in this process, GET says
   * `durable: false`, and the count surfaces on admin GET /usage (the hourly check
   * alerts on it). Returns whether the row reached the disk.
   */
  private persist(row: FullScanLedgerRow): boolean {
    this.ledgerRows.set(row.jobId, row);
    return this.append(JSON.stringify(row) + '\n');
  }

  /** Append one line, retrying once. A failure is counted and opens the breaker. */
  private append(line: string): boolean {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (this.appendOnce(line)) return true;
    }
    this.writeFailures += 1;
    this.breakerOpen = true;
    return false;
  }

  /**
   * One append under the shared tail rule (jsonl-tail.ts): after a broken line the
   * fragment is spoiled first; a failed append is cut back, or leaves the ledger
   * line broken. True when every byte reached the file.
   */
  private appendOnce(data: string): boolean {
    const path = fullScanLedgerPath();
    try {
      const dir = dirname(path);
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    } catch {
      return false;
    }
    const result = appendOnFreshLine(path, data, this.lineBroken, appendLedger, truncateLedger);
    this.lineBroken = result.lineBroken;
    return result.ok;
  }

  /**
   * Reload terminal rows from the last REFUND_WINDOW_DAYS. GET answers only those
   * under JOB_RETENTION_MS (older ids read as job_expired); the rest feed the
   * refund-rate report. Unparseable rows are skipped. Only newline-terminated lines
   * are read (N1): a fragment a failed append left is never a row or a served mark.
   * Then, before anything is written, that fragment is cut back to the last
   * complete line, or the ledger starts line broken (jsonl-tail.ts).
   */
  private hydrate(now: number): void {
    const path = fullScanLedgerPath();
    const horizon = now - REFUND_WINDOW_DAYS * 86_400_000;
    for (const line of readCompleteLines(path)) {
      if (line.trim() === '') continue;
      const mark = parseServedRow(line);
      if (mark) {
        this.hydrateServed(mark, now);
        continue;
      }
      const started = parseStartedLine(line);
      if (started) {
        if (now - (jobIdCreatedAt(started.jobId, now) ?? 0) <= MARKS_MS) this.unfinished.set(started.jobId, started.keyId);
        continue;
      }
      const row = parseLedgerRow(line);
      if (row) this.unfinished.delete(row.jobId);
      if (!row || Date.parse(row.finishedAt) < horizon) continue;
      this.ledgerRows.set(row.jobId, row);
      this.indexReplay(row, now);
    }
    this.lineBroken = repairFragmentTail(path, truncateLedger);
  }

  /** Keep a reloaded served mark as long as its job's result could be held. */
  private hydrateServed(mark: FullScanServedRow, now: number): void {
    const createdAt = jobIdCreatedAt(mark.jobId, now);
    if (createdAt === null || now - createdAt > MARKS_MS) return;
    const key = scopeKey(mark.keyId, mark.jobId);
    const marked = this.served.get(key) ?? new Set<string>();
    for (const id of mark.claimIds) marked.add(id);
    this.served.set(key, marked);
  }

  /** Map a reloaded row's (key, Idempotency-Key) to its job while the job id is answerable. */
  private indexReplay(row: FullScanLedgerRow, now: number): void {
    const createdAt = jobIdCreatedAt(row.jobId, now);
    if (typeof row.idempotencyKey !== 'string' || typeof row.estimateId !== 'string') return;
    if (createdAt === null || now - createdAt > JOB_RETENTION_MS) return;
    this.idempotency.set(scopeKey(row.keyId, row.idempotencyKey), row.jobId);
  }

  getWriteFailures(): number {
    return this.writeFailures;
  }

  /**
   * May a job start now? Asked by POST /scan/full (503 ledger_unavailable when
   * false) and before a queued job runs. Every answer is a real, non-empty write
   * to the ledger itself (codex F12-3: a zero-byte append succeeds on a full disk):
   *
   * - breaker closed: append one newline (skipped by hydrate). A failure opens it.
   * - breaker open: append a probe row padded to LEDGER_PROBE_BYTES, larger than a
   *   typical terminal row, so a nearly full disk does not reopen admission for one
   *   more job that cannot be recorded. Only that write closes the breaker. The
   *   probe row has no job id, so hydrate skips it.
   */
  ledgerWritable(): boolean {
    const payload = this.breakerOpen ? probeRow() : '\n';
    this.breakerOpen = !this.appendOnce(payload);
    return !this.breakerOpen;
  }

  /** True while new jobs are refused after a failed ledger write. */
  admissionClosed(): boolean {
    return this.breakerOpen;
  }

  /** Refunded units against charged units over the trailing `days`, from the ledger rows. */
  refundSummary(days: number = REFUND_WINDOW_DAYS, now: number = Date.now()): FullScanRefundSummary {
    const since = now - days * 86_400_000;
    const rows = [...this.ledgerRows.values()].filter((r) => Date.parse(r.finishedAt) >= since);
    const unitsCharged = rows.reduce((sum, r) => sum + r.units.charged, 0);
    const unitsRefunded = rows.reduce((sum, r) => sum + r.units.refund, 0);
    const reasons = emptyReasons();
    for (const row of rows) {
      for (const reason of UNSERVED_REASONS) reasons[reason] += row.reasons[reason] ?? 0;
    }
    const refundRate = unitsCharged > 0 ? unitsRefunded / unitsCharged : 0;
    return {
      days,
      jobs: rows.length,
      unitsCharged,
      unitsRefunded,
      refundRate,
      alert: refundRate > REFUND_ALERT_RATE,
      reasons,
      ledgerWriteFailures: this.writeFailures,
      admissionClosed: this.breakerOpen,
    };
  }

  // Memory bounds

  /** Drop expired estimates, results past their time (their unseen claims are cancelled), replay entries, marks and ledger rows. */
  prune(now: number = Date.now()): void {
    for (const estimate of [...this.estimates.values()]) {
      if (estimate.expiresAt <= now) this.dropEstimate(estimate);
    }
    for (const job of [...this.jobs.values()]) {
      if (isTerminal(job.status) && endOfResult(job) <= now) this.forgetJob(job);
    }
    // Before the marks go: without them a claim that was shown would be cancelled too.
    for (const [jobId, keyId] of [...this.uncancelled]) {
      if (now - (jobIdCreatedAt(jobId, now) ?? 0) <= MARKS_MS) this.cancelUnseen(jobId, keyId);
      else this.uncancelled.delete(jobId);
    }
    for (const [key, jobId] of [...this.idempotency]) {
      const createdAt = jobIdCreatedAt(jobId, now);
      if (createdAt === null || now - createdAt > JOB_RETENTION_MS) this.idempotency.delete(key);
    }
    for (const key of [...this.served.keys()]) {
      const createdAt = jobIdCreatedAt(key.slice(key.lastIndexOf('\u0000') + 1), now);
      if (createdAt === null || now - createdAt > MARKS_MS) this.served.delete(key);
    }
    const horizon = now - REFUND_WINDOW_DAYS * 86_400_000;
    for (const row of [...this.ledgerRows.values()]) {
      if (Date.parse(row.finishedAt) < horizon) this.ledgerRows.delete(row.jobId);
    }
  }

  ensurePruneTimer(): void {
    if (this.pruneTimer) return;
    this.pruneTimer = setInterval(() => this.prune(), PRUNE_INTERVAL_MS);
    this.pruneTimer.unref();
  }

  stopPruneTimer(): void {
    if (this.pruneTimer) clearInterval(this.pruneTimer);
    this.pruneTimer = null;
  }

  /** Free the places of everything held (the store is dropped). */
  freePlaces(): void {
    for (const estimate of this.estimates.values()) estimate.place.free();
    for (const job of this.jobs.values()) job.place.free();
  }

  /** Abort every active job (tests). Their runners still finish them on this instance. */
  abortActive(): void {
    for (const job of this.jobs.values()) {
      if (!isTerminal(job.status)) job.controller.abort();
    }
  }
}

let store: FullScanJobStore | null = null;

/** The process store. Built on first use, which reloads the ledger. */
export function getFullScanJobStore(): FullScanJobStore {
  if (!store) store = new FullScanJobStore();
  store.ensurePruneTimer();
  return store;
}

/** Stop the prune timer (server onClose). The next getFullScanJobStore() restarts it. */
export function stopFullScanJobPruning(): void {
  store?.stopPruneTimer();
}

/**
 * Drop the in-memory store (tests; or after changing the ledger path). Active
 * jobs are aborted. The ledger file is untouched, so the next getFullScanJobStore()
 * reloads its rows exactly as a restarted process would.
 */
export function resetFullScanJobStore(): void {
  store?.abortActive();
  store?.freePlaces();
  store?.stopPruneTimer();
  store = null;
}

export type { FullScanJobStore };

// A full-scan job queued or running is accepted work (lib/payer-binding.ts).
registerAcceptedWork('full-scan-jobs', (keyId) => getFullScanJobStore().hasOpenJobFor(keyId));
