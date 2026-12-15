import { useState } from "react";
import { formatAmount } from "./shared/format";
import { mount } from "./shared/mount";
import { isSalesSummary, type SalesSummary } from "./shared/types";
import { toState, useToolResult } from "./shared/useToolResult";

// The SalesChart widget, shown with get_sales_summary results.
//
// A horizontal bar chart drawn as an HTML table: each bar sits beside its
// label and its exact amount in text, so the chart never relies on colour
// or bar length alone, and a screen reader reads it as a table.

const GROUPINGS: Array<{ by: SalesSummary["by"]; label: string }> = [
	{ by: "month", label: "By month" },
	{ by: "product", label: "By product" },
	{ by: "customer", label: "By customer" },
];

/** The label column for each grouping (the IDs are for create_order, not for people). */
const LABEL_COLUMN: Record<SalesSummary["by"], string> = {
	month: "month",
	product: "product",
	customer: "customer",
};

function SalesChart() {
	const { app, state, setState } = useToolResult("SalesChart", isSalesSummary);
	const [loading, setLoading] = useState(false);

	if (state.status === "waiting") return <p className="muted">Loading sales…</p>;
	if (state.status === "error") return <p className="error" role="alert">{state.message}</p>;

	const summary = state.data;
	const bars = summary.rows.map((row) => ({
		label: String(row[LABEL_COLUMN[summary.by]] ?? "(unnamed)"),
		value: Number(row.revenue ?? 0),
	}));
	const max = Math.max(1, ...bars.map((bar) => bar.value));
	const total = bars.reduce((sum, bar) => sum + bar.value, 0);

	/** Switch the grouping: the host calls get_sales_summary as the signed-in user. */
	async function regroup(by: SalesSummary["by"]) {
		if (!app || by === summary.by) return;
		setLoading(true);
		try {
			const result = await app.callServerTool({ name: "get_sales_summary", arguments: { by } });
			setState(toState(result, isSalesSummary));
		} catch (error) {
			setState({ status: "error", message: `The totals could not be loaded: ${String(error)}` });
		} finally {
			setLoading(false);
		}
	}

	return (
		<div>
			<div className="row" role="group" aria-label="Group the totals">
				{GROUPINGS.map((grouping) => (
					<button
						key={grouping.by}
						type="button"
						aria-pressed={grouping.by === summary.by}
						disabled={loading}
						onClick={() => regroup(grouping.by)}
					>
						{grouping.label}
					</button>
				))}
				<span className="muted" aria-live="polite">
					{loading ? "Loading…" : ""}
				</span>
			</div>
			{bars.length === 0 ? (
				<p className="muted">This company has no sales data yet.</p>
			) : (
				<table style={{ marginTop: 8 }}>
					<caption>
						Sales {GROUPINGS.find((grouping) => grouping.by === summary.by)?.label.toLowerCase()}, total{" "}
						{formatAmount(total)}
					</caption>
					<thead>
						<tr>
							<th scope="col">{LABEL_COLUMN[summary.by]}</th>
							<th scope="col" style={{ width: "50%" }}>
								<span className="visually-hidden">Bar</span>
							</th>
							<th scope="col" className="num">Revenue</th>
						</tr>
					</thead>
					<tbody>
						{bars.map((bar) => (
							<tr key={bar.label}>
								<td className="bar-label">{bar.label}</td>
								<td aria-hidden="true">
									<div
										style={{
											height: 12,
											width: `${Math.max(1, (bar.value / max) * 100)}%`,
											background: "var(--w-bar)",
											borderRadius: 3,
										}}
									/>
								</td>
								<td className="num">{formatAmount(bar.value)}</td>
							</tr>
						))}
					</tbody>
				</table>
			)}
		</div>
	);
}

mount(<SalesChart />);
