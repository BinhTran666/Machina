import { defineFixture } from "../../component-fixtures/define-fixture";
import { LoadingSpinner } from "./LoadingSpinner";

export const defaultState = defineFixture({
  width: 320,
  render: () => (
    <div className="flex items-center gap-4 rounded-md border border-line-subtle bg-surface p-4 text-sm text-fg">
      <div className="flex items-center gap-2">
        <LoadingSpinner label="Connecting to daemon…" />
        <span>Connecting…</span>
      </div>
      <div className="flex items-center gap-2 text-accent">
        <LoadingSpinner label="Streaming response…" className="text-current" />
        <span>Streaming</span>
      </div>
    </div>
  ),
});
