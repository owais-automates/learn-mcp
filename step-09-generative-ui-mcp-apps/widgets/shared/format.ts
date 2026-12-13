/** Amounts as plain numbers with two decimals: the data carries no currency. */
const amount = new Intl.NumberFormat(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export function formatAmount(value: number): string {
	return amount.format(value);
}
