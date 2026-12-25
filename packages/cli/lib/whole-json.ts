/**
 * True when `text` is one JSON object or array as it stands. Asked before a reply is searched
 * for a code block: a claim or a passage can quote one, and only that part would be read.
 */
export function isWholeJson(text: string): boolean {
  if (!/^\s*[[{]/.test(text)) return false;
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}
