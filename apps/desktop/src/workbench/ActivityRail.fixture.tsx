import { defineFixture } from "../component-fixtures/define-fixture";
import { ActivityRail } from "./ActivityRail";

export const Default = defineFixture({
  width: 240,
  render: () => (
    <div className="flex h-[520px] overflow-hidden rounded-lg border border-line-subtle bg-sidebar-worktree text-fg">
      <ActivityRail />
      <div className="flex flex-1 flex-col justify-between p-3 text-xs text-fg-muted">
        <span>Active workspace indicator with disabled preview items.</span>
        <span>Neutral monogram badge at bottom.</span>
      </div>
    </div>
  ),
});

export const WithTopUtilitySpacer = defineFixture({
  width: 240,
  render: () => (
    <div className="flex h-[520px] overflow-hidden rounded-lg border border-line-subtle bg-sidebar-worktree text-fg">
      <ActivityRail topUtilitySpacer />
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex h-9 shrink-0 items-center border-b border-line-subtle px-3 text-xs text-fg-muted">
          Top utility bar (36px)
        </div>
        <div className="flex flex-1 items-center p-3 text-xs text-fg-muted">
          Active icon aligns beneath the utility bar.
        </div>
      </div>
    </div>
  ),
});
