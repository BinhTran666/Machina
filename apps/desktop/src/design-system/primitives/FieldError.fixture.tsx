import { defineFixture } from "../../component-fixtures/define-fixture";
import { Button } from "./Button";
import { FieldError } from "./FieldError";

export const narrowWrap = defineFixture({
  width: 320,
  render: () => (
    <div className="flex flex-col gap-2 rounded-md border border-line-subtle bg-surface p-4">
      <label htmlFor="branch-input" className="text-xs font-medium text-fg">
        Worktree branch name
      </label>
      <input
        id="branch-input"
        readOnly
        aria-invalid
        aria-describedby="branch-input-error"
        value="feat/auth/../escape"
        className="h-8 w-full rounded-sm border border-error bg-canvas px-2.5 font-mono text-xs text-fg outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
      />
      <FieldError
        id="branch-input-error"
        message="Branch name cannot contain '..' segments or redirect outside the repository root."
      />
      <div className="flex justify-end pt-1">
        <Button size="sm">Create worktree</Button>
      </div>
    </div>
  ),
});
