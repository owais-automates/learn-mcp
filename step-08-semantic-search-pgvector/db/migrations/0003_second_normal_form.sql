-- Step 5, migration 3: second normal form (2NF).
--
-- 2NF rule: in a table with a composite key, every other column depends on
-- the whole key, not just part of it.
--
-- What breaks it: sales_1nf's key is (org_id, order_id, product_name).
--   * order_date, customer_name, customer_email and customer_city depend
--     on order_id alone, not on the product.
--   * category and unit_price depend on product_name alone, not on the order.
--
-- Fix: split the table along the parts of the key.
--   * staging.orders_2nf keeps the facts about the order.
--   * staging.lines_2nf keeps the facts about the product on the order.

CREATE TABLE staging.orders_2nf (
	org_id         TEXT NOT NULL,
	order_id       TEXT NOT NULL,
	order_date     DATE NOT NULL,
	customer_name  TEXT NOT NULL,
	customer_email TEXT NOT NULL,
	customer_city  TEXT NOT NULL,
	PRIMARY KEY (org_id, order_id)
);

INSERT INTO staging.orders_2nf (org_id, order_id, order_date, customer_name, customer_email, customer_city)
SELECT DISTINCT ON (org_id, order_id)
	org_id, order_id, order_date, customer_name, customer_email, customer_city
FROM staging.sales_1nf
ORDER BY org_id, order_id;

CREATE TABLE staging.lines_2nf (
	org_id       TEXT           NOT NULL,
	order_id     TEXT           NOT NULL,
	product_name TEXT           NOT NULL,
	category     TEXT           NOT NULL,
	quantity     INTEGER        NOT NULL,
	unit_price   NUMERIC(12, 2) NOT NULL,
	PRIMARY KEY (org_id, order_id, product_name)
);

INSERT INTO staging.lines_2nf (org_id, order_id, product_name, category, quantity, unit_price)
SELECT org_id, order_id, product_name, category, quantity, unit_price
FROM staging.sales_1nf;
