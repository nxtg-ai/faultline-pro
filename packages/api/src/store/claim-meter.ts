import { appendFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { isBillableVerdict, MAX_CLAIM_ID_LENGTH, VERDICT_STATUSES, type VerdictStatus } from '@nxtg/faultline/lib/verdict-guard.js';
import { currentMonth } from './provider-spend.js';
import {
  appendOnFreshLine, cutBack as cutBackTo, fsTruncate, readCompleteLines, readRegularFile, scanLines, type LedgerTruncate,
} from './jsonl-tail.js';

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
 * RESERVATIONS live in memory only. A route reserves the most claims it may
 * verify BEFORE any provider call; `reserve` is one synchronous
 * check-and-increment, so two concurrent requests cannot both pass a cap only
 * one fits. After the run the route commits the claims with a billable verdict and
 * releases the rest. A crash loses only reservations, which frees capacity.
 * The reservation records the key's Stripe customer as it is when the claims are
 * reserved, and its rows carry that customer even if the key is rebound,
 * cleared or deleted before they are committed.
 *
 * RE-CHECKS. A coverage re-check is never billed, so a
 * metered key's free re-checks are bounded: at most its claim cap in a UTC month
 * (`takeRecheck`). Each re-check is written as one `{"kind":"recheck",...}` line
 * BEFORE its provider call, in the same synchronous step that checks and counts
 * it, so a restart reads the count back and concurrent scans cannot pass the
 * bound together. A re-check line has no seq and no frame: it is never a usage
 * row, never in the usage-record pages or totals, and a binary that does not know
 * it skips it like a probe row. When the line cannot be written the re-check is
 * not run (`recheck_not_recorded`).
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
}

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
    const added = this.meter.commitScans(this.keyId, scans, this.stripeCustomerId, now);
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

export function isClaimLedgerUnavailable(err: unknown): err is ClaimLedgerUnavailableError {
  return err instanceof ClaimLedgerUnavailableError;
}

/** One scan's claims in a commit. */
export interface ScanCommit {
  scanId: string;
  claims: CommittedClaim[];
}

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

/** How the ledger is cut back. Tests swap it to model a truncate that fails. */
let truncateLedger: LedgerTruncate = fsTruncate;

/** Tests only: replace the ledger truncate (null restores the filesystem one). */
export function setClaimMeterTruncateForTests(fn: LedgerTruncate | null): void {
  truncateLedger = fn ?? fsTruncate;
}

