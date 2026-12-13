https://learn-mcp-step-05.owais-automates.workers.dev/mcp

# Step 05: Relational Databases and Normal Forms with Neon

The step 4 server, now backed by Neon Postgres for business data (D1 still holds auth only). The KV notes tools are gone; three read-only sales tools replace them.

## What is where

| Data | Store | Why |
| --- | --- | --- |
| Users, sessions, organizations, memberships, OAuth clients | Cloudflare D1 (`learn-mcp-step-05-auth`, id `f82c07cd-9dda-4e11-bb7c-000227af1a0b`) | Auth data only, as in step 4 |
| Customers, categories, products, orders, order items, and the staging tables they came from | Neon Postgres, branch `step-05` (project `learn-mcp`) | Business records, the source of truth |

The Worker reaches Neon with `pg` (node-postgres) through the `DATABASE_URL` secret. Every `Client` gets an error listener, so a dropped connection is logged instead of crashing the request as an unhandled error (`src/db.ts`).

## Migrations

`db/migrations/` holds the numbered SQL files; `npm run db:migrate` applies them in order and records each one in `schema_migrations`, so a file never runs twice. One transaction per file: a migration either fully applies or leaves the database as it was.

1. `0001_flat_sales.sql` - `staging.flat_sales`, the messy spreadsheet: one row per order line, customer details and product details repeated, some cells holding several products.
2. `0002_first_normal_form.sql` - 1NF.
3. `0003_second_normal_form.sql` - 2NF.
4. `0004_third_normal_form.sql` - 3NF, the final design, with constraints and demo data.

`npm run db:seed -- <org-id>` copies the demo company's data into your own company (`ON CONFLICT DO NOTHING`, so it is safe to run twice).

## The normalization walkthrough

### The flat table

`staging.flat_sales(org_id, order_id, order_date, customer_name, customer_email, customer_city, product_name, category, quantity, unit_price)`.

Its anomalies:

- **Update anomaly:** Acme Traders appears with city Karachi on most rows and Lahore on one. Fixing the move means finding every row, and one missed row keeps the old city forever.
- **Insert anomaly:** a customer cannot be recorded without an order. There is nowhere to put a customer who has not bought yet.
- **Delete anomaly:** deleting a customer's last order deletes the customer too - their name and email lived only on the order rows.

### 1NF: one value per cell, no repeating groups

Rule: each cell holds exactly one value, and there are no repeating groups.

Breaking columns: `product_name` (and with it `category` and `unit_price`) holds values like `'Handheld scanner, Barcode scanner'`. The row's price belongs to only one of them, so the row cannot even say which.

Fix (`0002_first_normal_form.sql`): split the cell on commas into `staging.sales_1nf`, keyed by `(org_id, order_id, product_name)`. The split lines keep the row's price, because the spreadsheet lost the true one - a human has to correct them, and the normalized design makes that possible.

### 2NF: every fact depends on the whole key

Rule: in a table with a composite key, every other column depends on the whole key, not part of it.

Breaking columns in `sales_1nf`, whose key is `(org_id, order_id, product_name)`:

- `order_date`, `customer_name`, `customer_email`, `customer_city` depend on `order_id` alone.
- `category`, `unit_price` depend on `product_name` alone.

Fix (`0003_second_normal_form.sql`): `staging.orders_2nf(org_id, order_id, order_date, customer_name, customer_email, customer_city)` and `staging.lines_2nf(org_id, order_id, product_name, category, quantity, unit_price)`.

### 3NF: no fact depends on another non-key column

Rule: no non-key column depends on another non-key column. Each fact is stored once, in the table it describes.

Breaking dependencies:

- customer details depend on the customer, not on the order;
- `category` depends on the product, not on the order line;
- `unit_price` also depends on the product, but see below.

Fix (`0004_third_normal_form.sql`): `customers`, `categories`, `products`, `orders`, `order_items`.

