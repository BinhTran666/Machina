import { existsSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { chromium, defineConfig, type LaunchOptions } from "@playwright/test";

function systemBrowserCandidates(): readonly {
  readonly label: string;
  readonly path: string;
}[] {
  if (process.platform === "win32") {
    const roots = [
      process.env.PROGRAMFILES,
      process.env["PROGRAMFILES(X86)"],
      process.env.LOCALAPPDATA,
    ].filter((value): value is string => Boolean(value));
    return roots.flatMap((root) => [
      { label: "installed Chrome", path: path.join(root, "Google/Chrome/Application/chrome.exe") },
      { label: "installed Edge", path: path.join(root, "Microsoft/Edge/Application/msedge.exe") },
    ]);
  }
  if (process.platform === "darwin") {
    return [
      {
        label: "installed Chrome",
        path: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      },
      {
        label: "installed Edge",
        path: "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      },
    ];
  }
  return [
    { label: "installed Chrome", path: "/usr/bin/google-chrome" },
    { label: "installed Chrome", path: "/usr/bin/google-chrome-stable" },
    { label: "installed Chrome", path: "/opt/google/chrome/chrome" },
    { label: "installed Edge", path: "/usr/bin/microsoft-edge" },
    { label: "installed Edge", path: "/usr/bin/microsoft-edge-stable" },
    { label: "installed Edge", path: "/opt/microsoft/msedge/msedge" },
  ];
}

function logFallbackOnce(label: string, executablePath: string): void {
  if (process.env.TEST_WORKER_INDEX !== undefined) return;
  console.info(`Playwright browser fallback: using ${label} (${executablePath}).`);
}

function resolveHeadlessLaunchOptions(): LaunchOptions {
  const override = process.env.MACHINA_FIXTURES_BROWSER;
  if (override) {
    if (!existsSync(override)) {
      throw new Error(
        `MACHINA_FIXTURES_BROWSER points to a missing executable: ${override}. Check the path or run 'just test-desktop-browsers'.`,
      );
    }
    return { headless: true, executablePath: override };
  }

  const managedChromium = chromium.executablePath();
  if (existsSync(managedChromium)) {
    return { headless: true };
  }

  if (process.env.CI) {
    throw new Error(
      `Playwright Chromium is missing (${managedChromium}). Run 'corepack pnpm --filter @machina/desktop exec playwright install chromium'.`,
    );
  }

  const fallback = systemBrowserCandidates().find((candidate) => existsSync(candidate.path));
  if (fallback) {
    logFallbackOnce(fallback.label, fallback.path);
    return { headless: true, executablePath: fallback.path };
  }

  throw new Error(
    "No headless Chromium executable found. Run 'just test-desktop-browsers' (or 'corepack pnpm --filter @machina/desktop exec playwright install chromium'), or set MACHINA_FIXTURES_BROWSER.",
  );
}

export default defineConfig({
  testDir: "./tests/e2e",
  testMatch: /.*\.spec\.tsx?$/,
  testIgnore: ["**/*.test.ts", "**/*.test.tsx", "**/*.fixture.tsx"],
  forbidOnly: Boolean(process.env.CI),
  retries: 0,
  workers: 1,
  timeout: 60_000,
  expect: {
    timeout: 10_000,
  },
  outputDir: "../../.local/playwright/test-results",
  reporter: [["list"], ["html", { outputFolder: "../../.local/playwright/report", open: "never" }]],
  use: {
    headless: true,
    launchOptions: resolveHeadlessLaunchOptions(),
    trace: "retain-on-failure",
  },
});
