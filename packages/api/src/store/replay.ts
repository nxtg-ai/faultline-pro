import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Claim, VerificationResult } from '@nxtg/faultline/types.js';
import { abstainScanWithoutSource, abstainWithoutSource } from '@nxtg/faultline/lib/verdict-guard.js';
import { claimMeterLedgerPath, getClaimMeter, REPLAY_WINDOW_MS } from './claim-meter.js';
import { requestGrounding } from '../lib/grounding.js';

/**
 * replay.ts — a recorded request, served again unbilled (docs/billing-event.md rule 3).
 *
 * A claim is billed once, when its verdict is recorded. The same key (and, behind
 * faultline-web's server key, the same user) repeating the same request within 7
 * days gets the recorded verdicts and writes no new usage row: a dropped stream, a
 * retried request, a reconnect.
 *
 * THE SAME REQUEST is one replay key: a SHA-256 over the caller (cacheCaller), the
 * SHA-256 of the whole input text, the provider, the verify cap the request ran
 * under, its pipelineConfig and its grounding mode. Only the hash is ever written.
 *
 * TWO HALVES, both on the ledger volume.
 * - The billing half: every usage row a replayable request writes carries
 *   `replay` (the key), so the claim meter knows which scan id the request was
 *   billed under (ClaimMeter.replayRecord). A repeat runs under that scan id, and
 *   a claim already billed there gets no second row (the usage identifier is
 *   scanId:claimId).
 * - The record: the request's claims and recorded verdicts, and a finished
 *   full-scan job's result, in replay-records.jsonl beside the claim ledger, so a
 *   restart keeps them. Each record belongs to the one key (and user) that
 *   produced it and is never served to another. It is purged at 7 days, and the
 *   oldest written is evicted over a size bound (FAULTLINE_REPLAY_MAX_RECORDS,
 *   FAULTLINE_REPLAY_MAX_BYTES). Evicting a record voids nothing: a repeat is
 *   verified again and billed nothing new. Grounds for keeping it (the provider
 *   terms) are in docs/INTEGRATION.md, When a claim is billed.
 *
 * A PARTLY RECORDED request (a stream cut off, a claim whose provider call failed)
 * keeps its extracted claims and the verdicts recorded so far; a repeat re-sends
 * those and verifies only the rest (ScanOptions.resume). A provider error is never
 * recorded, so it is checked again.
 */

/** How long a recorded request may be fetched again, unbilled (one constant with the usage record's index). */
export { REPLAY_WINDOW_MS };
/** Records kept at most, by default; the oldest written is dropped first. `FAULTLINE_REPLAY_MAX_RECORDS` overrides. */
export const MAX_REPLAY_ENTRIES = 2_000;
/** Bytes of records kept at most, by default; the oldest written is dropped first. `FAULTLINE_REPLAY_MAX_BYTES` overrides. */
export const MAX_REPLAY_BYTES = 64 * 1024 * 1024;

function positiveEnv(name: string, fallback: number): number {
  const n = Number((process.env[name] ?? '').trim());
  return Number.isInteger(n) && n >= 1 ? n : fallback;
}

/**
 * Where the records live: beside the claim ledger, on the same volume
 * (`/var/log/faultline/replay-records.jsonl` in production).
 * `FAULTLINE_REPLAY_RECORDS` overrides.
 */
export function replayRecordsPath(): string {
  const raw = (process.env.FAULTLINE_REPLAY_RECORDS ?? '').trim();
  return raw === '' ? join(dirname(claimMeterLedgerPath()), 'replay-records.jsonl') : raw;
}

/** What makes two requests the same request. */
export interface ReplayRequest {
  /** cacheCaller: the API key and, behind the server key, the user. */
  caller: string;
  text: string;
  provider: string;
  verifyCap: number;
  pipelineConfig?: unknown;
  grounding: string;
}

/** JSON with object keys sorted, so equal configs hash equal whatever their key order. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value as object).sort().map((k) => [k, canonical((value as Record<string, unknown>)[k])]));
  }
  return value;
}

const sha256 = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex');

/** The replay key: a hash, never the text. */
export function replayKey(request: ReplayRequest): string {
  return sha256(JSON.stringify(['scan-v1', request.caller, sha256(request.text), request.provider, request.verifyCap,
    canonical(request.pipelineConfig ?? null), request.grounding]));
}

