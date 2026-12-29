/**
 * The options of each command (GoPMO 1.18.11.54). An option that is not in the table stops the
 * command: a mistyped `--fail-on` used to be ignored without a word, and the gate always passed.
 */

/** Options that take no value. */
const SWITCHES = new Set(['sarif', 'all', 'demo', 'confirm', 'ci', 'strict', 'costs', 'no-save', 'no-nudge', 'json', 'help']);

/** Options that take a number. `keys prune --days ninety --confirm` must not fall back to a number nobody chose. */
const NUMBERS = new Set(['days', 'staleDays', 'top', 'threshold']);

/** Options every command takes. */
const EVERYWHERE = ['help', 'lang'];

const HOSTED = ['api-key', 'api-url'];

interface CommandOptions {
  options: readonly string[];
  /** Whether words without `--` belong to the command, such as `keys rotate <id>`. */
  words?: boolean;
}

const COMMANDS: Record<string, CommandOptions> = {
  version: { options: [] },
  help: { options: [], words: true },
  stats: { options: ['costs', 'no-save', 'package', 'snapshot-path', ...HOSTED] },
  plugin: { options: [], words: true },
  rules: { options: [], words: true },
  govern: { options: ['action', 'actor', 'correlation-id', 'grants', 'json', 'policy', 'policy-dir', 'resource'], words: true },
  templates: { options: ['category'], words: true },
  init: { options: ['dir'] },
  watch: { options: ['dir', 'provider', 'min-confidence', 'output-format', 'rules'] },
  aggregate: { options: ['dir', 'output-format'] },
  history: { options: ['all', 'history-dir'] },
  trend: { options: ['file', 'history-dir'] },
  weakest: { options: ['input', 'provider', 'min-confidence', 'top'] },
  graph: { options: ['input', 'provider', 'min-confidence', 'format'] },
  guard: { options: ['fail-on', 'json', 'provider', 'api-url'] },
  critique: { options: ['input', 'provider', 'min-confidence'] },
  demo: { options: ['output-format'] },
  scan: {
    options: ['input', 'dir', 'glob', 'file', 'template', 'templates', 'demo', 'provider', 'output-format', 'output', 'sarif', 'rules',
      'min-confidence', 'fail-on', 'history-dir', 'no-nudge', 'api-url'],
  },
  compare: { options: ['before', 'after', 'provider', 'output-format'] },
  'audit-report': { options: ['scan', 'out', 'labels-out', 'import-labels'] },
  report: { options: ['input', 'output-format', 'output'] },
  export: { options: ['format', 'from', 'to', 'history-dir', 'provider', 'risk', 'output'] },
  keys: { options: ['days', 'confirm', ...HOSTED], words: true },
  scans: { options: ['days', 'staleDays', 'confirm', ...HOSTED], words: true },
  stream: { options: ['text', 'provider', ...HOSTED], words: true },
  'compliance-report': {
    options: ['input', 'text', 'provider', 'format', 'output', 'project-name', 'ci', 'threshold', 'strict', 'config', 'diff'],
  },
};

export interface ParsedArgs {
  command: string;
  flags: Record<string, string>;
  /** Why the command must not run, in one or two lines. */
  problem?: string;
  /** `--fail-on` was given without a level. `none`: no gate, also not that of a template. `no-level`: written `--fail-on=`, a template keeps its own. */
  noGate?: 'none' | 'no-level';
}

/** How many letters have to change to get from `a` to `b`. */
function distance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const next = [i];
    for (let j = 1; j <= b.length; j += 1) next.push(Math.min(row[j]! + 1, next[j - 1]! + 1, row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1)));
    row = next;
  }
  return row[b.length]!;
}

/** The option that was most likely meant, when one is near. */
export function nearest(name: string, options: readonly string[], most = 2): string | undefined {
  const plain = (s: string) => s.toLowerCase().replace(/[-_]/g, '');
  const ranked = options.map((o) => ({ o, far: distance(plain(name), plain(o)) })).sort((x, y) => x.far - y.far);
  return ranked[0] !== undefined && ranked[0].far <= most ? ranked[0].o : undefined;
}

