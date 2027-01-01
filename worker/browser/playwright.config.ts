import { defineConfig } from '@playwright/test'

export default defineConfig({
  testDir: '.',
  outputDir: './test-results',
  preserveOutput: 'failures-only',
  reporter: 'list',
  workers: 1,
  retries: 0,
  use: {
    browserName: 'chromium',
    channel: 'chrome',
    offline: true,
    serviceWorkers: 'block',
    screenshot: 'only-on-failure',
    trace: { mode: 'retain-on-failure', sources: false },
  },
})
