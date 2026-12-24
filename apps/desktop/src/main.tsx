import { createRoot } from "react-dom/client";
import { ShellCheck } from "./app/ShellCheck";
import "./design-system/tokens.css";

const root = document.getElementById("root");
if (!root) throw new Error("Missing desktop root");
createRoot(root).render(<ShellCheck />);
