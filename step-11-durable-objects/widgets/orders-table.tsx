import { useState } from "react";
import { formatAmount } from "./shared/format";
import { mount } from "./shared/mount";
import { isOrdersPage, type OrdersPage } from "./shared/types";
import { toState, useToolResult } from "./shared/useToolResult";

// The OrdersTable widget, shown with list_orders results.
//
// Every value is rendered as React text, never as HTML, so a customer
// named `<img onerror=...>` shows those characters and runs nothing.

const FILTER_KEYS = ["from", "to", "customer", "product", "limit"] as const;

function OrdersTable() {
	const { app, input, state, setState } = useToolResult("OrdersTable", isOrdersPage);
	const [loading, setLoading] = useState(false);
	// The pages already seen, so "Previous" works without another call.
	const [history, setHistory] = useState<OrdersPage[]>([]);

	if (state.status === "waiting") return <p className="muted">Loading orders…</p>;
	if (state.status === "error") return <p className="error" role="alert">{state.message}</p>;

	const page = state.data;

	/**
	 * The next page comes from the server through the host: the host makes
	 * the tools/call with the signed-in user's connection, so the server
	 * resolves the company from the token and re-checks membership, exactly
	 * as for a call the model makes. The widget holds no token.
	 */
	async function nextPage() {
		if (!app || !page.nextCursor) return;
		setLoading(true);
		const filters = Object.fromEntries(FILTER_KEYS.filter((key) => key in input).map((key) => [key, input[key]]));
		try {
			const result = await app.callServerTool({
				name: "list_orders",
				arguments: { ...filters, cursor: page.nextCursor },
			});
			setHistory((pages) => [...pages, page]);
			setState(toState(result, isOrdersPage));
		} catch (error) {
			setState({ status: "error", message: `The next page could not be loaded: ${String(error)}` });
		} finally {
			setLoading(false);
		}
	}

	function previousPage() {
		const previous = history[history.length - 1];
		if (!previous) return;
		setHistory((pages) => pages.slice(0, -1));
		setState({ status: "ready", data: previous });
	}

	if (page.orders.length === 0) {
		return <p className="muted">No orders match those filters.</p>;
	}

	return (
		<div>
			<table>
				<caption>
					Orders, newest first (page {history.length + 1}, {page.count} shown)
				</caption>
				<thead>
					<tr>
						<th scope="col">Date</th>
						<th scope="col">Order</th>
						<th scope="col">Customer</th>
						<th scope="col" className="num">Lines</th>
						<th scope="col" className="num">Total</th>
					</tr>
				</thead>
				<tbody>
					{page.orders.map((order) => (
						<tr key={order.orderId}>
							<td>{order.orderedOn}</td>
							<td>{order.orderId}</td>
							<td>{order.customer}</td>
							<td className="num">{order.lines}</td>
							<td className="num">{formatAmount(order.total)}</td>
						</tr>
					))}
				</tbody>
			</table>
			<div className="row spread" style={{ marginTop: 8 }}>
				<button type="button" onClick={previousPage} disabled={history.length === 0 || loading}>
					Previous page
				</button>
				<span className="muted" aria-live="polite">
					{loading ? "Loading…" : ""}
				</span>
				<button type="button" onClick={nextPage} disabled={!page.nextCursor || loading}>
					Next page
				</button>
			</div>
		</div>
	);
}

mount(<OrdersTable />);
