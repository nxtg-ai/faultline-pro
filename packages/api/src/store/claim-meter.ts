import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, statSync, truncateSync } from 'node:fs';
import { dirname } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { isBillableVerdict, MAX_CLAIM_ID_LENGTH, VERDICT_STATUSES, type VerdictStatus } from '@nxtg/faultline/lib/verdict-guard.js';
import { currentMonth } from './provider-spend.js';

/**
 * claim-meter.ts — the append-only usage record and the per-key monthly claim cap.
 *
 * The billable unit is one claim with a billable verdict, as the engine's
 * isBillableVerdict (packages/cli/lib/verdict-guard.ts) decides: `supported`,
 * `contradicted` or `mixed`, at least one source, a `provenance.retriever` the
 * engine set, and no API error. An `unverified` verdict, a verdict with no
 * source or with no engine retriever, a provider error, a timeout, a failed
 * extraction, a refunded retry and a claim about the document itself produce
 * no row.
 *
 * THE LEDGER IS THE AUTHORITY, memory is the index (the provider-spend.ts
 * pattern). The file starts with one header line carrying `ledgerId`, written
 * when the first row is committed. Each later line is one row: a `usage` row
 * per committed claim, or a `void` row cancelling one usage row. The file is
 * read once per process, so a deploy cannot reset a key's month or reuse a seq.
 *
 * SEQ. Every row gets the next integer, starting at 1. Assigning the seq,
 * writing the line and indexing the row happen in one synchronous section
 * (`appendRow`), so no other commit can run in between: rows reach the file and
 * the reader in seq order, and the reader never sees a gap.
 *
 * NO VERDICT WITHOUT ITS ROW (H9). A commit's rows are written in one append and
 * indexed only when it succeeds. When it fails (a full volume, say), the bytes it
 * landed are cut back, no row is counted, no seq is used, and the commit throws
 * ClaimLedgerUnavailableError: the route does not serve the verdicts, the server
 * answers 503 ledger_unavailable, and the request's hold is released. So a
 * verdict is never served without a durable row, and the cap is never debited
 * without one. The failure shows on admin GET /usage as `ledgerWriteFailures`.
 * After a failure, `reserve` refuses new metered work (503 ledger_unavailable,
 * before any provider call) until a probe write reaches the file: the full-scan
 * admission pattern.
 *
 * FRAMES (H9 b). Each append is one frame: its lines (the header, if new, and the
 * rows) carry `frame`, a fresh id, and the append ends with a commit marker
 * `{"kind":"commit","frame":…,"rows":n}`. On read, a framed line counts only
 * when its frame's marker landed and counts every row of the frame, and no
 * `{"kind":"abort","frame":…}` line refuses it. Lines written before frames
 * existed carry no `frame` and are read as before. So bytes a failed append
 * left behind are never read as rows, even when they could not be cut back.
 *
 * FENCE. When a failed append cannot be cut back, the meter is fenced: every
 * reservation and every commit is refused (503 ledger_unavailable) until the
 * tail is repaired, by a cut-back that works or by an abort line for the refused
 * frame, and the file then reads back exactly as memory holds it (reconciled). A
 * probe row never lifts a fence. Without the fence, the next commit would reuse
 * the refused rows' seqs.
 *
 * BOOT TAIL (N1). A line counts only once its newline landed, so a commit marker
 * written without its newline never accepts its frame. On boot, before anything
 * is served or written, a partial tail (an unterminated fragment, or the lines of
 * a frame whose marker never landed) is cut back to the last complete line, or
 * failing that each open frame is aborted on a fresh line; if neither write
 * lands, the meter starts fenced. So no append is ever joined to a fragment.
 *
 * REPLAY (docs/billing-event.md rule 3). A usage row written for a replayable
 * request also carries `replay`, a hash of the request (store/replay.ts). The
 * meter keeps, per replay key, the scan id the request was first billed under and
 * when, for REPLAY_WINDOW_MS: a repeat inside the window is billed under that scan
 * id, so a claim it already billed gets no second row, also after a restart.
 * `replay` is not part of the served record.
 *
 * RESERVATIONS live in memory only. A route reserves the most claims it may
 * verify BEFORE any provider call; `reserve` is one synchronous
 * check-and-increment, so two concurrent requests cannot both pass a cap only
 * one fits. After the run the route commits the claims with a billable verdict and
 * releases the rest. A crash loses only reservations, which frees capacity.
 * The reservation records the key's Stripe customer as it is when the claims are
 * reserved, and its rows carry that customer even if the key is rebound,
 * cleared or deleted before they are committed.
 *
 * No claim text, evidence or key material is ever written.
 */

const DEFAULT_LEDGER_PATH = '/var/log/faultline/claim-meter.jsonl';

/** The version of the row shape served by GET /admin/usage-records. */
export const USAGE_RECORD_VERSION = 1;
/**
 * Longest claimId a usage row accepts: a 36-character UUID, ':' and 58 keep `identifier` at 95.
 * One constant with extraction's limit (lib/verdict-guard.ts), so the two cannot drift.
 */
export { MAX_CLAIM_ID_LENGTH };
/** Longest usage identifier. A void identifier adds the 5-character `void:` prefix. */
export const MAX_IDENTIFIER_LENGTH = 95;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/**
 * The verdict statuses a usage row may carry: those isBillableVerdict accepts
 * for an otherwise billable verdict (one source, an engine retriever, no API
 * error). Derived from the predicate, so the record and the rule cannot drift.
 */
export const BILLED_VERDICTS: readonly VerdictStatus[] = Object.freeze(VERDICT_STATUSES.filter((status) =>
  isBillableVerdict({ status, sources: [{ uri: 'https://example.org/' }], provenance: { retriever: 'engine' } })));
const VERDICTS: ReadonlySet<string> = new Set(BILLED_VERDICTS);

/** One row of the usage record. Field order is the order written. */
export interface UsageRecord {
  seq: number;
  ts: string;
  period: string;
  kind: 'usage' | 'void';
  keyId: string;
  stripeCustomerId: string | null;
  scanId: string;
  claimId: string;
  verdict: VerdictStatus;
  provider: string;
  identifier: string;
  /** Void rows only: the usage identifier this row cancels. */
  voids?: string;
}

interface LedgerHeader {
  kind: 'header';
  ledgerId: string;
  version: number;
  createdAt: string;
}

