import { FolderGit2 } from "lucide-react";
import { type FormEvent, useId, useState } from "react";
import type { ExecutionHost } from "../bindings/bindings";
import { Button, FieldError } from "../design-system/primitives";
import { decodeCatalogQuery, formatHostLabel } from "../features/chat";
import { toHostId } from "./workspace-state";

const CUSTOM_WSL_VALUE = "__custom_wsl__";

export type WorktreeLaunchFormProps = {
  readonly hosts: readonly ExecutionHost[];
  readonly allowWslOption: boolean;
  readonly onOpenWorktree: (input: {
    readonly worktreeId: string;
    readonly host: ExecutionHost;
    readonly repositoryName?: string | undefined;
  }) => void;
  readonly onCancel?: (() => void) | undefined;
};

function validateIdentifier(value: string): boolean {
  try {
    decodeCatalogQuery({
      protocolVersion: 1,
      host: { kind: "windows" },
      worktreeId: value,
      attemptId: "check",
    });
    return true;
  } catch {
    return false;
  }
}

function validateWslDistro(distro: string): ExecutionHost | null {
  try {
    return decodeCatalogQuery({
      protocolVersion: 1,
      host: { kind: "wsl", distro },
      worktreeId: "check",
      attemptId: "check",
    }).host;
  } catch {
    // reason: invalid identifier triggers inline form validation error instead of throwing.
    return null;
  }
}

/** Form to open a real worktree on a selected execution host without any seeded catalog. */
export function WorktreeLaunchForm({
  hosts,
  allowWslOption,
  onOpenWorktree,
  onCancel,
}: WorktreeLaunchFormProps) {
  const worktreeInputId = useId();
  const hostSelectId = useId();
  const distroInputId = useId();
  const repoInputId = useId();
  const worktreeErrorId = useId();
  const distroErrorId = useId();

  const defaultHostValue = hosts[0] ? toHostId(hosts[0]) : "windows";
  const [worktreeId, setWorktreeId] = useState("");
  const [selectedHostValue, setSelectedHostValue] = useState(defaultHostValue);
  const [wslDistro, setWslDistro] = useState("");
  const [repositoryName, setRepositoryName] = useState("");
  const [worktreeError, setWorktreeError] = useState<string | undefined>(undefined);
  const [distroError, setDistroError] = useState<string | undefined>(undefined);

  const isCustomWsl = selectedHostValue === CUSTOM_WSL_VALUE;

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmedId = worktreeId.trim();
    if (!validateIdentifier(trimmedId)) {
      setWorktreeError("Enter a non-empty worktree ID.");
      return;
    }

    let resolvedHost: ExecutionHost | undefined;
    if (isCustomWsl) {
      const parsed = validateWslDistro(wslDistro.trim());
      if (!parsed) {
        setDistroError("Enter a valid WSL distribution name (for example, Ubuntu).");
        return;
      }
      resolvedHost = parsed;
    } else {
      resolvedHost = hosts.find((item) => toHostId(item) === selectedHostValue) ?? hosts[0];
    }

    if (!resolvedHost) {
      setWorktreeError("No execution host is available.");
      return;
    }

    setWorktreeError(undefined);
    setDistroError(undefined);
    onOpenWorktree({
      worktreeId: trimmedId,
      host: resolvedHost,
      repositoryName: repositoryName.trim() || undefined,
    });
  };

  return (
    <div
      data-slot="worktree-launch-panel"
      className="flex h-full min-h-0 w-full flex-1 overflow-y-auto p-6 text-fg"
    >
      <form
        noValidate
        onSubmit={handleSubmit}
        className="m-auto flex w-full max-w-md flex-col gap-4 rounded-lg border border-line-subtle bg-surface p-5 shadow-xs"
      >
        <div className="flex items-start gap-2.5">
          <div className="rounded-md border border-line-subtle bg-elevated p-2 text-fg-muted">
            <FolderGit2 aria-hidden className="size-4" />
          </div>
          <div className="min-w-0 flex-1">
            <h2 className="m-0 text-sm font-semibold text-fg">Open a worktree</h2>
            <p className="mt-1 mb-0 text-xs text-fg-muted">
              Choose a worktree and execution host to discover local coding agents.
            </p>
          </div>
        </div>

        <div className="flex flex-col gap-1.5">
          <label htmlFor={worktreeInputId} className="text-xs font-medium text-fg">
            Worktree ID
          </label>
          <input
            id={worktreeInputId}
            type="text"
            value={worktreeId}
            placeholder="e.g. test or Oak/a (matches MACHINA_WORKTREE_ID)"
            aria-invalid={worktreeError ? true : undefined}
            aria-describedby={worktreeError ? worktreeErrorId : undefined}
            onChange={(event) => {
              setWorktreeId(event.target.value);
              if (worktreeError) setWorktreeError(undefined);
            }}
            className="w-full min-w-0 rounded-md border border-line-input bg-canvas px-3 py-1.5 text-xs text-fg placeholder:text-fg-muted outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
          />
          <FieldError id={worktreeErrorId} message={worktreeError} />
        </div>

        <div className="flex flex-col gap-1.5">
          <label htmlFor={hostSelectId} className="text-xs font-medium text-fg">
            Execution host
          </label>
          <select
            id={hostSelectId}
            value={selectedHostValue}
            onChange={(event) => {
              setSelectedHostValue(event.target.value);
              setDistroError(undefined);
            }}
            className="h-8 w-full min-w-0 rounded-md border border-line-input bg-canvas px-2.5 text-xs text-fg outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
          >
            {hosts.map((host) => (
              <option key={toHostId(host)} value={toHostId(host)} className="bg-elevated text-fg">
                {formatHostLabel(host)}
              </option>
            ))}
            {allowWslOption ? (
              <option value={CUSTOM_WSL_VALUE} className="bg-elevated text-fg">
                WSL distribution…
              </option>
            ) : null}
          </select>
        </div>

        {isCustomWsl ? (
          <div className="flex flex-col gap-1.5">
            <label htmlFor={distroInputId} className="text-xs font-medium text-fg">
              WSL distribution
            </label>
            <input
              id={distroInputId}
              type="text"
              value={wslDistro}
              placeholder="e.g. Ubuntu"
              aria-invalid={distroError ? true : undefined}
              aria-describedby={distroError ? distroErrorId : undefined}
              onChange={(event) => {
                setWslDistro(event.target.value);
                if (distroError) setDistroError(undefined);
              }}
              className="w-full min-w-0 rounded-md border border-line-input bg-canvas px-3 py-1.5 text-xs text-fg placeholder:text-fg-muted outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
            />
            <FieldError id={distroErrorId} message={distroError} />
          </div>
        ) : null}

        <div className="flex flex-col gap-1.5">
          <label htmlFor={repoInputId} className="text-xs font-medium text-fg">
            Repository label (optional)
          </label>
          <input
            id={repoInputId}
            type="text"
            value={repositoryName}
            placeholder="Derived from worktree ID when blank"
            onChange={(event) => setRepositoryName(event.target.value)}
            className="w-full min-w-0 rounded-md border border-line-input bg-canvas px-3 py-1.5 text-xs text-fg placeholder:text-fg-muted outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
          />
        </div>

        <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
          {onCancel ? (
            <Button type="button" variant="ghost" size="sm" onClick={onCancel}>
              Cancel
            </Button>
          ) : null}
          <Button type="submit" variant="default" size="sm">
            Open worktree
          </Button>
        </div>
      </form>
    </div>
  );
}
