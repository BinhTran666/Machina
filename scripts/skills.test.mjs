import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { findBrokenSkillReferences, hasLicenseNotice } from "./skills.mjs";

test("hasLicenseNotice requires a non-empty LICENSE or LICENSE.txt file", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "machina-skill-lic-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  assert.equal(hasLicenseNotice(dir), false);
  writeFileSync(path.join(dir, "LICENSE"), "   \n");
  assert.equal(hasLicenseNotice(dir), false);
  writeFileSync(path.join(dir, "LICENSE"), "MIT License\n");
  assert.equal(hasLicenseNotice(dir), true);
});

test("findBrokenSkillReferences flags routes to omitted skills and accepts installed ones", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "machina-skill-ref-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  mkdirSync(path.join(root, "ask-emil"), { recursive: true });
  mkdirSync(path.join(root, "emil-design-eng"), { recursive: true });
  writeFileSync(
    path.join(root, "ask-emil", "SKILL.md"),
    "Use `/emil-design-eng` or `/gestures`.\n",
  );
  writeFileSync(
    path.join(root, "emil-design-eng", "SKILL.md"),
    "See ../missing-skill/SKILL.md and ../ask-emil/SKILL.md.\n",
  );

  const installed = new Set(["ask-emil", "emil-design-eng"]);
  const errors = findBrokenSkillReferences(root, installed);
  assert.equal(errors.length, 2);
  assert.ok(errors.some((e) => e.includes("/gestures")));
  assert.ok(errors.some((e) => e.includes("missing-skill")));
});