/** Where the ledger lives. `FAULTLINE_CLAIM_METER_LEDGER` overrides. */
export function claimMeterLedgerPath(): string {
  const raw = (process.env.FAULTLINE_CLAIM_METER_LEDGER ?? '').trim();
  return raw === '' ? DEFAULT_LEDGER_PATH : raw;
}

/** True only when `FAULTLINE_CLAIM_METER` is exactly `1` (trimmed). Any other value, or none, is off. */
export function isClaimMeterEnabled(): boolean {
  return (process.env.FAULTLINE_CLAIM_METER ?? '').trim() === '1';
}

/** The usage identifier: unique per delivered claim verdict. */
export function claimIdentifier(scanId: string, claimId: string): string {
  return `${scanId}:${claimId}`;
}

/** The void identifier that cancels a usage identifier. */
export function voidIdentifier(usageIdentifier: string): string {
  return `void:${usageIdentifier}`;
}

/** The first instant of the UTC month after `now`, when a period's cap resets. */
export function periodResetsAt(now: Date = new Date()): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString();
}

/** A claim a route is committing: its id, the verdict and who produced it. */
export interface CommittedClaim {
  claimId: string;
  verdict: string;
  provider: string;
  /** The claim's stable identity (claimKeyOf its text). Without it, the claim id stands in. */
  claimKey?: string;
}

/**
 * A claim's stable identity: a hash of its normalised text (Unicode NFKC, lower
 * case, whitespace collapsed, trailing punctuation and quotes dropped). An
 * extraction id (`c1`, `c2`) names a position in one extraction, and a
 * re-extraction can give the same fact another id or another fact the same id,
 * so a repeat is matched on this instead (N3). Only the hash is ever written.
 */