/** Cut the ledger back to `size` after a failed append (the shared tail rule, jsonl-tail.ts). */
const cutBack = (path: string, size: number | null): boolean => cutBackTo(path, size, truncateLedger);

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
  const buf = readRegularFile(path);
  if (buf === null) return null;
  const scan = scanLines(buf);
  const lines = scan.lines.map((line) => ({ ...line, value: parseObject(line.text) }));
  const start = scan.end;
  const fragmentText = scan.fragment;
  const closed = new Set<string>();
  for (const { value: v } of lines) if (v && isString(v.frame) && (v.kind === 'commit' || v.kind === 'abort')) closed.add(v.frame);
  const frames = new Set<string>();
  const fragmentFrame = fragmentText === null ? undefined : FRAME_IN_TEXT.exec(fragmentText)?.[1];
  if (fragmentFrame !== undefined) frames.add(fragmentFrame);
  let boundary = start;
  for (let i = lines.length - 1; i >= 0; i--) {
    const { value: v, text } = lines[i];
    const unfinished = v !== null && isString(v.frame) && !closed.has(v.frame) && (v.kind === 'header' || v.kind === 'usage' || v.kind === 'void');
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
  /** One entry per re-check line: the period and the key it counts against. */
  rechecks: Array<{ period: string; keyId: string }>;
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
  // Newline-terminated lines only (N1, jsonl-tail.ts): a commit marker counts once its newline landed.
  for (const line of readCompleteLines(path)) {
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
    return marked !== undefined && marked === rowsInFrame.get(frame);
  };
  let ledgerId: string | null = null;
  let lastSeq = 0;
  const taken = new Set<string>();
  const rows: UsageRecord[] = [];
  const rechecks: Array<{ period: string; keyId: string }> = [];
  for (const v of values) {
    if (!counts(v.frame)) continue;
    if (v.kind === 'recheck') {
      if (isString(v.period) && isString(v.keyId)) rechecks.push({ period: v.period, keyId: v.keyId });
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
  }
  return { ledgerId, rows, rechecks };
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
  /** Free coverage re-checks taken, per (period, keyId). */
  private rechecks = new Map<string, number>();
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
    for (const row of read.rows) this.index(row);
    for (const r of read.rechecks) {
      const key = usageKey(r.period, r.keyId);
      this.rechecks.set(key, (this.rechecks.get(key) ?? 0) + 1);
    }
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
  private index(row: UsageRecord): void {
    this.records.push(row);
    this.byIdentifier.set(row.identifier, row);
    this.lastSeq = row.seq;
    if (row.kind === 'usage') {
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
   * the lines are a frame and the cut-back fails too, the meter is fenced and the
   * frame is marked aborted at once (abortFencedNow).
   *
   * An append that reports an error may still have landed in full (an error
   * reported after the bytes reached the file). The tail is read back first: when
   * every byte of this append is on disk, newline-terminated commit marker
   * included, a restart would count it, so it IS a commit and true is returned.
   * Answering 503 for it would refuse a request that a restart then bills.
   */
  private writeLines(lines: string[], frame?: string): boolean {
    const lineBroken = this.lineBroken;
    // The shared tail rule (jsonl-tail.ts): after a broken line, '#' spoils whatever
    // fragment it ends (no longer JSON), so a write that lands only this prefix never
    // completes a refused marker (N1); a failed append is cut back, or leaves the ledger line broken.
    const result = appendOnFreshLine(claimMeterLedgerPath(), lines.map((l) => l + '\n').join(''), lineBroken, appendToLedger, truncateLedger);
    this.lineBroken = result.lineBroken;
    if (result.ok) return true;
    this.writeFailures += 1;
    this.admissionClosed = true;
    if (!result.cutBack && frame !== undefined && this.fence === null) {
      this.fence = { frames: [frame], sizeBefore: result.sizeBefore, lineBroken };
      this.abortFencedNow();
    }
    return false;
  }

  /**
   * A refused frame could not be cut back: write its abort line now, so that a
   * restart before the next write reads the fragment as refused, not only when
   * the next reserve or commit repairs the fence. Admission stays closed (a probe
   * reopens it). If the abort does not land either, the fence stays and boot
   * repair (repairBootTail) handles the tail.
   */
  private abortFencedNow(): void {
    const fence = this.fence;
    if (fence === null) return;
    if (this.writeLines(fence.frames.map((f) => JSON.stringify({ kind: 'abort', frame: f }))) && this.reconciles()) this.fence = null;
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
  private appendRows(fields: Array<Omit<UsageRecord, 'seq'>>, now: Date): boolean {
    if (fields.length === 0) return true;
    if (!this.repairFence()) return false;
    const frame = randomUUID();
    const header = this.pendingHeader(now);
    const rows: UsageRecord[] = fields.map((f, i) => ({ seq: this.lastSeq + 1 + i, ...f }));
    const lines = [
      ...(header ? [JSON.stringify({ ...header, frame })] : []),
      ...rows.map((r) => JSON.stringify({ ...r, frame })),
      JSON.stringify({ kind: 'commit', frame, rows: rows.length }),
    ];
    if (!this.writeLines(lines, frame)) return false;
    if (header) this.ledgerId = header.ledgerId;
    for (const row of rows) this.index(row);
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
  ): ReserveOutcome {
    this.ensureHydrated();
    if (!this.ledgerWritable()) return { ok: false, error: 'ledger_unavailable' };
    const period = currentMonth(now);
    const used = this.usage.get(usageKey(period, keyId))?.used ?? 0;
    const reserved = this.reservedFor(keyId);
    const want = Math.max(0, Math.ceil(claims));
    if (used + reserved + want > cap) {
      return { ok: false, cap, used, remaining: Math.max(0, cap - used - reserved), period, resetsAt: periodResetsAt(now) };
    }
    this.reserved.set(keyId, reserved + want);
    return { ok: true, reservation: new ClaimReservation(this, keyId, want, stripeCustomerId) };
  }

  /** A key's free coverage re-checks taken in a period. */
  rechecksUsedFor(keyId: string, period: string = currentMonth()): number {
    this.ensureHydrated();
    return this.rechecks.get(usageKey(period, keyId)) ?? 0;
  }

  /**
   * Take one free coverage re-check for `keyId`, at most `bound` in the current
   * period. Synchronous on purpose: the check, the durable line and the count are
   * one step, done before the re-check's provider call, so concurrent scans cannot
   * pass the bound together and a restart reads the count back. `true` lets the
   * re-check run; `recheck_limit_reached` when the period's bound is used;
   * `recheck_not_recorded` when the line cannot be written (it is then not run).
   */
  takeRecheck(keyId: string, bound: number, now: Date = new Date()): true | 'recheck_limit_reached' | 'recheck_not_recorded' {
    this.ensureHydrated();
    const period = currentMonth(now);
    const key = usageKey(period, keyId);
    const taken = this.rechecks.get(key) ?? 0;
    if (taken >= bound) return 'recheck_limit_reached';
    if (!this.ledgerWritable()) return 'recheck_not_recorded';
    if (!this.writeLines([JSON.stringify({ kind: 'recheck', ts: now.toISOString(), period, keyId })])) return 'recheck_not_recorded';
    this.rechecks.set(key, taken + 1);
    return true;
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
  ): number {
    this.ensureHydrated();
    const period = currentMonth(now);
    const rows: Array<Omit<UsageRecord, 'seq'>> = [];
    const seen = new Set<string>();
    let refused = 0;
    for (const { scanId, claims } of scans) {
      for (const claim of claims) {
        if (!VERDICTS.has(claim.verdict)) continue;
        if (!UUID_PATTERN.test(scanId) || claim.claimId.length === 0 || claim.claimId.length > MAX_CLAIM_ID_LENGTH) {
          refused += 1;
          continue;
        }
        const identifier = claimIdentifier(scanId, claim.claimId);
        if (this.byIdentifier.has(identifier) || seen.has(identifier)) continue;
        seen.add(identifier);
        rows.push({
          ts: now.toISOString(),
          period,
          kind: 'usage',
          keyId,
          stripeCustomerId,
          scanId,
          claimId: claim.claimId,
          verdict: claim.verdict as VerdictStatus,
          provider: claim.provider,
          identifier,
        });
      }
    }
    if (refused > 0) {
      this.refused += refused;
      warnRefused(refused);
    }
    if (!this.appendRows(rows, now)) throw new ClaimLedgerUnavailableError();
    return rows.length;
  }

  /**
   * Cancel every usage row `keyId` committed under `scanId`, once: a void
   * identifier already recorded is skipped, and so is a row whose claimId is in
   * `keep` (a claim whose verdict was served is never voided). Each void row
   * copies the usage row's customer, claim, verdict and provider. Returns how
   * many voids were written.
   */
  voidScan(keyId: string, scanId: string, now: Date = new Date(), keep: ReadonlySet<string> = new Set()): number {
    this.ensureHydrated();
    let written = 0;
    for (const usage of this.openUsage(keyId, scanId, keep)) {
      const usageId = usage.identifier;
      const identifier = voidIdentifier(usageId);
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

  /** The usage rows of `scanId` that are not cancelled, without the claims in `keep`. */
  openUsage(keyId: string, scanId: string, keep: ReadonlySet<string> = new Set()) {
    this.ensureHydrated();
    return [...(this.usageByScan.get(usageKey(keyId, scanId)) ?? [])]
      .map((usageId) => this.byIdentifier.get(usageId))
      .filter((usage) => usage !== undefined && !this.byIdentifier.has(voidIdentifier(usage.identifier)) && !keep.has(usage.claimId)) as UsageRecord[];
  }

  /** True when the record holds any row (usage or void, any period) for `keyId`. */
  hasRowsFor(keyId: string): boolean {
    this.ensureHydrated();
    return this.records.some((row) => row.keyId === keyId);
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

  /** True when a row with this identifier is recorded (a usage row's `scanId:claimId`). */
  hasRow(identifier: string): boolean {
    this.ensureHydrated();
    return this.byIdentifier.has(identifier);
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
