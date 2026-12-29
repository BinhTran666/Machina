import type { CSSProperties } from "react";
import editorialLightRaw from "./editorial-light.json";
import highContrastRaw from "./high-contrast.json";
import machinaDuskRaw from "./machina-dusk.json";
import midnightSlateRaw from "./midnight-slate.json";
import orcaDarkRaw from "./orca-dark.json";

export const THEME_TOKEN_KEYS = [
  "canvas",
  "chat-canvas",
  "chat-composer",
  "editor-surface",
  "surface",
  "elevated",
  "surface-accent",
  "sidebar-rail",
  "sidebar-search",
  "sidebar-worktree",
  "sidebar-worktree-accent",
  "sidebar-worktree-active",
  "sidebar-session-active",
  "sidebar-standard",
  "tab-active",
  "line",
  "line-subtle",
  "line-divider",
  "line-input",
  "fg",
  "fg-muted",
  "accent",
  "accent-fg",
  "secondary",
  "secondary-fg",
  "positive",
  "warning",
  "info",
  "error",
  "error-fg",
  "focus-ring",
  "diff-add-bg",
  "diff-add-fg",
  "diff-del-bg",
  "diff-del-fg",
  "git-modified",
] as const;

export type ThemeTokenKey = (typeof THEME_TOKEN_KEYS)[number];
export type ThemeAppearance = "dark" | "light";
export type ThemeContrast = "standard" | "high";
export type ThemeTokens = Readonly<Record<ThemeTokenKey, string>>;

export type ThemeDefinition = {
  readonly id: string;
  readonly name: string;
  readonly appearance: ThemeAppearance;
  readonly contrast: ThemeContrast;
  readonly aliases: readonly string[];
  readonly tokens: ThemeTokens;
};

const THEME_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const SAFE_COLOR_PATTERN =
  /^(?:#[0-9a-f]{6}|#[0-9a-f]{8}|rgb\([\t\n\f\r ]*\d{1,3}[\t\n\f\r ]+\d{1,3}[\t\n\f\r ]+\d{1,3}(?:[\t\n\f\r ]*\/[\t\n\f\r ]*(?:0|1|0?\.\d+|\d{1,3}%))?[\t\n\f\r ]*\))$/i;
const TOKEN_KEY_SET: ReadonlySet<string> = new Set(THEME_TOKEN_KEYS);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Validates an untrusted JSON theme object at the boundary before applying CSS variables. */
export function parseThemeDefinition(raw: unknown): ThemeDefinition {
  if (!isRecord(raw)) {
    throw new Error("Theme definition must be a JSON object.");
  }

  const { id, name, appearance, contrast, aliases, tokens } = raw;
  if (typeof id !== "string" || !THEME_ID_PATTERN.test(id)) {
    throw new Error(`Invalid theme id: ${String(id)}`);
  }
  if (typeof name !== "string" || name.trim().length === 0) {
    throw new Error(`Theme "${id}" requires a non-empty name.`);
  }
  if (appearance !== "dark" && appearance !== "light") {
    throw new Error(`Theme "${id}" has invalid appearance: ${String(appearance)}`);
  }
  if (contrast !== "standard" && contrast !== "high") {
    throw new Error(`Theme "${id}" has invalid contrast: ${String(contrast)}`);
  }

  const parsedAliases: string[] = [];
  if (aliases !== undefined) {
    if (!Array.isArray(aliases)) {
      throw new Error(`Theme "${id}" aliases must be an array of theme ids.`);
    }
    for (const alias of aliases) {
      if (typeof alias !== "string" || !THEME_ID_PATTERN.test(alias)) {
        throw new Error(`Theme "${id}" contains invalid alias: ${String(alias)}`);
      }
      parsedAliases.push(alias);
    }
  }

  if (!isRecord(tokens)) {
    throw new Error(`Theme "${id}" requires a tokens object.`);
  }

  for (const key of Object.keys(tokens)) {
    if (!TOKEN_KEY_SET.has(key)) {
      throw new Error(`Theme "${id}" contains unknown token "${key}".`);
    }
  }

  const parsedTokens = {} as Record<ThemeTokenKey, string>;
  for (const key of THEME_TOKEN_KEYS) {
    const value = tokens[key];
    if (typeof value !== "string" || !SAFE_COLOR_PATTERN.test(value.trim())) {
      throw new Error(`Theme "${id}" has invalid color value for "${key}": ${String(value)}`);
    }
    parsedTokens[key] = value.trim();
  }

  return Object.freeze({
    id,
    name: name.trim(),
    appearance,
    contrast,
    aliases: Object.freeze(parsedAliases),
    tokens: Object.freeze(parsedTokens),
  });
}

export const DEFAULT_THEME: ThemeDefinition = parseThemeDefinition(orcaDarkRaw);

export const BUILTIN_THEMES: readonly ThemeDefinition[] = Object.freeze([
  DEFAULT_THEME,
  parseThemeDefinition(machinaDuskRaw),
  parseThemeDefinition(midnightSlateRaw),
  parseThemeDefinition(editorialLightRaw),
  parseThemeDefinition(highContrastRaw),
]);

export function resolveTheme(
  id: string,
  extraThemes: readonly ThemeDefinition[] = [],
): ThemeDefinition {
  const catalog = extraThemes.length > 0 ? [...BUILTIN_THEMES, ...extraThemes] : BUILTIN_THEMES;
  const byId = catalog.find((theme) => theme.id === id);
  if (byId) return byId;
  const byAlias = catalog.find((theme) => theme.aliases.includes(id));
  return byAlias ?? DEFAULT_THEME;
}

export function themeStyleVariables(theme: ThemeDefinition): CSSProperties {
  const vars: Record<string, string> = { colorScheme: theme.appearance };
  for (const key of THEME_TOKEN_KEYS) {
    vars[`--${key}`] = theme.tokens[key];
  }
  return vars as CSSProperties;
}

export function applyThemeToElement(element: HTMLElement, theme: ThemeDefinition): void {
  element.dataset.theme = theme.id;
  element.dataset.appearance = theme.appearance;
  element.dataset.contrast = theme.contrast;
  element.classList.toggle("dark", theme.appearance === "dark");
  element.style.colorScheme = theme.appearance;
  for (const key of THEME_TOKEN_KEYS) {
    element.style.setProperty(`--${key}`, theme.tokens[key]);
  }
}
