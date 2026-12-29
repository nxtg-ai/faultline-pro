/** What every result of the practice provider (mock) says about itself. It invents its answers. */

/** First line of every report the practice provider made. */
export const PRACTICE_NOTICE = 'SYNTHETIC results: the practice provider (mock) checked nothing. Every verdict below is made up.';
const SETTINGS_HINT = ' Your settings file .faultlinerc.json names it, so your API key is not used: take "provider" out of that file, or add --provider gemini.';
/** `name` of the practice provider in a result (providers/mock_provider.ts). */
const PRACTICE_PROVIDER = 'Mock Provider';

let hint = '';
/** Say beside the notice that the settings file chose the practice provider although a real key is set. */
export function setPracticeHint(on: boolean): void {
  hint = on ? SETTINGS_HINT : '';
}
export const practiceHint = (): string => hint;

/** The notice of a result: its own (the demo has one too), or the practice notice when that provider made it. */
export function noticeOf(result: { notice?: unknown; provider?: unknown } | undefined): string | undefined {
  if (typeof result?.notice === 'string' && result.notice !== '') return result.notice;
  return result?.provider === PRACTICE_PROVIDER ? PRACTICE_NOTICE + hint : undefined;
}

/** The result with its notice in front, so that JSON shows it first too. */
export function withNotice<T extends { notice?: string; provider?: string }>(result: T): T {
  const notice = noticeOf(result);
  if (notice === undefined) return result;
  const { notice: _own, ...rest } = result;
  return { notice, ...rest } as T;
}

export type NoticeForm = 'text' | 'markdown' | 'html' | 'json' | 'sarif' | 'mermaid' | 'dot';

const escapeHtml = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** A finished report with the notice on top, in the way its form allows. Without a notice it stays as it is. */
export function mark(output: string, form: NoticeForm, notice: string | undefined): string {
  if (notice === undefined) return output;
  switch (form) {
    case 'markdown': return `> ${notice}\n\n${output}`;
    case 'html': return output.replace(/<body[^>]*>/, (body) => `${body}\n<p><strong>${escapeHtml(notice)}</strong></p>`);
    case 'json': return JSON.stringify({ notice, ...JSON.parse(output) }, null, 2);
    case 'sarif': {
      const sarif = JSON.parse(output);
      for (const run of sarif.runs) run.properties = { notice, ...run.properties };
      return JSON.stringify(sarif, null, 2);
    }
    case 'mermaid': return `%% ${notice}\n${output}`;
    case 'dot': return `// ${notice}\n${output}`;
    default: return `${notice}\n\n${output.replace(/^\n+/, '')}`;
  }
}