export function claimKeyOf(text: string): string {
  const normalised = text.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim().replace(/[\s.!?;:,"'’”)\]]+$/u, '');
  return createHash('sha256').update(normalised, 'utf8').digest('hex').slice(0, 32);
}

/** The identity a repeat is matched on: the claim's key, or for a row written before keys, its claim id. */
const claimIdentity = (claimKey: string | undefined, claimId: string): string => claimKey ?? `id:${claimId}`;

/** One key's committed claims in one period, voids subtracted. */
export interface ClaimUsage {
  used: number;
  byVerdict: Record<string, number>;
}

/** Why a reservation was refused: the 402 body's numbers. */
export interface ClaimCapRefusal {
  ok: false;
  cap: number;
  used: number;
  remaining: number;
  period: string;
  resetsAt: string;
}

export type ReserveOutcome = { ok: true; reservation: ClaimReservation } | ClaimCapRefusal | LedgerUnavailableRefusal;

/**
 * Claims held for one request or job. `commit` turns held claims into usage
 * rows; `release` frees whatever is still held. Both are safe to call more than
 * once, and a commit after release still records the verdicts it was given.
 * A commit whose rows cannot be written throws ClaimLedgerUnavailableError and
 * frees nothing (the request's release does).
 *
 * The payer is the key's Stripe customer when the reservation was made, and
 * every row this reservation commits carries it. Rebinding, clearing or
 * deleting the key while the work runs changes nothing for this reservation:
 * the new binding applies to work reserved after it.
 */
export class ClaimReservation {
  constructor(
    private readonly meter: ClaimMeter,
    readonly keyId: string,
    private holding: number,
    /** The key's Stripe customer when the claims were reserved: the payer of every row committed here. */
    readonly stripeCustomerId: string | null,
    /** The key's cap when reserved: a commit of more rows than are held must still fit it. */
    readonly cap: number = Number.POSITIVE_INFINITY,
  ) {}

  /** Claims still held. */
  get held(): number {
    return this.holding;
  }

  /** Record the given claims under `scanId`. Returns how many rows were new. Throws ClaimLedgerUnavailableError. */
  commit(scanId: string, claims: CommittedClaim[], now: Date = new Date()): number {
    return this.commitScans([{ scanId, claims }], now);
  }

  /** Record several scans' claims in one write: all of them or none. Throws ClaimLedgerUnavailableError. */
  commitScans(scans: ScanCommit[], now: Date = new Date()): number {
    const added = this.meter.commitScans(this.keyId, scans, this.stripeCustomerId, now, { cap: this.cap, held: this.holding });
    this.free(Math.min(this.holding, added));
    return added;
  }

  /** Free every claim still held. */
  release(): void {
    this.free(this.holding);
  }

  private free(n: number): void {
    if (n <= 0) return;
    this.holding -= n;
    this.meter.unreserve(this.keyId, n);
  }
}

/** A reservation refused because the usage record cannot be written. */
export interface LedgerUnavailableRefusal {
  ok: false;
  error: 'ledger_unavailable';
}

/**
 * Thrown by a commit whose rows did not reach the file. Nothing was counted. The
 * caller must not serve those verdicts, and the server answers 503 ledger_unavailable.
 */
export class ClaimLedgerUnavailableError extends Error {
  readonly statusCode = 503;
  readonly code = 'ledger_unavailable';

  constructor() {
    super('ledger_unavailable');
    this.name = 'ClaimLedgerUnavailableError';
  }
}

/**
 * Thrown by a commit that would write more rows than its reservation holds and
 * than the key's cap has room for (a repeat admitted on its record, which then
 * verified claims it had not billed). Nothing is written; the caller must not
 * serve the verdicts, and the server answers 402 claim_cap_reached.
 */
export class ClaimCapReachedAtCommitError extends Error {
  readonly statusCode = 402;
  readonly code = 'claim_cap_reached';

  constructor(readonly body: { error: 'claim_cap_reached'; cap: number; used: number; remaining: number; period: string; resetsAt: string }) {
    super('claim_cap_reached');
    this.name = 'ClaimCapReachedAtCommitError';
  }
}

export function isClaimCapReachedAtCommit(err: unknown): err is ClaimCapReachedAtCommitError {
  return err instanceof ClaimCapReachedAtCommitError;
}

/** A commit the meter refused: the verdicts must not be served (503 ledger_unavailable or 402 claim_cap_reached). */
export function isClaimCommitRefused(err: unknown): err is ClaimLedgerUnavailableError | ClaimCapReachedAtCommitError {
  return err instanceof ClaimLedgerUnavailableError || err instanceof ClaimCapReachedAtCommitError;
}

export function isClaimLedgerUnavailable(err: unknown): err is ClaimLedgerUnavailableError {
  return err instanceof ClaimLedgerUnavailableError;
}

/** One scan's claims in a commit. */
export interface ScanCommit {
  scanId: string;
  claims: CommittedClaim[];
  /** The replay key of the request these claims answer (store/replay.ts), written on each row. */
  replay?: string;
  /**
   * Filled by the commit: the claim ids of this scan that got no row because the
   * same claim (claimKeyOf) was already billed for this request within the window.
   * The route reports them `already_billed`.
   */
  billedBefore?: string[];
  /**
   * How a repeat of a claim already billed for this request is treated (N2, docs/billing-event.md rule 3):
   * - `record` (default): never billed again within the window. POST /scan, the
   *   streams, hosted MCP and full scan, which return the recorded verdicts.
   * - `once`: re-verified free once per claim per key within the window (a `reuse`
   *   line records the free pass); a further repeat is a new verification and is
   *   billed (one new row). Every other verifying route.
   */
  reuse?: 'record' | 'once';
}

/**
 * A free re-verification (N2), written in the frame of the commit that used it:
 * `{"kind":"reuse","keyId","replay","claim","ts","frame"}`, where `claim` is the
 * claim's identity (its claimKey, never its text). It is not a row: no seq, not
 * billed, never served.
 */
interface ReuseMark {
  keyId: string;
  replay: string;
  identity: string;
  ts: string;
}

/** How long a request's first scan id answers a repeat of it (docs/billing-event.md rule 3). */
export const REPLAY_WINDOW_MS = 7 * 24 * 3_600_000;

/** The scan id a replayable request was billed under, and when its window opened. */
export interface ReplayRecord {
  keyId: string;
  scanId: string;
  since: number;
}

/** A row as written: the record plus the replay key and the claim's key, when it has them. */
type RowFields = Omit<UsageRecord, 'seq'> & { replay?: string; claimKey?: string };

/** Fleet totals for one period (admin GET /usage). */
export interface ClaimMeterTotals {
  period: string;
  used: number;
  reserved: number;
  keys: number;
  byVerdict: Record<string, number>;
  ledgerWriteFailures: number;
  /** Claims not recorded because their claimId or scanId was out of shape. */
  refusedIdentifiers: number;
}

/** The usage record's position (admin GET /usage `usageRecords`). */
export interface UsageRecordsStatus {
  ledgerId: string | null;
  lastSeq: number;
  rowsThisPeriod: number;
}

/** One page of GET /admin/usage-records. */
export interface UsageRecordPage {
  ledgerId: string | null;
  records: UsageRecord[];
  nextAfter: number;
  hasMore: boolean;
}

/** How lines are appended. Tests swap it to model a failing disk. */
type LineAppend = (path: string, data: string) => void;
const fsAppend: LineAppend = (path, data) => {
  const dir = dirname(path);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  appendFileSync(path, data);
};
let appendToLedger: LineAppend = fsAppend;

/** Tests only: replace the ledger append (null restores the filesystem one). */
export function setClaimMeterAppendForTests(fn: LineAppend | null): void {
  appendToLedger = fn ?? fsAppend;
}

const usageKey = (period: string, keyId: string): string => `${period}\u0000${keyId}`;

/** A probe row's size: about one usage row, so a nearly full disk does not reopen admission. */
const LEDGER_PROBE_BYTES = 400;

/** A probe row, the full-scan ledger's shape with `kind: "probe"`. It has no seq, so hydration skips it. */
function probeRow(): string {
  const head = JSON.stringify({ kind: 'probe', probe: 'ledger-writable', ts: new Date().toISOString(), pad: '' });
  return head.replace('"pad":""', `"pad":"${'0'.repeat(Math.max(0, LEDGER_PROBE_BYTES - head.length))}"`);
}

/** The size of `path` when it is a regular file, else null (missing, or a device). */
function regularFileSize(path: string): number | null {
  try {
    if (!existsSync(path)) return 0;
    const stat = statSync(path);
    return stat.isFile() ? stat.size : null;
  } catch {
    return null;
  }
}

/** How the ledger is cut back. Tests swap it to model a truncate that fails. */
type LedgerTruncate = (path: string, size: number) => void;
const fsTruncate: LedgerTruncate = (path, size) => truncateSync(path, size);
let truncateLedger: LedgerTruncate = fsTruncate;

/** Tests only: replace the ledger truncate (null restores the filesystem one). */
export function setClaimMeterTruncateForTests(fn: LedgerTruncate | null): void {
  truncateLedger = fn ?? fsTruncate;
}

/** Cut a regular file back to `size` after a failed append. True when the file is `size` bytes again. */
function cutBack(path: string, size: number | null): boolean {
  if (size === null) return false;
  try {
    if (existsSync(path) && statSync(path).size > size) truncateLedger(path, size);
    return regularFileSize(path) === size;
  } catch {
    return false;
  }
}

/**
 * The file's newline-terminated lines. Bytes after the last newline are a
 * fragment of a write that did not finish, never a line: a commit marker counts
 * only once its newline landed (N1).
 */
function readLines(path: string): string[] {
  try {
    // A regular file only: a device such as /dev/full reads forever.
    if (!existsSync(path) || !statSync(path).isFile()) return [];
    const lines = readFileSync(path, 'utf8').split('\n');
    lines.pop();
    return lines;
  } catch {
    return [];
  }
}

/** True when the file is empty or its last byte is a newline (the next append starts a fresh line). */
function endsOnLineBreak(path: string): boolean {
  let fd: number | null = null;
  try {
    const size = regularFileSize(path);
    if (size === null) return false;
    if (size === 0) return true;
    fd = openSync(path, 'r');
    const last = Buffer.alloc(1);
    return readSync(fd, last, 0, 1, size - 1) === 1 && last[0] === 0x0a;
  } catch {
    return false;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

/** The end of the file a restart may append after, and the frames left open past it. */
interface LedgerTail {
  /** Byte offset just after the last line that is not part of an unfinished write. */
  boundary: number;
  /** Frames with lines past the boundary: never committed, so they are refused. */
  frames: string[];
  /** True when the file does not end with a newline. */
  fragment: boolean;
}

const FRAME_IN_TEXT = /"frame":"([^"\\]+)"/;

function parseObject(text: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(text) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * Find a partial tail at the end of the file: an unterminated fragment, and the
 * newline-terminated lines of frames whose commit or abort marker never landed
 * with its newline. Null when the file ends on a complete line and leaves no
 * frame open. Only the end is inspected: an unfinished frame in the middle of the
 * file is already never read as rows, and the rows after it are kept.
 */
function inspectTail(path: string): LedgerTail | null {
  let buf: Buffer;
  try {
    if (!existsSync(path) || !statSync(path).isFile()) return null;
    buf = readFileSync(path);
  } catch {
    return null;
  }
  const lines: Array<{ start: number; text: string; value: Record<string, unknown> | null }> = [];
  let start = 0;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] !== 0x0a) continue;
    const text = buf.subarray(start, i).toString('utf8');
    lines.push({ start, text, value: parseObject(text) });
    start = i + 1;
  }
  const fragmentText = start < buf.length ? buf.subarray(start).toString('utf8') : null;
  const closed = new Set<string>();
  for (const { value: v } of lines) if (v && isString(v.frame) && (v.kind === 'commit' || v.kind === 'abort')) closed.add(v.frame);
  const frames = new Set<string>();
  const fragmentFrame = fragmentText === null ? undefined : FRAME_IN_TEXT.exec(fragmentText)?.[1];
  if (fragmentFrame !== undefined) frames.add(fragmentFrame);
  let boundary = start;
  for (let i = lines.length - 1; i >= 0; i--) {
    const { value: v, text } = lines[i];
    const unfinished = v !== null && isString(v.frame) && !closed.has(v.frame) && (v.kind === 'header' || v.kind === 'usage' || v.kind === 'void' || v.kind === 'reuse');
    // A blank line, or one that is no JSON at all (a fragment a later write ended), is never a row.
    if (!unfinished && v !== null && text.trim() !== '') break;
    if (unfinished) frames.add(v.frame as string);
    boundary = lines[i].start;
  }
  if (fragmentText === null && frames.size === 0) return null;
  return { boundary, frames: [...frames], fragment: fragmentText !== null };
}

