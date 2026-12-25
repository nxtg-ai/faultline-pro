import { buildServer } from './server.js';
import { warnWithoutLanguageFile } from './lib/file-reader.js';
import { startTextReader } from './lib/text-reader.js';
import { getFullScanJobStore } from './store/full-scan-jobs.js';

const PORT = parseInt(process.env.PORT ?? '3010', 10);
const HOST = process.env.HOST ?? '0.0.0.0';

startTextReader();
warnWithoutLanguageFile();
const server = buildServer();

server.listen({ port: PORT, host: HOST }, (err, address) => {
  if (err) {
    console.error(err);
    process.exit(1);
  }
  console.log(`Faultline API listening at ${address}`);
  getFullScanJobStore().cancelAfterRestart();
});
