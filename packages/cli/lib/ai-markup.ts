/**
 * Leftovers an AI tool puts in text pasted out of it: ChatGPT's citation codes
 * and the invisible characters around them. They are not the writer's words, so
 * they are taken out before the text is split into sentences or sent to a model.
 * Seen in the 2026-12-15 founder session: a line holding only a source link and
 * "\uE200genui\uE202{...}\uE201" was checked as a claim and came back supported.
 *
 * Everything here is code only: no model call, and a text without such leftovers
 * is returned as the same string, so its requests are unchanged.
 */

const OPEN = '\uE200';
const CLOSE = '\uE201';
const SEP = '\uE202';

/** One ChatGPT span: open mark, kind, then its parts, up to the close mark. Never crosses a line break. */
const SPAN = `${OPEN}([^${OPEN}${CLOSE}\\r\\n]*)${CLOSE}`;
/** The same span when the paste cut its close mark off: it ends at the first space. */
const UNCLOSED_SPAN = `${OPEN}[a-z_]{1,40}(?:${SEP}[^\\s${OPEN}${CLOSE}${SEP}]*)+`;
/** The spaces before a removed code. The look-behind starts it at the first of them, so a long run of spaces is read once. */
const SPACES_BEFORE = '(?<![ \\t])[ \\t]*';

/**
 * The words a span shows to its reader. Three kinds hold visible text the writer
 * would miss: `entity` and `product_entity` (a JSON list: kind or id, name, note)
 * show the name, and `url` and `link_title` (label, address) show the label. Every
 * other kind (cite, genui, ...) shows a button or a card, so it leaves nothing.
 */
function visibleText(body: string): string {
  const [head = '', ...parts] = body.split(SEP);
  const kind = head.trim();
  if (kind === 'entity' || kind === 'product_entity') {
    try {
      const value: unknown = JSON.parse(parts[0] ?? '');
      if (Array.isArray(value) && typeof value[1] === 'string') return value[1];
    } catch { /* not the known shape: nothing is shown */ }
    return '';
  }
  return kind === 'url' || kind === 'link_title' ? parts[0] ?? '' : '';
}

/** The same codes after a paste has dropped the invisible marks, each a form no writer types. */
const BARE_CODES: readonly RegExp[] = [
  '(?:file)?cite(?:turn\\d+(?:search|view|news|file|fetch|image|forecast|finance|sports|academia|product|maps|reddit|youtube)\\d+)+',
  ':contentReference\\[oaicite:\\d+\\](?:\\{index=\\d+\\})?',
  '\\[oaicite:\\d+\\]',
  '【\\d+(?::\\d+)?†[^】\\r\\n]{0,200}】',
].map((code) => new RegExp(SPACES_BEFORE + code, 'g'));

/** The longest `genui{...}` widget removed; a longer one is left as it is. */
const MAX_WIDGET_CHARS = 4000;

/** Where the JSON object that opens at `open` closes (braces inside strings not counted), or -1. */
function objectEnd(text: string, open: number): number {
  let depth = 0;
  let quoted = false;
  for (let i = open; i < text.length && i - open < MAX_WIDGET_CHARS; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '\\') i++;
      else if (c === '"') quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) return i + 1;
  }
  return -1;
}

/** `text` without `genui{"...": ...}` widgets: each is removed to its own closing brace, never past it. */
function withoutWidgets(text: string): string {
  let out = '';
  let from = 0;
  for (let at = text.indexOf('genui{"'); at >= 0; at = text.indexOf('genui{"', from)) {
    const end = objectEnd(text, at + 'genui'.length);
    out += end < 0 ? text.slice(from, at + 1) : text.slice(from, at).replace(/(?<![ \t])[ \t]+$/, '');
    from = end < 0 ? at + 1 : end;
  }
  return out + text.slice(from);
}

/** Private-use, zero-width space, word-joiner, direction, soft-hyphen and byte-order characters: nothing a reader sees. */
const INVISIBLE = /[\uE000-\uF8FF\u200B\u200E\u200F\u202A-\u202E\u2060-\u2064\u2066-\u206F\uFEFF\u00AD]/g;
/** A zero-width joiner or non-joiner beside a Latin letter, a digit, a space or the text's edge. Elsewhere they shape the word (Persian, Hindi, joined emoji) and stay. */
const STRAY_JOINER = /(?<=^|[\p{Script=Latin}\d\s])[\u200C\u200D]+|(?<![\u200C\u200D])[\u200C\u200D]+(?=[\p{Script=Latin}\d\s]|$)/gu;

/**
 * `text` without AI-tool leftovers. A span is replaced by the words it shows, if
 * any; a removed code also takes the spaces before it, so "grew 7% <code>." reads
 * "grew 7%.". The same string is returned when there is nothing to remove.
 */
export function stripAiMarkup(text: string): string {
  if (typeof text !== 'string' || text === '') return text;
  let out = text.replace(new RegExp(SPACES_BEFORE + SPAN, 'g'), (whole: string, body: string) => {
    const shown = visibleText(body);
    return shown === '' ? '' : `${/^[ \t]/.test(whole) ? ' ' : ''}${shown}`;
  });
  out = out.replace(new RegExp(SPACES_BEFORE + UNCLOSED_SPAN, 'g'), '');
  // The marks go before the bare codes: "cite<mark>turn0search0" is a bare code once its marks are gone.
  out = withoutWidgets(out.replace(INVISIBLE, '').replace(STRAY_JOINER, ''));
  for (const code of BARE_CODES) out = out.replace(code, '');
  return out;
}
