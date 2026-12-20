import { defineConfig } from "vitest/config";
export default defineConfig({
  test: {
    include: ["tests/{unit,protocol,integration}/**/*.test.ts"],
    testTimeout: 20000,
    hookTimeout: 60000,
    fileParallelism: false,
  },
});
