export type ComposerKeyAction = "submit" | "newline" | "ignore";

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

export function isBlankMessage(text: string): boolean {
  return text.trim().length === 0;
}