/**
 * The same request on a route that does not serve from a record (every verifying
 * route but POST /scan and the streams): the caller, the route (`family`), the
 * SHA-256 of the whole input, the provider and the grounding mode. It keys billing
 * dedup only: a repeat is verified again, free once per claim per key within the window, then billed (N2, ClaimMeter.commitScans).
 */
export function routeRequestKey(caller: string, family: string, inputSha256: string, provider: string): string {
  return sha256(JSON.stringify(['route-v1', caller, family, inputSha256, provider, requestGrounding()]));
}

/** The SHA-256 of a text, as the engine fingerprints a scan's input (ScanResult.inputSha256). */
export const textSha256 = (text: string): string => sha256(text);

/** The caller of a key's own work (cacheCaller for any key but the server key): background runs use it. */
export const ownerCaller = (keyId: string): string => `${keyId}\u0000${keyId}`;

/** One request's record. */
export interface ReplayEntry {
  readonly key: string;
  readonly keyId: string;
  /** The usage record's scan id (a bare UUID) every row of this request is written under. */
  readonly scanId: string;
  /**
   * When the window opened: the time of the request's first usage row (the meter's
   * replay record), the one clock for keeping the record and for billing dedup (N6).
   * Before any row is written it is when the entry was opened, and it moves to the
   * first row's time when that row is written.
   */
  since: number;
  /** The claims the request's extraction returned, once known. */
  claims?: Claim[];
  /** Recorded verdicts by claim id. Never a provider error. */
  verifications: Record<string, VerificationResult>;
  /** The whole engine result, once every verdict it holds is recorded and none is a provider error. */
  result?: Record<string, unknown>;
}

/** A finished full-scan job's result, kept for its owner for the window (store/full-scan-jobs.ts). */
export interface KeptJob {
  jobId: string;
  keyId: string;
  createdAt: number;
  /** When its window opened: its first usage row's time, or when its result was recorded (N6). */
  since: number;
  [field: string]: unknown;
}

type Held =
  | { kind: 'replay'; id: string; keyId: string; since: number; bytes: number; entry: ReplayEntry }
  | { kind: 'job'; id: string; keyId: string; since: number; bytes: number; job: KeptJob };

/** How a record line is appended. Tests swap it to model a failing volume. */
type RecordAppend = (path: string, data: string) => void;
const fsAppend: RecordAppend = (path, data) => appendFileSync(path, data);
let appendRecord: RecordAppend = fsAppend;

/** Tests only: replace the record append (null restores the filesystem one). */
export function setReplayAppendForTests(fn: RecordAppend | null): void {
  appendRecord = fn ?? fsAppend;
}

const isProviderError = (v: unknown): boolean => (v as { apiError?: unknown } | undefined)?.apiError === true;
const jobId = (id: string): string => `job:${id}`;

/** The line a record is written as. */
function lineOf(held: Held): string {
  return held.kind === 'replay'
    ? JSON.stringify({ kind: 'replay', id: held.id, keyId: held.keyId, since: held.since, scanId: held.entry.scanId, claims: held.entry.claims, verifications: held.entry.verifications, result: held.entry.result })
    : JSON.stringify({ kind: 'job', id: held.id, keyId: held.keyId, since: held.since, job: held.job });
}

