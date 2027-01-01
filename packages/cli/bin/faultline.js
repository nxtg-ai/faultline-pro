#!/usr/bin/env node

import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { constants } from 'node:os';
import { createRequire } from 'node:module';
import { nodeNotice } from './node-notice.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const cliPath = resolve(__dirname, '..', 'cli', 'index.ts');

// Resolve tsx loader relative to this package's own node_modules, not from CWD.
// '--import tsx' (bare specifier) resolves from CWD and fails in global/npx installs.
// createRequire(import.meta.url) scopes resolution to the package install directory,
// guaranteeing tsx is found in the package's own dependency tree.
const pkgRequire = createRequire(import.meta.url);
const tsxLoaderUrl = `file://${pkgRequire.resolve('tsx')}`;

const notice = nodeNotice();
if (notice) console.error(notice);

const child = spawn(process.execPath, ['--import', tsxLoaderUrl, cliPath, ...process.argv.slice(2)], { stdio: 'inherit' });

// A stop of this process stops the command too: `watch` would go on scanning, on the user's key.
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => child.kill(signal));

// A command that was killed did not pass: 128 + signal, as a shell says it.
child.on('exit', (code, signal) => process.exit(code ?? 128 + (constants.signals[signal] ?? 1)));
child.on('error', (err) => {
  console.error(`Error: faultline could not start: ${err.message}`);
  process.exit(1);
});
