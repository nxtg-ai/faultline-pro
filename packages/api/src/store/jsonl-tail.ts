import { closeSync, existsSync, openSync, readFileSync, readSync, statSync, truncateSync } from 'node:fs';

/**
 * jsonl-tail.ts — the tail rule of an append-only JSONL ledger (N1), shared by
 * the claim meter (claim-meter.ts) and the full-scan job ledger (full-scan-jobs.ts).
 *
 * A LINE COUNTS ONLY ONCE ITS NEWLINE LANDED. Bytes after the last newline are a
 * fragment of a write that did not finish, never a line, so a reader drops them
 * (readCompleteLines).
 *
 * NO APPEND IS EVER JOINED TO A FRAGMENT. A fragment a later append ended with
 * its own newline would become a complete line, and a restart would count it.
 * So an append that reports an error is cut back to the size the file had
 * before it (unless every byte landed, which is a success). When the cut-back
 * fails, the ledger is "line broken": its next append starts with '#\n', which
 * spoils the fragment (no longer JSON) before anything new is written. On boot,
 * before anything is written, a fragment left by an earlier process is cut back
 * to the last complete line, or failing that the ledger starts line broken.
 */

/** How a ledger is cut back. Each ledger passes its own, so tests can model a truncate that fails. */
export type LedgerTruncate = (path: string, size: number) => void;
export const fsTruncate: LedgerTruncate = (path, size) => truncateSync(path, size);

/** How a ledger is appended. */
export type LedgerAppend = (path: string, data: string) => void;

/** Written first after a broken line: it ends the fragment as a line that is no JSON. */
export const FRAGMENT_SPOILER = '#\n';

/** The size of `path` when it is a regular file, else null (missing, or a device). */
export function regularFileSize(path: string): number | null {
  try {
    if (!existsSync(path)) return 0;
    const stat = statSync(path);
    return stat.isFile() ? stat.size : null;
  } catch {
    return null;
  }
}

/** Cut a regular file back to `size` after a failed append. True when the file is `size` bytes again. */
export function cutBack(path: string, size: number | null, truncate: LedgerTruncate = fsTruncate): boolean {
  if (size === null) return false;
  try {
    if (existsSync(path) && statSync(path).size > size) truncate(path, size);
    return regularFileSize(path) === size;
  } catch {
    return false;
  }
}

/**
 * The file's newline-terminated lines. Bytes after the last newline are a
 * fragment of a write that did not finish, never a line: a record counts only
 * once its newline landed (N1).
 */
export function readCompleteLines(path: string): string[] {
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

/**
 * True when the file is exactly `sizeBefore` bytes followed by `data`: an append
 * that reported an error landed every byte (the last one a newline). Any read
 * error, a size that differs or a byte that differs is false.
 */
export function landedInFull(path: string, sizeBefore: number | null, data: string): boolean {
  if (sizeBefore === null) return false;
  const expected = Buffer.from(data, 'utf8');
  let fd: number | null = null;
  try {
    if (regularFileSize(path) !== sizeBefore + expected.length) return false;
    fd = openSync(path, 'r');
    const actual = Buffer.alloc(expected.length);
    return readSync(fd, actual, 0, expected.length, sizeBefore) === expected.length && actual.equals(expected);
  } catch {
    return false;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

/** True when the file is empty or its last byte is a newline (the next append starts a fresh line). */
export function endsOnLineBreak(path: string): boolean {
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

/** A file's bytes split at newlines. */
export interface LineScan {
  /** Each newline-terminated line, with the byte offset it starts at. */
  lines: Array<{ start: number; text: string }>;
  /** Byte offset just after the last newline (0 when there is none). */
  end: number;
  /** The bytes after the last newline, when there are any: a fragment, never a line. */
  fragment: string | null;
}

/** The whole file when it is a regular file, else null (missing, a device, or unreadable). */
export function readRegularFile(path: string): Buffer | null {
  try {
    if (!existsSync(path) || !statSync(path).isFile()) return null;
    return readFileSync(path);
  } catch {
    return null;
  }
}

/** Split `buf` into its newline-terminated lines and the fragment after them. */
export function scanLines(buf: Buffer): LineScan {
  const lines: LineScan['lines'] = [];
  let start = 0;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] !== 0x0a) continue;
    lines.push({ start, text: buf.subarray(start, i).toString('utf8') });
    start = i + 1;
  }
  return { lines, end: start, fragment: start < buf.length ? buf.subarray(start).toString('utf8') : null };
}

/**
 * BOOT TAIL for a ledger with no frames: cut an unterminated fragment back to the
 * last complete line. Returns whether the ledger is line broken afterwards (a
 * fragment the cut-back could not remove), so its next append must spoil it first.
 */
export function repairFragmentTail(path: string, truncate: LedgerTruncate = fsTruncate): boolean {
  const buf = readRegularFile(path);
  if (buf === null) return false;
  const scan = scanLines(buf);
  if (scan.fragment === null) return false;
  return !cutBack(path, scan.end, truncate);
}

/** What an append under the tail rule did. */
export interface TailAppendResult {
  /** True when every byte reached the file (the append did not throw, or it landed in full anyway). */
  ok: boolean;
  /** The file's size before the append, null when it was not a regular file. */
  sizeBefore: number | null;
  /** True when a failed append was cut back to `sizeBefore`. */
  cutBack: boolean;
  /** Whether the ledger is line broken now: its next append must start with FRAGMENT_SPOILER. */
  lineBroken: boolean;
}

/**
 * Append `data` (newline-terminated lines) under the tail rule. When `lineBroken`,
 * FRAGMENT_SPOILER goes first. An append that reports an error but landed every
 * byte is a success. Otherwise the bytes it landed are cut back; when that fails
 * too, the ledger is line broken unless the file happens to end on a newline.
 */
export function appendOnFreshLine(
  path: string,
  data: string,
  lineBroken: boolean,
  append: LedgerAppend,
  truncate: LedgerTruncate = fsTruncate,
): TailAppendResult {
  const sizeBefore = regularFileSize(path);
  const payload = (lineBroken ? FRAGMENT_SPOILER : '') + data;
  try {
    append(path, payload);
    return { ok: true, sizeBefore, cutBack: false, lineBroken: false };
  } catch {
    if (landedInFull(path, sizeBefore, payload)) return { ok: true, sizeBefore, cutBack: false, lineBroken: false };
    if (cutBack(path, sizeBefore, truncate)) return { ok: false, sizeBefore, cutBack: true, lineBroken };
    return { ok: false, sizeBefore, cutBack: false, lineBroken: !endsOnLineBreak(path) };
  }
}
