/**
 * What to tell a person whose own Node still has the flaw CVE-2026-111497 in how it unpacks
 * web pages (Brotli), or null. Faultline opens pages from the web, so it concerns them.
 *
 * It asks the running Node itself: the versions with the fix also name one more error of the
 * unpacker. The Brotli number they report did not change, so it cannot tell the two apart.
 * This only informs. Nothing is refused, and no exit code changes.
 */
import { constants } from 'node:zlib';

export const FIXED_SIGN = 'BROTLI_DECODER_ERROR_FORMAT_BLOCK_SWITCH';

export function nodeNotice(args = process.argv.slice(2), versions = process.versions, names = constants) {
  if (versions.bun !== undefined || versions.deno !== undefined || FIXED_SIGN in names) return null;
  if (args.length === 0 || args.some((a) => ['--version', '-v', 'version', '--help', '-h', 'help'].includes(a))) return null;
  return `Please update Node: install the newest version of Node 22, 24 or 26. This is Node ${versions.node}. It has a known security flaw in how it unpacks compressed web pages (CVE-2026-111497), and Faultline opens pages from the web. `
    + 'Node 20 and other lines past their end get no fix. This run goes on.';
}
