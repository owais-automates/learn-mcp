import { type FormEvent, useState } from "react";
import { formatAmount } from "./shared/format";
import { mount } from "./shared/mount";
import { type CreatedOrder, isCreatedOrder, isOrderFormData } from "./shared/types";
import { resultText, useToolResult } from "./shared/useToolResult";

// The OrderForm widget, shown with open_order_form results.
//
// The tool result gives the company's customers and products; the person
// fills in the order, and the Create button calls create_order back
// through the host. The click is the person's explicit request to record
// the order, and the server still checks everything: it resolves the
// company from the token, re-checks membership, and validates the customer
// and every product inside the same transaction that writes.

type Line = { key: number; productId: string; quantity: number };

let nextKey = 1;

function OrderForm() {
	const { app, state } = useToolResult("OrderForm", isOrderFormData);
	const [customerId, setCustomerId] = useState("");
	const [orderedOn, setOrderedOn] = useState("");
	const [lines, setLines] = useState<Line[]>([{ key: 0, productId: "", quantity: 1 }]);
	const [submitting, setSubmitting] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [created, setCreated] = useState<CreatedOrder | null>(null);

	if (state.status === "waiting") return <p className="muted">Loading the order form…</p>;
	if (state.status === "error") return <p className="error" role="alert">{state.message}</p>;

	const { customers, products, today } = state.data;
	const prices = new Map(products.map((product) => [product.productId, product.unitPrice]));
	const estimate = lines.reduce((sum, line) => sum + (prices.get(line.productId) ?? 0) * line.quantity, 0);
	const chosen = lines.map((line) => line.productId).filter(Boolean);
	const duplicate = new Set(chosen).size !== chosen.length;
	const complete = customerId !== "" && lines.every((line) => line.productId !== "" && line.quantity >= 1);

	if (created) {
		return (
			<div role="status">
				<p className="success">
					Created order {created.orderId} for {created.customer} on {created.orderedOn}.
				</p>
				<ul>
					{created.lines.map((line) => (
						<li key={line.productId}>
							{line.quantity} × {line.product} at {formatAmount(line.unitPrice)}
						</li>
					))}
				</ul>
				<p>Total: {formatAmount(created.total)}</p>
			</div>
		);
	}

	if (customers.length === 0 || products.length === 0) {
		return <p className="muted">This company needs at least one customer and one product before it can take orders.</p>;
	}

	function updateLine(key: number, change: Partial<Line>) {
		setLines((current) => current.map((line) => (line.key === key ? { ...line, ...change } : line)));
	}

	async function submit(event: FormEvent) {
		event.preventDefault();
		if (!app || !complete || duplicate) return;
		setSubmitting(true);
		setError(null);
		try {
			const result = await app.callServerTool({
				name: "create_order",
				arguments: {
					customer_id: customerId,
					...(orderedOn ? { ordered_on: orderedOn } : {}),
					items: lines.map((line) => ({ product_id: line.productId, quantity: line.quantity })),
				},
			});
			if (result.isError || !isCreatedOrder(result.structuredContent)) {
				setError(resultText(result) || "The order could not be created. Nothing was saved.");
				return;
			}
			const order = result.structuredContent;
			setCreated(order);
			// Tell the model what happened without adding a chat message, so
			// its next answer knows the order exists. A host that does not
			// support this simply ignores it; the order is saved either way.
			await app
				.updateModelContext({
					content: [
						{
							type: "text",
							text: `The user created order ${order.orderId} for ${order.customer} (total ${order.total}) with the order form.`,
						},
					],
				})
				.catch(() => undefined);
		} catch (callError) {
			setError(`The order could not be sent: ${String(callError)}. Nothing was saved.`);
		} finally {
			setSubmitting(false);
		}
	}

	return (
		<form onSubmit={submit}>
			<h1>New order</h1>
			<div className="row">
				<label style={{ flex: 2 }}>
					Customer
					<select required value={customerId} onChange={(event) => setCustomerId(event.target.value)}>
						<option value="">Choose a customer</option>
						{customers.map((customer) => (
							<option key={customer.customerId} value={customer.customerId}>
								{customer.name}
							</option>
						))}
					</select>
				</label>
				<label style={{ flex: 1 }}>
					Order date
					<input type="date" value={orderedOn} onChange={(event) => setOrderedOn(event.target.value)} />
					<span className="muted">Leave empty for today ({today}).</span>
				</label>
			</div>

			<fieldset className="lines" style={{ border: 0, padding: 0 }}>
				<legend>Products</legend>
				{lines.map((line, index) => (
					<div className="line" key={line.key}>
						<label>
							<span className="visually-hidden">Product {index + 1}</span>
							<select
								required
								value={line.productId}
								onChange={(event) => updateLine(line.key, { productId: event.target.value })}
							>
								<option value="">Choose a product</option>
								{products.map((product) => (
									<option key={product.productId} value={product.productId}>
										{product.name} ({formatAmount(product.unitPrice)})
									</option>
								))}
							</select>
						</label>
						<label>
							<span className="visually-hidden">Quantity for product {index + 1}</span>
							<input
								type="number"
								min={1}
								max={1000}
								required
								value={line.quantity}
								onChange={(event) => updateLine(line.key, { quantity: Number(event.target.value) })}
							/>
						</label>
						<button
							type="button"
							aria-label={`Remove product ${index + 1}`}
							disabled={lines.length === 1}
							onClick={() => setLines((current) => current.filter((other) => other.key !== line.key))}
						>
							Remove
						</button>
					</div>
				))}
				<div>
					<button
						type="button"
						disabled={lines.length >= 20}
						onClick={() => setLines((current) => [...current, { key: nextKey++, productId: "", quantity: 1 }])}
					>
						Add a product
					</button>
				</div>
			</fieldset>

			{duplicate ? (
				<p className="error" role="alert">
					Each product may appear only once. Change the quantity instead.
				</p>
			) : null}
			{error ? (
				<p className="error" role="alert">
					{error}
				</p>
			) : null}

			<div className="row spread">
				<span>Estimated total: {formatAmount(estimate)}</span>
				<button type="submit" disabled={!complete || duplicate || submitting}>
					{submitting ? "Creating…" : "Create order"}
				</button>
			</div>
			<p className="muted">Prices are the catalog prices; the server copies them into the order when it saves it.</p>
		</form>
	);
}

mount(<OrderForm />);
