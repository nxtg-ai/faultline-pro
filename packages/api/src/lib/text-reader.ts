import type { ChildProcess } from 'node:child_process';
import { CONTEXT_CALL_CONCURRENCY, setTextReader, splitSentences, type Answers, type ClaimReader, type ContextQuestion, type RuleReader } from '@nxtg/faultline/cli/scan.js';
import { packClaims, unpackClaims } from '@nxtg/faultline/lib/packed-claims.js';
import { ExtractionError, type ExtractionErrorReason } from '@nxtg/faultline/providers/extraction-error.js';
import type { Claim } from '@nxtg/faultline/types.js';
import { readFilesApart } from './file-reader.js';
import { startReaderProcess } from './reader-process.js';
import { PackedJson } from './packed-json.js';

/**
 * Reads texts in a process of its own, so that the server goes on answering whatever a text
 * looks like. Splitting a text into statements takes a moment for prose, and longer for
 * other texts.
 *
 * - One text at a time. The calls to a model are made here, by the process that serves, and
 *   the reader is given the answers (claimsOrQuestions): a slow model holds up nobody.
 * - A text that takes longer than READ_LIMIT_MS, or more memory than READER_HEAP_MB, is
 *   refused (`text_too_demanding`), alone: the reader is ended and a new one started.
 */

export type ReaderTask =
  | { kind: 'claims'; text: string; answers: Answers; asksContext: boolean; cap?: number }
  | { kind: 'count'; text: string }
  | { kind: 'rules'; text: string; ruleNames?: string[] };

export type ReaderAnswer =
  | { ready: true }
  | { packed: Uint8Array }
  | { sentences: number }
  | { extract: string }
  | { contexts: ContextQuestion[] }
  | { findings: Awaited<ReturnType<RuleReader>> }
  | { reason: ExtractionErrorReason }
  | { failed: string };

const READ_LIMIT_MS = 30_000;
const READER_HEAP_MB = 64;

let limits = { ms: READ_LIMIT_MS, heapMb: READER_HEAP_MB };
/** Tests only: smaller limits; without arguments the real ones again. The reader starts anew with its next text. */
export function setReaderLimitsForTests(smaller: Partial<typeof limits> = {}): void {
  limits = { ms: READ_LIMIT_MS, heapMb: READER_HEAP_MB, ...smaller };
  reader?.renew();
}

interface Turn { task: ReaderTask; limitMs: number; resolve: (answer: ReaderAnswer) => void; reject: (error: Error) => void }

/** Whether `worker` keeps this process running: only while it reads. */
function holdOpen(worker: ChildProcess, open: boolean): void {
  for (const part of [worker, worker.channel]) if (open) part?.ref(); else part?.unref();
}

class TextReader {
  private worker: ChildProcess | undefined;
  private ready = false;
  private current: Turn | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly waiting: Turn[] = [];

  read(task: ReaderTask, limitMs: number): Promise<ReaderAnswer> {
    return new Promise((resolve, reject) => {
      this.waiting.push({ task, limitMs, resolve, reject });
      this.next();
    });
  }

  /** Start it before the first text needs it. */
  start(): ChildProcess {
    if (this.worker !== undefined) return this.worker;
    const worker = startReaderProcess('./text-reader-process.mjs', limits.heapMb);
    holdOpen(worker, false);
    this.ready = false;
    worker.on('message', (answer: ReaderAnswer) => {
      if (this.worker !== worker) return;
      if ('ready' in answer) { this.ready = true; this.next(); } else this.end((turn) => turn.resolve(answer));
    });
    worker.on('error', (error: Error & { code?: string }) => this.lost(worker, error));
    worker.on('exit', () => this.lost(worker, new Error('the text reader ended')));
    this.worker = worker;
    return worker;
  }

  /** End the reader; the next text starts another. */
  renew(): void {
    const last = this.worker;
    this.worker = undefined;
    last?.kill('SIGKILL');
  }

