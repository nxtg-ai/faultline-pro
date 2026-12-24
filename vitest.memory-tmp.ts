/**
 * Puts the temp files of the tests in memory.
 *
 * The keystore and the accuracy runner flush every write to the disk before they go on. In a test
 * that wait shows nothing, but on a busy disk one flush takes seconds and the test hits its time
 * limit. In memory a flush returns at once. The code under test is the same and still flushes.
 *
 * Linux has a folder in memory at /dev/shm. Without it, or with little room left there, the tests
 * use the normal temp folder.
 */
import { accessSync, constants, statfsSync } from 'node:fs';

const DIR = '/dev/shm';
const ROOM = 512 * 1024 * 1024;

function memoryTmp(): Record<string, string> {
  try {
    accessSync(DIR, constants.W_OK | constants.X_OK);
    const { bavail, bsize } = statfsSync(DIR);
    return bavail * bsize > ROOM ? { TMPDIR: DIR } : {};
  } catch {
    return {};
  }
}

export const MEMORY_TMP = memoryTmp();
