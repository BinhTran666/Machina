import { createRoot } from "react-dom/client";
import { DesktopApp } from "./app/DesktopApp";
import { applyThemeToElement, DEFAULT_THEME, resolveTheme } from "./design-system/themes";
import "./design-system/tokens.css";

function resolveInitialTheme() {
  const param = new URLSearchParams(window.location.search).get("theme");
  if (!param) return DEFAULT_THEME;
  return resolveTheme(param) ?? DEFAULT_THEME;
}

applyThemeToElement(document.documentElement, resolveInitialTheme());

const root = document.getElementById("root");
if (!root) throw new Error("Missing desktop root");
createRoot(root).render(
  <div className="h-screen w-screen overflow-hidden bg-canvas text-fg">
    <DesktopApp />
  </div>,
);
