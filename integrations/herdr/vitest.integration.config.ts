import { defineConfig } from "vitest/config";
export default defineConfig({
  test: {
    include: ["tests/**/*.integration.test.ts"],
    maxWorkers: 1,
    fileParallelism: false,
    // A run inside a Herdr terminal must not tag the messages these tests assert.
    env: { HC_TERMINAL_ID: "" },
  },
});
