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
  if (typeof value !== "object" || value === null || !("render" in value)) return false;
  if (typeof value.render !== "function") return false;
  if ("setup" in value && value.setup !== undefined && typeof value.setup !== "function") {
    return false;
  }
  if ("interact" in value && value.interact !== undefined && typeof value.interact !== "function") {
    return false;
  }
  if (
    "width" in value &&
    value.width !== undefined &&
    (typeof value.width !== "number" || !Number.isFinite(value.width) || value.width <= 0)
  ) {
    return false;
  }
  return true;
}
