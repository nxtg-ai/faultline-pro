/**
 * Root Vitest config. `vitest run` at the monorepo root runs these four
 * package projects, each with its own vitest.config.ts.
 *
 * Vitest 4 ignores vitest.workspace.ts, so without this file root discovery
 * walked the whole tree, including agent git worktrees under
 * .claude/worktrees/, and the pre-push gate ran (and failed on) their
 * half-finished copies of the suite (2026-10-02).
 */
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    projects: ['packages/cli', 'packages/web', 'packages/api', 'packages/mcp', 'infra/telemetry-worker'],
    // Vitest reads coverage settings from this file only when it runs from the root, so the limits
    // in the package configs count only inside a package. `npm run test:coverage` checks these.
    coverage: {
      provider: 'v8',
      include: [
        'packages/api/src/**/*.ts',
        'packages/cli/{cli,providers,analysis,compliance,history,rules,templates}/**/*.ts',
        'packages/cli/types.ts',
      ],
      exclude: ['packages/api/src/graphql/schema.ts', '**/node_modules/**', '**/dist/**'],
      thresholds: {
        'packages/api/src/**': { statements: 80, branches: 70, functions: 85, lines: 80 },
        'packages/cli/**': { statements: 80, branches: 70, functions: 85, lines: 80 },
      },
    },
  },
});
