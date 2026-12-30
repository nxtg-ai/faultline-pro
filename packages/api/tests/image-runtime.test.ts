// Validates: the deployed image runs one named Node, and the service does not start on another
// NEXUS: GoPMO 1.18.11 (the image recipe, the start check and CI name the same Node version)
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (file: string): string => readFileSync(join(ROOT, file), 'utf8');
const least = /^NODE_LEAST=(\d+\.\d+\.\d+)$/m.exec(read('docker-entrypoint.sh'))?.[1];

describe('the Node of the API image', () => {
  it.each([['Dockerfile', 2], ['packages/api/Dockerfile', 3]] as const)('%s names it by version and digest in every stage', (file, stages) => {
    const from = read(file).split('\n').filter((l) => l.startsWith('FROM '));
    expect(from).toHaveLength(stages);
    for (const line of from) expect(line).toMatch(/^FROM node:\d+\.\d+\.\d+-alpine@sha256:[0-9a-f]{64} AS \w+$/);
    expect(new Set(from.map((l) => l.split(' ')[1])).size).toBe(1);
    expect(from[0]).toContain(`FROM node:${least}-alpine@`);
  });

  it('is the one the tests run on in CI', () => {
    for (const file of ['ci.yml', 'full-suite.yml']) expect(read(`.github/workflows/${file}`)).toContain(`node-version: '${least}'`);
  });

  it('is checked while the image is built, and before the app starts', () => {
    expect(read('Dockerfile')).toMatch(/^RUN docker-entrypoint\.sh check-node$/m);
    const script = read('docker-entrypoint.sh');
    expect(script.indexOf('NODE_LEAST=')).toBeGreaterThan(0);
    expect(script.indexOf('exec su-exec')).toBeGreaterThan(script.indexOf('NODE_LEAST='));
  });
});

describe('docker-entrypoint.sh check-node', () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'image-runtime-'));
    writeFileSync(join(dir, 'as.cjs'), "Object.defineProperty(process, 'versions', { value: { ...process.versions, node: process.env.AS_NODE } });\n");
    writeFileSync(join(dir, 'node'), `#!/bin/sh\nexec "${process.execPath}" -r "${join(dir, 'as.cjs')}" "$@"\n`);
    chmodSync(join(dir, 'node'), 0o755);
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const check = (version: string) => spawnSync('/bin/sh', [join(ROOT, 'docker-entrypoint.sh'), 'check-node'], {
    encoding: 'utf8', env: { PATH: `${dir}:/usr/bin:/bin`, AS_NODE: version },
  });

  it.each(['22.24.0', '22.24.1', '22.25.0', '22.30.7'])('starts on Node %s', (version) => {
    const r = check(version);
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    expect(r.stdout).toBe(`node ${version}\n`);
  });

  it.each(['20.20.2', '22.23.5', '22.21.1', '22.9.0', '24.0.0', '24.12.0', '26.0.0'])('does not start on Node %s', (version) => {
    const r = check(version);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(`This is Node ${version}. It does not start.`);
    expect(r.stdout).toBe('');
  });
});
