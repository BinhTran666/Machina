import type { Capabilities } from "../../src/bindings/bindings";
import { EMPTY_CAPABILITIES } from "../../src/features/chat";

export const FULL_CAPABILITIES: Capabilities = {
  resume: true,
  queue: true,
  steer: true,
  permissions: true,
  input: true,
  attachments: true,
  mcp: true,
  modelSelection: true,
  effort: true,
  plans: true,
  context: true,
  childWork: true,
};

export function peerRouteCatalogEntry(capabilities: Capabilities) {
  return {
    providerId: "opencode",
    profileId: 1,
    profileLabel: "Offline peer",
    installation: "ready",
    cliVersion: "1.2.3",
    account: "unsupported",
    source: "builtIn",
    adapter: "ready",
    adapterVersion: "1.2.3",
    adapterAccount: "unknown",
    capabilities,
    models: capabilities.modelSelection ? [{ modelId: "offline-model", efforts: [] }] : [],
  };
}

export function defaultProgrammableEntries(): readonly unknown[] {
  return [
    {
      providerId: "opencode",
      profileId: 1,
      profileLabel: "OpenCode Work",
      installation: "ready",
      cliVersion: "2.4.1",
      account: "unsupported",
      source: "builtIn",
      adapter: "ready",
      adapterVersion: "2.4.1",
      adapterAccount: "unknown",
      capabilities: FULL_CAPABILITIES,
      models: [
        { modelId: "oc-fast", efforts: ["low", "high"] },
        { modelId: "oc-deep", efforts: ["medium", "high"] },
      ],
    },
    {
      providerId: "claude",
      profileId: 2,
      profileLabel: "Claude Team",
      installation: "ready",
      cliVersion: "2.1.357",
      account: "signedIn",
      source: "external",
      adapter: "ready",
      adapterVersion: "1.4.0",
      adapterAccount: "signedIn",
      capabilities: FULL_CAPABILITIES,
      models: [{ modelId: "claude-sonnet", efforts: ["low", "high"] }],
    },
    {
      providerId: "fifth",
      profileId: 9,
      profileLabel: "Minimal Synthetic",
      installation: "ready",
      cliVersion: "0.1.0",
      account: "unsupported",
      source: "external",
      adapter: "ready",
      adapterVersion: "0.1.0",
      adapterAccount: "unknown",
      capabilities: EMPTY_CAPABILITIES,
      models: [],
    },
  ];
}
