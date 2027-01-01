import { setPriority } from 'node:os';
import { deflateRawSync } from 'node:zlib';
import { claimsOrQuestions, findRules, splitSentences } from '@nxtg/faultline/cli/scan.js';
import { packClaims } from '@nxtg/faultline/lib/packed-claims.js';
import { isExtractionError } from '@nxtg/faultline/providers/extraction-error.js';
import type { ReaderAnswer, ReaderTask } from './text-reader.js';

/**
 * The other end of text-reader.ts: reads one text at a time, and keeps nothing between two.
 */

async function answerTo(task: ReaderTask): Promise<ReaderAnswer> {
  try {
    if (task.kind === 'count') return { sentences: splitSentences(task.text).length };
    if (task.kind === 'rules') return { findings: findRules(task.text, task.ruleNames) };
    const step = await claimsOrQuestions(task.text, task.answers, task.asksContext, task.cap);
    if (!('claims' in step)) return step;
    return { packed: new Uint8Array(deflateRawSync(packClaims(step.claims), { level: 1 })) };
  } catch (error) {
    if (isExtractionError(error)) return { reason: error.reason };
    return { failed: error instanceof Error ? error.message : String(error) };
  }
}

// The process that answers requests goes first.
try { setPriority(10); } catch { /* the default priority works too */ }

const send = (answer: ReaderAnswer): void => { process.send!(answer); };
process.on('message', (task: ReaderTask) => { void answerTo(task).then(send); });
send({ ready: true });
