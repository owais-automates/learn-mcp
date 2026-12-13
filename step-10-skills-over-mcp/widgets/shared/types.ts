// The shapes of the tools' structuredContent, as the widgets read them.
//
// They mirror the server's Zod output schemas in src/index.ts. The widgets
// check them with small guards instead of bundling Zod a second time: a
// result that does not match shows an error state, never a broken screen.

export type Order = {
	orderId: string;
	orderedOn: string;
	customer: string;
	total: number;
	lines: number;
};

export type OrdersPage = {
	orders: Order[];
	count: number;
	nextCursor?: string;
	summary: string;
};

export type SalesSummary = {
	by: "month" | "product" | "customer";
	columns: string[];
	rows: Array<Record<string, string | number | null>>;
	summary: string;
};

export type OrderFormData = {
	customers: Array<{ customerId: string; name: string }>;
	products: Array<{ productId: string; name: string; unitPrice: number }>;
	today: string;
};

export type CreatedOrder = {
	orderId: string;
	orderedOn: string;
	customer: string;
	total: number;
	lines: Array<{ productId: string; product: string; quantity: number; unitPrice: number }>;
};

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

export function isOrdersPage(value: unknown): value is OrdersPage {
	return isObject(value) && Array.isArray(value.orders) && typeof value.count === "number";
}

export function isSalesSummary(value: unknown): value is SalesSummary {
	return (
		isObject(value) &&
		(value.by === "month" || value.by === "product" || value.by === "customer") &&
		Array.isArray(value.rows)
	);
}

export function isOrderFormData(value: unknown): value is OrderFormData {
	return isObject(value) && Array.isArray(value.customers) && Array.isArray(value.products);
}

export function isCreatedOrder(value: unknown): value is CreatedOrder {
	return isObject(value) && typeof value.orderId === "string" && Array.isArray(value.lines);
}
