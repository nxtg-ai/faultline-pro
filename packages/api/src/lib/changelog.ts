/**
 * Changelog generator — parses git history between semver tags and produces
 * structured VersionBlock[] suitable for rendering as HTML or Markdown.
 *
 * Uses conventional-commits prefixes:
 *   feat | fix | docs | chore | refactor | perf | test | ci | build | cos
 * Lines starting with "BREAKING CHANGE:" in the commit body mark breaking changes.
 */

import { execSync } from 'node:child_process';

// ── Types ─────────────────────────────────────────────────────────────────────

export interface ChangeEntry {
  hash:     string;
  subject:  string;
  type:     string;
  scope:    string | undefined;
  summary:  string;   // subject minus the "type(scope): " prefix
  breaking: boolean;
}

export interface VersionBlock {
  version:  string;
  tag:      string;
  date:     string;   // ISO date YYYY-MM-DD
  features: ChangeEntry[];
  fixes:    ChangeEntry[];
  breaking: ChangeEntry[];
  other:    ChangeEntry[];
}

// ── Parsing ───────────────────────────────────────────────────────────────────

const CONV_RE = /^(?<type>feat|fix|docs|chore|refactor|perf|test|ci|build|cos|style|revert)(?:\((?<scope>[^)]+)\))?(?<bang>!)?: (?<summary>.+)$/i;

export function parseConventionalCommit(hash: string, subject: string): ChangeEntry {
  const m = CONV_RE.exec(subject);
  if (!m?.groups) {
    return { hash, subject, type: 'other', scope: undefined, summary: subject, breaking: false };
  }
  return {
    hash,
    subject,
    type:    m.groups['type']!.toLowerCase(),
    scope:   m.groups['scope'] || undefined,
    summary: m.groups['summary']!,
    breaking: m.groups['bang'] === '!',
  };
}

// ── Git helpers ───────────────────────────────────────────────────────────────

function run(cmd: string, cwd: string): string {
  try {
    return execSync(cmd, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'] }).trim();
  } catch {
    return '';
  }
}

function listTags(cwd: string): { tag: string; date: string; commit: string }[] {
  // Single call: %(*objectname) is the commit an annotated tag points at; %09 is a tab literal
  const raw = run(
    "git for-each-ref --sort=version:refname '--format=%(refname:short)%09%(creatordate:short)%09%(objectname)%09%(*objectname)' refs/tags/",
    cwd,
  );
  if (!raw) return [];
  return raw.split('\n').filter(Boolean).map(line => {
    const parts = line.split('\t');
    return { tag: parts[0] ?? '', date: (parts[1] ?? '').slice(0, 10), commit: parts[3] || parts[2] || '' };
  });
}

interface Commit {
  id:      string;
  hash:    string;
  parents: string[];
  subject: string;
}

/**
 * Every commit that HEAD or a tag can reach, newest first. One git call for the whole history: a
 * call per tag made this start git once for every release ever cut.
 */
function readHistory(cwd: string): Commit[] {
  // Use %x09 (tab) as delimiter: safe from shell parsing and rarely in subjects
  const raw = run('git log HEAD --tags --pretty=format:"%H%x09%h%x09%P%x09%s"', cwd);
  if (!raw) return [];
  return raw.split('\n').filter(Boolean).map(line => {
    const [id = '', hash = '', parents = '', ...subject] = line.split('\t');
    return { id, hash, parents: parents.split(' ').filter(Boolean), subject: subject.join('\t').trim() };
  });
}

/** The commits `from` can reach: itself and all its ancestors. */
function reachable(from: string, history: Map<string, Commit>): Set<string> {
  const seen = new Set<string>();
  const queue = [from];
  while (queue.length > 0) {
    const id = queue.pop()!;
    if (seen.has(id)) continue;
    seen.add(id);
    queue.push(...(history.get(id)?.parents ?? []));
  }
  return seen;
}

// ── Changelog builder ─────────────────────────────────────────────────────────

export function buildChangelog(repoRoot: string): VersionBlock[] {
  const tags = listTags(repoRoot);
  if (tags.length === 0) return [];

  const commits = readHistory(repoRoot);
  const history = new Map(commits.map(c => [c.id, c]));
  const head = run('git rev-parse HEAD', repoRoot);

  // What `git log <from>..<to> --no-merges` lists: reachable from `to`, not from `from`.
  const between = (from: string | null, to: string): Commit[] => {
    const older = from === null ? new Set<string>() : reachable(from, history);
    const newer = reachable(to, history);
    return commits.filter(c => newer.has(c.id) && !older.has(c.id) && c.parents.length < 2);
  };

  const blocks: VersionBlock[] = [];

  // Unreleased: HEAD → latest tag
  const latestTag = tags[tags.length - 1]!;
  const unreleasedCommits = between(latestTag.commit, head);
  if (unreleasedCommits.length > 0) {
    blocks.push(classify('Unreleased', 'HEAD', new Date().toISOString().slice(0, 10), unreleasedCommits));
  }

  // Tagged versions: newest first
  for (let i = tags.length - 1; i >= 0; i--) {
    const curr = tags[i]!;
    const prev = i > 0 ? tags[i - 1]! : null;
    blocks.push(classify(curr.tag, curr.tag, curr.date, between(prev?.commit ?? null, curr.commit)));
  }

  return blocks;
}

function classify(
  version: string,
  tag:     string,
  date:    string,
  commits: { hash: string; subject: string }[],
): VersionBlock {
  const entries = commits.map(c => parseConventionalCommit(c.hash, c.subject));
  return {
    version,
    tag,
    date,
    features: entries.filter(e => e.type === 'feat'),
    fixes:    entries.filter(e => e.type === 'fix'),
    breaking: entries.filter(e => e.breaking),
    other:    entries.filter(e => !['feat', 'fix'].includes(e.type) && !e.breaking),
  };
}

// ── Markdown renderer ─────────────────────────────────────────────────────────

export function toMarkdown(blocks: VersionBlock[]): string {
  const lines: string[] = [
    '# Changelog',
    '',
    'All notable changes to Faultline Pro are documented here.',
    'Format follows [Keep a Changelog](https://keepachangelog.com/en/1.0.0/).',
    '',
  ];

  for (const b of blocks) {
    lines.push(`## [${b.version}] — ${b.date}`, '');

    if (b.breaking.length > 0) {
      lines.push('### ⚠ Breaking Changes', '');
      b.breaking.forEach(e => lines.push(`- ${e.summary}`));
      lines.push('');
    }
    if (b.features.length > 0) {
      lines.push('### Added', '');
      b.features.forEach(e => lines.push(`- ${e.summary}`));
      lines.push('');
    }
    if (b.fixes.length > 0) {
      lines.push('### Fixed', '');
      b.fixes.forEach(e => lines.push(`- ${e.summary}`));
      lines.push('');
    }
    if (b.other.length > 0) {
      lines.push('### Changed', '');
      b.other.forEach(e => lines.push(`- ${e.summary}`));
      lines.push('');
    }

    if (b.breaking.length === 0 && b.features.length === 0 && b.fixes.length === 0 && b.other.length === 0) {
      lines.push('_No recorded changes._', '');
    }
  }

  return lines.join('\n');
}
