import { defineConfig } from "@playwright/test";

const terminalUrl = "http://localhost:3102";

export default defineConfig({
  testDir: "./tests/e2e",
  use: { baseURL: terminalUrl, channel: process.env.PLAYWRIGHT_CHANNEL || undefined },
  webServer: process.env.PLAYWRIGHT_REUSE_TERMINAL ? undefined : [{
    command: "node node_modules/next/dist/bin/next dev --hostname 127.0.0.1 --port 3102",
    cwd: "./apps/trading-terminal",
    url: terminalUrl,
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
  },{
    command:"node node_modules/next/dist/bin/next dev --hostname 127.0.0.1 --port 3103",
    cwd:"./apps/admin-dashboard",
    url:"http://localhost:3103/staging-policy",
    reuseExistingServer:!process.env.CI,
    timeout:120_000,
  }],
});
