import path from "node:path";
import { fileURLToPath } from "node:url";
import { type BrowserContext, expect, type Page, test as baseTest } from "@playwright/test";
import { createServer } from "vite";

const DESKTOP_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const FIXTURE_READY_TIMEOUT_MS = 30_000;
const DEFAULT_VIEWPORT = { width: 1280, height: 900 } as const;

export type OpenFixtureOptions = {
  readonly theme?: "dark" | "light" | "high-contrast";
  readonly viewport?: { readonly width: number; readonly height: number };
};

export type FixturePageHandle = {
  readonly page: Page;
  readonly context: BrowserContext;
  readonly errors: readonly string[];
  readonly assertNoErrors: () => void;
};

type TrackedFixtureContext = {
  readonly fixtureId: string;
  readonly context: BrowserContext;
  readonly errors: string[];
};

type FixtureTestFixtures = {
  readonly openFixture: (
    fixtureId: string,
    options?: OpenFixtureOptions,
  ) => Promise<FixturePageHandle>;
};

type FixtureWorkerFixtures = {
  readonly fixtureServerUrl: string;
};

export const test = baseTest.extend<FixtureTestFixtures, FixtureWorkerFixtures>({
  fixtureServerUrl: [
    // oxlint-disable-next-line no-empty-pattern -- Playwright requires object destructuring for fixture callbacks
    async ({}, provide, workerInfo) => {
      const vite = await createServer({
        configFile: path.join(DESKTOP_ROOT, "vite.fixtures.config.ts"),
        cacheDir: path.resolve(
          DESKTOP_ROOT,
          "../../.local/playwright/vite-cache",
          String(workerInfo.parallelIndex),
        ),
        logLevel: "error",
        server: {
          host: "127.0.0.1",
          port: 0,
          strictPort: false,
          hmr: false,
        },
      });
      try {
        await vite.listen();
        const address = vite.httpServer?.address();
        if (!address || typeof address === "string") {
          throw new Error("Fixture Vite server did not bind to a TCP port.");
        }
        await provide(`http://127.0.0.1:${address.port}`);
      } finally {
        await vite.close();
      }
    },
    { scope: "worker" },
  ],

  openFixture: async ({ browser, fixtureServerUrl }, provide) => {
    const opened: TrackedFixtureContext[] = [];
    const open = async (
      fixtureId: string,
      options: OpenFixtureOptions = {},
    ): Promise<FixturePageHandle> => {
      const theme = options.theme ?? "dark";
      const viewport = options.viewport ?? DEFAULT_VIEWPORT;
      const context = await browser.newContext({ viewport });
      const errors: string[] = [];
      opened.push({ fixtureId, context, errors });

      const page = await context.newPage();
      page.on("pageerror", (error) => {
        errors.push(error.message);
      });
      page.on("console", (message) => {
        if (message.type() === "error") errors.push(message.text());
      });

      const url = `${fixtureServerUrl}/fixtures.html?id=${encodeURIComponent(fixtureId)}&theme=${encodeURIComponent(theme)}`;
      await page.goto(url);
      await page.waitForFunction(
        () => ["ready", "error"].includes(document.documentElement.dataset.fixtureState ?? ""),
        undefined,
        { timeout: FIXTURE_READY_TIMEOUT_MS },
      );

      const outcome = await page.evaluate(() => ({
        state: document.documentElement.dataset.fixtureState ?? null,
        error: document.documentElement.dataset.fixtureError ?? null,
      }));
      expect(
        outcome.state,
        `Fixture ${fixtureId} failed (${outcome.state ?? "unknown"}): ${outcome.error ?? "no details"}`,
      ).toBe("ready");

      return {
        page,
        context,
        errors,
        assertNoErrors: () => {
          expect(errors, `Unexpected browser errors for ${fixtureId}`).toEqual([]);
        },
      };
    };

    try {
      await provide(open);
    } finally {
      const unexpectedErrors: string[] = [];
      for (const entry of opened) {
        await entry.context.close().catch(() => {
          // reason: continue closing remaining contexts after browser shutdown.
        });
        if (entry.errors.length > 0) {
          unexpectedErrors.push(`${entry.fixtureId}: ${entry.errors.join(" | ")}`);
        }
      }
      expect(unexpectedErrors, "Unexpected browser errors during fixture test").toEqual([]);
    }
  },
});

export { expect };
