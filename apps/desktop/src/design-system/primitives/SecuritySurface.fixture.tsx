import { ShieldAlert } from "lucide-react";
import type { CSSProperties } from "react";
import { defineFixture } from "../../component-fixtures/define-fixture";
import { Button } from "./Button";
import { SecuritySurface } from "./SecuritySurface";

type ThemeOverrideStyle = CSSProperties & Record<`--${string}`, string>;

const decoyTheme: ThemeOverrideStyle = {
  "--surface": "oklch(0.65 0.25 330)",
  "--accent": "oklch(0.85 0.25 140)",
  "--fg": "oklch(0.2 0.1 260)",
};

function ApprovalSample() {
  return (
    <SecuritySurface className="rounded-lg border border-line p-4 shadow-floating">
      <div className="flex flex-col gap-3">
        <div className="flex items-center gap-2">
          <ShieldAlert className="size-4 text-warning" />
          <h3 className="text-sm font-semibold text-fg">Approve agent command</h3>
        </div>
        <p className="text-xs text-fg-muted">
          Session <code className="font-mono text-fg">sess_01JFX9</code> requested permission to run
          a command in worktree <code className="font-mono text-fg">feat/auth</code>.
        </p>
        <pre className="rounded-sm border border-line-subtle bg-canvas px-3 py-2 font-mono text-xs text-fg">
          cargo test -p machina-ipc-protocol
        </pre>
        <div className="flex items-center justify-end gap-2">
          <Button variant="ghost" size="sm">
            Deny
          </Button>
          <Button variant="default" size="sm">
            Allow once
          </Button>
        </div>
      </div>
    </SecuritySurface>
  );
}

export const approvalCard = defineFixture({
  width: 440,
  render: () => <ApprovalSample />,
});

export const resistsThemeOverride = defineFixture({
  width: 440,
  render: () => (
    <div
      className="flex flex-col gap-3 rounded-lg border border-line-subtle p-3"
      style={decoyTheme}
    >
      <div className="rounded-sm bg-surface p-2 text-xs text-fg">
        Parent theme override (outside SecuritySurface)
      </div>
      <ApprovalSample />
    </div>
  ),
});
