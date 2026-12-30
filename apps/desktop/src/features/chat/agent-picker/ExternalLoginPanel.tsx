import { AlertTriangle, Check, Copy, ExternalLink, RefreshCw, Terminal } from "lucide-react";
import { type KeyboardEvent, useEffect, useId, useRef, useState } from "react";
import { Button, DelayedLoadingStatus, SecuritySurface } from "../../../design-system/primitives";
import {
  type ExternalLoginState,
  type ExternalTerminalAction,
  formatExecutionHost,
  getProviderProfileMeta,
} from "./catalog-types";

export type ExternalLoginPanelProps = {
  readonly login: Exclude<ExternalLoginState, { readonly kind: "idle" }>;
  readonly externalTerminalAction?: ExternalTerminalAction | undefined;
  readonly onRecheck: () => void;
  readonly onCancel: () => void;
  readonly onRetry: () => void;
  readonly onDismiss: () => void;
};

type CopyState = "idle" | "copied" | "failed";

function CopyCommandButton({ command }: { readonly command: string }) {
  const [status, setStatus] = useState<CopyState>("idle");
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) clearTimeout(timerRef.current);
    };
  }, []);

  function handleCopy() {
    if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) {
      setStatus("failed");
      return;
    }
    void navigator.clipboard.writeText(command).then(
      () => {
        setStatus("copied");
        if (timerRef.current !== null) clearTimeout(timerRef.current);
        timerRef.current = setTimeout(() => setStatus("idle"), 2000);
      },
      () => setStatus("failed"),
    );
  }

  return (
    <Button
      variant="outline"
      size="xs"
      data-agent-picker-copy-login
      aria-live="polite"
      onClick={handleCopy}
      className="min-w-20 justify-center"
    >
      {status === "copied" ? <Check aria-hidden /> : <Copy aria-hidden />}
      <span>{status === "copied" ? "Copied" : status === "failed" ? "Failed" : "Copy"}</span>
    </Button>
  );
}

/** Theme-locked #11 external sign-in guidance panel. Never collects credentials inside Machina. */
export function ExternalLoginPanel({
  login,
  externalTerminalAction,
  onRecheck,
  onCancel,
  onRetry,
  onDismiss,
}: ExternalLoginPanelProps) {
  const headingId = useId();
  const sectionRef = useRef<HTMLElement>(null);
  const meta = getProviderProfileMeta(login.providerId);
  const hostLabel = formatExecutionHost(login.host);

  useEffect(() => {
    sectionRef.current?.focus();
  }, [login.kind, login.providerId, login.profileId]);

  function handleKeyDown(event: KeyboardEvent<HTMLElement>) {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    if (login.kind === "pending" || login.kind === "rechecking") {
      onCancel();
    } else {
      onDismiss();
    }
  }

  return (
    <SecuritySurface>
      <section
        ref={sectionRef}
        tabIndex={-1}
        role="region"
        aria-labelledby={headingId}
        data-agent-picker-login-panel={login.kind}
        onKeyDown={handleKeyDown}
        className="flex flex-col gap-2.5 rounded-lg border border-line p-3 text-xs text-fg outline-none focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:ring-inset"
      >
        <div className="flex flex-wrap items-center gap-2">
          <Terminal aria-hidden className="size-4 shrink-0 text-warning" />
          <h4 id={headingId} className="m-0 min-w-0 flex-1 text-xs font-semibold text-fg">
            External sign-in · {meta.displayName}
          </h4>
          <span className="shrink-0 rounded-sm border border-line-subtle bg-elevated px-1.5 py-0.5 font-mono text-fg-muted">
            {hostLabel} · #{login.profileId}
          </span>
        </div>

        <p className="m-0 break-words text-fg-muted">
          Profile <span className="font-medium text-fg">{login.profileLabel}</span> (
          {meta.kindLabel}). Run this command in an external terminal on {hostLabel}, outside any
          repository. Never paste passwords, tokens, or browser callbacks into Machina.
        </p>

        <div className="flex flex-wrap items-center justify-between gap-2 rounded-sm border border-line-subtle bg-canvas px-2.5 py-1.5">
          <code
            data-agent-picker-login-command
            className="min-w-0 break-all font-mono text-xs text-fg"
          >
            {login.command}
          </code>
          <CopyCommandButton command={login.command} />
        </div>

        {login.kind === "pending" && (
          <div className="flex flex-col gap-2">
            <p className="m-0 text-fg-muted tabular-nums">
              Waiting for return (window: {Math.max(1, Math.round(login.timeoutMs / 1000))}s).
              Status stays unverified until recheck completes.
            </p>
            <div className="flex flex-wrap items-center justify-end gap-1.5">
              {externalTerminalAction && (
                <Button
                  variant="secondary"
                  size="xs"
                  data-agent-picker-fake-terminal
                  onClick={() =>
                    externalTerminalAction.onRun({
                      host: login.host,
                      providerId: login.providerId,
                      profileId: login.profileId,
                    })
                  }
                >
                  <ExternalLink aria-hidden />
                  {externalTerminalAction.label}
                </Button>
              )}
              <Button variant="ghost" size="xs" data-agent-picker-login-cancel onClick={onCancel}>
                Cancel
              </Button>
              <Button
                variant="default"
                size="xs"
                data-agent-picker-login-recheck
                onClick={onRecheck}
              >
                <RefreshCw aria-hidden />
                Recheck status
              </Button>
            </div>
          </div>
        )}

        {login.kind === "rechecking" && (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <DelayedLoadingStatus active label="Rechecking status…" delayMs={200} />
            <Button variant="ghost" size="xs" data-agent-picker-login-cancel onClick={onCancel}>
              Cancel
            </Button>
          </div>
        )}

        {(login.kind === "cancelled" || login.kind === "timed_out") && (
          <div className="flex flex-col gap-2">
            <p role="alert" className="m-0 flex items-start gap-1.5 text-warning">
              <AlertTriangle aria-hidden className="mt-0.5 size-3.5 shrink-0" />
              <span>
                {login.kind === "cancelled"
                  ? "Sign-in handoff cancelled. Account status was not changed."
                  : "Sign-in window expired before recheck. Account status remains unverified."}
              </span>
            </p>
            <div className="flex flex-wrap items-center justify-end gap-1.5">
              <Button variant="ghost" size="xs" data-agent-picker-login-dismiss onClick={onDismiss}>
                Dismiss
              </Button>
              <Button variant="secondary" size="xs" data-agent-picker-login-retry onClick={onRetry}>
                Retry sign-in
              </Button>
            </div>
          </div>
        )}
      </section>
    </SecuritySurface>
  );
}
