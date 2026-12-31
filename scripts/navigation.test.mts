import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import test from "node:test";
import { proseLines } from "./markdown.mts";
import { nodeArgs } from "./node-runtime.mts";

function localLinks(content) {
  const links = [];
  for (const [, line] of proseLines(content.split(/\r?\n/))) {
    const prose = line.replace(/(`+).*?\1/g, "");
    for (const [, link] of prose.matchAll(/\]\(([^)\s]+)\)/g)) {
      if (!/^(?:[a-z]+:|#)/i.test(link)) links.push(link);
    }
  }
  return links;
}

test("navigation checks real links but skips inline and fenced code examples", () => {
  const text = [
    "[first](one.md) and `[text](path)`",
    "````md",
    "[fake](example.md)",
    "```",
    "[fake](example2.md)",
    "````",
    "~~~rust",
    "/// [foo](fn@foo)",
    "~~~",
    "[`second`](two.md)",
  ].join("\n");
  assert.deepEqual(localLinks(text), ["one.md", "two.md"]);
});

test("project documentation points to files available in a checkout", () => {
  const paths = new Set(
    execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], {
      encoding: "utf8",
    })
      .split("\0")
      .filter(existsSync),
  );
  for (const path of paths) {
    if (!path.endsWith(".md")) continue;
    const content = readFileSync(path, "utf8");
    for (const link of localLinks(content)) {
      const target = posix.join(posix.dirname(path), link.split("#")[0]);
      assert.ok(
        paths.has(target) || [...paths].some((p) => p.startsWith(`${target.replace(/\/$/, "")}/`)),
        `${path} links to missing ${target}`,
      );
      const fragment = link.split("#")[1];
      if (fragment && (path.startsWith(".agents/skills/") || path.endsWith("AGENTS.md"))) {
        const lines = readFileSync(target, "utf8").split(/\r?\n/);
        const headings = [...proseLines(lines)]
          .map(([, line]) => /^ {0,3}#{1,6}\s+(.+)$/.exec(line)?.[1])
          .filter(Boolean)
          .map((title) =>
            title
              .trim()
              .toLowerCase()
              .replace(/[^\p{L}\p{N}_ -]/gu, "")
              .replaceAll(" ", "-"),
          );
        assert.ok(headings.includes(fragment), `${path} links to missing section ${link}`);
      }
    }
  }
});

test("explicit-only skill frontmatter has a matching Codex invocation policy", () => {
  const imports = JSON.parse(readFileSync(".agents/skills.lock.json", "utf8"));
  for (const name of Object.keys(imports)) {
    const dir = join(".agents/skills", name);
    const header = readFileSync(join(dir, "SKILL.md"), "utf8").split(/^---\s*$/m)[1];
    if (!header?.split(/\r?\n/).includes("disable-model-invocation: true")) continue;
    const policy = readFileSync(join(dir, "agents/openai.yaml"), "utf8");
    assert.match(policy, /^policy:\r?\n  allow_implicit_invocation: false\r?$/m, name);
  }
});

test("section lookup isolates the task map from other sections", () => {
  const text = execFileSync(process.execPath, nodeArgs("scripts/docs.mts"), {
    encoding: "utf8",
    env: { ...process.env, file: "README.md", heading: "Where to work" },
  });
  assert.match(text, /ShellCheck\.tsx/);
  assert.doesNotMatch(text, /## Release targets/);
});

test("an indented heading ends the section but code does not", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "machina-docs-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "sample.md");
  writeFileSync(file, "# A\ntext\n\n    # code\n\n  # B\nmore");
  const text = execFileSync(process.execPath, nodeArgs("scripts/docs.mts"), {
    encoding: "utf8",
    env: { ...process.env, file, heading: "A" },
  });
  assert.equal(text.trimEnd(), "# A\ntext\n\n    # code");
});
