import test from "node:test";
import assert from "node:assert/strict";
import { review, productionDeps, newWarnings } from "./review-signals.mts";

function rules(source, file = "apps/desktop/src/view.ts") {
  return review([[file, source]]).map((f) => f.rule);
}
test("inline review distinguishes repeated findings from new code, even after lines move", () => {
  const fn = `function f(){${"if(ok){".repeat(6)}run();${"}".repeat(7)}`;
  const scan = (source) => review([["scripts/example.mts", source]]);
  const baseline = scan(fn);
  assert.equal(baseline.length, 1);
  assert.deepEqual(newWarnings(baseline, scan(`// updated notes\n${fn}`)), []);
  assert.equal(newWarnings(baseline, scan(fn.replace("run();", "if(ready)run();"))).length, 1);
  assert.equal(newWarnings(baseline, scan(fn + fn.replace("f()", "g()"))).length, 1);
});
test("review exports used only by tests, even when imported under an alias", () => {
  const files: Array<[string, string]> = [
    ["apps/desktop/src/model.ts", "export function reset(){}"],
    [
      "apps/desktop/tests/unit/a.test.ts",
      'import {reset as clear} from "../../src/model"; clear();',
    ],
  ];
  assert.deepEqual(
    review(files).map((f) => f.rule),
    ["test-api"],
  );
  for (const specifier of ["./model", "./model.js"]) {
    const withConsumer: Array<[string, string]> = [
      ...files,
      ["apps/desktop/src/shell.ts", `import { reset } from "${specifier}"; reset();`],
    ];
    assert.deepEqual(review(withConsumer), []);
  }
});
test("only direct production additions count, including target-specific Cargo dependencies", () => {
  assert.deepEqual(
    productionDeps("package.json", '{"dependencies":{"a":"1"},"devDependencies":{"b":"2"}}'),
    ["a"],
  );
  assert.deepEqual(
    productionDeps(
      "Cargo.toml",
      '[target.windows.dependencies]\napi="1"\n[dev-dependencies]\nmock="2"',
    ),
    ["api"],
  );
});
test("suppression clusters merit review", () => {
  for (const directive of ["@ts-expect-error", "eslint-disable-next-line", "nosemgrep"]) {
    const comment = `// ${directive} -- regression fixture\n`;
    assert.deepEqual(rules(comment.repeat(2)), []);
    assert.deepEqual(rules(comment.repeat(3)), ["suppression-density"]);
  }
  assert.deepEqual(rules("export function readForTests(){}"), []);
  assert.deepEqual(rules("function readForTests(){}"), []);
  assert.deepEqual(rules("// oxlint-disable-next-line x\n".repeat(3)), ["suppression-density"]);
});
test("tests need observations beyond mere presence", () => {
  const file = "apps/desktop/tests/unit/foo.test.ts";
  for (const each of ["it.each([1])", "test.each([1])"]) {
    assert.deepEqual(rules(`${each}("x",()=>run())`, file), ["weak-test"]);
    assert.deepEqual(rules(`${each}("x",()=>expect(run()).toBe(1))`, file), []);
  }
  assert.deepEqual(rules('it("x",()=>expect(x).toBeDefined())', file), ["weak-test"]);
  assert.deepEqual(rules('test("x",()=>run())', file), ["weak-test"]);
  assert.deepEqual(rules('it("x",()=>expect(x).toBe(3))', file), []);
  assert.deepEqual(rules('it("x",()=>expectTypeOf<A>().not.toMatchTypeOf<B>())', file), []);
});
test("nested decisions add cognitive cost, repeated substantial blocks are reported once", () => {
  const body = `{${"if(ok){".repeat(6)}run();${"}".repeat(7)}`;
  assert.deepEqual(rules(`function f()${body}`), ["complexity"]);
  const block = `{${"doSomethingMeaningful();".repeat(12)}}`;
  assert.deepEqual(rules(`function f()${block}function g()${block}`), ["duplicate-block"]);
  assert.deepEqual(rules("function f(){run()} function g(){run()}"), []);
});