const isString = (v: unknown): v is string => typeof v === 'string';

/** A usage or void row, with the contract fields only (a line's `frame` is not part of the record). */
function parseRow(value: Record<string, unknown>): UsageRecord | null {
  const { seq, ts, period, kind, keyId, stripeCustomerId, scanId, claimId, verdict, provider, identifier, voids } = value;
  if (!Number.isSafeInteger(seq) || (seq as number) < 1) return null;
  if (kind !== 'usage' && kind !== 'void') return null;
  if (![ts, period, keyId, scanId, claimId, provider, identifier].every(isString)) return null;
  if (!isString(verdict) || !VERDICTS.has(verdict)) return null;
  if (stripeCustomerId !== null && !isString(stripeCustomerId)) return null;
  if (kind === 'void' && !isString(voids)) return null;
  return {
    seq, ts, period, kind, keyId, stripeCustomerId, scanId, claimId, verdict, provider, identifier,
    ...(kind === 'void' ? { voids } : {}),
  } as UsageRecord;
}

/** What the file holds, read the one way hydration and reconciliation both use. */
interface LedgerRead {
  ledgerId: string | null;
  rows: UsageRecord[];
  /** The replay key of each accepted row that has one, by row identifier. */
  replays: Map<string, string>;
  /** The claim key (claimKeyOf) of each accepted usage row that has one, by row identifier. */
  claimKeys: Map<string, string>;
  /** Free repeat passes (N2), each with how many accepted rows precede it in the file. */
  reuses: Array<ReuseMark & { at: number }>;
}

/**
 * Read the ledger. A framed line counts only when its frame's commit marker
 * landed, counts every row line of the frame, and no abort line refuses it; an
 * unframed line (written before frames existed) counts as before. Rows are then
 * taken in file order, skipping one whose seq does not advance or whose
 * identifier was already taken, so seq stays monotonic. The first header counts.
 */
function readLedger(path: string): LedgerRead {
  const values: Array<Record<string, unknown>> = [];
  for (const line of readLines(path)) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    try {
      const value = JSON.parse(trimmed) as unknown;
      if (value && typeof value === 'object' && !Array.isArray(value)) values.push(value as Record<string, unknown>);
    } catch {
      // A partial or corrupt line is never a row.
    }
  }
  const rowsInFrame = new Map<string, number>();
  const committed = new Map<string, number>();
  const aborted = new Set<string>();
  for (const v of values) {
    if (!isString(v.frame)) continue;
    if (v.kind === 'commit') {
      if (!committed.has(v.frame) && Number.isSafeInteger(v.rows)) committed.set(v.frame, v.rows as number);
    } else if (v.kind === 'abort') {
      aborted.add(v.frame);
    } else if (v.kind === 'usage' || v.kind === 'void') {
      rowsInFrame.set(v.frame, (rowsInFrame.get(v.frame) ?? 0) + 1);
    }
  }
  const counts = (frame: unknown): boolean => {
    if (frame === undefined) return true;
    if (!isString(frame) || aborted.has(frame)) return false;
    const marked = committed.get(frame);
    return marked !== undefined && marked === (rowsInFrame.get(frame) ?? 0);
  };
  let ledgerId: string | null = null;
  let lastSeq = 0;
  const taken = new Set<string>();
  const rows: UsageRecord[] = [];
  const replays = new Map<string, string>();
  const claimKeys = new Map<string, string>();
  const reuses: Array<ReuseMark & { at: number }> = [];
  for (const v of values) {
    if (!counts(v.frame)) continue;
    if (v.kind === 'reuse') {
      if (isString(v.keyId) && isString(v.replay) && isString(v.claim) && isString(v.ts)) reuses.push({ at: rows.length, keyId: v.keyId, replay: v.replay, identity: v.claim, ts: v.ts });
      continue;
    }
    if (v.kind === 'header') {
      if (ledgerId === null && isString(v.ledgerId)) ledgerId = v.ledgerId;
      continue;
    }
    const row = parseRow(v);
    if (!row || row.seq <= lastSeq || taken.has(row.identifier)) continue;
    taken.add(row.identifier);
    lastSeq = row.seq;
    rows.push(row);
    if (row.kind === 'usage' && isString(v.replay)) replays.set(row.identifier, v.replay);
    if (row.kind === 'usage' && isString(v.claimKey)) claimKeys.set(row.identifier, v.claimKey);
  }
  return { ledgerId, rows, replays, claimKeys, reuses };
}

