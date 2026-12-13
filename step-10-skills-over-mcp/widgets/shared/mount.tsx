import type { ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { styles } from "./styles";

/**
 * Render a widget into the #root element of its self-contained HTML page.
 *
 * The stylesheet is added here, from the bundle itself, so the page loads
 * nothing from outside: the sandbox would block it.
 */
export function mount(widget: ReactElement): void {
	const style = document.createElement("style");
	style.textContent = styles;
	document.head.append(style);

	const root = document.getElementById("root");
	if (root) createRoot(root).render(widget);
}
