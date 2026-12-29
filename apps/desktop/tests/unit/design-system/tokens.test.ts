import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  BUILTIN_THEMES,
  DEFAULT_THEME,
  parseThemeDefinition,
  resolveTheme,
  THEME_TOKEN_KEYS,
  type ThemeDefinition,
  themeStyleVariables,
} from "../../../src/design-system/themes";

const TOKENS_CSS = readFileSync(
  resolve(import.meta.dirname, "../../../src/design-system/tokens.css"),
  "utf8",
);

function extractRootFallbackTokens(css: string): Map<string, string> {
  const match = css.match(/:root\s*\{([\s\S]*?)\n\}/);
  const body = match?.[1];
  if (body === undefined) throw new Error(":root block not found in tokens.css");
  const tokens = new Map<string, string>();
  for (const line of body.split(/\r?\n/)) {
    const decl = line.match(/^\s*(--[a-z0-9-]+)\s*:\s*([^;]+);/);
    const name = decl?.[1];
    const value = decl?.[2];
    if (name !== undefined && value !== undefined) {
      tokens.set(name, value.trim());
    }
  }
  return tokens;
}

function relativeLuminance(hex: string): number {
  const match = hex.match(/^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i);
  const rHex = match?.[1];
  const gHex = match?.[2];
  const bHex = match?.[3];
  if (rHex === undefined || gHex === undefined || bHex === undefined) {
    throw new Error(`Expected 6-digit hex color, got: ${hex}`);
  }
  const toLinear = (channel: string): number => {
    const c = Number.parseInt(channel, 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * toLinear(rHex) + 0.7152 * toLinear(gHex) + 0.0722 * toLinear(bHex);
}

function contrastRatio(foreground: string, background: string): number {
  const l1 = relativeLuminance(foreground);
  const l2 = relativeLuminance(background);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

describe("JSON theme registry and tokens.css contract", () => {
  it("uses polarity attributes in tokens.css instead of hardcoding theme names", () => {
    const darkVariant = TOKENS_CSS.match(/@custom-variant\s+dark\s+([^;]+);/);
    expect(darkVariant?.[1]).toContain('[data-appearance="dark"]');
    expect(darkVariant?.[1]).not.toContain("machina-dusk");
    expect(TOKENS_CSS).toContain('[data-appearance="light"] .security-surface');
  });

  it("keeps :root first-paint fallbacks synchronized with DEFAULT_THEME (orca-dark.json)", () => {
    const rootTokens = extractRootFallbackTokens(TOKENS_CSS);
    for (const key of THEME_TOKEN_KEYS) {
      expect(rootTokens.get(`--${key}`), `:root fallback drift on --${key}`).toBe(
        DEFAULT_THEME.tokens[key],
      );
    }
  });

  it("loads unique built-in themes including machina-dusk and resolves legacy aliases", () => {
    const ids = BUILTIN_THEMES.map((theme) => theme.id);
    expect(new Set(ids).size).toBe(BUILTIN_THEMES.length);
    expect(ids).toContain("orca-dark");
    expect(ids).toContain("machina-dusk");
    expect(ids).toContain("editorial-light");
    expect(ids).toContain("high-contrast");

    expect(resolveTheme("slate-dark").id).toBe("orca-dark");
    expect(resolveTheme("machina-dusk").id).toBe("machina-dusk");
    expect(resolveTheme("nonexistent-theme").id).toBe(DEFAULT_THEME.id);
  });

  it("supports custom user themes via extraThemes and exposes CSS variables", () => {
    const custom: ThemeDefinition = parseThemeDefinition({
      id: "custom-foundry",
      name: "Custom Foundry",
      appearance: "dark",
      contrast: "standard",
      tokens: { ...resolveTheme("machina-dusk").tokens },
    });
    const resolved = resolveTheme("custom-foundry", [custom]);
    expect(resolved.id).toBe("custom-foundry");

    const vars = themeStyleVariables(resolved) as Record<string, string>;
    expect(vars.colorScheme).toBe("dark");
    expect(vars["--accent"]).toBe(custom.tokens.accent);
  });

  it("resolves canonical IDs before aliases regardless of catalog order", () => {
    const baseTokens = resolveTheme("machina-dusk").tokens;
    const customA = parseThemeDefinition({
      id: "custom-a",
      name: "Custom A",
      appearance: "dark",
      contrast: "standard",
      aliases: ["custom-b"],
      tokens: { ...baseTokens },
    });
    const customB = parseThemeDefinition({
      id: "custom-b",
      name: "Custom B",
      appearance: "dark",
      contrast: "standard",
      tokens: { ...baseTokens },
    });

    expect(resolveTheme("custom-b", [customA, customB]).id).toBe("custom-b");
    expect(resolveTheme("custom-b", [customB, customA]).id).toBe("custom-b");
    expect(resolveTheme("slate-dark", [customA, customB]).id).toBe("orca-dark");
  });

  it("accepts CSS whitespace in rgb() colors and rejects non-CSS whitespace like U+00A0", () => {
    const baseTokens = resolveTheme("machina-dusk").tokens;
    const valid = parseThemeDefinition({
      id: "rgb-spaces",
      name: "RGB Spaces",
      appearance: "dark",
      contrast: "standard",
      tokens: { ...baseTokens, canvas: "rgb(18 17 16 / 0.95)" },
    });
    expect(valid.tokens.canvas).toBe("rgb(18 17 16 / 0.95)");

    expect(() =>
      parseThemeDefinition({
        id: "rgb-nbsp",
        name: "RGB NBSP",
        appearance: "dark",
        contrast: "standard",
        tokens: { ...baseTokens, canvas: "rgb(0\u00a00\u00a00)" },
      }),
    ).toThrow(/invalid color value/i);
  });

  it("rejects malformed or unsafe user theme JSON at the boundary", () => {
    const base = resolveTheme("machina-dusk");

    expect(() =>
      parseThemeDefinition({
        id: "bad-token-value",
        name: "Bad",
        appearance: "dark",
        contrast: "standard",
        tokens: { ...base.tokens, canvas: "#000000; background: url(https://evil.example)" },
      }),
    ).toThrow(/invalid color value/i);

    const { canvas: _omitted, ...missingCanvas } = base.tokens;
    expect(() =>
      parseThemeDefinition({
        id: "missing-token",
        name: "Missing",
        appearance: "dark",
        contrast: "standard",
        tokens: missingCanvas,
      }),
    ).toThrow(/invalid color value for "canvas"/i);

    expect(() =>
      parseThemeDefinition({
        id: "unknown-token",
        name: "Unknown",
        appearance: "dark",
        contrast: "standard",
        tokens: { ...base.tokens, "made-up": "#111111" },
      }),
    ).toThrow(/unknown token/i);
  });

  it.each(BUILTIN_THEMES)("$id meets WCAG AA contrast across core semantic pairs", (theme) => {
    const textPairs: [keyof typeof theme.tokens, keyof typeof theme.tokens][] = [
      ["fg", "canvas"],
      ["fg", "surface"],
      ["fg", "elevated"],
      ["fg-muted", "surface"],
      ["fg-muted", "elevated"],
      ["accent-fg", "accent"],
      ["error-fg", "error"],
      ["positive", "surface"],
      ["warning", "surface"],
      ["info", "surface"],
      ["error", "surface"],
      ["diff-add-fg", "diff-add-bg"],
      ["diff-del-fg", "diff-del-bg"],
      ["git-modified", "surface"],
    ];

    for (const [fg, bg] of textPairs) {
      expect(
        contrastRatio(theme.tokens[fg], theme.tokens[bg]),
        `${theme.id}: expected ${fg} (${theme.tokens[fg]}) on ${bg} (${theme.tokens[bg]}) >= 4.5:1`,
      ).toBeGreaterThanOrEqual(4.5);
    }

    expect(
      contrastRatio(theme.tokens["focus-ring"], theme.tokens.canvas),
      `${theme.id}: focus-ring on canvas`,
    ).toBeGreaterThanOrEqual(3);
    expect(
      contrastRatio(theme.tokens["focus-ring"], theme.tokens.surface),
      `${theme.id}: focus-ring on surface`,
    ).toBeGreaterThanOrEqual(3);
  });
});
