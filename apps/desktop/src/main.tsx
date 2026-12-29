import { createRoot } from "react-dom/client";
import { ShellCheck } from "./app/ShellCheck";
import { applyThemeToElement, DEFAULT_THEME } from "./design-system/themes";
import "./design-system/tokens.css";

applyThemeToElement(document.documentElement, DEFAULT_THEME);

const root = document.getElementById("root");
if (!root) throw new Error("Missing desktop root");
createRoot(root).render(<ShellCheck />);
