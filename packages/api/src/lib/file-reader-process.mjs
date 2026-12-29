// Reads one uploaded file and ends (file-reader.ts). A process of its own: a file can unpack to any size.
import { writeFileSync } from 'node:fs';
import { register } from 'tsx/esm/api';

// When the machine runs out of memory this process goes, not the server.
try { writeFileSync('/proc/self/oom_score_adj', '1000'); } catch { /* not Linux */ }
register();
const { extractTextFromBuffer } = await import('@nxtg/faultline/cli/extract.js');
// A damaged picture, or not the file's fault: for example the language file for pictures cannot be loaded.
process.once('uncaughtException', (error) => {
  const damaged = /attempting to read image/.test(String(error?.message ?? error));
  process.send(damaged ? { damaged } : { broken: true }, () => process.exit(1));
});
process.once('message', async ({ file, mimetype }) => {
  let answer;
  try {
    answer = { text: await extractTextFromBuffer(Buffer.from(file), mimetype) };
  } catch (error) {
    answer = { failed: error instanceof Error ? error.message : String(error) };
  }
  process.send(answer, () => process.exit(0));
});
process.send({ ready: true });
