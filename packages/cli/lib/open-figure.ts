/**
 * "Over 11 million cubic yards" when the sources give 1.4 billion: read word for word
 * that is true, and a judge says so about three times in four, yet no reader takes it
 * that way. This is the code check on a supported claim that gives an open figure
 * ("over", "more than", "at least", "fewer than" ...): the judge's own explanation names
 * the figure it found, and when that one, in the same unit, is far away on the open side,
 * the claim is not supported. The judge's request is unchanged and no call is made.
 */
import type { VerificationResult } from '../types.js';

/** From this many times the claim's figure on, it no longer describes the fact; from FAR_WRONG on, it is wrong. */
const FAR = 3;
const FAR_WRONG = 10;

const SIZE: Readonly<Record<string, number>> = { thousand: 1e3, million: 1e6, billion: 1e9, trillion: 1e12 };
const FIGURE = '(?<![\\p{L}\\p{N}.,])([$€£]?)(\\d{1,3}(?:,\\d{3})+(?:\\.\\d+)?|\\d+(?:\\.\\d+)?)\\s*(thousand|million|billion|trillion)?\\s*(%|percent(?![\\p{L}])|(?:\\p{L}[\\p{L}-]*(?:\\s+\\p{L}[\\p{L}-]*)?)?)';
const OPEN = new RegExp(`(?<![\\p{L}])(over|more\\s+than|at\\s+least|above|exceed(?:s|ed|ing)?|upwards\\s+of|in\\s+excess\\s+of|under|less\\s+than|fewer\\s+than|below)\\s+${FIGURE}`, 'giu');
const ANY = new RegExp(FIGURE, 'giu');
const DOWNWARD = /^(?:under|less|fewer|below)/iu;
/** Words after a figure that name no unit ("over 40 in 2025"). */
const NO_UNIT: ReadonlySet<string> = new Set(['in', 'of', 'to', 'and', 'or', 'by', 'on', 'at', 'from', 'for', 'as', 'per', 'with', 'the', 'a', 'an', 'was', 'were', 'is', 'are', 'had', 'has', 'have', 'that', 'which', 'during', 'after', 'before', 'since', 'worldwide', 'annually']);

interface Figure { value: number; unit: string[] }

function figureOf(money: string, digits: string, size: string | undefined, after: string): Figure {
  const unit = /^(?:%|percent)/iu.test(after) ? ['%'] : after.toLowerCase().split(/\s+/).filter(Boolean);
  const words = unit.slice(0, unit.findIndex((w) => NO_UNIT.has(w)) === -1 ? unit.length : unit.findIndex((w) => NO_UNIT.has(w)));
  return { value: Number(digits.replace(/,/g, '')) * (SIZE[size?.toLowerCase() ?? ''] ?? 1), unit: [...(money ? [money] : []), ...words.map((w) => (w.length > 3 ? w.replace(/s$/, '') : w))] };
}

/** The same thing counted: money in one currency, a share, or the same first unit word ("cubic yard" is not "cubic mile"). */
function sameUnit(a: Figure, b: Figure): boolean {
  if (a.unit.length === 0 || b.unit.length === 0) return false;
  if (/^[$€£%]/u.test(a.unit[0]!) || /^[$€£%]/u.test(b.unit[0]!)) return a.unit[0] === b.unit[0];
  // One word may be all a figure has after it; with two on both sides, "cubic yard" must be "cubic yard" for a unit that starts alike.
  if (a.unit[0] !== b.unit[0]) return false;
  return !['cubic', 'square'].includes(a.unit[0]!) || a.unit[1] === b.unit[1];
}

/** How many times the figure found lies past the claim's open one, or undefined when the two cannot be compared. */
export function openFigureGap(claimText: string, explanation: string): { times: number; tooLow: boolean } | undefined {
  const open = [...claimText.matchAll(OPEN)];
  // Two open figures: nobody can tell which one the explanation speaks of.
  if (open.length !== 1) return undefined;
  const m = open[0]!;
  const said = figureOf(m[2]!, m[3]!, m[4], m[5] ?? '');
  const tooLow = !DOWNWARD.test(m[1]!);
  if (!(said.value > 0)) return undefined;
  const found = [...explanation.matchAll(ANY)].map((x) => figureOf(x[1]!, x[2]!, x[3], x[4] ?? '')).filter((f) => f.value > 0 && f.value !== said.value && sameUnit(said, f));
  if (found.length === 0) return undefined;
  // The figure nearest to the claim's decides, so one other number in the explanation never marks a good claim.
  const times = Math.min(...found.map((f) => (tooLow ? f.value / said.value : said.value / f.value)));
  return times > 0 ? { times, tooLow } : undefined;
}

/** `result` with a supported open figure that is far off marked mixed, or contradicted from FAR_WRONG times on; anything else unchanged. */
export function openFigureVerdict<T extends VerificationResult>(claim: { text: string; citation?: unknown }, result: T): T {
  if (result.status !== 'supported' || claim.citation) return result;
  const gap = openFigureGap(claim.text, result.explanation ?? '');
  if (gap === undefined || gap.times < FAR) return result;
  return {
    ...result,
    status: gap.times >= FAR_WRONG ? 'contradicted' : 'mixed',
    explanation: `${result.explanation} The figure in the text is about ${Math.round(gap.times)} times too ${gap.tooLow ? 'low' : 'high'}.`,
  };
}
