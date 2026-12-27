import { defineConfig } from "vitest/config";

export default defineConfig({
  root: import.meta.dirname,
  test: {
    environment: "node",
    include: ["tests/unit/**/*.test.{ts,tsx}"],
    exclude: ["**/*.spec.{ts,tsx}", "**/*.fixture.{ts,tsx}", "node_modules", "dist"],
    passWithNoTests: false,
  },
});
