import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    testTimeout: 10000,
    // each test file gets its own module instance (and so its own server + rooms Map)
    pool: 'forks'
  }
});
