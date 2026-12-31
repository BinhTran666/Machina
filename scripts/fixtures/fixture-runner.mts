/// <reference lib="dom" />
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { chromium, type Browser, type BrowserServer, type Page } from "playwright-core";
import { fixtureShotPath, matchFixtureIds } from "./fixture-paths.mts";

type FixtureHostApi = {
  list: () => Array<{ id: string; file: string }>;
  render: (id: string, theme: string) => void;
};

type FixtureWindow = Window & { __machinaFixtureHost?: FixtureHostApi };

export type FixtureRecord = { id: string; file: string };

export type FixtureShotResult = {
  id: string;
  theme: string;
  path?: string;
  ms?: number;
  pageErrors: string[];
  error?: string;
};

export type FixtureScreenshotOptions = {
  ids: string[];
  themes: string[];
  scale?: number;
  outDir: string;
};

export type FixtureScreenshotPayload = {
  error?: string;
  knownIds?: string[];
  results: FixtureShotResult[];
};

export type FixtureCompareOptions = {
  refPath: string;
  actualPath: string;
  outPath: string;
  refLabel?: string;
  actualLabel?: string;
  theme?: string;
};

export type FixtureCompareResult = {
  path: string;
  width: number;
  height: number;
  refSize?: number[];
  actualSize?: number[];
};

export type FixtureSession = {
  listFixtures: () => Promise<FixtureRecord[]>;
  screenshotFixtures: (options: FixtureScreenshotOptions) => Promise<FixtureScreenshotPayload>;
  stitchSideBySide: (options: FixtureCompareOptions) => Promise<FixtureCompareResult>;
  close: () => Promise<void>;
};

type FixtureViteServer = {
  listen: () => Promise<unknown>;
  close: () => Promise<unknown>;
  httpServer?: { address: () => { port: number } | string | null } | null;
};

type FixtureBrowserSession = {
  browser: Browser;
  server: BrowserServer;
};

export type FixtureDeps = {
  loadVite?: () => Promise<{
    createServer: (options: Record<string, unknown>) => Promise<FixtureViteServer>;
  }>;
  launchBrowser?: () => Promise<FixtureBrowserSession>;
};

export function reportCleanupFailure(error: unknown) {
  console.warn("Fixture cleanup failed:", error instanceof Error ? error.message : String(error));
}

const DESKTOP_ROOT = path.resolve("apps/desktop");
const FIXTURE_TIMEOUT_MS = 60_000;
const CONNECT_TIMEOUT_MS = 30_000;

const DATA_THEME = {
  dark: "slate-dark",
  light: "editorial-light",
  "high-contrast": "high-contrast",
};

async function loadDesktopVite() {
  const desktopRequire = createRequire(path.join(DESKTOP_ROOT, "package.json"));
  const vitePath = desktopRequire.resolve("vite");
  return import(pathToFileURL(vitePath).href);
}

// Prefers an explicit binary, Playwright's headless shell, then installed Chrome or Edge.
// Every candidate runs headless so agent checks never open windows or steal focus.
async function launchHeadlessBrowser(): Promise<FixtureBrowserSession> {
  const override = process.env.MACHINA_FIXTURES_BROWSER;
  const attempts: Array<{
    label: string;
    options: { executablePath?: string; channel?: string };
  }> = [
    ...(override ? [{ label: override, options: { executablePath: override } }] : []),
    { label: "playwright chromium-headless-shell", options: {} },
    { label: "installed Chrome", options: { channel: "chrome" } },
    { label: "installed Edge", options: { channel: "msedge" } },
  ];
  const failures: string[] = [];
  for (const attempt of attempts) {
    let server: BrowserServer | undefined;
    try {
      server = await chromium.launchServer({ headless: true, ...attempt.options });
      const browser = await chromium.connect(server.wsEndpoint(), { timeout: CONNECT_TIMEOUT_MS });
      return { browser, server };
    } catch (error) {
      if (server) await server.close().catch(reportCleanupFailure);
      const message = error instanceof Error ? error.message : String(error);
      failures.push(`${attempt.label}: ${message.split("\n")[0]}`);
    }
  }
  throw new Error(
    `No headless Chromium found. Set MACHINA_FIXTURES_BROWSER or install Edge/Chrome.\n${failures.join("\n")}`,
  );
}

async function atomicWriteFile(filePath, data) {
  const tempPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(tempPath, data);
    await rename(tempPath, filePath);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(reportCleanupFailure);
    throw error;
  }
}

