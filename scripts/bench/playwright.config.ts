import { defineConfig, devices } from "@playwright/test";

// The browser half of `pnpm bench` (scripts/bench.sh): one browser at a time, one test at a time,
// against the dev server, and for boot the release build (each reused if it is already running). Not part of the
// everyday check.
export default defineConfig({
  testDir: ".",
  testMatch: /browser\.spec\.ts/,
  workers: 1,
  fullyParallel: false,
  reporter: "list",
  timeout: 600_000,
  use: { baseURL: "http://localhost:5173" },
  webServer: [
    { command: "pnpm dev", url: "http://localhost:5173", reuseExistingServer: true },
    { command: "pnpm --filter @ossys/desktop exec vite preview --port 4173 --strictPort", url: "http://localhost:4173", reuseExistingServer: true },
  ],
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"] } },
    { name: "firefox", use: { ...devices["Desktop Firefox"] } },
  ],
});
