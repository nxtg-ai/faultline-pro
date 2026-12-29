/** The version of this package, read from its package.json: one place for `version`, the SARIF files and telemetry. */
import { createRequire } from 'node:module';

export const CLI_VERSION: string = (() => {
  try {
    return (createRequire(import.meta.url)('../package.json') as { version: string }).version;
  } catch {
    return '0.0.0-unknown';
  }
})();
