import type { ExecutionHost } from "./model";

export const DEMO_HOSTS: Readonly<Record<string, ExecutionHost>> = {
  "host-win": {
    id: "host-win",
    label: "Windows 11 (Native)",
    shortLabel: "Windows",
    kind: "windows",
    detail: "x64 · Native shell",
    connection: { kind: "connected", latencyMs: 12 },
  },
  "host-wsl": {
    id: "host-wsl",
    label: "WSL2 · Ubuntu 24.04",
    shortLabel: "WSL · Ubuntu",
    kind: "wsl",
    detail: "Relay v1 · /home/dev",
    connection: { kind: "connected", latencyMs: 19 },
  },
  "host-mac": {
    id: "host-mac",
    label: "macOS 15 · arm64",
    shortLabel: "macOS",
    kind: "macos",
    detail: "Local daemon · arm64",
    connection: { kind: "connected", latencyMs: 15 },
  },
  "host-linux": {
    id: "host-linux",
    label: "Linux · Debian 12",
    shortLabel: "Linux",
    kind: "linux",
    detail: "Local daemon · x64",
    connection: { kind: "connected", latencyMs: 11 },
  },
};
