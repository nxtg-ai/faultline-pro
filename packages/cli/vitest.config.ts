import { defineConfig } from 'vitest/config';
import path from 'path';
import { MEMORY_TMP } from '../../vitest.memory-tmp';

export default defineConfig({
  resolve: {
    alias: {
      '@': path.resolve(__dirname, '.'),
    },
  },
  test: {
    env: MEMORY_TMP,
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