- The city contradiction is resolved once: the customer keeps the city from their most recent order, and `UNIQUE (org_id, email)` makes a second city impossible.
- The multi-product cell put Shelving unit under "Scanners" once; `mode()` picks the category that appears most often, and a human can fix one row afterwards.
- Every key starts with `org_id`, and every foreign key includes it: `FOREIGN KEY (org_id, customer_id) REFERENCES customers (org_id, customer_id)`. A row can never point at another company's row.
- Constraints: `NOT NULL`, `UNIQUE (org_id, email)`, `UNIQUE (org_id, name)`, `CHECK (unit_price >= 0)`, `CHECK (quantity > 0)`.

### The copy we keep on purpose

`order_items.unit_price` duplicates `products.unit_price` - a deliberate break from 3NF. The price the customer paid is a fact about the sale. If the catalog price changes tomorrow, last year's invoices must not change with it. The catalog price answers "what does it cost now"; the order line answers "what did this sale cost".

## ER diagram

```mermaid
erDiagram
    CUSTOMERS ||--o{ ORDERS : places
    ORDERS ||--|{ ORDER_ITEMS : contains
    PRODUCTS ||--o{ ORDER_ITEMS : "is sold as"
    CATEGORIES ||--o{ PRODUCTS : groups

    CUSTOMERS {
        text org_id PK
        text customer_id PK
        text name
        text email
        text city
    }
    CATEGORIES {
        text org_id PK
        text category_id PK
        text name
    }
    PRODUCTS {
        text org_id PK
        text product_id PK
        text category_id FK
        text name
        numeric unit_price
    }
    ORDERS {
        text org_id PK
        text order_id PK
        text customer_id FK
        date ordered_on
    }
    ORDER_ITEMS {
        text org_id PK
        text order_id PK
        text product_id PK
        int quantity
        numeric unit_price "copy on purpose"
    }
```

## The tools

- `describe_schema` - tables, columns, primary keys and foreign keys, from `information_schema` and `pg_constraint`. Deliberately no sample rows and no indexes: the model needs the shape, not the contents.
- `answer_business_question` - an enum of ten named questions (`monthly_revenue`, `top_products`, `best_customers`, `revenue_by_category`, `average_order_value`, `orders_per_customer`, `sales_by_city`, `monthly_order_count`, `repeat_customers`, `product_units_sold`). Each is fixed SQL with `$1` for the company. The model picks a name; it never writes SQL.
- `compare_designs` - runs one question against `staging.flat_sales` and the normalized tables and lists where they disagree (`revenue_by_product`, `revenue_by_customer`, `customer_cities`).

All three set `readOnlyHint: true`, and all SQL is scoped by `org_id = $1`, the company from the verified token.

## Evidence

| Check | Result |
| --- | --- |
| `npm run typecheck` | Pass, no type errors in 12 files |
| `npm test` | 10/10 pass (CIMD checks, routing, 401 challenge, input schemas) |
| `npm run db:migrate` on the Neon `step-05` branch | 4 migrations applied, in order, once |
| Data loaded | 28 flat rows -> 5 customers, 3 categories, 6 products, 24 orders, 31 order items |
| `npm run db:seed -- <org-id>` | Copied the demo data into my company; the second run copies nothing |
| Deployed | `https://learn-mcp-step-05.owais-automates.workers.dev` (`/mcp`) |
| Claude (claude.ai) | Explained the schema, answered monthly revenue, top products and best customers, explained the two-city anomaly |
| ChatGPT | Described the schema, charted monthly revenue and ranked the customers |
| compare_designs | Flat table merges "Barcode scanner, Shelving unit" into one product and shows Acme in two cities; the normalized answers split the products and keep one city |

Screenshots: `claude.png`, `chatgpt.png`.

## Practice questions

Practice: 1 C, 2 A, 3 D, 4 B, 5 A, 6 C, 7 B, 8 D, 9 A, 10 C, 11 D, 12 C, 13 B, 14 B, 15 A.

## Reflection

What I learned: how the three normal forms each remove a specific kind of contradiction - repeating groups, half-key dependencies, and facts stored away from the table they describe - and how constraints in the schema protect data from every writer, not just the tools.

What was hard and how I got past it: designing the final keys so the company is in every key and every foreign key, and keeping the sale price on the order line while still joining the catalog; I got past it by writing the migrations one form at a time and checking the row counts after each one.

What I will learn next on my own: row-level security and Hyperdrive in step 6, so Postgres enforces the tenant boundary instead of every query remembering to filter.
