-- Step 5, migration 4: third normal form (3NF).
--
-- 3NF rule: no non-key column depends on another non-key column. Each fact
-- lives once, in the table it describes.
--
-- What breaks it in orders_2nf and lines_2nf:
--   * customer_name, customer_email and customer_city depend on the
--     customer, not on the order. (That is why Acme Traders shows two
--     cities: the same customer, written twice.)
--   * category depends on the product, not on the order line.
--   * unit_price depends on the product too, but see the note on
--     order_items.unit_price below: we keep a copy there on purpose.
--
-- Fix: customers, categories, products, orders and order_items, each row
-- owned by org_id, with the company in every key. A composite foreign key
-- that includes org_id means a row can never point at another company's row:
-- FOREIGN KEY (org_id, customer_id) REFERENCES customers (org_id, customer_id).

CREATE TABLE customers (
	org_id      TEXT NOT NULL,
	customer_id TEXT NOT NULL,
	name        TEXT NOT NULL,
	email       TEXT NOT NULL,
	city        TEXT NOT NULL,
	PRIMARY KEY (org_id, customer_id),
	UNIQUE (org_id, email)
);

CREATE TABLE categories (
	org_id      TEXT NOT NULL,
	category_id TEXT NOT NULL,
	name        TEXT NOT NULL,
	PRIMARY KEY (org_id, category_id),
	UNIQUE (org_id, name)
);

CREATE TABLE products (
	org_id      TEXT NOT NULL,
	product_id  TEXT NOT NULL,
	category_id TEXT NOT NULL,
	name        TEXT NOT NULL,
	unit_price  NUMERIC(12, 2) NOT NULL CHECK (unit_price >= 0),
	PRIMARY KEY (org_id, product_id),
	UNIQUE (org_id, name),
	FOREIGN KEY (org_id, category_id) REFERENCES categories (org_id, category_id)
);

CREATE TABLE orders (
	org_id      TEXT NOT NULL,
	order_id    TEXT NOT NULL,
	customer_id TEXT NOT NULL,
	ordered_on  DATE NOT NULL,
	PRIMARY KEY (org_id, order_id),
	FOREIGN KEY (org_id, customer_id) REFERENCES customers (org_id, customer_id)
);

CREATE TABLE order_items (
	org_id     TEXT NOT NULL,
	order_id   TEXT NOT NULL,
	product_id TEXT NOT NULL,
	quantity   INTEGER NOT NULL CHECK (quantity > 0),
	-- A copy on purpose: the price the customer paid is a fact about the
	-- sale. If the catalog price changes tomorrow, old invoices must not.
	-- This is a deliberate break from 3NF.
	unit_price NUMERIC(12, 2) NOT NULL CHECK (unit_price >= 0),
	PRIMARY KEY (org_id, order_id, product_id),
	FOREIGN KEY (org_id, order_id) REFERENCES orders (org_id, order_id),
	FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id)
);

-- Customers: one row per email. The flat sheet had Acme in two cities;
-- a human has to decide which is current. We keep the city from the most
-- recent order, and the UNIQUE (org_id, email) constraint makes the
-- duplication impossible from now on.
INSERT INTO customers (org_id, customer_id, name, email, city)
SELECT
	org_id,
	'c-' || dense_rank() OVER (ORDER BY customer_email) AS customer_id,
	customer_name,
	customer_email,
	customer_city
FROM (
	SELECT DISTINCT ON (org_id, customer_email)
		org_id, customer_email, customer_name, customer_city
	FROM staging.orders_2nf
	ORDER BY org_id, customer_email, order_date DESC
) AS latest;

-- Categories: one row per name.
INSERT INTO categories (org_id, category_id, name)
SELECT DISTINCT
	org_id,
	'cat-' || dense_rank() OVER (ORDER BY category) AS category_id,
	category
FROM staging.lines_2nf;

-- Products: one row per name. The multi-product cells put Shelving unit
-- under "Scanners" in one row, so the category is contradictory there;
-- mode() picks the value that appears most often, and a human can fix a
-- single row afterwards instead of hunting duplicates.
INSERT INTO products (org_id, product_id, category_id, name, unit_price)
SELECT
	facts.org_id,
	'p-' || dense_rank() OVER (ORDER BY facts.product_name) AS product_id,
	categories.category_id,
	facts.product_name,
	facts.unit_price
FROM (
	SELECT
		org_id,
		product_name,
		mode() WITHIN GROUP (ORDER BY category) AS category,
		mode() WITHIN GROUP (ORDER BY unit_price) AS unit_price
	FROM staging.lines_2nf
	GROUP BY org_id, product_name
) AS facts
JOIN categories
	ON categories.org_id = facts.org_id AND categories.name = facts.category;

-- Orders: the order facts, linked to their customer by email.
INSERT INTO orders (org_id, order_id, customer_id, ordered_on)
SELECT
	o.org_id,
	o.order_id,
	c.customer_id,
	o.order_date
FROM staging.orders_2nf AS o
JOIN customers AS c ON c.org_id = o.org_id AND c.email = o.customer_email;

-- Order lines: quantity and the sale price, linked to the product catalog.
INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
SELECT
	l.org_id,
	l.order_id,
	p.product_id,
	l.quantity,
	l.unit_price
FROM staging.lines_2nf AS l
JOIN products AS p ON p.org_id = l.org_id AND p.name = l.product_name;
