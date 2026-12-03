import { defineConfig } from '@playwright/test';

const baseURL = 'http://127.0.0.1:4281';

export default defineConfig({
  testDir: './e2e',
  fullyParallel: true,
  use: { baseURL, trace: 'retain-on-failure' },
  webServer: {
    command: 'node scripts/dev.mjs',
    url: baseURL + '/api/health',
    env: { BATCHWATCH_PORT: '4281', BATCHWATCH_DB: ':memory:' },
  },
});
