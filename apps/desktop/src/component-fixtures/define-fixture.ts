import type { ReactNode } from "react";

export type FixtureTheme = "dark" | "light" | "high-contrast";

export type ComponentFixture = {
  render: () => ReactNode;
  /** Runs before render (for example, resetting stubbed state). */
  setup?: () => void;
  /** Runs after first paint (for example, focusing or opening a popover/dialog). */
  interact?: (frame: HTMLElement) => void | Promise<void>;
  /** Frame width in CSS pixels; height fits rendered content. */
  width?: number;
};

export function defineFixture(fixture: ComponentFixture): ComponentFixture {
  return fixture;
}

export function isComponentFixture(value: unknown): value is ComponentFixture {
  return (
    typeof value === "object" &&
    value !== null &&
    "render" in value &&
    typeof value.render === "function"
  );
}
