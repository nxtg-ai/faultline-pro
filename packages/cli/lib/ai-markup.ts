/**
 * Leftovers an AI tool puts in text pasted out of it: ChatGPT's citation codes
 * and the invisible characters around them. They are not the writer's words, so
 * they are taken out before the text is split into sentences or sent to a model.
 * Seen in the 2026-12-15 founder session: a line holding only a source link and
 * "genui{...}" was checked as a claim and came back supported.
 *
 * Everything here is code only: no model call, and a text without such leftovers
 * is returned as the same string, so its requests are unchanged.
 */

const OPEN = '';
const CLOSE = '';
const SEP = '';

/** One ChatGPT span: open mark, kind, then its parts, up to the close mark. Never crosses a line break. */
const SPAN = new RegExp(`${OPEN}([^${OPEN}${CLOSE}\\r\\n]*)${CLOSE}`, 'g');

/**
 * The words a span shows to its reader. Two kinds hold visible text the writer
 * would miss: `entity` (a JSON list: kind, name, note) shows its name, and `url`
 * (label, address) shows its label. Every other kind (cite, genui, ...) shows a
 * button or a card, so it leaves nothing.
 */
function visibleText(body: string): string {
  const [kind = '', ...parts] = body.split(SEP);
  if (kind.trim() === 'entity') {
    try {
      const value: unknown = JSON.parse(parts[0] ?? '');
      if (Array.isArray(value) && typeof value[1] === 'string') return value[1];
    } catch { /* not the known shape: nothing is shown */ }
    return '';
  }
  if (kind.trim() === 'url') return parts[0] ?? '';
  return '';
}

/** The same codes after a paste has dropped the invisible marks, each a form no writer types. */
const BARE_CODES: readonly RegExp[] = [
  /(?:file)?cite(?:turn\d+(?:search|view|news|file|fetch|image|forecast|finance|sports|academia|product|maps|reddit|youtube)\d+)+/g,
  /genui\{"[^\r\n]{0,400}?\}\}/g,
  /:contentReference\[oaicite:\d+\](?:\{index=\d+\})?/g,
  /\[oaicite:\d+\]/g,
  /【\d+(?::\d+)?†[^】\r\n]{0,200}】/g,
];

/** Private-use, zero-width, soft-hyphen and byte-order characters: nothing a reader sees. The zero-width joiner and non-joiner stay (emoji, Persian and other scripts). */
const INVISIBLE = /[-​‌‎‏‪-‮⁠-⁤⁦-⁯﻿­]/g;

/**
 * `text` without AI-tool leftovers. A span is replaced by the words it shows, if
 * any; a removed code also takes the spaces before it, so "grew 7% <code>." reads
 * "grew 7%.". The same string is returned when there is nothing to remove.
 */
export function stripAiMarkup(text: string): string {
  if (typeof text !== 'string' || text === '') return text;
  let out = text.replace(new RegExp(`[ \\t]*${SPAN.source}`, 'g'), (whole: string, body: string) => {
    const shown = visibleText(body);
    return shown === '' ? '' : `${/^[ \t]/.test(whole) ? ' ' : ''}${shown}`;
  });
  for (const code of BARE_CODES) out = out.replace(new RegExp(`[ \\t]*${code.source}`, 'g'), '');
  return out.replace(INVISIBLE, '');
}
