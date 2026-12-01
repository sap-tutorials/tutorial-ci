import { defineConfig } from "vitest/config";
export default defineConfig({ test: {
  environment: "node", include: ["test/**/*.test.js", "checker/test/**/*.test.js"],
  exclude: ["node_modules/**", ".quiet-logs/**"],
} });