  private next(): void {
    if (this.current !== undefined || this.waiting.length === 0) return;
    const worker = this.start();
    holdOpen(worker, true);
    if (!this.ready) return;
    const turn = this.waiting.shift()!;
    this.current = turn;
    // Let go at once: an answer that comes just now is late, and the next text must not go to a reader that is ending.
    this.timer = setTimeout(() => {
      this.lost(worker, new Error('time limit'));
      worker.kill('SIGKILL');
    }, turn.limitMs);
    worker.send(turn.task);
  }

  private end(tell: (turn: Turn) => void): void {
    clearTimeout(this.timer);
    const turn = this.current;
    this.current = undefined;
    if (this.worker !== undefined) holdOpen(this.worker, false);
    if (turn !== undefined) tell(turn);
    this.next();
  }

  /** The reader ended: at its limit of time or memory, so by the text it was reading. */
  private lost(worker: ChildProcess, error: Error): void {
    if (this.worker !== worker) return;
    this.worker = undefined;
    // It could not start: no text is to blame, and each that waits is told to come back.
    if (!this.ready) {
      console.error('[text-reader] the reader did not start');
      for (const turn of this.waiting.splice(0)) turn.reject(new ExtractionError('busy', error));
      return;
    }
    this.end((turn) => turn.reject(new ExtractionError('text_too_demanding', error)));
  }
}

let reader: TextReader | undefined;

/** How many sentences `text` has, counted by the reader. */
export async function sentenceCount(text: string): Promise<number> {
  if (reader === undefined) return splitSentences(text).length;
  const answer = await reader.read({ kind: 'count', text }, limits.ms);
  if ('sentences' in answer) return answer.sentences;
  throw new Error('failed' in answer ? answer.failed : 'unexpected answer of the text reader');
}

// ── Claims ──────────────────────────────────────────────────────────────────

/** The packed form a list of claims came in, so that keeping it need not pack it again. */
const packedForm = new WeakMap<readonly Claim[], PackedJson>();

/** `claims` as they are kept (claimsFrom gives them back). */
export function packedClaims(claims: readonly Claim[]): PackedJson {
  return packedForm.get(claims) ?? PackedJson.ofJson(packClaims(claims));
}

export const claimsFrom = (packed: PackedJson): Claim[] => unpackClaims(packed.json());

const readApart: ClaimReader = async (text, provider, cap) => {
  const answers: Answers = { contexts: {} };
  const asksContext = typeof provider.extractContext === 'function';
  for (;;) {
    const step = await reader!.read({ kind: 'claims', text, answers, asksContext, cap }, limits.ms);
    if ('packed' in step) {
      const packed = PackedJson.ofBytes(step.packed);
      const claims = claimsFrom(packed);
      packedForm.set(claims, packed);
      return claims;
    }
    if ('extract' in step) {
      answers.claims = await provider.extractClaims(step.extract);
    } else if ('contexts' in step) {
      const open = [...step.contexts];
      const ask = async (): Promise<void> => {
        for (let next = open.shift(); next !== undefined; next = open.shift()) {
          answers.contexts[next.key] = await provider.extractContext!(next.text, next.claims).catch(() => null) ?? null;
        }
      };
      await Promise.all(Array.from({ length: CONTEXT_CALL_CONCURRENCY }, ask));
    } else if ('reason' in step) {
      throw new ExtractionError(step.reason);
    } else {
      throw new Error('failed' in step ? step.failed : 'unexpected answer of the text reader');
    }
  }
};

const rulesApart: RuleReader = async (text, ruleNames) => {
  const answer = await reader!.read({ kind: 'rules', text, ruleNames }, limits.ms);
  if ('findings' in answer) return answer.findings;
  throw new Error('failed' in answer ? answer.failed : 'unexpected answer of the text reader');
};

/** Read texts and files in processes of their own from now on. Without it they are read by the process that serves (tests). */
export function startTextReader(): void {
  if (reader !== undefined) return;
  reader = new TextReader();
  reader.start();
  setTextReader({ claims: readApart, rules: rulesApart });
  readFilesApart(true);
}

export function stopTextReader(): void {
  const last = reader;
  reader = undefined;
  setTextReader();
  readFilesApart(false);
  last?.renew();
}
