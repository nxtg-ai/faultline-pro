// Validates: a person whose own Node has the unpacking flaw is told so, and nothing else changes
// NEXUS: GoPMO 1.18.11 (the package runs on the user's own Node)
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { constants } from 'node:zlib';
import { join } from 'node:path';
import { FIXED_SIGN, nodeNotice } from '../bin/node-notice.js';

const BIN = join(__dirname, '../bin');
const old = { BROTLI_DECODER_ERROR_FORMAT_DISTANCE: -16 };
const fixed = { ...old, [FIXED_SIGN]: -17 };
const said = (args: string[], versions: Record<string, string>, names: Record<string, number>) =>
  nodeNotice(args, versions as unknown as NodeJS.ProcessVersions, names as unknown as typeof constants);

describe('nodeNotice', () => {
  it('names the Node, the flaw, what to install, and that the run goes on', () => {
    const text = said(['scan', '--input', 'a.txt'], { node: '20.20.2' }, old);
    expect(text).toContain('This is Node 20.20.2.');
    expect(text).toContain('CVE-2026-111497');
    expect(text).toContain('install the newest version of Node 22, 24 or 26');
    // No version to install by number: later security releases fix more, and a number grows old in a terminal.
    expect(text!.replace('20.20.2', '')).not.toMatch(/\d+\.\d+\.\d+/);
    expect(text).toContain('This run goes on.');
    expect(text).not.toContain('\n');
  });

  it('goes by the sign in the running Node, not by its number', () => {
    expect(said(['scan'], { node: '22.21.1' }, fixed)).toBeNull();
    expect(said(['scan'], { node: '22.24.0' }, old)).toContain('This is Node 22.24.0.');
  });

  it.each([[[]], [['--version']], [['scan', '--help']], [['help']]])('says nothing for %j', (args) => {
    expect(said(args, { node: '20.20.2' }, old)).toBeNull();
  });

  it('says nothing on another runtime', () => {
    expect(said(['scan'], { node: '22.6.0', bun: '1.3.0' }, old)).toBeNull();
  });

  it.each(['faultline.js', 'faultline-mcp.js'])('%s says it on the error stream only, exactly when this Node needs it', (bin) => {
    // Starts the command itself, so it gets more than the default limit.
    const args = bin === 'faultline.js' ? ['scan', '--no-such-option'] : [];
    const r = spawnSync(process.execPath, [join(BIN, bin), ...args], { encoding: 'utf8', input: '', timeout: 25_000 });
    expect(r.stderr.includes('Please update Node:')).toBe(!(FIXED_SIGN in constants));
    expect(r.stdout).not.toContain('Please update Node:');
    expect(r.status).toBe(bin === 'faultline.js' ? 2 : 0);
  }, 30_000);
});
