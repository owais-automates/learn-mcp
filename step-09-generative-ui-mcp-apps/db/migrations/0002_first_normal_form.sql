-- Step 5, migration 2: first normal form (1NF).
--
-- 1NF rule: every cell holds exactly one value, and there are no repeating
-- groups.
--
-- What breaks it: product_name holds "Handheld scanner, Barcode scanner"
-- in one cell (and the category and price in that row describe only the
-- first product, so the row cannot even say which price belongs to which
-- product).
--
-- Fix: one row per product. We split the cell on commas.
--
-- Notice the price problem this exposes: the spreadsheet never recorded
-- which price belonged to which product, so each split line keeps the
-- row's price for now. A human has to correct the ones that are wrong.
-- The normalized design in migration 4 makes that possible; the flat
-- table cannot even represent the answer.

CREATE TABLE staging.sales_1nf (
	org_id         TEXT           NOT NULL,
	order_id       TEXT           NOT NULL,
	order_date     DATE           NOT NULL,
	customer_name  TEXT           NOT NULL,
	customer_email TEXT           NOT NULL,
	customer_city  TEXT           NOT NULL,
	product_name   TEXT           NOT NULL,
	category       TEXT           NOT NULL,
	quantity       INTEGER        NOT NULL,
	unit_price     NUMERIC(12, 2) NOT NULL,
	-- The key is the order and the product: one row per product per order.
	PRIMARY KEY (org_id, order_id, product_name)
);

INSERT INTO staging.sales_1nf
	(org_id, order_id, order_date, customer_name, customer_email, customer_city, product_name, category, quantity, unit_price)
SELECT
	flat.org_id,
	flat.order_id,
	flat.order_date,
	flat.customer_name,
	flat.customer_email,
	flat.customer_city,
	trim(split.product) AS product_name,
	flat.category,
	flat.quantity,
	flat.unit_price
FROM staging.flat_sales AS flat
CROSS JOIN LATERAL regexp_split_to_table(flat.product_name, '\s*,\s*') AS split(product);