export async function createFixtureSession(deps: FixtureDeps = {}): Promise<FixtureSession> {
  const loadVite = deps.loadVite ?? loadDesktopVite;
  const launchBrowser = deps.launchBrowser ?? launchHeadlessBrowser;

  let vite: FixtureViteServer | undefined;
  let launched: FixtureBrowserSession | undefined;
  try {
    const { createServer } = await loadVite();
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
    launched = await launchBrowser();
    const baseUrl = `http://127.0.0.1:${address.port}`;
    // address is a Node net.AddressInfo; port is present for TCP listeners.
    return buildSession({ baseUrl, vite, launched });
  } catch (error) {
    if (vite) await vite.close().catch(reportCleanupFailure);
    if (launched?.browser) await launched.browser.close().catch(reportCleanupFailure);
    if (launched?.server) await launched.server.close().catch(reportCleanupFailure);
    throw error;
  }
}

function buildSession({
  baseUrl,
  vite,
  launched,
}: {
  baseUrl: string;
  vite: FixtureViteServer;
  launched: FixtureBrowserSession;
}): FixtureSession {
  const pages = new Map<
    number,
    {
      page: Page;
      context: Awaited<ReturnType<Browser["newContext"]>>;
      errors: string[];
      ready: boolean;
    }
  >();

  async function getPage(scale: number) {
    if (!pages.has(scale)) {
      const context = await launched.browser.newContext({
        viewport: { width: 1280, height: 900 },
        deviceScaleFactor: scale,
      });
      const page = await context.newPage();
      const state = { page, context, errors: [], ready: false };
      page.on("pageerror", (error) => state.errors.push(error.message));
      page.on("console", (message) => {
        if (message.type() === "error") state.errors.push(message.text());
      });
      pages.set(scale, state);
    }
    const state = pages.get(scale);
    if (!state.ready) {
      await state.page.goto(`${baseUrl}/fixtures.html?worker=1`);
      await state.page.waitForFunction(
        () => Boolean((window as FixtureWindow).__machinaFixtureHost),
        undefined,
        {
          timeout: FIXTURE_TIMEOUT_MS,
        },
      );
      state.ready = true;
    }
    return state;
  }

  async function listFixtures(): Promise<FixtureRecord[]> {
    const state = await getPage(1);
    return state.page.evaluate(() => (window as FixtureWindow).__machinaFixtureHost.list());
  }

  async function screenshotFixtures({
    ids,
    themes,
    scale = 1,
    outDir,
  }: FixtureScreenshotOptions): Promise<FixtureScreenshotPayload> {
    if (!Number.isFinite(scale) || scale <= 0 || scale > 4) {
      throw new Error(`Invalid device scale: ${scale}`);
    }
    await mkdir(outDir, { recursive: true });
    const known = await listFixtures();
    const knownIds = known.map((fixture) => fixture.id);
    const { ids: selected, missing } = matchFixtureIds(knownIds, ids);
    if (missing.length > 0 || selected.length === 0) {
      return {
        error: `No matching fixtures for: ${missing.join(", ") || ids.join(", ")}`,
        knownIds,
        results: [],
      };
    }

    const results: FixtureShotResult[] = [];
    for (const id of selected) {
      for (const theme of themes) {
        const startedAt = performance.now();
        const state = await getPage(scale);
        await state.page.evaluate(
          ([fixtureId, fixtureTheme]: [string, string]) =>
            (window as FixtureWindow).__machinaFixtureHost.render(fixtureId, fixtureTheme),
          [id, theme] as [string, string],
        );
        await state.page.waitForFunction(
          () => ["ready", "error"].includes(document.documentElement.dataset.fixtureState ?? ""),
          undefined,
          { timeout: FIXTURE_TIMEOUT_MS },
        );
        const failure = await state.page.evaluate(() =>
          document.documentElement.dataset.fixtureState === "error"
            ? (document.documentElement.dataset.fixtureError ?? "Fixture render failed.")
            : null,
        );
        if (failure) {
          const pageErrors = [...state.errors];
          state.errors = [];
          results.push({ id, theme, error: failure, pageErrors });
          continue;
        }
        const outPath = fixtureShotPath(outDir, id, theme);
        const clip = await state.page.evaluate(() =>
          JSON.parse(document.documentElement.dataset.fixtureClip ?? "null"),
        );
        const buffer = clip
          ? await state.page.screenshot({ clip, animations: "disabled" })
          : await state.page
              .locator("#component-fixture-frame")
              .screenshot({ animations: "disabled" });
        await atomicWriteFile(outPath, buffer);
        // Copy and drain errors after screenshot() so transition/render errors are captured.
        const pageErrors = [...state.errors];
        state.errors = [];
        results.push({
          id,
          theme,
          path: outPath,
          ms: Math.round(performance.now() - startedAt),
          pageErrors,
        });
      }
    }
    return { results };
  }

  async function stitchSideBySide({
    refPath,
    actualPath,
    outPath,
    refLabel = "Reference",
    actualLabel = "Machina",
    theme = "dark",
  }: FixtureCompareOptions): Promise<FixtureCompareResult> {
    await mkdir(path.dirname(outPath), { recursive: true });
    const [refBuf, actualBuf] = await Promise.all([readFile(refPath), readFile(actualPath)]);
    const context = await launched.browser.newContext({ viewport: { width: 1280, height: 900 } });
    try {
      const page = await context.newPage();
      const result = await page.evaluate(
        async ({ refDataUrl, actualDataUrl, leftLabel, rightLabel, themeName }) => {
          const load = (src: string) =>
            new Promise<HTMLImageElement>((resolve, reject) => {
              const img = new Image();
              img.onload = () => resolve(img);
              img.onerror = () => reject(new Error("Failed to decode PNG for comparison."));
              img.src = src;
            });
          const [left, right] = await Promise.all([load(refDataUrl), load(actualDataUrl)]);
          const pad = 20;
          const headerH = 34;
          const gap = 24;
          const width = pad * 2 + left.naturalWidth + gap + right.naturalWidth;
          const height = pad * 2 + headerH + Math.max(left.naturalHeight, right.naturalHeight);
          const canvas = document.createElement("canvas");
          canvas.width = width;
          canvas.height = height;
          const ctx = canvas.getContext("2d");
          if (!ctx) throw new Error("Canvas 2D context unavailable.");
          const isLight = themeName === "editorial-light";
          ctx.fillStyle = isLight ? "#eceae4" : "#0b1017";
          ctx.fillRect(0, 0, width, height);
          ctx.font = "600 13px ui-monospace, SFMono-Regular, Menlo, monospace";
          ctx.fillStyle = isLight ? "#18181b" : "#dce3ea";
          ctx.fillText(`${leftLabel} (${left.naturalWidth}x${left.naturalHeight})`, pad, pad + 18);
          const rightX = pad + left.naturalWidth + gap;
          ctx.fillText(
            `${rightLabel} (${right.naturalWidth}x${right.naturalHeight})`,
            rightX,
            pad + 18,
          );
          ctx.strokeStyle = isLight ? "#a1a1aa" : "#33485e";
          ctx.lineWidth = 1;
          ctx.strokeRect(
            pad - 0.5,
            pad + headerH - 0.5,
            left.naturalWidth + 1,
            left.naturalHeight + 1,
          );
          ctx.strokeRect(
            rightX - 0.5,
            pad + headerH - 0.5,
            right.naturalWidth + 1,
            right.naturalHeight + 1,
          );
          ctx.drawImage(left, pad, pad + headerH);
          ctx.drawImage(right, rightX, pad + headerH);
          return {
            dataUrl: canvas.toDataURL("image/png"),
            width,
            height,
            refSize: [left.naturalWidth, left.naturalHeight],
            actualSize: [right.naturalWidth, right.naturalHeight],
          };
        },
        {
          refDataUrl: `data:image/png;base64,${refBuf.toString("base64")}`,
          actualDataUrl: `data:image/png;base64,${actualBuf.toString("base64")}`,
          leftLabel: refLabel,
          rightLabel: actualLabel,
          themeName: DATA_THEME[theme] ?? "slate-dark",
        },
      );
      const base64 = result.dataUrl.replace(/^data:image\/png;base64,/, "");
      await atomicWriteFile(outPath, Buffer.from(base64, "base64"));
      return {
        path: outPath,
        width: result.width,
        height: result.height,
        refSize: result.refSize,
        actualSize: result.actualSize,
      };
    } finally {
      await context.close().catch(reportCleanupFailure);
    }
  }

  async function close() {
    for (const state of pages.values()) {
      await state.context.close().catch(reportCleanupFailure);
    }
    pages.clear();
    await vite.close().catch(reportCleanupFailure);
    await launched.browser.close().catch(reportCleanupFailure);
    await launched.server.close().catch(reportCleanupFailure);
  }

  return { listFixtures, screenshotFixtures, stitchSideBySide, close };
}

export async function withFixtureSession<T>(
  fn: (session: FixtureSession) => Promise<T>,
): Promise<T> {
  const session = await createFixtureSession();
  try {
    return await fn(session);
  } finally {
    await session.close();
  }
}
