import path from 'node:path';
import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: __dirname,
  testMatch: 'signed-in-local.spec.ts',
  globalSetup: path.join(__dirname, 'build-real-editors.ts'),
  fullyParallel: true,
  workers: 3,
  retries: 0,
  timeout: 150_000,
  reporter: [['list']],
  use: { trace: 'off', screenshot: 'off', video: 'off' },
});
