import type { SessionScope, TurnRef } from "../../../src/bindings/bindings";
import { decodeEventFrame } from "../../../src/features/chat";
import { expect, test } from "../../support/desktop-app-page";
import { createPeerRouteBridge } from "../../support/peer-route-bridge";
import { createProgrammableHostBridge } from "../../support/programmable-host-bridge";
import {
  openWorktreeAndStartSession,
  runAc1TwoTurnScenario,
  runCombinedAc1Scenario,
  submitPrompt,
  verifyScrollContainmentAndJump,
} from "../../support/production-scenarios";

test.describe("production desktop entry (main.tsx -> Workbench -> ChatPane -> Tauri IPC)", () => {
  test("AC1: real mounted entry delivers first then second once each, renders trace, prevents replay on remount/reconnect, and shows no simulated reply on disconnect", async ({
    openDesktopApp,
  }) => {
    const bridge = createPeerRouteBridge();
    try {
      const { page, assertNoErrors } = await openDesktopApp({ backend: bridge.backend });

      await expect(page.getByText("machina-core")).toHaveCount(0);
      await openWorktreeAndStartSession(page, {
        worktreeId: "Oak/a",
        providerLabel: "Offline peer",
      });

      const observations = await runAc1TwoTurnScenario(page);

      expect(bridge.getDeliveredPrompts()).toEqual(["first", "second"]);
      expect(observations).toEqual([
        "inspect-1",
        "reply-1",
        "end_turn",
        "inspect-2",
        "reply-2",
        "end_turn",
      ]);

      const submitsBefore = bridge
        .getSubmittedCommands()
        .filter((frame) => frame.command.kind === "submit");
      expect(submitsBefore).toHaveLength(2);
      const firstSub = submitsBefore[0]?.command;
      const secondSub = submitsBefore[1]?.command;
      if (firstSub?.kind === "submit" && secondSub?.kind === "submit") {
        expect(firstSub.text).toBe("first");
        expect(secondSub.text).toBe("second");
        expect(firstSub.turn.turnId).not.toBe(secondSub.turn.turnId);
        expect(firstSub.turn.submissionId).not.toBe(secondSub.turn.submissionId);
      }

      // Reload #1 (a2): live reattach uses Resume (no new Ready event), zero replayed submits.
      await page.reload();
      await expect(
        page.locator('[data-chat-pane][data-chat-connection-status="ready"]'),
      ).toBeVisible();
      await expect(page.locator('[data-transcript-tool-card="inspect-1"]')).toBeVisible();
      await expect(page.locator('[data-transcript-tool-card="inspect-2"]')).toBeVisible();
      expect(bridge.getDeliveredPrompts()).toEqual(["first", "second"]);

      // Reload #2 (a3) with zero intervening live frames on a2: still sends Resume, never Start.
      await page.reload();
      await expect(
        page.locator('[data-chat-pane][data-chat-connection-status="ready"]'),
      ).toBeVisible();
      await expect(page.locator('[data-transcript-tool-card="inspect-1"]')).toBeVisible();
      await expect(page.locator('[data-transcript-tool-card="inspect-2"]')).toBeVisible();
      expect(bridge.getDeliveredPrompts()).toEqual(["first", "second"]);

      // Two disconnect -> reconnect cycles (a4, a5): fresh attempts with Resume, zero replayed submits.
      for (let cycle = 0; cycle < 2; cycle += 1) {
        bridge.setDisconnected(true);
        await expect(page.locator("[data-live-disconnected-banner]")).toBeVisible();
        await expect(page.locator("[data-chat-send]")).toBeDisabled();
        bridge.setDisconnected(false);
        await page.locator("[data-live-reconnect]").click();
        await expect(
          page.locator('[data-chat-pane][data-chat-connection-status="ready"]'),
        ).toBeVisible();
      }
      expect(bridge.getDeliveredPrompts()).toEqual(["first", "second"]);

      // Require exactly one Start (a1) followed by Resumes on fresh attempts (a2..a5) polling from 0.
      const startAttempts = bridge
        .getSubmittedCommands()
        .filter((frame) => frame.command.kind === "start")
        .map((frame) => frame.scope.attemptId);
      const resumeCommands = bridge
        .getSubmittedCommands()
        .filter((frame) => frame.command.kind === "resume");
      expect(startAttempts).toEqual(["a1"]);
      expect(resumeCommands.map((frame) => frame.scope.attemptId)).toEqual([
        "a2",
        "a3",
        "a4",
        "a5",
      ]);
      for (const frame of resumeCommands) {
        if (frame.command.kind === "resume") {
          expect(frame.command.after).toBeGreaterThan(0);
        }
      }
      expect(bridge.getCommandOrder()).toContain("next:a2:0");
      expect(bridge.getCommandOrder()).toContain("next:a3:0");

      // Final disconnect: explicit disconnected state, zero simulated replies.
      bridge.setDisconnected(true);
      await expect(page.locator("[data-live-disconnected-banner]")).toBeVisible();
      await expect(page.locator("[data-chat-send]")).toBeDisabled();
      await expect(page.locator("[data-transcript-viewport]")).not.toContainText("Simulated");
      await expect(page.locator("[data-transcript-turn-group]")).toHaveCount(2);
      expect(bridge.getDeliveredPrompts()).toEqual(["first", "second"]);

      assertNoErrors();
    } finally {
      await bridge.close();
    }
  });

  test("fails closed with zero seeded repos or simulator when Tauri shell is unavailable", async ({
    openDesktopApp,
  }) => {
    const { page, assertNoErrors } = await openDesktopApp({ tauriAvailable: false });
    await expect(
      page.locator('[data-slot="shell-disconnected-state"][data-shell-state="browser"]'),
    ).toBeVisible();
    await expect(page.locator('[data-slot="header-demo-badge"]')).toHaveCount(0);
    await expect(page.locator('[data-slot="status-bar-demo-label"]')).toHaveCount(0);
    await expect(page.locator("[data-chat-composer-input]")).toHaveCount(0);
    await expect(page.getByText("machina-core")).toHaveCount(0);
    assertNoErrors();
  });

  test("AC2: streams tool progress, denies an edit, answers a question, completes follow-up, and cancels only the first of two concurrent providers", async ({
    openDesktopApp,
  }) => {
    const activeScopes = new Map<
      string,
      { readonly scope: SessionScope; readonly turn: TurnRef }
    >();
    const bridge = createProgrammableHostBridge({
      onCommand({ frame, push }) {
        const { scope, command } = frame;
        if (command.kind === "submit" && command.text === "Review and edit") {
          push(scope, {
            kind: "turn",
            turn: command.turn,
            update: { kind: "delivery", state: "acknowledged" },
          });
          push(scope, {
            kind: "turn",
            turn: command.turn,
            update: {
              kind: "tool",
              toolCallId: "tool-edit-1",
              title: "Patch src/lib.rs",
              status: "running",
              output: "Inspecting diff...",
            },
          });
          push(scope, {
            kind: "turn",
            turn: command.turn,
            update: {
              kind: "permissionRequested",
              requestId: "req-deny-1",
              toolCallId: "tool-edit-1",
              action: "Write file",
              target: "src/lib.rs",
            },
          });
        } else if (command.kind === "permission" && command.requestId === "req-deny-1") {
          push(scope, {
            kind: "turn",
            turn: command.turn,
            update: {
              kind: "permissionResolved",
              requestId: command.requestId,
              decision: command.decision,
            },
          });
          push(scope, {
            kind: "turn",
            turn: command.turn,
            update: {
              kind: "tool",
              toolCallId: "tool-edit-1",
              title: "Patch src/lib.rs",
              status: "denied",
              output: "Edit skipped after denial.",
            },
          });
          push(scope, {
            kind: "turn",
            turn: command.turn,
            update: {
              kind: "inputRequested",
              requestId: "req-q-1",
              prompt: "Which target branch should we audit?",
              choices: ["main", "release"],
            },
          });
        } else if (command.kind === "input" && command.requestId === "req-q-1") {
          push(scope, {
            kind: "turn",
            turn: command.turn,
            update: { kind: "inputResolved", requestId: command.requestId },
          });
          push(scope, {
            kind: "turn",
            turn: command.turn,
            update: { kind: "text", delta: `Audited ${command.answer} without editing.` },
          });
          push(scope, {
            kind: "turn",
            turn: command.turn,
            update: { kind: "completed", reason: "endTurn" },
          });
        } else if (command.kind === "submit" && command.text === "Summarize next steps") {
          push(scope, {
            kind: "turn",
            turn: command.turn,
            update: { kind: "delivery", state: "acknowledged" },
          });
          push(scope, {
            kind: "turn",
            turn: command.turn,
            update: { kind: "text", delta: "Next turn completed cleanly." },
          });
          push(scope, {
            kind: "turn",
            turn: command.turn,
            update: { kind: "completed", reason: "endTurn" },
          });
        } else if (command.kind === "submit" && command.text.startsWith("Concurrent ")) {
          activeScopes.set(scope.providerId, { scope, turn: command.turn });
          push(scope, {
            kind: "turn",
            turn: command.turn,
            update: { kind: "delivery", state: "acknowledged" },
          });
          push(scope, {
            kind: "turn",
            turn: command.turn,
            update: { kind: "text", delta: `Streaming from ${scope.providerId}...` },
          });
        } else if (command.kind === "stop") {
          push(scope, {
            kind: "turn",
            turn: command.turn,
            update: { kind: "completed", reason: "cancelled" },
          });
        }
      },
    });

    try {
      const { page, assertNoErrors } = await openDesktopApp({ backend: bridge.backend });

      // Open worktree, inspect setup evidence (CLI version 2.4.1), start OpenCode session.
      await openWorktreeAndStartSession(page, {
        worktreeId: "Oak/a",
        providerLabel: "OpenCode Work",
      });

      // Turn 1: stream tool -> deny permission -> answer structured question -> complete.
      await submitPrompt(page, "Review and edit");
      await expect(page.locator('[data-transcript-tool-card="tool-edit-1"]')).toBeVisible();
      await expect(page.locator('[data-transcript-permission-prompt="req-deny-1"]')).toBeVisible();
      await page.locator("[data-transcript-permission-deny]").click();
      await expect(page.locator('[data-transcript-permission-prompt="req-deny-1"]')).toHaveCount(0);
      await expect(
        page.locator(
          '[data-transcript-receipt="permission"][data-transcript-receipt-status="deny"]',
        ),
      ).toBeVisible();

      await expect(page.locator('[data-transcript-input-prompt="req-q-1"]')).toBeVisible();
      await page.locator('[data-transcript-input-choice="release"]').check();
      await page.locator("[data-transcript-input-submit]").click();
      await expect(page.locator('[data-transcript-input-prompt="req-q-1"]')).toHaveCount(0);
      await expect(
        page.locator(
          '[data-transcript-receipt="input"][data-transcript-receipt-status="resolved"]',
        ),
      ).toBeVisible();
      await expect(page.locator("[data-transcript-viewport]")).toContainText(
        "Audited release without editing.",
      );

      // Follow-up turn completes cleanly.
      await submitPrompt(page, "Summarize next steps");
      await expect(page.locator("[data-transcript-viewport]")).toContainText(
        "Next turn completed cleanly.",
      );

      // Start concurrent stream on OpenCode.
      await submitPrompt(page, "Concurrent opencode task");
      await expect(page.locator("[data-transcript-viewport]")).toContainText(
        "Streaming from opencode...",
      );

      // Launch second concurrent provider (Claude) via + New session.
      await page.locator('[data-slot="new-session-button"]').click();
      await expect(page.locator("[data-agent-picker-panel]")).toBeVisible();
      await page
        .locator("[data-agent-picker-select]")
        .filter({ hasText: "Claude Team" })
        .first()
        .click();
      await page.locator("[data-start-session]").click();
      await expect(
        page.locator('[data-chat-pane][data-chat-connection-status="ready"]'),
      ).toBeVisible();
      await submitPrompt(page, "Concurrent claude task");
      await expect(page.locator("[data-transcript-viewport]")).toContainText(
        "Streaming from claude...",
      );

      // Switch back to OpenCode tab and stop ONLY OpenCode.
      await page.locator('[data-slot="session-tab"]').filter({ hasText: "opencode" }).click();
      await page.locator("[data-chat-stop]").click();
      await expect(page.locator('[data-chat-live-notice="cancelled"]')).toBeVisible();

      const stopCommands = bridge.getCommandsByKind("stop");
      expect(stopCommands).toHaveLength(1);
      expect(stopCommands[0]?.scope.providerId).toBe("opencode");

      // Complete Claude's concurrent stream and verify it finished unaffected.
      const claudeActive = activeScopes.get("claude");
      expect(claudeActive).toBeDefined();
      if (claudeActive) {
        bridge.pushEvent(claudeActive.scope, {
          kind: "turn",
          turn: claudeActive.turn,
          update: { kind: "text", delta: " Done." },
        });
        bridge.pushEvent(claudeActive.scope, {
          kind: "turn",
          turn: claudeActive.turn,
          update: { kind: "completed", reason: "endTurn" },
        });
      }

      await page.locator('[data-slot="session-tab"]').filter({ hasText: "claude" }).click();
      await expect(page.locator("[data-transcript-viewport]")).toContainText(
        "Streaming from claude... Done.",
      );
      await expect(
        page.locator('[data-transcript-entry-kind="assistant_turn"][data-turn-status="completed"]'),
      ).toHaveCount(1);

      assertNoErrors();
    } finally {
      bridge.close();
    }
  });

  test("AC3 & AC4: preserves scroll/drafts/receipts, recovers interrupted submission without replay, rejects stale approvals, and runs fifth minimal provider", async ({
    openDesktopApp,
  }) => {
    let lastConnectedScope: SessionScope | null = null;
    const bridge = createProgrammableHostBridge({
      onCommand({ frame, push }) {
        if (frame.command.kind === "start" || frame.command.kind === "resume") {
          lastConnectedScope = frame.scope;
          return;
        }
        if (frame.command.kind === "submit" && frame.command.text === "Long transcript") {
          push(frame.scope, {
            kind: "turn",
            turn: frame.command.turn,
            update: { kind: "delivery", state: "acknowledged" },
          });
          const body = Array.from(
            { length: 28 },
            (_, idx) => `Paragraph ${idx + 1}: verifying bounded viewport scroll containment.`,
          ).join("\n\n");
          push(frame.scope, {
            kind: "turn",
            turn: frame.command.turn,
            update: { kind: "text", delta: body },
          });
          push(frame.scope, {
            kind: "turn",
            turn: frame.command.turn,
            update: { kind: "completed", reason: "endTurn" },
          });
        } else if (frame.command.kind === "submit" && frame.command.text === "Open approval") {
          push(frame.scope, {
            kind: "turn",
            turn: frame.command.turn,
            update: { kind: "delivery", state: "acknowledged" },
          });
          push(frame.scope, {
            kind: "turn",
            turn: frame.command.turn,
            update: {
              kind: "permissionRequested",
              requestId: "req-stale-1",
              toolCallId: "tool-stale-1",
              action: "Delete temp file",
              target: "tmp/scratch.txt",
            },
          });
        } else if (frame.command.kind === "submit" && frame.scope.providerId === "fifth") {
          push(frame.scope, {
            kind: "turn",
            turn: frame.command.turn,
            update: { kind: "text", delta: "Minimal fifth response." },
          });
          push(frame.scope, {
            kind: "turn",
            turn: frame.command.turn,
            update: { kind: "completed", reason: "endTurn" },
          });
        }
      },
    });

    try {
      const { page, assertNoErrors } = await openDesktopApp({ backend: bridge.backend });

      // Open Windows worktree and verify unsupported WSL route is hidden until native relay is wired.
      await expect(
        page.getByLabel("Execution host").locator('option[value="__custom_wsl__"]'),
      ).toHaveCount(0);
      await openWorktreeAndStartSession(page, {
        worktreeId: "Oak/a",
        providerLabel: "OpenCode Work",
      });
      await submitPrompt(page, "Long transcript");
      await expect(page.locator("[data-transcript-viewport]")).toContainText("Paragraph 28:");
      await verifyScrollContainmentAndJump(page);

      // Open a pending approval, capture old attempt scope, then interrupt a write.
      await submitPrompt(page, "Open approval");
      await expect(page.locator('[data-transcript-permission-prompt="req-stale-1"]')).toBeVisible();
      const oldScope = lastConnectedScope;

      // Save draft via debounced saveDraft and disconnect before resolving approval.
      const input = page.locator("[data-chat-composer-input]");
      await input.fill("Draft surviving reload");
      await expect
        .poll(() =>
          bridge
            .getCommandsByKind("saveDraft")
            .some((frame) => frame.command.text === "Draft surviving reload"),
        )
        .toBe(true);

      // Interrupt at submission boundary -> uncertain delivery (never auto-replayed).
      bridge.setDisconnected(true);
      await expect(page.locator("[data-live-disconnected-banner]")).toBeVisible();
      await expect(page.locator('[data-transcript-permission-prompt="req-stale-1"]')).toHaveCount(
        0,
      );
      await expect(
        page.locator(
          '[data-transcript-receipt="permission"][data-transcript-receipt-status="expired"]',
        ),
      ).toBeVisible();

      // Reconnect on fresh attempt and simulate uncertain submit interruption.
      bridge.setDisconnected(false);
      await page.locator("[data-live-reconnect]").click();
      await expect(
        page.locator('[data-chat-pane][data-chat-connection-status="ready"]'),
      ).toBeVisible();
      await expect(input).toHaveValue("Draft surviving reload");

      // Inject late stale-attempt frame: must be rejected by host client without reopening approval.
      if (oldScope) {
        const currentScope = lastConnectedScope;
        if (currentScope) {
          bridge.pushRawFrame(
            currentScope,
            decodeEventFrame({
              protocolVersion: 1,
              scope: oldScope,
              sequence: 1,
              event: {
                kind: "turn",
                turn: { turnId: "stale-t", submissionId: "stale-s" },
                update: {
                  kind: "permissionRequested",
                  requestId: "req-ghost",
                  toolCallId: "tool-ghost",
                  action: "Stale action",
                  target: "stale.txt",
                },
              },
            }),
          );
        }
      }
      await expect(page.locator('[data-transcript-permission-prompt="req-ghost"]')).toHaveCount(0);

      // Reconnect cleanly and verify saved draft survives full page reload.
      await page.locator("[data-live-reconnect]").or(page.locator("[data-chat-resync]")).click();
      await expect(
        page.locator('[data-chat-pane][data-chat-connection-status="ready"]'),
      ).toBeVisible();
      await page.reload();
      await expect(
        page.locator('[data-chat-pane][data-chat-connection-status="ready"]'),
      ).toBeVisible();
      await expect(input).toHaveValue("Draft surviving reload");

      // Now interrupt a submit at boundary and verify uncertain delivery + deterministic restore after reload.
      await input.fill("Uncertain write prompt");
      await expect
        .poll(() =>
          bridge
            .getCommandsByKind("saveDraft")
            .some((frame) => frame.command.text === "Uncertain write prompt"),
        )
        .toBe(true);
      bridge.setSubmitError("interrupted");
      await page.locator("[data-chat-send]").click();
      await expect(page.locator('[data-chat-notice="uncertain_delivery"]')).toBeVisible();
      const uncertainSubmitsBeforeReload = bridge
        .getCommandsByKind("submit")
        .filter((f) => f.command.text === "Uncertain write prompt").length;
      expect(uncertainSubmitsBeforeReload).toBe(1);

      bridge.setSubmitError(null);
      await page.reload();
      await expect(
        page.locator('[data-chat-pane][data-chat-connection-status="ready"]'),
      ).toBeVisible();
      await expect(page.locator('[data-chat-notice="uncertain_delivery"]')).toBeVisible();
      await expect(page.locator('[data-transcript-permission-prompt="req-stale-1"]')).toHaveCount(
        0,
      );
      expect(
        bridge
          .getCommandsByKind("submit")
          .filter((f) => f.command.text === "Uncertain write prompt"),
      ).toHaveLength(1);

      await expect(input).toHaveValue("");
      await page.locator("[data-chat-restore-draft]").click();
      await expect(input).toHaveValue("Uncertain write prompt");

      // WSL OpenCode conversation must have used exactly 1 Start followed by Resumes across reconnect/reloads.
      const wslStarts = bridge
        .getCommandsByKind("start")
        .filter((f) => f.scope.providerId === "opencode");
      const wslResumes = bridge
        .getCommandsByKind("resume")
        .filter((f) => f.scope.providerId === "opencode");
      expect(wslStarts).toHaveLength(1);
      expect(wslResumes.length).toBeGreaterThanOrEqual(3);

      // AC4: Launch conforming fifth minimal provider with reduced capabilities.
      await page.locator('[data-slot="new-session-button"]').click();
      await expect(page.locator("[data-agent-picker-panel]")).toBeVisible();
      await page
        .locator("[data-agent-picker-select]")
        .filter({ hasText: "Minimal Synthetic" })
        .first()
        .click();
      await page.locator("[data-start-session]").click();
      await expect(
        page.locator('[data-chat-pane][data-chat-connection-status="ready"]'),
      ).toBeVisible();
      await expect(page.locator("[data-chat-live-model-select]")).toHaveCount(0);
      await expect(page.locator("[data-chat-attachments-toggle]")).toHaveCount(0);

      await submitPrompt(page, "Hello fifth");
      await expect(page.locator("[data-transcript-viewport]")).toContainText(
        "Minimal fifth response.",
      );

      assertNoErrors();
    } finally {
      bridge.close();
    }
  });

  test("combined integration scenario: worktree test, windows host, opencode with model null and empty mcpServers, start accepted before next", async ({
    openDesktopApp,
  }) => {
    const bridge = createPeerRouteBridge({ modelSelection: false });
    try {
      const { page, assertNoErrors } = await openDesktopApp({ backend: bridge.backend });
      const observations = await runCombinedAc1Scenario(page, {
        worktreeId: "test",
        providerName: "OpenCode",
      });

      expect(bridge.getDeliveredPrompts()).toEqual(["first", "second"]);
      expect(observations).toEqual([
        "inspect-1",
        "reply-1",
        "end_turn",
        "inspect-2",
        "reply-2",
        "end_turn",
      ]);

      const startCmd = bridge
        .getSubmittedCommands()
        .find((frame) => frame.command.kind === "start");
      expect(startCmd?.scope.worktreeId).toBe("test");
      expect(startCmd?.scope.host).toEqual({ kind: "windows" });
      expect(startCmd?.scope.providerId).toBe("opencode");
      expect(startCmd?.command).toEqual({ kind: "start", model: null, mcpServers: [] });

      const order = bridge.getCommandOrder();
      const startAcceptedIndex = order.indexOf("start:accepted:a1");
      const firstNextIndex = order.indexOf("next:a1:0");
      expect(startAcceptedIndex).toBeGreaterThanOrEqual(0);
      expect(firstNextIndex).toBeGreaterThan(startAcceptedIndex);

      // Verify two consecutive mounted reloads (a2, a3 with no intervening frames) reattach via Resume.
      await page.reload();
      await expect(
        page.locator('[data-chat-pane][data-chat-connection-status="ready"]'),
      ).toBeVisible();
      await page.reload();
      await expect(
        page.locator('[data-chat-pane][data-chat-connection-status="ready"]'),
      ).toBeVisible();
      expect(
        bridge
          .getSubmittedCommands()
          .filter((frame) => frame.command.kind === "start")
          .map((frame) => frame.scope.attemptId),
      ).toEqual(["a1"]);
      expect(
        bridge
          .getSubmittedCommands()
          .filter((frame) => frame.command.kind === "resume")
          .map((frame) => frame.scope.attemptId),
      ).toEqual(["a2", "a3"]);
      expect(bridge.getDeliveredPrompts()).toEqual(["first", "second"]);

      assertNoErrors();
    } finally {
      await bridge.close();
    }
  });

  test("quiet reload restores active turn Stop and Steer via daemon snapshot and stops exact turn with no replay", async ({
    openDesktopApp,
  }) => {
    const bridge = createProgrammableHostBridge({
      onCommand: ({ frame, push }) => {
        if (frame.command.kind === "submit" && frame.command.mode === "send") {
          push(frame.scope, {
            kind: "turn",
            turn: frame.command.turn,
            update: { kind: "delivery", state: "acknowledged" },
          });
          push(frame.scope, {
            kind: "turn",
            turn: frame.command.turn,
            update: { kind: "text", delta: "Working quietly" },
          });
        }
      },
    });
    try {
      const { page, assertNoErrors } = await openDesktopApp({ backend: bridge.backend });
      await openWorktreeAndStartSession(page, {
        worktreeId: "Oak/quiet",
        providerName: "OpenCode",
      });
      await submitPrompt(page, "Hold turn across reload");
      await expect(page.locator("[data-transcript-viewport]")).toContainText("Working quietly");
      await expect(page.locator("[data-chat-stop]")).toBeVisible();

      // Reload with zero new provider frames emitted after Resume.
      await page.reload();
      await expect(
        page.locator('[data-chat-pane][data-chat-connection-status="ready"]'),
      ).toBeVisible();
      await expect(page.locator("[data-chat-stop]")).toBeVisible();
      await expect(page.locator("[data-chat-steer]")).toBeVisible();
      await expect(page.locator("[data-chat-send]")).toHaveCount(0);

      const originalSubmit = bridge.getCommandsByKind("submit")[0];
      if (!originalSubmit) throw new Error("Expected original submit");

      await page.locator("[data-chat-stop]").click();
      await expect.poll(() => bridge.getCommandsByKind("stop").length).toBe(1);
      const stopCmd = bridge.getCommandsByKind("stop")[0];
      if (!stopCmd) throw new Error("Expected stop command");
      expect(stopCmd.scope.attemptId).toBe("a2");
      expect(stopCmd.command.turn).toEqual(originalSubmit.command.turn);

      bridge.pushEvent(stopCmd.scope, {
        kind: "turn",
        turn: stopCmd.command.turn,
        update: { kind: "completed", reason: "cancelled" },
      });
      await expect(page.locator("[data-chat-send]")).toBeVisible();
      expect(bridge.getCommandsByKind("submit")).toHaveLength(1);
      assertNoErrors();
    } finally {
      bridge.close();
    }
  });
});