/** Log a count of refused claims. Never the ids themselves. */
function warnRefused(count: number): void {
  console.warn(`claim meter: ${count} claim(s) not recorded, claimId or scanId out of shape`);
}

export class ClaimMeter {
  private records: UsageRecord[] = [];
  private byIdentifier = new Map<string, UsageRecord>();
  /** Usage identifiers per (keyId, scanId), for voids. */
  private usageByScan = new Map<string, string[]>();
  private usage = new Map<string, ClaimUsage>();
  private reserved = new Map<string, number>();
  private ledgerId: string | null = null;
  private lastSeq = 0;
  private hydrated = false;
  private writeFailures = 0;
  private refused = 0;
  /** Set after a failed write that could not be cut back, so the next line starts on a fresh line. */
  private lineBroken = false;
  /** Set after a failed write: `reserve` refuses until a probe write reaches the file. */
  private admissionClosed = false;
  /** Replay key → the scan id its request was first billed under (see REPLAY). */
  private replays = new Map<string, ReplayRecord>();
  /** Replay key → the claims (claimIdentity) billed for it in its current window. */
  private replayClaims = new Map<string, Set<string>>();
  /** Replay key → free repeat passes (N2) per claim identity in its current window. */
  private replayReuse = new Map<string, Map<string, number>>();
  /** Set when a failed frame could not be cut back: nothing is reserved or committed until it is repaired. */
  private fence: { frames: string[]; sizeBefore: number | null; lineBroken: boolean } | null = null;

  /**
   * Read the file once per process, before the first read or write (readLedger's
   * rules), then repair a partial tail an earlier failed write left (repairBootTail).
   */
  private ensureHydrated(): void {
    if (this.hydrated) return;
    this.hydrated = true;
    const read = readLedger(claimMeterLedgerPath());
    this.ledgerId = read.ledgerId;
    let at = 0;
    for (const mark of read.reuses) {
      for (; at < mark.at; at++) this.index(read.rows[at], read.replays.get(read.rows[at].identifier), read.claimKeys.get(read.rows[at].identifier));
      this.noteReuse(mark);
    }
    for (; at < read.rows.length; at++) this.index(read.rows[at], read.replays.get(read.rows[at].identifier), read.claimKeys.get(read.rows[at].identifier));
    this.repairBootTail();
  }

  /**
   * BOOT TAIL (N1). A write that failed in an earlier process can leave an
   * unterminated fragment, or a frame whose commit marker never landed with its
   * newline, at the end of the file. Before anything is served or written, the
   * tail is cut back to the last complete line; failing that, each open frame gets
   * an abort line, written on a fresh line. If neither reaches the file, the meter
   * starts fenced: nothing is reserved or committed until a repair works, so no
   * append is ever joined to the fragment.
   */
  private repairBootTail(): void {
    const path = claimMeterLedgerPath();
    const tail = inspectTail(path);
    if (tail === null) return;
    if (cutBack(path, tail.boundary)) return;
    this.lineBroken = tail.fragment;
    if (this.writeLines(tail.frames.map((frame) => JSON.stringify({ kind: 'abort', frame }))) && this.reconciles()) return;
    this.fence = { frames: tail.frames, sizeBefore: tail.boundary, lineBroken: false };
    this.admissionClosed = true;
  }

  /** Count a row into memory. */
  private index(row: UsageRecord, replay?: string, claimKey?: string): void {
    this.records.push(row);
    this.byIdentifier.set(row.identifier, row);
    this.lastSeq = row.seq;
    if (row.kind === 'usage') {
      if (replay !== undefined) this.noteReplay(replay, row, claimKey);
      this.count(row.period, row.keyId, row.verdict, 1);
      const scanKey = usageKey(row.keyId, row.scanId);
      const list = this.usageByScan.get(scanKey) ?? [];
      list.push(row.identifier);
      this.usageByScan.set(scanKey, list);
      return;
    }
    // A void subtracts from the period of the row it cancels.
    const cancelled = this.byIdentifier.get(row.voids ?? '');
    if (cancelled && cancelled.kind === 'usage') this.count(cancelled.period, cancelled.keyId, cancelled.verdict, -1);
  }

  /**
   * Remember the scan id a replayable request was billed under, and which claims
   * (claimIdentity) it billed in its window. A row inside the window keeps the
   * window's start and scan id, whatever scan id the row itself is under (a new
   * fact whose extraction id was taken goes under another one); the first row
   * after the window closed opens a new window.
   */
  private noteReplay(replay: string, row: UsageRecord, claimKey?: string): void {
    const held = this.replays.get(replay);
    const ts = Date.parse(row.ts);
    const inWindow = held !== undefined && (held.scanId === row.scanId || !Number.isFinite(ts) || ts - held.since < REPLAY_WINDOW_MS);
    if (!inWindow) {
      this.replays.set(replay, { keyId: row.keyId, scanId: row.scanId, since: Number.isFinite(ts) ? ts : 0 });
      this.replayClaims.set(replay, new Set());
      this.replayReuse.set(replay, new Map());
    }
    this.replayClaims.get(replay)?.add(claimIdentity(claimKey, row.claimId));
  }

  /** Count a free re-verification (N2) against its request's current window; one outside it counts nothing. */
  private noteReuse(mark: ReuseMark): void {
    const held = this.replays.get(mark.replay);
    const ts = Date.parse(mark.ts);
    if (!held || held.keyId !== mark.keyId || !Number.isFinite(ts) || ts < held.since || ts - held.since >= REPLAY_WINDOW_MS) return;
    const counts = this.replayReuse.get(mark.replay) ?? new Map<string, number>();
    counts.set(mark.identity, (counts.get(mark.identity) ?? 0) + 1);
    this.replayReuse.set(mark.replay, counts);
  }

  private count(period: string, keyId: string, verdict: string, delta: number): void {
    const key = usageKey(period, keyId);
    const usage = this.usage.get(key) ?? { used: 0, byVerdict: {} };
    usage.used = Math.max(0, usage.used + delta);
    usage.byVerdict[verdict] = Math.max(0, (usage.byVerdict[verdict] ?? 0) + delta);
    this.usage.set(key, usage);
  }

