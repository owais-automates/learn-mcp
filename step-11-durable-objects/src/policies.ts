// The two companies' sales policies, as numbered rules.
//
// One source of truth: the embed script loads them into each company's
// database, and the retrieval tests use the same text. Each rule starts
// with "N." on its own line, so a document splits into one passage per rule.

export const SHARED_POLICY = `# Sales policy

## Discounts

1. A sales rep may give up to 10% discount on an order without approval.
2. A discount above 10% and up to 25% needs an admin's approval first.
3. No discount above 25% is allowed, even with approval.

## Returns

4. Opened items can be returned within 7 days, with a receipt.
5. Unopened items can be returned within 30 days, with or without a receipt.
6. Damaged items are replaced free of charge within 14 days of delivery.

## Credit terms

7. New customers pay in advance for their first order.
8. Customers with six months of history get net 30 credit terms.
`;

export const ENTERPRISE_POLICY = `# Sales policy

## Discounts

1. A sales rep may give up to 5% discount on an order without approval.
2. A discount above 5% and up to 20% needs an admin's approval first.
3. No discount above 20% is allowed, even with approval.

## Returns

4. Opened items can be returned within 14 days, with a receipt.
5. Unopened items can be returned within 45 days, with or without a receipt.
6. Damaged items are replaced free of charge within 21 days of delivery.

## Credit terms

7. New customers pay in advance for their first order.
8. Customers with a year of history get net 45 credit terms.
`;

export const POLICY_DOCUMENT_ID = "sales-policy";
export const POLICY_TITLE = "Sales policy";
