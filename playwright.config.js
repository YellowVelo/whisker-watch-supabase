import { defineConfig, devices } from '@playwright/test';
import dotenv from 'dotenv';

// Deliberately .env.playwright, not .env — this suite must never
// accidentally point at whatever project a developer's local .env
// happens to be pointed at (which could be wysker-watch-staging or,
// in a misconfiguration, prod). See .env.playwright.example.
dotenv.config({ path: '.env.playwright' });

const baseURL = process.env.PLAYWRIGHT_BASE_URL || 'http://localhost:5173';

export default defineConfig({
  testDir: './e2e',
  globalSetup: './e2e/global-setup.js',
  // All 5 tests share one real account (test1@) and mutate its live
  // data (adding/deleting pets, recording check-ins) — running them
  // concurrently would mean tests stepping on each other's state.
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: 'list',
  timeout: 30_000,
  use: {
    baseURL,
    // Spec 0092 (FR4): no traces in CI. The repo is public, so CI's
    // failure files can be downloaded by anyone, and a trace holds typed
    // passwords, request bodies and login tokens. CI uploads only a
    // screenshot of the page at the failure (Lynn, 2026-12-06); see the
    // e2e upload step in ci.yml for why error-context.md is left out too.
    // Local runs still keep a trace for a failed test.
    trace: process.env.CI ? 'off' : 'retain-on-failure',
    screenshot: process.env.CI ? 'only-on-failure' : 'off',
  },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] }, testIgnore: /pwa-ios-safari\.spec\.js/ },
    // WebKit + an iPhone UA is the closest available engine to real Mobile
    // Safari (not identical to it) — good enough to exercise
    // IosInstallBanner's UA-sniffing logic. Scoped to just this one file so
    // the rest of the suite doesn't run twice.
    { name: 'mobile-safari', use: { ...devices['iPhone 13'] }, testMatch: /pwa-ios-safari\.spec\.js/ },
  ],
  webServer: {
    command: 'npm run dev',
    url: baseURL,
    reuseExistingServer: !process.env.CI,
    timeout: 60_000,
  },
});
