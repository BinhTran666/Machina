import { defineFixture } from "../../component-fixtures/define-fixture";
import { DelayedLoadingStatus } from "./DelayedLoadingStatus";

export const visible = defineFixture({
  width: 360,
  render: () => (
    <div className="flex flex-col gap-3 rounded-md border border-line-subtle bg-surface p-4">
      <DelayedLoadingStatus active delayMs={0} label="Reading worktree status…" />
      <DelayedLoadingStatus active={false} delayMs={0} label="Hidden when idle" />
    </div>
  ),
});
