import { defineConfig } from 'vitest/config';
import { MEMORY_TMP } from '../../vitest.memory-tmp';

export default defineConfig({
  test: {
    env: MEMORY_TMP,
    globals: true,
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    exclude: ['**/node_modules/**', '**/dist/**'],
  },
});
