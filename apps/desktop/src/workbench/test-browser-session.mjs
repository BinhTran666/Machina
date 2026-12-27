import { createRequire } from "node:module";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { chromium } from "playwright-core";

const DESKTOP_ROOT = path.resolve("apps/desktop");
const CONNECT_TIMEOUT_MS = 30_000;
const FIXTURE_TIMEOUT_MS = 60_000;

async function loadDesktopVite() {
  const desktopRequire = createRequire(path.join(DESKTOP_ROOT, "package.json"));
  const vitePath = desktopRequire.resolve("vite");
  return import(pathToFileURL(vitePath).href);
}

async function launchHeadlessBrowser() {
  const override = process.env.MACHINA_FIXTURES_BROWSER;
  const attempts = [
    ...(override ? [{ label: override, options: { executablePath: override } }] : []),
    { label: "playwright chromium-headless-shell", options: {} },
    { label: "installed Chrome", options: { channel: "chrome" } },
    { label: "installed Edge", options: { channel: "msedge" } },
  ];
  const failures = [];
  for (const attempt of attempts) {
    let server;
    try {
      server = await chromium.launchServer({ headless: true, ...attempt.options });
      const browser = await chromium.connect(server.wsEndpoint(), { timeout: CONNECT_TIMEOUT_MS });
      return { browser, server };
    } catch (error) {
      if (server) await server.close().catch(() => {});
      const message = error instanceof Error ? error.message : String(error);
      failures.push(`${attempt.label}: ${message.split("\n")[0]}`);
    }
  }
  throw new Error(
    `No headless Chromium found. Set MACHINA_FIXTURES_BROWSER or install Edge/Chrome.\n${failures.join("\n")}`,
  );
}

export async function withWorkbenchBrowser(run) {
  let vite;
  let launched;
  try {
    const { createServer } = await loadDesktopVite();
    vite = await createServer({
      configFile: path.join(DESKTOP_ROOT, "vite.fixtures.config.ts"),
      logLevel: "error",
      server: {
        host: "127.0.0.1",
        port: 0,
        strictPort: false,
      },
    });
    await vite.listen();
    const address = vite.httpServer?.address();
    if (!address || typeof address === "string") {
      throw new Error("Fixture Vite server did not bind to a TCP port.");
    }
    launched = await launchHeadlessBrowser();
    const baseUrl = `http://127.0.0.1:${address.port}`;

    async function openFixture(fixtureId, options = {}) {
      const theme = options.theme ?? "dark";
      const viewport = options.viewport ?? { width: 1280, height: 900 };
      const context = await launched.browser.newContext({ viewport });
      const page = await context.newPage();
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      page.on("console", (message) => {
        if (message.type() === "error") errors.push(message.text());
      });
      const url = `${baseUrl}/fixtures.html?id=${encodeURIComponent(fixtureId)}&theme=${encodeURIComponent(theme)}`;
      await page.goto(url);
      await page.waitForFunction(
        () => document.documentElement.dataset.fixtureState === "ready",
        undefined,
        { timeout: FIXTURE_TIMEOUT_MS },
      );
      return { page, context, errors };
    }

    return await run({ baseUrl, openFixture });
  } finally {
    if (launched?.browser) await launched.browser.close().catch(() => {});
    if (launched?.server) await launched.server.close().catch(() => {});
    if (vite) await vite.close().catch(() => {});
  }
}
