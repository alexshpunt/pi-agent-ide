import { defineConfig } from "vitest/config";
export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    exclude: ["tests/**/*.integration.test.ts"],
    maxWorkers: 4,
    // A run inside a Herdr terminal must not tag the messages these tests assert.
    env: { HC_TERMINAL_ID: "" },
  },
});
