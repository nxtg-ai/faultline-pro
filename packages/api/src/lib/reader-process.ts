import { fork, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/**
 * Starts a process that reads what callers send (text-reader.ts, file-reader.ts). A
 * process and not a thread: its memory is its own.
 *
 * It gets nothing of this process's environment, which holds the keys, but where programs
 * and scratch space are.
 */
export function startReaderProcess(file: string, heapMb: number): ChildProcess {
  return fork(fileURLToPath(new URL(file, import.meta.url)), {
    execArgv: [`--max-old-space-size=${heapMb}`, '--max-semi-space-size=4'],
    serialization: 'advanced',
    stdio: 'ignore',
    env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR },
  });
}
