/**
 * A key goes into a request and nowhere else. `callWithKey` sends it, `hideKeys` takes it out of a
 * text that is printed: Node quotes a header value it refuses, and a server can repeat what it got.
 */

const KEY_NAMES = ['FAULTLINE_API_KEY', 'GEMINI_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'PERPLEXITY_API_KEY', 'PARALLEL_API_KEY'];
/** Shorter is no key, and taking it out would tear holes into ordinary words. */
const SHORTEST = 8;

/** What a printed text can hold of one key: the key as it is, as JSON or an address writes it, and each line of it. */
function forms(value: string): string[] {
  const key = value.trim();
  const lines = key.split(/[\r\n]+/).map((line) => line.trim());
  // Under 20 letters and nothing else is a word, such as "supported". A line of a broken key counts whatever it is made of.
  if (lines.length === 1 && /^[a-z]{0,19}$/i.test(key)) return [];
  return [key, ...lines].flatMap((part) => [part, JSON.stringify(part).slice(1, -1), encodeURIComponent(Buffer.from(part).toString())]);
}

/** The text without the keys of the environment and the ones named. */
export function hideKeys(text: string, ...more: string[]): string {
  const found = [...KEY_NAMES.map((name) => process.env[name] ?? ''), ...more].flatMap(forms);
  return [...new Set(found)].filter((part) => part.length >= SHORTEST).sort((a, b) => b.length - a.length)
    .reduce((out, part) => out.split(part).join('[redacted]'), text);
}

/** Asks the Faultline API with the key in its header. No error of it holds the key. */
export async function callWithKey(url: string, apiKey: string, options: RequestInit = {}, fetchImpl: typeof fetch = fetch): Promise<Response> {
  const key = apiKey.trim();
  // A header takes one line of Latin-1 signs. Node refuses anything else and puts the whole key into its message.
  if (/[\u0000-\u0008\u000a-\u001f\u007f]|[^\u0000-\u00ff]/.test(key)) {
    throw new Error('The Faultline API key has a line break or another sign in it that no key has. It was not sent. Copy the key again, in one line.');
  }
  try {
    return await fetchImpl(url, { ...options, headers: { ...(options.headers as Record<string, string> | undefined), 'x-api-key': key } });
  } catch (err) {
    throw new Error(hideKeys(err instanceof Error ? err.message : String(err), apiKey));
  }
}

/** From here on everything this process prints goes through `hideKeys`, a warning of a library too. */
export function hideKeysInOutput(...more: string[]): void {
  for (const stream of [process.stdout, process.stderr]) {
    const write = stream.write.bind(stream) as (chunk: unknown, ...rest: unknown[]) => boolean;
    stream.write = ((chunk: unknown, ...rest: unknown[]) => write(typeof chunk === 'string' ? hideKeys(chunk, ...more) : chunk, ...rest)) as typeof stream.write;
  }
}