  /**
   * Write lines in one append. False when they did not reach the file: the bytes
   * a failed append landed are cut back, so no partial row is left for a restart
   * to read. A failure counts in `ledgerWriteFailures` and closes admission. When
   * the lines are a frame and the cut-back fails too, the meter is fenced.
   */
  private writeLines(lines: string[], frame?: string): boolean {
    const path = claimMeterLedgerPath();
    const sizeBefore = regularFileSize(path);
    const lineBroken = this.lineBroken;
    try {
      // After a broken line, '#' spoils whatever fragment it ends (no longer JSON),
      // so a write that lands only this prefix never completes a refused marker (N1).
      appendToLedger(path, (lineBroken ? '#\n' : '') + lines.map((l) => l + '\n').join(''));
      this.lineBroken = false;
      return true;
    } catch {
      this.writeFailures += 1;
      this.admissionClosed = true;
      if (!cutBack(path, sizeBefore)) {
        this.lineBroken = !endsOnLineBreak(path);
        if (frame !== undefined && this.fence === null) this.fence = { frames: [frame], sizeBefore, lineBroken };
      }
      return false;
    }
  }

  /**
   * Repair a fenced tail: cut the refused frame back, or failing that append an
   * abort line for it; then the file must read back exactly as memory holds it.
   * Only then is the fence lifted (and admission reopened: the repair was a write
   * that reached the file). False while the fence stays.
   */
  private repairFence(): boolean {
    const fence = this.fence;
    if (fence === null) return true;
    const path = claimMeterLedgerPath();
    let repaired = false;
    if (cutBack(path, fence.sizeBefore)) {
      this.lineBroken = fence.lineBroken;
      repaired = true;
    } else {
      repaired = this.writeLines(fence.frames.map((frame) => JSON.stringify({ kind: 'abort', frame })));
    }
    if (!repaired || !this.reconciles()) return false;
    this.fence = null;
    this.admissionClosed = false;
    return true;
  }

  /** True when the file, read the way a restart reads it, holds exactly the rows memory holds. */
  private reconciles(): boolean {
    const read = readLedger(claimMeterLedgerPath());
    const last = read.rows[read.rows.length - 1];
    return read.ledgerId === this.ledgerId && read.rows.length === this.records.length && (last?.seq ?? 0) === this.lastSeq;
  }

  /** The header line, when the ledger has none yet (its id is kept only once written). */
  private pendingHeader(now: Date): LedgerHeader | null {
    if (this.ledgerId !== null) return null;
    return { kind: 'header', ledgerId: randomUUID(), version: USAGE_RECORD_VERSION, createdAt: now.toISOString() };
  }

  /**
   * THE CRITICAL SECTION. Assign the next seqs, write the rows (and the header,
   * if none yet) as one frame in one append and index them, with no await
   * anywhere in between: no other commit can interleave, so seq is never reused
   * and the file and the reader see rows in seq order. Returns false when the
   * meter is fenced or the write failed: then no row is indexed and no seq is used.
   */
  private appendRows(fields: RowFields[], now: Date, reuses: ReuseMark[] = []): boolean {
    if (fields.length === 0 && reuses.length === 0) return true;
    if (!this.repairFence()) return false;
    const frame = randomUUID();
    const header = this.pendingHeader(now);
    const written = fields.map((f, i) => ({ seq: this.lastSeq + 1 + i, ...f }));
    const lines = [
      ...(header ? [JSON.stringify({ ...header, frame })] : []),
      ...written.map((r) => JSON.stringify({ ...r, frame })),
      ...reuses.map((m) => JSON.stringify({ kind: 'reuse', keyId: m.keyId, replay: m.replay, claim: m.identity, ts: m.ts, frame })),
      JSON.stringify({ kind: 'commit', frame, rows: written.length }),
    ];
    if (!this.writeLines(lines, frame)) return false;
    if (header) this.ledgerId = header.ledgerId;
    for (const { replay, claimKey, ...row } of written) this.index(row, replay, claimKey);
    for (const mark of reuses) this.noteReuse(mark);
    return true;
  }

  /**
   * May metered work start? A fenced meter only after its tail is repaired.
   * Otherwise true unless a write failed and no probe has reached the file
   * since. While closed, each call appends a probe row (`kind: "probe"`, no seq,
   * skipped on read and never served) padded to about the size of a row; only a
   * probe that lands reopens admission.
   */
  private ledgerWritable(): boolean {
    if (this.fence !== null) return this.repairFence();
    if (!this.admissionClosed) return true;
    if (!this.writeLines([probeRow()])) return false;
    this.admissionClosed = false;
    return true;
  }

  /** Claims held by open reservations for a key. */
  reservedFor(keyId: string): number {
    return this.reserved.get(keyId) ?? 0;
  }

  /** A key's committed claims in a period, voids subtracted. */
  usageFor(keyId: string, period: string = currentMonth()): ClaimUsage {
    this.ensureHydrated();
    const usage = this.usage.get(usageKey(period, keyId));
    return { used: usage?.used ?? 0, byVerdict: { ...(usage?.byVerdict ?? {}) } };
  }

  /**
   * Hold `claims` for `keyId` against `cap` in the current period, or refuse.
   * Synchronous on purpose: the check and the increment cannot interleave with
   * another request. Refused when used + reserved + claims > cap; a request
   * larger than what remains is refused whole. `stripeCustomerId` is the
   * key's customer now; the reservation keeps it as the payer of its rows.
   */
  reserve(
    keyId: string,
    claims: number,
    cap: number,
    stripeCustomerId: string | null,
    now: Date = new Date(),
    options: { repeat?: boolean } = {},
  ): ReserveOutcome {
    this.ensureHydrated();
    if (!this.ledgerWritable()) return { ok: false, error: 'ledger_unavailable' };
    const period = currentMonth(now);
    const used = this.usage.get(usageKey(period, keyId))?.used ?? 0;
    const reserved = this.reservedFor(keyId);
    let want = Math.max(0, Math.ceil(claims));
    // A repeat of a recorded request (docs/billing-event.md rule 3) is admitted on
    // whatever room is left, none included: it is billed only for claims that have no
    // row yet, and a commit that would pass the cap is refused then (402, unserved).
    if (options.repeat === true) want = Math.min(want, Math.max(0, cap - used - reserved));
    if (used + reserved + want > cap) {
      return { ok: false, cap, used, remaining: Math.max(0, cap - used - reserved), period, resetsAt: periodResetsAt(now) };
    }
    this.reserved.set(keyId, reserved + want);
    return { ok: true, reservation: new ClaimReservation(this, keyId, want, stripeCustomerId, cap) };
  }

