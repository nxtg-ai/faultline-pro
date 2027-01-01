// Reads one uploaded file and ends (file-reader.ts). A process of its own: a file can unpack to any size.
import { writeFileSync } from 'node:fs';
import { register } from 'tsx/esm/api';

// When the machine runs out of memory this process goes, not the server.
try { writeFileSync('/proc/self/oom_score_adj', '1000'); } catch { /* not Linux */ }
register();
const { extractTextFromBuffer } = await import('@nxtg/faultline/cli/extract.js');
process.once('uncaughtException', () => { process.send({ broken: 'reader_crash' }, () => process.exit(1)); });
process.once('message', async ({ file, mimetype }) => {
  let answer;
  try {
    answer = { text: await extractTextFromBuffer(Buffer.from(file), mimetype) };
  } catch (error) {
    // The file's fault, or not: for example the language file for pictures cannot be loaded.
    if (error?.name !== 'UnreadableFileError') answer = { failed: error instanceof Error ? error.message : String(error) };
    else answer = error.why === 'reader_start' ? { broken: error.why } : error.why === 'no_text' ? { noText: error.message } : { damaged: true };
  }
  process.send(answer, () => process.exit(0));
});
process.send({ ready: true });
