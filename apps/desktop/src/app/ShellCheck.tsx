import { invoke, isTauri } from "@tauri-apps/api/core";
import { useEffect, useState } from "react";
import mark from "../../mark.svg";
import type { ShellInfo } from "../bindings/bindings";

type Probe = { state: "checking" | "browser" | "error" } | { state: "ready"; info: ShellInfo };

const labels = {
  checking: "Checking the native shell…",
  browser: "Browser preview",
  error: "Native check failed",
  ready: "Native shell connected",
};

export function ShellCheck() {
  const [probe, setProbe] = useState<Probe>({ state: "checking" });
  useEffect(() => {
    if (probe.state !== "checking") return;
    let active = true;
    if (!isTauri()) {
      setProbe({ state: "browser" });
      return;
    }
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
    <main>
      <header>
        <img src={mark} alt="" width={40} height={40} />
        Machina
      </header>
      <h1>Desktop diagnostics</h1>
      <section>
        <h2 aria-live="polite" data-state={probe.state}>
          {labels[probe.state]}
        </h2>
        {probe.state === "ready" && (
          <dl>
            <dt>Operating system</dt>
            <dd>{probe.info.os}</dd>
            <dt>Architecture</dt>
            <dd>{probe.info.arch}</dd>
            <dt>Protocol version</dt>
            <dd>{probe.info.protocolVersion}</dd>
          </dl>
        )}
        {probe.state === "browser" && (
          <p>
            Run <code>just dev</code> to test the native command.
          </p>
        )}
        {probe.state === "error" && <p>The shell could not return its build information.</p>}
        {probe.state !== "browser" && (
          <button
            type="button"
            disabled={probe.state === "checking"}
            onClick={() => setProbe({ state: "checking" })}
          >
            Check again
          </button>
        )}
      </section>
      <footer>Development build · Daemon transport is not connected.</footer>
    </main>
  );
}