  /** Give back held claims (called by ClaimReservation). */
  unreserve(keyId: string, n: number): void {
    const left = this.reservedFor(keyId) - n;
    if (left > 0) this.reserved.set(keyId, left);
    else this.reserved.delete(keyId);
  }

  /** Record usage rows for one scan (`commitScans` with one scan). Throws ClaimLedgerUnavailableError. */
  commitUsage(
    keyId: string,
    scanId: string,
    claims: CommittedClaim[],
    stripeCustomerId: string | null,
    now: Date = new Date(),
  ): number {
    return this.commitScans(keyId, [{ scanId, claims }], stripeCustomerId, now);
  }

  /**
   * Record usage rows for one or more scans, in one write: all of them or none.
   * Skipped: a duplicate identifier (already recorded, or repeated), a non-verdict
   * status, and a claim whose claimId is longer than MAX_CLAIM_ID_LENGTH or whose
   * scanId is not a UUID (counted and logged as a count). Returns how many rows
   * were written. When the write fails nothing is counted against the cap and
   * ClaimLedgerUnavailableError is thrown: the caller must not serve the verdicts.
   */
  commitScans(
    keyId: string,
    scans: ScanCommit[],
    stripeCustomerId: string | null,
    now: Date = new Date(),
    capCheck?: { cap: number; held: number },
  ): number {
    this.ensureHydrated();
    const period = currentMonth(now);
    const rows: RowFields[] = [];
    const seen = new Set<string>();
    let refused = 0;
    // BILLING DEDUP (docs/billing-event.md rule 3, every route): rows of a request
    // that was billed within the window go under the scan id it was billed under,
    // and a claim it already billed gets no second row. "The same claim" is its
    // stable identity (claimKeyOf its text, N3), never its extraction id: a fact
    // re-extracted under another id is still billed, and a new fact that got an id
    // already used under that scan id is billed under a scan id of its own. Also
    // across the scans of this commit.
    const billedUnder = new Map<string, string>();
    const pending = new Map<string, Set<string>>();
    const reuses: ReuseMark[] = [];
    const reused = new Set<string>();
    for (const commit of scans) {
      const { claims, replay } = commit;
      commit.billedBefore = [];
      let scanId = commit.scanId;
      let known: Set<string> | undefined;
      if (replay !== undefined) {
        const recorded = billedUnder.get(replay) ?? this.replayRecord(keyId, replay, now)?.scanId;
        if (recorded !== undefined) {
          scanId = recorded;
          known = this.replayClaims.get(replay);
        } else {
          billedUnder.set(replay, scanId);
        }
      }
      const earlier = replay !== undefined ? pending.get(replay) : undefined;
      const added: string[] = [];
      for (const claim of claims) {
        if (!VERDICTS.has(claim.verdict)) continue;
        let rebilled = false;
        if (replay !== undefined) {
          const identity = claimIdentity(claim.claimKey, claim.claimId);
          // A row written before claims had keys is matched on its claim id, as it was billed.
          const billed = (set: Set<string> | undefined) => set !== undefined && (set.has(identity) || set.has(`id:${claim.claimId}`));
          if (billed(earlier)) {
            commit.billedBefore.push(claim.claimId);
            continue;
          }
          if (billed(known)) {
            // FREE ONCE (N2): on a route that re-verifies, the first repeat of a claim by this
            // key within the window is free and leaves a reuse mark; a further one is billed.
            // The same claim twice in one commit (a batch or diff of one text) is one repeat.
            const sameCall = reused.has(`${replay}\u0000${identity}`);
            const freePasses = this.replayReuse.get(replay)?.get(identity) ?? 0;
            if (commit.reuse !== 'once' || sameCall || freePasses === 0) {
              if (commit.reuse === 'once' && !sameCall) {
                reuses.push({ keyId, replay, identity, ts: now.toISOString() });
                reused.add(`${replay}\u0000${identity}`);
              }
              commit.billedBefore.push(claim.claimId);
              continue;
            }
            rebilled = true;
          }
          added.push(identity);
        }
        let rowScanId = scanId;
        let identifier = claimIdentifier(rowScanId, claim.claimId);
        // A repeat billed again is a new verification: its own scan id, as is a different
        // fact under an id the request's scan id already used.
        if (replay !== undefined && (rebilled || this.byIdentifier.has(identifier) || seen.has(identifier))) {
          // A different fact under an id the request's scan id already used: its own scan id.
          rowScanId = commit.scanId !== scanId && !this.byIdentifier.has(claimIdentifier(commit.scanId, claim.claimId)) ? commit.scanId : randomUUID();
          identifier = claimIdentifier(rowScanId, claim.claimId);
        }
        if (!UUID_PATTERN.test(rowScanId) || claim.claimId.length === 0 || claim.claimId.length > MAX_CLAIM_ID_LENGTH) {
          refused += 1;
          continue;
        }
        if (this.byIdentifier.has(identifier) || seen.has(identifier)) continue;
        seen.add(identifier);
        rows.push({
          ts: now.toISOString(),
          period,
          kind: 'usage',
          keyId,
          stripeCustomerId,
          scanId: rowScanId,
          claimId: claim.claimId,
          verdict: claim.verdict as VerdictStatus,
          provider: claim.provider,
          identifier,
          ...(replay !== undefined ? { replay } : {}),
          ...(claim.claimKey !== undefined ? { claimKey: claim.claimKey } : {}),
        });
      }
      if (replay !== undefined) {
        const set = pending.get(replay) ?? new Set<string>();
        for (const identity of added) set.add(identity);
        pending.set(replay, set);
      }
    }
    if (refused > 0) {
      this.refused += refused;
      warnRefused(refused);
    }
    if (capCheck && rows.length > capCheck.held) {
      const used = this.usage.get(usageKey(period, keyId))?.used ?? 0;
      const others = Math.max(0, this.reservedFor(keyId) - capCheck.held);
      if (used + others + rows.length > capCheck.cap) {
        throw new ClaimCapReachedAtCommitError({
          error: 'claim_cap_reached', cap: capCheck.cap, used, remaining: Math.max(0, capCheck.cap - used - others),
          period, resetsAt: periodResetsAt(now),
        });
      }
    }
    if (!this.appendRows(rows, now, reuses)) throw new ClaimLedgerUnavailableError();
    return rows.length;
  }

