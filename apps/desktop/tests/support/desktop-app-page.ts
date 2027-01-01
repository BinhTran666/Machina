import path from "node:path";
import { fileURLToPath } from "node:url";
import { type BrowserContext, expect, type Page, test as baseTest } from "@playwright/test";
import { createServer } from "vite";
import type { ShellInfo } from "../../src/bindings/bindings";
import type { HostCommandName } from "../../src/features/chat/host-client";

const DESKTOP_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const DEFAULT_VIEWPORT = { width: 1280, height: 860 } as const;

export type ControlledTauriCommand = HostCommandName | "shell_info" | "open_system_link";

export type ControlledTauriBackend = {
  readonly shellInfo?: ShellInfo | undefined;
  readonly invoke: (
    command: string,
    args: Readonly<Record<string, unknown>>,
  ) => Promise<unknown> | unknown;
};

export type OpenDesktopAppOptions = {
  readonly backend?: ControlledTauriBackend | undefined;
  readonly tauriAvailable?: boolean | undefined;
  readonly theme?: "dark" | "light" | "high-contrast" | undefined;
  readonly viewport?: { readonly width: number; readonly height: number } | undefined;
  readonly query?: string | undefined;
};

export type DesktopAppPageHandle = {
  readonly page: Page;
  readonly context: BrowserContext;
  readonly errors: readonly string[];
  readonly assertNoErrors: () => void;
};

type TrackedAppContext = {
  readonly context: BrowserContext;
  readonly errors: string[];
};

type DesktopAppFixtures = {
  readonly openDesktopApp: (options?: OpenDesktopAppOptions) => Promise<DesktopAppPageHandle>;
};

type DesktopAppWorkerFixtures = {
  readonly appServerUrl: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Playwright harness that serves the real production entry (index.html -> src/main.tsx)
 * via vite.config.ts and bridges @tauri-apps/api/core invoke() to a typed Node backend.
 */
export const test = baseTest.extend<DesktopAppFixtures, DesktopAppWorkerFixtures>({
  appServerUrl: [
    // oxlint-disable-next-line no-empty-pattern -- Playwright requires object destructuring for fixture callbacks
    async ({}, provide, workerInfo) => {
      const vite = await createServer({
        configFile: path.join(DESKTOP_ROOT, "vite.config.ts"),
        cacheDir: path.resolve(
          DESKTOP_ROOT,
          "../../.local/playwright/app-vite-cache",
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
          throw new Error("Desktop app Vite server did not bind to a TCP port.");
        }
        await provide(`http://127.0.0.1:${address.port}`);
      } finally {
        await vite.close();
      }
    },
    { scope: "worker" },
  ],

  openDesktopApp: async ({ browser, appServerUrl }, provide) => {
    const opened: TrackedAppContext[] = [];
    const open = async (options: OpenDesktopAppOptions = {}): Promise<DesktopAppPageHandle> => {
      const viewport = options.viewport ?? DEFAULT_VIEWPORT;
      const tauriAvailable = options.tauriAvailable ?? options.backend !== undefined;
      const context = await browser.newContext({ viewport });
      const errors: string[] = [];
      opened.push({ context, errors });

      const page = await context.newPage();
      page.on("pageerror", (error) => {
        errors.push(error.message);
      });
      page.on("console", (message) => {
        if (message.type() === "error") errors.push(message.text());
      });

      if (tauriAvailable) {
        const backend = options.backend;
        await page.exposeFunction(
          "__machinaControlledInvoke",
          async (command: string, rawArgs: unknown) => {
            const args: Readonly<Record<string, unknown>> = isRecord(rawArgs) ? rawArgs : {};
            if (command === "shell_info" && backend?.shellInfo !== undefined) {
              return { ok: true, value: backend.shellInfo };
            }
            if (!backend) {
              return { ok: false, error: "unavailable" };
            }
            try {
              const value = await backend.invoke(command, args);
              return { ok: true, value };
            } catch (err) {
              const reason =
                typeof err === "string" ? err : err instanceof Error ? err.message : "unavailable";
              return { ok: false, error: reason };
            }
          },
        );
        await page.addInitScript(() => {
          const bridge = Reflect.get(window, "__machinaControlledInvoke");
          Reflect.set(window, "isTauri", true);
          Reflect.set(window, "__TAURI_INTERNALS__", {
            invoke: async (cmd: string, args: unknown) => {
              if (typeof bridge !== "function") throw "unavailable";
              const res = (await bridge(cmd, args)) as
                | { readonly ok: true; readonly value: unknown }
                | { readonly ok: false; readonly error: string };
              if (!res.ok) throw res.error;
              return res.value;
            },
            transformCallback: () => 0,
            unregisterCallback: () => undefined,
            convertFileSrc: (filePath: string) => filePath,
          });
        });
      }

      const params = new URLSearchParams(options.query ?? "");
      if (options.theme) params.set("theme", options.theme);
      const suffix = params.toString();
      const url = suffix.length > 0 ? `${appServerUrl}/?${suffix}` : `${appServerUrl}/`;
      await page.goto(url);

      return {
        page,
        context,
        errors,
        assertNoErrors: () => {
          expect(errors, "Unexpected browser errors in production desktop entry").toEqual([]);
        },
      };
    };

    try {
      await provide(open);
    } finally {
      const unexpectedErrors: string[] = [];
      for (const entry of opened) {
        await entry.context.close().catch(() => {
          // reason: continue closing remaining browser contexts on teardown.
        });
        if (entry.errors.length > 0) {
          unexpectedErrors.push(entry.errors.join(" | "));
        }
      }
      expect(unexpectedErrors, "Unexpected browser errors during desktop app test").toEqual([]);
    }
  },
});

export { expect };
