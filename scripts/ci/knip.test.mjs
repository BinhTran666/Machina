import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

test("desktop dependency analysis works on a CI runner without Chromium", (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "machina-no-browsers-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { status, stdout, stderr } = spawnSync(
    process.execPath,
    [
      "node_modules/knip/bin/knip.js",
      "--workspace",
      "apps/desktop",
      "--include",
      "files",
      "--no-exit-code",
    ],
    {
      env: {
        ...process.env,
        CI: "true",
        PLAYWRIGHT_BROWSERS_PATH: dir,
        MACHINA_FIXTURES_BROWSER: "",
      },
      encoding: "utf8",
    },
  );
  assert.equal(status, 0, stderr || stdout);
});
