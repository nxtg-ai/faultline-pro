/** The picture reader tells a language file that does not load only to errorHandler; createWorker then never answers. */
import { expect, it, vi } from 'vitest';

vi.mock('tesseract.js', () => ({
  createWorker: (_lang: string, _mode: unknown, { errorHandler }: { errorHandler: (e: unknown) => void }) => {
    setTimeout(() => errorHandler('Error: getaddrinfo ENOTFOUND'), 5);
    return new Promise(() => {});
  },
}));

import { extractTextFromBuffer } from '../cli/extract.js';

it('a picture reader that cannot start says so at once, and the picture is not called damaged', async () => {
  await expect(extractTextFromBuffer(Buffer.from('x'), 'image/png')).rejects.toMatchObject({
    name: 'UnreadableFileError', why: 'reader_start', message: expect.stringContaining('could not start'),
  });
});
