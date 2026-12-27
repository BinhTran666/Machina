# Testing guidelines and anti-patterns

Machina uses test-first development for security boundaries, wire contracts and compatibility fixtures, persistence and migrations, review-anchor and delivery state machines, cross-platform paths, and core UI interaction states. Every test should fail when its behavior is reverted, hardcode expected values, run at the cheapest owning layer, and match the size of the change.

## Anti-patterns to avoid

- **Production code as oracle:** `expect(out).toBe(helper(input))` or reimplementing the formula under test.
- **Fake visual or layout proof:** claiming pixel, layout, clipping, or DPI coverage from jsdom/happy-dom, static markup, or Tailwind/`data-slot` class strings. Use [component fixtures](../apps/desktop/AGENTS.md#component-fixture--visual-review-loop) and native shell smoke checks instead.
- **Testing third-party internals:** asserting Radix focus mechanics, Tailwind merge behavior, or compiler/library guarantees instead of Machina behavior.
- **Mock-only tests:** asserting only mock call arguments or having a mock implement the state transition under test.
- **Empty assertions:** `expect(true)`, lone `toBeDefined()`, `expect(a || b)`, unpinned `toThrow()`, or `not.toHaveBeenCalled()` on unreachable paths.
- **Flaky timing:** real-time `setTimeout` sleeps or polling loops in unit tests. Wait on explicit signals/promises or use fake timers.
- **Constant and inventory snapshots:** copying manifests, export lists, copy strings, or exact registry counts that break on harmless edits without guarding a contract.
- **Private state reach-in:** adding `*ForTests()` exports, test-only production branches, or reading private fields.
- **Over-broad duplication:** re-testing the exact same contract redundantly at every layer or with Cartesian `it.each` matrices.
