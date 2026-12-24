import { invoke, isTauri } from "@tauri-apps/api/core";
import { useEffect, useState } from "react";
import mark from "../../mark.svg";
import type { ShellInfo } from "../bindings/bindings";
import { Button } from "../design-system/primitives";

type Probe = { state: "checking" | "browser" | "error" } | { state: "ready"; info: ShellInfo };

const labels = {
  checking: "Checking the native shell…",
  browser: "Browser preview",
  error: "Native check failed",
  ready: "Native shell connected",
};

export function ShellCheck() {
  const [probe, setProbe] = useState<Probe>(() =>
    isTauri() ? { state: "checking" } : { state: "browser" },
  );
  useEffect(() => {
    if (probe.state !== "checking" || !isTauri()) return;
    let active = true;
    invoke<ShellInfo>("shell_info").then(
      (info) => {
        if (active) setProbe({ state: "ready", info });
      },
      () => {
        if (active) setProbe({ state: "error" });
      },
    );
    return () => {
      active = false;
    };
  }, [probe.state]);

  return (
    <main className="mx-auto max-w-lg px-6 py-[clamp(1rem,8vh,6rem)]">
      <header className="flex items-center gap-3 text-xl font-semibold">
        <img src={mark} alt="" width={40} height={40} />
        Machina
      </header>
      <h1 className="mt-7 mb-4 text-[clamp(1.4rem,4vw,2rem)] font-semibold tracking-tight">
        Desktop diagnostics
      </h1>
      <section className="rounded-lg border border-line-subtle bg-surface p-5">
        <h2 aria-live="polite" data-state={probe.state} className="m-0 text-base font-semibold">
          {labels[probe.state]}
        </h2>
        {probe.state === "ready" && (
          <dl className="my-4 grid grid-cols-[1fr_auto] gap-2 text-fg-muted">
            <dt>Operating system</dt>
            <dd className="m-0 text-right font-mono text-fg">{probe.info.os}</dd>
            <dt>Architecture</dt>
            <dd className="m-0 text-right font-mono text-fg">{probe.info.arch}</dd>
            <dt>Protocol version</dt>
            <dd className="m-0 text-right font-mono text-fg">{probe.info.protocolVersion}</dd>
          </dl>
        )}
        {probe.state === "browser" && (
          <p className="my-3 text-fg-muted">
            Run <code className="font-mono text-fg">just dev</code> to test the native command.
          </p>
        )}
        {probe.state === "error" && (
          <p className="my-3 text-fg-muted">The shell could not return its build information.</p>
        )}
        {probe.state !== "browser" && (
          <Button
            className="mt-2"
            disabled={probe.state === "checking"}
            onClick={() => setProbe({ state: "checking" })}
          >
            Check again
          </Button>
        )}
      </section>
      <footer className="mt-4 text-sm text-fg-muted">
        Development build · Daemon transport is not connected.
      </footer>
    </main>
  );
}
