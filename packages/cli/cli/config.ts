import { readFileSync, existsSync, writeFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import type { OutputFormat } from './report.js';
import { nearest } from './options.js';

export interface LocalScanTemplate {
  provider?: string;
  rules?: string[];
  'fail-on'?: string;
  'min-confidence'?: number;
  description?: string;
}

export interface FaultlineConfig {
  provider?: string;
  'min-confidence'?: number;
  'output-format'?: OutputFormat;
  rules?: string[];
  templates?: Record<string, LocalScanTemplate>;
  /**
   * npm package names or relative paths to Faultline plugins.
   * Loaded automatically before every scan.
   * @example ["@my/faultline-rules", "./local-plugin.js"]
   */
  plugins?: string[];
}

const CONFIG_FILENAME = '.faultlinerc.json';

const SAMPLE_CONFIG: FaultlineConfig & { $schema?: string; $comment?: string } = {
  $comment: 'Faultline configuration — CLI flags override these values. See: faultline --help',
  'output-format': 'json',
  rules: ['pii', 'bias', 'toxicity'],
  templates: {
    'compliance-check': {
      provider: 'gemini',
      rules: ['pii', 'bias'],
      'fail-on': 'high',
      description: 'Standard compliance verification template',
    },
  },
};

/**
 * Walk up from `startDir` looking for .faultlinerc.json.
 * Returns the parsed config, or an empty object if none found.
 */
export function loadConfig(startDir?: string): FaultlineConfig {
  const configPath = findConfigFile(startDir || process.cwd());
  if (!configPath) return {};

  try {
    return validateConfig(readJson(configPath) as Record<string, unknown>);
  } catch {
    return {};
  }
}

const isText = (v: unknown): boolean => typeof v === 'string';
const isTextList = (v: unknown): boolean => Array.isArray(v) && v.every(isText);
const isShare = (v: unknown): boolean => typeof v === 'number' && v >= 0 && v <= 1;

/** A JSON file. Windows editors put a mark in front that JSON.parse refuses. */
export const readJson = (path: string): unknown => JSON.parse(readFileSync(path, 'utf-8').replace(/^\uFEFF/, ''));

/** What each entry of the settings file has to be. */
const TEMPLATE_ENTRIES: Record<string, [(v: unknown) => boolean, string]> = {
  provider: [isText, 'text'],
  rules: [isTextList, 'a list such as ["pii", "bias"]'],
  'fail-on': [(v) => isText(v) && v !== '', 'text such as "high"'],
  'min-confidence': [isShare, 'a number from 0 to 1'],
  description: [isText, 'text'],
};
const ENTRIES: Record<string, [(v: unknown) => boolean, string]> = {
  provider: TEMPLATE_ENTRIES.provider!,
  rules: TEMPLATE_ENTRIES.rules!,
  'min-confidence': TEMPLATE_ENTRIES['min-confidence']!,
  'output-format': [(v) => ['json', 'markdown', 'html', 'sarif'].includes(v as string), 'json, markdown, html or sarif'],
  plugins: [isTextList, 'a list of package names'],
  templates: [(v) => typeof v === 'object' && v !== null && !Array.isArray(v), 'an object'],
};

/** What is wrong with the entries of one object. `stop`: probably mistyped, or not readable. `note`: unknown and unused. */
export function entryProblem(raw: unknown, known: Record<string, [(v: unknown) => boolean, string]>, where: string): { stop?: string; note?: string } {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { stop: `${where} is no JSON object.` };
  const unused: string[] = [];
  for (const [name, value] of Object.entries(raw)) {
    if (name.startsWith('$')) continue;
    if (Object.hasOwn(known, name)) {
      const [fits, form] = known[name]!;
      if (!fits(value)) return { stop: `"${name}" in ${where} has to be ${form}.` };
      continue;
    }
    // A short word is near to many others: "files" is no mistyped "rules".
    const meant = nearest(name, Object.keys(known), name.length > 5 ? 2 : 1);
    if (meant !== undefined) return { stop: `${where} has no entry "${name}". Did you mean "${meant}"?` };
    unused.push(`"${name}"`);
  }
  return unused.length > 0 ? { note: `${where}: ${unused.join(', ')} is not used by faultline.` } : {};
}

/**
 * What is wrong with the settings file. A mistyped `fail-on` in it used to be dropped without a word,
 * and the gate always passed; a file that is no JSON was not read at all.
 */
export function settingsProblem(template?: string, startDir?: string): { stop?: string; note?: string } {
  const path = findConfigFile(startDir || process.cwd());
  if (!path) return {};
  let raw: unknown;
  try {
    raw = readJson(path);
  } catch (err) {
    return { stop: `the settings file ${path} cannot be read: ${(err as Error).message}.` };
  }
  const top = entryProblem(raw, ENTRIES, path);
  const templates = (raw as { templates?: Record<string, unknown> } | null)?.templates;
  if (top.stop !== undefined || template === undefined || !templates || !Object.hasOwn(templates, template)) return top;
  const chosen = entryProblem(templates[template], TEMPLATE_ENTRIES, `the template "${template}" in ${path}`);
  return chosen.stop !== undefined || top.note === undefined ? chosen : { note: [top.note, chosen.note].filter(Boolean).join('\n') };
}

/**
 * Walk up directories looking for .faultlinerc.json.
 */
function findConfigFile(startDir: string): string | null {
  let dir = resolve(startDir);
  const root = dirname(dir) === dir ? dir : undefined; // filesystem root

  while (true) {
    const candidate = resolve(dir, CONFIG_FILENAME);
    if (existsSync(candidate)) return candidate;

    const parent = dirname(dir);
    if (parent === dir) break; // reached filesystem root
    dir = parent;
  }

  return null;
}

/**
 * Validate and sanitize a parsed config object.
 * Strips unknown keys, coerces types.
 */
function validateConfig(raw: Record<string, unknown>): FaultlineConfig {
  const config: FaultlineConfig = {};

  if (typeof raw['provider'] === 'string') {
    config.provider = raw['provider'];
  }

  if (typeof raw['min-confidence'] === 'number') {
    const val = raw['min-confidence'];
    if (val >= 0 && val <= 1) {
      config['min-confidence'] = val;
    }
  }

  if (typeof raw['output-format'] === 'string') {
    if (['json', 'markdown', 'html', 'sarif'].includes(raw['output-format'])) {
      config['output-format'] = raw['output-format'] as OutputFormat;
    }
  }

  if (Array.isArray(raw['rules'])) {
    const rules = raw['rules'].filter((r): r is string => typeof r === 'string');
    if (rules.length > 0) {
      config.rules = rules;
    }
  }

  if (Array.isArray(raw['plugins'])) {
    const plugins = raw['plugins'].filter((p): p is string => typeof p === 'string');
    if (plugins.length > 0) {
      config.plugins = plugins;
    }
  }

  if (raw['templates'] && typeof raw['templates'] === 'object' && !Array.isArray(raw['templates'])) {
    const tpls: Record<string, LocalScanTemplate> = {};
    for (const [k, v] of Object.entries(raw['templates'] as Record<string, unknown>)) {
      if (typeof v === 'object' && v !== null) {
        const t: LocalScanTemplate = {};
        const tv = v as Record<string, unknown>;
        if (typeof tv['provider'] === 'string') t.provider = tv['provider'];
        if (Array.isArray(tv['rules'])) t.rules = tv['rules'].filter((r): r is string => typeof r === 'string');
        if (typeof tv['fail-on'] === 'string') t['fail-on'] = tv['fail-on'];
        if (typeof tv['min-confidence'] === 'number') t['min-confidence'] = tv['min-confidence'];
        if (typeof tv['description'] === 'string') t.description = tv['description'];
        tpls[k] = t;
      }
    }
    if (Object.keys(tpls).length > 0) config.templates = tpls;
  }

  return config;
}

/**
 * Look up a named local template from the config.
 * Returns undefined if the template does not exist.
 */
export function getLocalTemplate(config: FaultlineConfig, name: string): LocalScanTemplate | undefined {
  return config.templates?.[name];
}

/**
 * Merge config with CLI flags. Flags take precedence.
 */
export function mergeFlags(
  config: FaultlineConfig,
  flags: Record<string, string>,
): { provider?: string; minConfidence?: number; outputFormat: OutputFormat; ruleNames?: string[] } {
  const provider = flags['provider'] || config.provider || undefined;

  let minConfidence: number | undefined;
  if (flags['min-confidence']) {
    minConfidence = parseFloat(flags['min-confidence']);
  } else if (config['min-confidence'] !== undefined) {
    minConfidence = config['min-confidence'];
  }

  const outputFormat: OutputFormat =
    (flags['output-format'] as OutputFormat) ||
    config['output-format'] ||
    'json';

  let ruleNames: string[] | undefined;
  if (flags['rules']) {
    ruleNames = flags['rules'].split(',').map((r) => r.trim()).filter(Boolean);
  } else if (config.rules) {
    ruleNames = config.rules;
  }

  return { provider, minConfidence, outputFormat, ruleNames };
}

/**
 * Generate a sample .faultlinerc.json file.
 */
export function generateSampleConfig(targetDir: string): string {
  const filePath = resolve(targetDir, CONFIG_FILENAME);
  writeFileSync(filePath, JSON.stringify(SAMPLE_CONFIG, null, 2) + '\n', 'utf-8');
  return filePath;
}

/**
 * Write (or overwrite) a .faultlinerc.json file at targetDir.
 */
export function saveConfig(targetDir: string, config: FaultlineConfig): string {
  const filePath = resolve(targetDir, CONFIG_FILENAME);
  writeFileSync(filePath, JSON.stringify(config, null, 2) + '\n', 'utf-8');
  return filePath;
}

/**
 * Add a plugin entry to an existing (or new) .faultlinerc.json.
 * Idempotent — does nothing if the plugin is already listed.
 * Returns the path to the config file.
 */
export function addPluginToConfig(projectDir: string, packageName: string): string {
  const configPath = findConfigFile(projectDir) || resolve(projectDir, CONFIG_FILENAME);

  let config: FaultlineConfig = {};
  if (existsSync(configPath)) {
    try {
      config = validateConfig(readJson(configPath) as Record<string, unknown>);
    } catch { /* start fresh */ }
  }

  const plugins = config.plugins ?? [];
  if (!plugins.includes(packageName)) {
    config.plugins = [...plugins, packageName];
    writeFileSync(configPath, JSON.stringify(config, null, 2) + '\n', 'utf-8');
  }

  return configPath;
}

/**
 * Remove a plugin entry from .faultlinerc.json.
 * Returns the config file path, or null if no config was found.
 */
export function removePluginFromConfig(projectDir: string, packageName: string): string | null {
  const configPath = findConfigFile(projectDir);
  if (!configPath) return null;

  try {
    const config = validateConfig(readJson(configPath) as Record<string, unknown>);
    config.plugins = (config.plugins ?? []).filter((p) => p !== packageName);
    writeFileSync(configPath, JSON.stringify(config, null, 2) + '\n', 'utf-8');
    return configPath;
  } catch {
    return null;
  }
}
