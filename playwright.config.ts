import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
  testDir: './tests',
  fullyParallel: false,
  workers: 1,
  timeout: 30_000,
  reporter: [['line']],
  use: {
    trace: 'retain-on-failure',
  },
  projects: [
    {
      name: 'Desktop Firefox',
      use: devices['Desktop Firefox'],
    },
    {
      name: 'Desktop Chromium',
      use: devices['Desktop Chrome'],
    },
    {
      name: 'Desktop WebKit',
      use: devices['Desktop Safari'],
    },
  ],
});
