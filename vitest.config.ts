import { defineConfig } from "vitest/config";

const timeoutOverride = process.env.PI_COFFEE_TEST_TIMEOUT_MS
  ? Math.min(60000, Math.max(1000, Number(process.env.PI_COFFEE_TEST_TIMEOUT_MS) || 5000))
  : undefined;

// WSL's native fixtures share process and I/O limits. The override can only
// reduce parallelism. Preserve all suite selection, timeout and retry rules.
const workerLimit=Number(process.env.PI_COFFEE_TEST_WORKERS);
const workers=Number.isInteger(workerLimit) && workerLimit>0 ? Math.min(4,workerLimit) : 4;

export default defineConfig({
  test: {
    env: { PI_COFFEE_BACKUP_ADMIN: "fixtureadmin" },
    // Native fixtures each own subprocesses/workers; bound aggregate VM load.
    maxWorkers: process.env.CI ? 1 : workers,
    include: ["test/**/*.test.ts"],
    ...(process.env.PI_COFFEE_MISHU === "on" ? {} : {exclude: ["test/**/*mishu*.test.ts"]}),
    environment: "node",
    // Shared-host Git subprocess fixtures can exceed the local five-second
    // budget. Keep the default, while allowing a bounded verification override.
    // Async Git operations also need the same bounded polling budget. Without
    // it, expect.poll still stops after one second inside a longer test.
    ...(timeoutOverride ? {testTimeout:timeoutOverride,hookTimeout:Math.max(10000,timeoutOverride),expect:{poll:{timeout:timeoutOverride}}} : {}),
  },
});
