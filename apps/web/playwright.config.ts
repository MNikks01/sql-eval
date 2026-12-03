import { defineConfig } from "@playwright/test";

// Runs against a running stack (docker compose up). CI installs Chromium; locally the installed Chrome is used.
export default defineConfig({
  testDir: "e2e",
  timeout: 30_000,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? "github" : "list",
  use: {
    baseURL: process.env.WEB_URL ?? "http://localhost:3001",
    channel: process.env.CI ? undefined : "chrome",
    trace: "retain-on-failure",
  },
});
