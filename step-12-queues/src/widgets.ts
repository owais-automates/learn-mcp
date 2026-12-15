import { registerAppResource, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
// Built by `npm run build:widgets` (scripts/build-widgets.mjs): each file
// is one self-contained HTML page with React and the widget inlined.
import orderFormHtml from "../widgets/dist/order-form.html?raw";
import ordersTableHtml from "../widgets/dist/orders-table.html?raw";
import salesChartHtml from "../widgets/dist/sales-chart.html?raw";

// ============================================================
// MCP Apps widgets
//
// A widget is two registrations (book lesson 20.3):
//   1. a ui:// resource that serves the HTML, with the MCP Apps MIME type
//      so the host renders it in a sandboxed iframe instead of showing text;
//   2. a tool whose _meta.ui.resourceUri names that resource (see
//      registerAppTool in src/index.ts).
//
// The pages are the same for every company: they hold no data. The data
// arrives as the tool's result, which the server scopes to the signed-in
// company, so a widget can only ever show that company's rows.
// ============================================================

export const WIDGETS = {
	ordersTable: {
		uri: "ui://stockroom/orders-table.html",
		name: "Orders table",
		description: "An interactive table of orders with paging, shown with list_orders results.",
		html: ordersTableHtml,
	},
	salesChart: {
		uri: "ui://stockroom/sales-chart.html",
		name: "Sales chart",
		description: "A bar chart of sales totals by month, product or customer, shown with get_sales_summary results.",
		html: salesChartHtml,
	},
	orderForm: {
		uri: "ui://stockroom/order-form.html",
		name: "Order form",
		description: "A form to record a new order, shown with open_order_form results; it calls create_order.",
		html: orderFormHtml,
	},
} as const;

/**
 * The sandbox policy for every widget: no outside origins at all.
 *
 * The pages are self-contained and get all their data through tool calls
 * the host makes, so they need no network access of their own. Empty lists
 * say so explicitly; a host's default is block-all too.
 */
const SANDBOX = { csp: { connectDomains: [], resourceDomains: [] } };

/** Register every widget page as a ui:// resource. */
export function registerWidgetResources(server: McpServer): void {
	for (const widget of Object.values(WIDGETS)) {
		registerAppResource(
			server,
			widget.name,
			widget.uri,
			{ description: widget.description, mimeType: RESOURCE_MIME_TYPE, _meta: { ui: SANDBOX } },
			async () => ({
				contents: [
					{
						uri: widget.uri,
						mimeType: RESOURCE_MIME_TYPE,
						text: widget.html,
						_meta: { ui: SANDBOX },
					},
				],
			}),
		);
	}
}
