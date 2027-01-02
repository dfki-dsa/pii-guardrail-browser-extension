import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: __dirname,
  testMatch: 'signed-in.spec.ts',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 20 * 60_000,
  reporter: [['line']],
  use: { actionTimeout: 15_000, trace: 'off', screenshot: 'off', video: 'off' },
});
