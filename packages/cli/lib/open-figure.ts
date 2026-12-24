/**
 * "Over 11 million cubic yards" when the sources give 1.4 billion: read word for word
 * that is true, and a judge says so about three times in four, yet no reader takes it
 * that way. A supported claim with an open figure ("over", "more than", "at least",
 * "fewer than" ...) whose explanation names a far larger (or smaller) figure in the same
 * unit is looked at again. Code cannot tell whether that other figure counts the same
 * thing ("paid more than $2 million in fines", "revenue of $4.5 billion"), so it only
 * decides when to ask (farOpenFigure); the judge answers (openFigurePrompt). Few claims
 * get here, and the judge's own request is unchanged.
 */

/** From this many times the claim's figure on, the question is asked. */
const FAR = 3;

const SIZE: Readonly<Record<string, number>> = { thousand: 1e3, million: 1e6, billion: 1e9, trillion: 1e12 };
const FIGURE = '(?<![\\p{L}\\p{N}.,])([$€£]?)(\\d{1,3}(?:,\\d{3})+(?:\\.\\d+)?|\\d+(?:\\.\\d+)?)\\s*(thousand|million|billion|trillion)?\\s*(%|percent(?![\\p{L}])|(?:\\p{L}[\\p{L}-]*(?:\\s+\\p{L}[\\p{L}-]*)?)?)';
const OPEN = new RegExp(`(?<![\\p{L}])(over|more\\s+than|at\\s+least|above|exceed(?:s|ed|ing)?|upwards\\s+of|in\\s+excess\\s+of|under|less\\s+than|fewer\\s+than|below)\\s+${FIGURE}`, 'giu');
const ANY = new RegExp(FIGURE, 'giu');
const DOWNWARD = /^(?:under|less|fewer|below)/iu;
/** Words after a figure that name no unit ("over 40 in 2025"). */
const NO_UNIT: ReadonlySet<string> = new Set(['in', 'of', 'to', 'and', 'or', 'by', 'on', 'at', 'from', 'for', 'as', 'per', 'with', 'the', 'a', 'an', 'was', 'were', 'is', 'are', 'had', 'has', 'have', 'that', 'which', 'during', 'after', 'before', 'since', 'worldwide', 'annually']);

interface Figure { value: number; unit: string[] }

function figureOf(money: string, digits: string, size: string | undefined, after: string): Figure {
  const unit = /^(?:%|percent(?!\p{L}))/iu.test(after) ? ['%'] : after.toLowerCase().split(/\s+/).filter(Boolean);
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

/** True when the explanation of a supported claim gives a figure in the claim's unit at least FAR times past its one open figure. */
export function farOpenFigure(claimText: string, explanation: string): boolean {
  const open = [...claimText.matchAll(OPEN)];
  // Two open figures: nobody can tell which one the explanation speaks of.
  if (open.length !== 1) return false;
  const m = open[0]!;
  const said = figureOf(m[2]!, m[3]!, m[4], m[5] ?? '');
  if (!(said.value > 0)) return false;
  const tooLow = !DOWNWARD.test(m[1]!);
  return [...explanation.matchAll(ANY)].map((x) => figureOf(x[1]!, x[2]!, x[3], x[4] ?? ''))
    .some((f) => f.value > 0 && sameUnit(said, f) && (tooLow ? f.value / said.value : said.value / f.value) >= FAR);
}

/** The Gemini responseSchema for the open-figure question. */
export const GEMINI_OPEN_FIGURE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    claimCounts: { type: 'STRING' },
    evidenceFigure: { type: 'STRING' },
    fair: { type: 'STRING', enum: ['yes', 'no'] },
  },
  required: ['claimCounts', 'evidenceFigure', 'fair'],
  propertyOrdering: ['claimCounts', 'evidenceFigure', 'fair'],
} as const;

/** The question asked about a supported claim with a far-off open figure, and only then. */
export function openFigurePrompt(claimText: string, explanation: string): string {
  return `A fact checker called a claim supported. Check only the claim's open figure ("over", "more than", "at least", "fewer than" ...).

Claim: ${JSON.stringify(claimText)}
Why it was called supported: ${JSON.stringify(explanation)}

Answer with JSON: "claimCounts" (the exact quantity the claim's figure counts), "evidenceFigure" (the figure the explanation gives for that same quantity, or none) and "fair".
fair "yes": the claim's figure is a normal way to state the figure for that quantity, or the explanation gives no other figure for that same quantity. Figures for anything else (another year, a total, a price, a distance, a different group) do not count.
fair "no": the explanation gives a figure for that very quantity, and the claim's figure is so far from it that a reader would be misled.`;
}

/** The answer in a reply to openFigurePrompt, or undefined when it holds none. */
export function openFigureAnswerOf(reply: unknown): 'yes' | 'no' | undefined {
  const fair = ((Array.isArray(reply) ? reply[0] : reply) as { fair?: unknown } | null | undefined)?.fair;
  return fair === 'yes' || fair === 'no' ? fair : undefined;
}

/** Added to the judge's explanation when the figure in the text misleads. */
export const OPEN_FIGURE_NOTE = 'Word for word the statement is true, but its figure is so far from this one that it misleads.';