const SEE = (command: string): string => `See: faultline ${command} --help`;

export function parseArgs(args: readonly string[]): ParsedArgs {
  const command = args[0] ?? '';
  const flags: Record<string, string> = {};
  const known = hasCommand(command) ? COMMANDS[command] : undefined;
  // An unknown command is answered by the command switch.
  if (known === undefined) return { command, flags };
  const options = [...known.options, ...EVERYWHERE];
  const stop = (problem: string): ParsedArgs => ({ command, flags, problem: `Error: ${problem} Nothing was run.\n${SEE(command)}` });

  let noGate: ParsedArgs['noGate'];

  for (let i = 1; i < args.length; i += 1) {
    const arg = args[i]!;
    if (!arg.startsWith('-') || arg === '-') {
      // `cat text | faultline guard -`: the text comes from the pipe anyway.
      if (known.words || (command === 'guard' && arg === '-')) continue;
      return stop(`"${arg}" is not expected here. A value belongs to an option, for example --input ${arg}, and text with spaces needs quotes.`);
    }
    if (arg === '-h') {
      flags.help = 'true';
      continue;
    }
    const written = /^--([^=]+)(?:=([\s\S]*))?$/.exec(arg);
    const name = written?.[1] ?? arg.replace(/^-+/, '');
    if (written === null || !options.includes(name)) {
      const meant = nearest(name, options);
      return stop(`faultline ${command} has no option ${arg.split('=')[0]}.${meant ? ` Did you mean --${meant}?` : ''}`);
    }
    let value = written[2];
    if (SWITCHES.has(name)) {
      if (value === undefined && (args[i + 1] === 'true' || args[i + 1] === 'false')) {
        value = args[i + 1];
        i += 1;
      }
      if (value !== undefined && value !== 'true' && value !== 'false') return stop(`--${name} takes no value.`);
      if (value !== 'false') flags[name] = 'true';
      continue;
    }
    if (value === undefined) {
      const next = args[i + 1];
      // `--fail-on --json`: the next option is not the value of this one. A value that begins so is written --name=value.
      if (next === undefined || next.startsWith('--')) return stop(`--${name} needs a value.`);
      value = next;
      i += 1;
    }
    // An empty value is an option that was not given: `--fail-on "$LEVEL"` in a script where LEVEL is not set.
    if (value === '') {
      // A guard is there to stop something, and has always refused an empty level: a lost variable must not switch it off.
      if (name === 'fail-on' && command === 'guard') return stop('--fail-on is empty, so this guard would stop nothing. Give a level, or leave the option out.');
      // `--fail-on ""` takes the level of a template away too, and always has. `--fail-on=` never did: it was not read.
      if (name === 'fail-on') noGate = written[2] === '' ? 'no-level' : 'none';
      continue;
    }
    // `--rules "$A,$B"` with both not set: no name is left, and a scan without rules finds nothing.
    if (name === 'rules' && value.split(',').every((rule) => rule.trim() === '')) return stop('--rules names no rule. Leave the option out to run all of them.');
    if (NUMBERS.has(name) && !/^-?\d+(\.\d+)?%?$/.test(value)) return stop(`--${name} takes a number, not "${value}".`);
    flags[name] = value;
  }
  return { command, flags, ...(noGate ? { noGate } : {}) };
}

/** The lines of `usage` about one command, and its options. */
export function commandHelp(command: string, usage: string): string {
  const lines = usage.split('\n').filter((l) => new RegExp(`(^|\\| )\\s*faultline ${command}( |$)`).test(l));
  const names = [...COMMANDS[command]!.options].map((o) => `--${o}`);
  return [
    `faultline ${command}`, '',
    ...(lines.length > 0 ? lines.map((l) => `  ${l.trim()}`) : []), '',
    names.length > 0 ? `Options: ${names.join(' ')}` : 'No options.',
    'An option is written --name value or --name=value. All commands: faultline --help',
  ].join('\n');
}

export const hasCommand = (command: string): boolean => Object.hasOwn(COMMANDS, command);
