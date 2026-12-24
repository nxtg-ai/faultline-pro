import { defineConfig } from 'vitest/config';
import path from 'path';

export default defineConfig({
  resolve: {
    alias: {
      '@': path.resolve(__dirname, '.'),
    },
  },
  test: {
    // No test here measures speed. On a busy machine the default 5 seconds failed one or two of 8,000, a different one each time.
    testTimeout: 30_000,
    hookTimeout: 30_000,
    globals: true,
    environment: 'jsdom',
    setupFiles: ['./tests/setup.ts'],
    include: ['tests/**/*.test.{ts,tsx}'],
    exclude: ['**/node_modules/**', '**/.stryker-tmp/**', '**/dist/**'],
    coverage: {
      provider: 'v8',
      include: [
        'cli/**',
        'providers/**',
        'analysis/**',
        'compliance/**',
        'history/**',
        'rules/**',
        'templates/**',
        'types.ts',
      ],
      exclude: ['node_modules', 'dist'],
      thresholds: {
        statements: 80,
        branches: 70,
        functions: 85,
        lines: 80,
      },
    },
  },
});
