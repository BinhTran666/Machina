import { isModKeyPressed } from "../../design-system/platform-keys";

export type ComposerKeyAction = "submit" | "newline" | "ignore";

export type LiveComposerKeyAction =
  | "submit"
  | "queue"
  | "steer"
  | "newline"
  | "clear_error"
  | "stop"
  | "ignore";

export type LiveComposerKeyContext = {
  readonly activeTurn: boolean;
  readonly canQueue: boolean;
  readonly canSteer: boolean;
  readonly hasError: boolean;
  readonly isMac?: boolean | undefined;
};

export type ComposerKeyInput = {
  readonly key: string;
  readonly shiftKey: boolean;
  readonly altKey: boolean;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly isComposing: boolean;
  readonly nativeIsComposing: boolean;
  readonly keyCode: number;
};

/**
 * Classifies composer keydown events with strict IME safety.
 * KeyCode 229 is checked alongside composing flags for older WebView engines.
 */
export function classifyComposerKeyDown(input: ComposerKeyInput): ComposerKeyAction {
  if (input.isComposing || input.nativeIsComposing || input.keyCode === 229) {
    return "ignore";
  }
  if (input.key !== "Enter") {
    return "ignore";
  }
  if (input.shiftKey) {
    return "newline";
  }
  if (input.altKey || input.ctrlKey || input.metaKey) {
    return "ignore";
  }
  return "submit";
}

/**
 * Classifies live session composer keys with IME safety and cross-platform
 * Mod+Enter steering (Cmd+Enter on macOS, Ctrl+Enter on Windows/Linux).
 */
export function classifyLiveComposerKeyDown(
  input: ComposerKeyInput,
  context: LiveComposerKeyContext,
): LiveComposerKeyAction {
  if (input.isComposing || input.nativeIsComposing || input.keyCode === 229) {
    return "ignore";
  }
  if (input.key === "Escape") {
    if (context.hasError) return "clear_error";
    if (context.activeTurn) return "stop";
    return "ignore";
  }
  if (input.key !== "Enter") {
    return "ignore";
  }
  if (input.shiftKey) {
    return "newline";
  }
  if (isModKeyPressed(input, context.isMac) && !input.altKey) {
    return context.activeTurn && context.canSteer ? "steer" : "ignore";
  }
  if (input.altKey || input.ctrlKey || input.metaKey) {
    return "ignore";
  }
  if (context.activeTurn) {
    return context.canQueue ? "queue" : "ignore";
  }
  return "submit";
}

export function isBlankMessage(text: string): boolean {
  return text.trim().length === 0;
}
