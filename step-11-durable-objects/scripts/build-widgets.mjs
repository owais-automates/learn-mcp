// Build every widget into one self-contained HTML file in widgets/dist/.
//
// Each widget (React, the MCP Apps App class and the widget's own code) is
// bundled by Vite into a single minified script and inlined into an HTML
// page. The page loads nothing from outside: the host renders it in a
// sandboxed iframe whose Content Security Policy blocks other origins, so a
// <script src="https://cdn..."> would render a blank box.
//
// The server imports these files with `?raw` (src/widgets.ts) and serves
// them as ui:// resources. widgets/dist/ is build output and git-ignored:
// `npm run deploy`, `npm run dev` and `npm test` run this script first.
//
//   npm run build:widgets

import { mkdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { build } from "vite";

const root = fileURLToPath(new URL("..", import.meta.url));

/** Widget name -> entry file. The name is also the HTML file's name. */
const WIDGETS = {
	"orders-table": "widgets/orders-table.tsx",
	"sales-chart": "widgets/sales-chart.tsx",
	"order-form": "widgets/order-form.tsx",
};

/** Above this, a widget is too heavy for a chat: fail the build. */
const MAX_BYTES = 600_000;

function page(title, script) {
	// A literal "</script" inside the code would end the tag early.
	const safe = script.replaceAll("</script", "<\\/script");
	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
</head>
<body>
<div id="root"></div>
<script type="module">${safe}</script>
</body>
</html>
`;
}

await mkdir(`${root}widgets/dist`, { recursive: true });

for (const [name, entry] of Object.entries(WIDGETS)) {
	const output = await build({
		root,
		configFile: false,
		logLevel: "warn",
		mode: "production",
		define: { "process.env.NODE_ENV": JSON.stringify("production") },
		build: {
			write: false,
			minify: true,
			sourcemap: false,
			// Everything in one chunk: no dynamic imports to fetch later.
			rollupOptions: {
				input: `${root}${entry}`,
				output: { format: "es", codeSplitting: false, entryFileNames: `${name}.js` },
			},
		},
	});

	const results = Array.isArray(output) ? output : [output];
	const chunks = results.flatMap((result) => ("output" in result ? result.output : []));
	const code = chunks
		.filter((chunk) => chunk.type === "chunk")
		.map((chunk) => chunk.code)
		.join("\n");
	if (!code) throw new Error(`No code was produced for ${name}.`);
	if (chunks.some((chunk) => chunk.type === "asset" && !chunk.fileName.endsWith(".html"))) {
		throw new Error(`${name} produced a separate asset; widgets must be one self-contained file.`);
	}

	const title = name.replace(/-/g, " ").replace(/\b\w/g, (letter) => letter.toUpperCase());
	const html = page(title, code);
	const bytes = Buffer.byteLength(html);
	if (bytes > MAX_BYTES) throw new Error(`${name} is ${bytes} bytes, over the ${MAX_BYTES}-byte budget.`);

	await writeFile(`${root}widgets/dist/${name}.html`, html);
	console.log(`widgets/dist/${name}.html  ${(bytes / 1024).toFixed(1)} KiB`);
}
