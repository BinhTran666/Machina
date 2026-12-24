import { defineFixture } from "../../component-fixtures/define-fixture";
import { TruncatedLabel } from "./TruncatedLabel";

export const shortAndLong = defineFixture({
  width: 260,
  render: () => (
    <div className="flex flex-col gap-2 rounded-md border border-line-subtle bg-surface p-3 text-sm text-fg">
      <TruncatedLabel text="main" />
      <TruncatedLabel
        text="crates/machina-review-engine/src/anchor-relocation-very-long-module.rs"
        className="font-mono text-xs text-fg-muted"
      />
    </div>
  ),
});
