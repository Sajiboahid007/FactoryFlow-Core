import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    testTimeout: 15000,
    hookTimeout: 20000,
    pool: 'forks',
    // Integration files share one test database and each drops/recreates the
    // schema, so test files must not run concurrently.
    fileParallelism: false,
  },
});
