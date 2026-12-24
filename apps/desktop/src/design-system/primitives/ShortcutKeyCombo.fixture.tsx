import { defineFixture } from "../../component-fixtures/define-fixture";
import { modKeyLabel, shiftKeyLabel } from "../platform-keys";
import { ShortcutKeyCombo } from "./ShortcutKeyCombo";

export const platforms = defineFixture({
  width: 360,
  render: () => (
    <div className="flex flex-col gap-3 rounded-md border border-line-subtle bg-surface p-4 text-sm text-fg">
      <div className="flex items-center justify-between gap-4">
        <span className="text-fg-muted">Windows / Linux</span>
        <ShortcutKeyCombo isMac={false} keys={[modKeyLabel(false), shiftKeyLabel(false), "P"]} />
      </div>
      <div className="flex items-center justify-between gap-4">
        <span className="text-fg-muted">macOS</span>
        <ShortcutKeyCombo isMac keys={[modKeyLabel(true), shiftKeyLabel(true), "P"]} />
      </div>
      <div className="flex items-center justify-between gap-4">
        <span className="text-fg-muted">Command palette</span>
        <ShortcutKeyCombo isMac={false} keys={[modKeyLabel(false), "K"]} />
      </div>
    </div>
  ),
});