/** A line read back, or null when it is not a well-formed record. */
function heldOf(line: string): Held | null {
  let v: Record<string, unknown>;
  try {
    v = JSON.parse(line) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (typeof v.id !== 'string' || typeof v.keyId !== 'string' || typeof v.since !== 'number') return null;
  if (v.kind === 'replay' && typeof v.scanId === 'string' && v.verifications && typeof v.verifications === 'object') {
    const entry: ReplayEntry = {
      key: v.id, keyId: v.keyId, scanId: v.scanId, since: v.since,
      verifications: v.verifications as Record<string, VerificationResult>,
      ...(Array.isArray(v.claims) ? { claims: v.claims as Claim[] } : {}),
      ...(v.result && typeof v.result === 'object' ? { result: v.result as Record<string, unknown> } : {}),
    };
    return { kind: 'replay', id: v.id, keyId: v.keyId, since: v.since, bytes: line.length, entry };
  }
  if (v.kind === 'job' && v.job && typeof v.job === 'object') {
    return { kind: 'job', id: v.id, keyId: v.keyId, since: v.since, bytes: line.length, job: v.job as KeptJob };
  }
  return null;
}

export class ReplayStore {
  readonly path = replayRecordsPath();
  private held = new Map<string, Held>();
  private bytes = 0;
  /** Lines in the file, superseded ones included (compaction rewrites them away). */
  private fileLines = 0;
  private readonly maxRecords = positiveEnv('FAULTLINE_REPLAY_MAX_RECORDS', MAX_REPLAY_ENTRIES);
  private readonly maxBytes = positiveEnv('FAULTLINE_REPLAY_MAX_BYTES', MAX_REPLAY_BYTES);
  /** Appends or rewrites that did not reach the volume. A record not written is re-verified on repeat; billing is unaffected. */
  writeFailures = 0;

  constructor(now: number = Date.now()) {
    let lines: string[] = [];
    try {
      if (existsSync(this.path) && statSync(this.path).isFile()) lines = readFileSync(this.path, 'utf8').split('\n').filter((l) => l.trim() !== '');
    } catch {
      lines = [];
    }
    for (const line of lines) {
      const read = heldOf(line);
      if (read) this.put(read);
    }
    this.fileLines = lines.length;
    this.dropExpired(now);
    this.evictOverBound();
    if (this.fileLines !== this.held.size) this.compact();
  }

  /**
   * The record for `key`: the one held, or a new one under the scan id the usage
   * record holds for it, or a new one under a new scan id. Synchronous, so two
   * identical requests in flight share one scan id (and one bill per claim). A
   * record belongs to one key: another key never gets it.
   */
  open(keyId: string, key: string, now: number = Date.now()): ReplayEntry {
    this.dropExpired(now);
    const held = this.held.get(key);
    if (held && held.kind === 'replay' && held.keyId === keyId) return held.entry;
    const recorded = getClaimMeter().replayRecord(keyId, key, new Date(now));
    const entry: ReplayEntry = { key, keyId, scanId: recorded?.scanId ?? randomUUID(), since: recorded?.since ?? now, verifications: {} };
    // Not written until it records something; held so a request in flight shares it.
    if (!held) this.put({ kind: 'replay', id: key, keyId, since: entry.since, bytes: 0, entry });
    return entry;
  }

  /** Keep the extracted claims, so a repeat can verify only what is missing. */
  recordClaims(entry: ReplayEntry, claims: Claim[]): void {
    entry.claims = claims;
    this.write(entry);
  }

  /** Keep one recorded verdict (after its usage row, if billable, was written). A provider error is not kept. */
  recordVerdict(entry: ReplayEntry, claimId: string, verdict: VerificationResult): void {
    if (isProviderError(verdict)) return;
    // Held through the read guard, so a record never serves a definite verdict without an openable source.
    entry.verifications[claimId] = abstainWithoutSource(verdict);
    this.write(entry);
  }

  /** Keep a served result (after its usage rows were written). Complete only when no verdict is a provider error. */
  recordResult(entry: ReplayEntry, result: { claims?: unknown; verifications?: unknown }): void {
    if (Array.isArray(result.claims)) entry.claims = result.claims as Claim[];
    const verifications = (result.verifications && typeof result.verifications === 'object' ? result.verifications : {}) as Record<string, VerificationResult>;
    for (const [claimId, verdict] of Object.entries(verifications)) {
      if (!isProviderError(verdict)) entry.verifications[claimId] = abstainWithoutSource(verdict);
    }
    if (!Object.values(verifications).some(isProviderError)) entry.result = abstainScanWithoutSource(result) as Record<string, unknown>;
    this.write(entry);
  }

  /** Keep a full-scan job (its progress, or its result) for its owner, for the window from its `since` (N6). True when the line reached the volume. */
  keepJob(job: KeptJob): boolean {
    return this.append({ kind: 'job', id: jobId(job.jobId), keyId: job.keyId, since: job.since, bytes: 0, job });
  }

  /** A kept full-scan job, for its owner only, inside the window. */
  keptJob(id: string, keyId: string, now: number = Date.now()): KeptJob | undefined {
    this.dropExpired(now);
    const held = this.held.get(jobId(id));
    return held && held.kind === 'job' && held.keyId === keyId ? held.job : undefined;
  }

  /** Every full-scan job kept inside the window (the job store reads them on boot). */
  keptJobs(now: number = Date.now()): KeptJob[] {
    this.dropExpired(now);
    return [...this.held.values()].flatMap((held) => (held.kind === 'job' ? [held.job] : []));
  }

  /** Drop records past the window, from memory and from the file. */
  purge(now: number = Date.now()): void {
    this.dropExpired(now);
    if (this.fileLines !== this.held.size) this.compact();
  }

  private write(entry: ReplayEntry): void {
    // One clock (N6): once the request has a usage row, its window starts at that row, so
    // the record is kept exactly as long as the meter answers repeats under its scan id.
    const billed = getClaimMeter().replayRecord(entry.keyId, entry.key);
    if (billed && billed.scanId === entry.scanId) entry.since = billed.since;
    this.append({ kind: 'replay', id: entry.key, keyId: entry.keyId, since: entry.since, bytes: 0, entry });
  }

  /** Hold a record and append its line. The file keeps only the newest line per record once compacted. */
  private append(record: Held): boolean {
    const line = lineOf(record);
    this.put({ ...record, bytes: line.length } as Held);
    let size: number | null = null;
    let written = false;
    try {
      const dir = dirname(this.path);
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
      size = existsSync(this.path) ? statSync(this.path).size : 0;
      appendRecord(this.path, line + '\n');
      this.fileLines += 1;
      written = true;
    } catch {
      this.writeFailures += 1;
      // Bytes a failed append landed are cut back, so the next line never joins a fragment.
      try {
        if (size !== null && existsSync(this.path) && statSync(this.path).size > size) truncateSync(this.path, size);
      } catch {
        // A fragment that stays is no JSON, so it is never read as a record.
      }
    }
    if (this.evictOverBound() > 0 || this.fileLines > 2 * this.held.size + 100) this.compact();
    return written;
  }

  /** Hold `record` as the newest, replacing an older copy. */
  private put(record: Held): void {
    const old = this.held.get(record.id);
    if (old) {
      this.bytes -= old.bytes;
      this.held.delete(record.id);
    }
    this.held.set(record.id, record);
    this.bytes += record.bytes;
  }

  private remove(id: string): void {
    const old = this.held.get(id);
    if (!old) return;
    this.bytes -= old.bytes;
    this.held.delete(id);
  }

  private dropExpired(now: number): void {
    for (const [id, record] of this.held) if (now - record.since >= REPLAY_WINDOW_MS) this.remove(id);
  }

  /**
   * Drop the oldest written records over the size bound. Dropping a record voids
   * nothing: its billed rows stand, and the usage record still names the scan id a
   * repeat is billed under, so a repeat is verified again and billed nothing new.
   */
  private evictOverBound(): number {
    let evicted = 0;
    while (this.held.size > this.maxRecords || this.bytes > this.maxBytes) {
      const oldest = this.held.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.remove(oldest);
      evicted += 1;
    }
    return evicted;
  }

  /** Rewrite the file with the records held, written ones only (atomically: a temp file, then rename). */
  private compact(): void {
    const lines = [...this.held.values()].filter((r) => r.bytes > 0).map(lineOf);
    const tmp = `${this.path}.tmp`;
    try {
      const dir = dirname(this.path);
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
      writeFileSync(tmp, lines.length > 0 ? lines.join('\n') + '\n' : '');
      renameSync(tmp, this.path);
      this.fileLines = lines.length;
    } catch {
      this.writeFailures += 1;
    }
  }
}

let store: ReplayStore | null = null;

/** The process's record store (a new one when the volume path changed, as in tests). */
export function getReplayStore(): ReplayStore {
  if (!store || store.path !== replayRecordsPath()) store = new ReplayStore();
  return store;
}

/** Drop the store held in memory (tests; a restart rereads the file). */
export function resetReplayStore(): void {
  store = null;
}
