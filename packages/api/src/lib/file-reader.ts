import { existsSync, readFileSync } from 'node:fs';
import { extractTextFromBuffer } from '@nxtg/faultline/cli/extract.js';
import { ExtractionError } from '@nxtg/faultline/providers/extraction-error.js';
import { FileTooLargeError, UnusableFileError } from './extraction-failure.js';
import { startReaderProcess } from './reader-process.js';

/**
 * Reads the text of uploaded files, each in a process of its own, one at a time. A page
 * scanned as a picture needs far more memory than its file, and a small file can be made to
 * unpack to any size: what is too much ends that process (`text_too_demanding`), not the server.
 * A page scanned in colour at 600 dpi takes 450 MB, a photo of 24 megapixels 360.
 */
const LIMITS = { ms: 60_000, rssMb: 500, waitMs: 60_000 };
const WATCH_MS = 5;
const PAGE_BYTES = 4096;

type Answer = { ready: true } | { text: string } | { failed: string } | { damaged: true } | { noText: string } | { broken: 'reader_start' | 'reader_crash' };

let apart = false;
/** Read files in processes of their own from now on. Without it they are read here (tests). */
export function readFilesApart(on: boolean): void {
  apart = on;
}

/** Said at the start: without this file here, each picture needs it from the network first. */
export function warnWithoutLanguageFile(): void {
  if (!existsSync('eng.traineddata')) console.error('[file-reader] eng.traineddata is missing: pictures can only be read while it can be fetched');
}

function rssMb(pid: number): number {
  try {
    return Number(readFileSync(`/proc/${pid}/statm`, 'utf8').split(' ')[1]) * PAGE_BYTES / 1e6;
  } catch {
    return 0;
  }
}

function readApart(file: Buffer, mimetype: string, limits: typeof LIMITS): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = startReaderProcess('./file-reader-process.mjs', 128);
    const watch = setInterval(() => { if (rssMb(child.pid!) > limits.rssMb) child.kill('SIGKILL'); }, WATCH_MS);
    const timer = setTimeout(() => { child.kill('SIGKILL'); }, limits.ms);
    child.on('message', (answer: Answer) => {
      if ('ready' in answer) child.send({ file, mimetype });
      else if ('text' in answer) resolve(answer.text);
      else if ('failed' in answer) reject(new Error(answer.failed));
      else if ('damaged' in answer) reject(UnusableFileError.damaged(mimetype.startsWith('image/')));
      else if ('noText' in answer) reject(new UnusableFileError(answer.noText));
      else {
        // One of two fixed words, never the reason itself: it can quote the file. reader_start: eng.traineddata could not be loaded.
        console.error(answer.broken === 'reader_start' ? '[file-reader] a file was not read: reader_start' : '[file-reader] a file was not read: reader_crash');
        reject(new Error('The file could not be read just now. Try again later. Nothing was checked and nothing was charged.'));
      }
    });
    child.on('error', reject);
    child.on('exit', () => {
      clearInterval(watch);
      clearTimeout(timer);
      // Does nothing after an answer.
      reject(new FileTooLargeError(new Error('the file reader ended'), mimetype.startsWith('image/')));
    });
  });
}

let last: Promise<unknown> = Promise.resolve();

/** The text in an uploaded file. How many may wait here is counted in places.uploads. */
export async function textOfFile(file: Buffer, mimetype: string, limits: typeof LIMITS = LIMITS): Promise<string> {
  return apart ? inTurn(file, mimetype, limits) : extractTextFromBuffer(file, mimetype);
}

async function inTurn(file: Buffer, mimetype: string, limits: typeof LIMITS): Promise<string> {
  let late = false;
  const turn = last.then(() => {
    if (late) throw new ExtractionError('busy');
    clearTimeout(timer);
    return readApart(file, mimetype, limits);
  });
  last = turn.catch(() => {});
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tooLong = new Promise<never>((_, reject) => { timer = setTimeout(() => { late = true; reject(new ExtractionError('busy')); }, limits.waitMs); });
  return Promise.race([turn, tooLong]);
}