  /**
   * Cancel every usage row `keyId` committed under `scanId`, once: a void
   * identifier already recorded is skipped. Each void row copies the usage
   * row's customer, claim, verdict and provider. Returns how many voids were written.
   */
  voidScan(keyId: string, scanId: string, now: Date = new Date()): number {
    this.ensureHydrated();
    let written = 0;
    for (const usageId of this.usageByScan.get(usageKey(keyId, scanId)) ?? []) {
      const usage = this.byIdentifier.get(usageId);
      const identifier = voidIdentifier(usageId);
      if (!usage || this.byIdentifier.has(identifier)) continue;
      const ok = this.appendRows([{
        ts: now.toISOString(),
        period: currentMonth(now),
        kind: 'void',
        keyId: usage.keyId,
        stripeCustomerId: usage.stripeCustomerId,
        scanId: usage.scanId,
        claimId: usage.claimId,
        verdict: usage.verdict,
        provider: usage.provider,
        identifier,
        voids: usageId,
      }], now);
      if (ok) written += 1;
    }
    return written;
  }

  /** True when the record holds any row (usage or void, any period) for `keyId`. */
  hasRowsFor(keyId: string): boolean {
    this.ensureHydrated();
    return this.records.some((row) => row.keyId === keyId);
  }

  /**
   * The scan id a replayable request (`replay`, its key) was billed under by
   * `keyId`, when its window is still open at `now`; else null.
   */
  replayRecord(keyId: string, replay: string, now: Date = new Date()): ReplayRecord | null {
    this.ensureHydrated();
    const held = this.replays.get(replay);
    if (!held || held.keyId !== keyId || now.getTime() - held.since >= REPLAY_WINDOW_MS) return null;
    return { ...held };
  }

  /** True when `keyId` has a usage row for the claim `claimKey` (claimKeyOf) under the request `replay`, in its window. */
  hasBilledClaim(keyId: string, replay: string, claimKey: string): boolean {
    this.ensureHydrated();
    const held = this.replays.get(replay);
    return held !== undefined && held.keyId === keyId && (this.replayClaims.get(replay)?.has(claimKey) ?? false);
  }

  /** The claim ids `keyId` has a usage row for under `scanId`. */
  committedClaimIds(keyId: string, scanId: string): string[] {
    this.ensureHydrated();
    return (this.usageByScan.get(usageKey(keyId, scanId)) ?? []).map((id) => this.byIdentifier.get(id)?.claimId ?? '').filter(Boolean);
  }

  /** Usage identifiers `keyId` committed under `scanId`. */
  committedIdentifiers(keyId: string, scanId: string): string[] {
    this.ensureHydrated();
    return [...(this.usageByScan.get(usageKey(keyId, scanId)) ?? [])];
  }

  /**
   * Rows with seq > `after`, in seq order, at most `limit`. Read only: it
   * changes nothing in memory or on disk (hydration reads the file once).
   */
  page(after: number, limit: number): UsageRecordPage {
    this.ensureHydrated();
    // Rows are in seq order; find the first with seq > after.
    let lo = 0;
    let hi = this.records.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.records[mid].seq <= after) lo = mid + 1;
      else hi = mid;
    }
    const records = this.records.slice(lo, lo + limit).map((r) => ({ ...r }));
    const nextAfter = records.length > 0 ? records[records.length - 1].seq : after;
    return { ledgerId: this.ledgerId, records, nextAfter, hasMore: lo + records.length < this.records.length };
  }

  /** The record's id, last seq and how many rows fall in `period`. */
  status(period: string = currentMonth()): UsageRecordsStatus {
    this.ensureHydrated();
    return {
      ledgerId: this.ledgerId,
      lastSeq: this.lastSeq,
      rowsThisPeriod: this.records.filter((r) => r.period === period).length,
    };
  }

  /** Fleet totals for a period. */
  totals(period: string = currentMonth()): ClaimMeterTotals {
    this.ensureHydrated();
    const prefix = `${period}\u0000`;
    const byVerdict: Record<string, number> = {};
    let used = 0;
    let keys = 0;
    for (const [key, usage] of this.usage) {
      if (!key.startsWith(prefix) || usage.used === 0) continue;
      keys += 1;
      used += usage.used;
      for (const [verdict, n] of Object.entries(usage.byVerdict)) byVerdict[verdict] = (byVerdict[verdict] ?? 0) + n;
    }
    let reserved = 0;
    for (const n of this.reserved.values()) reserved += n;
    return { period, used, reserved, keys, byVerdict, ledgerWriteFailures: this.writeFailures, refusedIdentifiers: this.refused };
  }

  /**
   * Billed claims in [from, to): usage rows whose ts falls in the window, less
   * every usage row a void row cancels. A void cancels the row it names wherever
   * the void itself falls (the rule `index` applies to a period), so a claim
   * voided after the window closed is not billed in it either. Void rows are
   * never counted. Read only.
   */
  billedUsageBetween(from: Date, to: Date): number {
    this.ensureHydrated();
    const fromMs = from.getTime();
    const toMs = to.getTime();
    // The usage identifiers void rows cancel, by each void's own `voids` field.
    const voided = new Set<string>();
    for (const row of this.records) if (row.kind === 'void' && row.voids !== undefined) voided.add(row.voids);
    let billed = 0;
    for (const row of this.records) {
      if (row.kind !== 'usage' || voided.has(row.identifier)) continue;
      const ts = Date.parse(row.ts);
      if (!Number.isFinite(ts) || ts < fromMs || ts >= toMs) continue;
      billed += 1;
    }
    return billed;
  }

  /** Rows this process could not write. 0 = healthy. */
  getWriteFailures(): number {
    return this.writeFailures;
  }
}

let meter: ClaimMeter | null = null;

export function getClaimMeter(): ClaimMeter {
  if (!meter) meter = new ClaimMeter();
  return meter;
}

/** Drop the in-process meter (tests, ledger-path changes). Does not touch the file. */
export function resetClaimMeter(): void {
  meter = null;
}
