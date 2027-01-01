import { defineConfig } from '@playwright/test'
// Each runner clears its own output directory on startup.
const group = process.env.QIUTEST_DESKTOP === '1' ? 'desktop' : process.env.QIUTEST_WINDOWS === '1' ? 'windows' : 'macos'
export default defineConfig({
  outputDir: './test-results/' + group,
  testDir: './e2e',
  workers: 1,
  timeout: 60000,
  retries: 0,
  use: {
    baseURL: 'http://127.0.0.1:8010',
    channel: 'chrome',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
})
