// One small stylesheet shared by every widget, inlined into each bundle.
//
// Every colour, font and radius reads the host's CSS variable first (the
// standard MCP Apps names, applied by useHostStyles), with a fallback for a
// host that passes none. The fallbacks have a dark set too, picked by the
// data-theme attribute the host's theme sets, so the widget never shows as
// a glaring white box in dark mode.

export const styles = `
:root {
	color-scheme: light dark;
	--w-bg: var(--color-background-primary, #ffffff);
	--w-bg-alt: var(--color-background-secondary, #f5f5f4);
	--w-text: var(--color-text-primary, #1c1917);
	--w-muted: var(--color-text-secondary, #57534e);
	--w-border: var(--color-border-primary, #d6d3d1);
	--w-accent: var(--color-text-info, #1d4ed8);
	--w-bar: var(--color-background-info, #3b82f6);
	--w-danger: var(--color-text-danger, #b91c1c);
	--w-success: var(--color-text-success, #15803d);
	--w-ring: var(--color-ring-primary, #2563eb);
	--w-radius: var(--border-radius-md, 8px);
	--w-font: var(--font-sans, system-ui, -apple-system, "Segoe UI", sans-serif);
	--w-size: var(--font-text-sm-size, 14px);
}
:root[data-theme="dark"] {
	--w-bg: var(--color-background-primary, #1c1917);
	--w-bg-alt: var(--color-background-secondary, #292524);
	--w-text: var(--color-text-primary, #f5f5f4);
	--w-muted: var(--color-text-secondary, #a8a29e);
	--w-border: var(--color-border-primary, #44403c);
	--w-accent: var(--color-text-info, #93c5fd);
	--w-bar: var(--color-background-info, #60a5fa);
	--w-danger: var(--color-text-danger, #fca5a5);
	--w-success: var(--color-text-success, #86efac);
	--w-ring: var(--color-ring-primary, #93c5fd);
}
* { box-sizing: border-box; }
body {
	margin: 0;
	padding: 12px;
	background: var(--w-bg);
	color: var(--w-text);
	font-family: var(--w-font);
	font-size: var(--w-size);
	line-height: 1.45;
}
h1 { font-size: 1.05em; margin: 0 0 8px; font-weight: var(--font-weight-semibold, 600); }
p { margin: 0 0 8px; }
.muted { color: var(--w-muted); }
.error { color: var(--w-danger); }
.success { color: var(--w-success); }
.row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
.spread { justify-content: space-between; }
table { width: 100%; border-collapse: collapse; }
caption { text-align: left; color: var(--w-muted); padding-bottom: 6px; }
th, td { padding: 6px 8px; border-bottom: 1px solid var(--w-border); text-align: left; }
th { font-weight: var(--font-weight-semibold, 600); background: var(--w-bg-alt); }
td.num, th.num { text-align: right; font-variant-numeric: tabular-nums; }
button, select, input {
	font: inherit;
	color: var(--w-text);
	background: var(--w-bg-alt);
	border: 1px solid var(--w-border);
	border-radius: var(--w-radius);
	padding: 5px 10px;
}
button { cursor: pointer; }
button[aria-pressed="true"] { border-color: var(--w-accent); color: var(--w-accent); }
button:disabled { opacity: 0.55; cursor: not-allowed; }
:focus-visible { outline: 2px solid var(--w-ring); outline-offset: 2px; }
label { display: grid; gap: 4px; }
.lines { display: grid; gap: 8px; margin: 8px 0; }
.line { display: grid; grid-template-columns: 1fr 90px auto; gap: 8px; align-items: end; }
.bar-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.visually-hidden {
	position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px;
	overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; border: 0;
}
`;
