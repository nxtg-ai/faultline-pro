import { readFileSync } from 'node:fs';
import { extname } from 'node:path';
// @ts-ignore -- pdf-parse ships no TypeScript types
import pdf from 'pdf-parse';
import { createWorker } from 'tesseract.js';

export const SUPPORTED_EXTENSIONS = ['.pdf', '.png', '.jpg', '.jpeg', '.webp'];

const MIME_FROM_EXT: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
};

const SUPPORTED_MIMES = ['application/pdf', 'image/png', 'image/jpeg', 'image/webp'];

const TEXT_LIMIT = 50000;

/** The names the PDF reader gives its own errors. */
const PDF_READER_ERRORS = /^(FormatError|XRef\w*|MissingDataException|InvalidPDFException|MissingPDFException|UnexpectedResponseException|UnknownErrorException|PasswordException|NotImplementedException)\b/;

export function mimeFromExtension(ext: string): string {
  return MIME_FROM_EXT[ext.toLowerCase()] ?? '';
}

/** Why a file gave no text: the file is damaged, it holds none, or the reader itself could not start. */
export type UnreadableCause = 'damaged' | 'no_text' | 'reader_start';

/** A file that gave no text. `message` is a sentence of ours, never the words of a library or of the file. */
export class UnreadableFileError extends Error {
  constructor(message: string, readonly why: UnreadableCause) {
    super(message);
    this.name = 'UnreadableFileError';
  }
}

/**
 * Extract plain text from a Buffer given its MIME type.
 * Throws on unsupported types or empty results.
 */
export async function extractTextFromBuffer(buffer: Buffer, mimetype: string): Promise<string> {
  if (mimetype === 'application/pdf') {
    // Not the Buffer: the PDF reader copies parts with slice(), which on a Buffer copies nothing, and small files then fail.
    // It prints its warnings with console.log, into the middle of a result that is written to a file.
    const { log } = console;
    console.log = (...words: unknown[]) => console.error(...words);
    // On some damaged files it also rejects a promise of its own that nobody waits for, at times after its answer.
    const strayed = (reason: unknown): void => {
      if (!PDF_READER_ERRORS.test(String((reason as Error)?.name ?? '')) && !PDF_READER_ERRORS.test(String(reason))) throw reason;
    };
    process.on('unhandledRejection', strayed);
    const data = await (pdf as (file: Uint8Array) => Promise<{ text: string }>)(Uint8Array.from(buffer))
      .catch((error: unknown) => {
        // The PDF reader has many names and words for a damaged file. Only a lack of memory is not the file's fault.
        if (error instanceof RangeError || /memory|allocation/i.test(String((error as Error)?.message))) throw error;
        throw new UnreadableFileError('The PDF could not be read. It may be damaged or locked with a password.', 'damaged');
      })
      .finally(() => {
        console.log = log;
        setTimeout(() => process.off('unhandledRejection', strayed), 200).unref();
      });
    const text = data.text.trim();
    if (!text) throw new UnreadableFileError('PDF contains no extractable text.', 'no_text');
    return text.slice(0, TEXT_LIMIT);
  }

  if (['image/png', 'image/jpeg', 'image/webp'].includes(mimetype)) {
    // The reader tells a language file that does not load only to errorHandler: createWorker then never answers.
    // Without errorHandler it throws where nobody can catch it, and the program ends with a stack trace.
    const worker = await new Promise<Awaited<ReturnType<typeof createWorker>>>((ready, failed) => {
      createWorker('eng', undefined, { errorHandler: failed }).then(ready, failed);
    }).catch(() => {
      throw new UnreadableFileError('The picture reader could not start. It needs to load its language file once, over the network.', 'reader_start');
    });
    try {
      const { data } = await worker.recognize(buffer).catch(() => {
        throw new UnreadableFileError('The picture could not be read. It may be damaged.', 'damaged');
      });
      const text = data.text.trim();
      if (!text) throw new UnreadableFileError('No text detected in image.', 'no_text');
      return text.slice(0, TEXT_LIMIT);
    } finally {
      await worker.terminate();
    }
  }

  throw new Error(
    `Unsupported file type: ${mimetype}. Supported: ${SUPPORTED_MIMES.join(', ')}`,
  );
}

/**
 * Extract plain text from a file path, detecting type from extension.
 * Throws on unsupported extensions or empty results.
 */
export async function extractTextFromFile(filePath: string): Promise<string> {
  const ext = extname(filePath).toLowerCase();
  const mime = mimeFromExtension(ext);
  if (!mime) {
    throw new Error(
      `Unsupported file type: ${ext}. Supported: ${SUPPORTED_EXTENSIONS.join(', ')}`,
    );
  }
  const buffer = readFileSync(filePath);
  return extractTextFromBuffer(buffer, mime);
}
