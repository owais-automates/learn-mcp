-- Step 5, migration 1: the flat sales spreadsheet.
--
-- One row per order line, exactly as it arrived from the client: the
-- customer's name, email and city and the product's name, category and
-- price are repeated on every row. A few rows put several products in one
-- cell ("Thermal label printer, Barcode scanner"), which is a repeating
-- group. This is the "before" design that migrations 2 to 4 normalize.
--
-- Every business row carries org_id, the company (tenant) that owns it.
-- The demo rows belong to a made-up company called 'demo-company'; the
-- seed script (scripts/seed.mjs) copies them into a real company.

CREATE SCHEMA IF NOT EXISTS staging;

CREATE TABLE staging.flat_sales (
	org_id         TEXT           NOT NULL,
	order_id       TEXT           NOT NULL,
	order_date     DATE           NOT NULL,
	customer_name  TEXT           NOT NULL,
	customer_email TEXT           NOT NULL,
	customer_city  TEXT           NOT NULL,
	product_name   TEXT           NOT NULL,
	category       TEXT           NOT NULL,
	quantity       INTEGER        NOT NULL,
	unit_price     NUMERIC(12, 2) NOT NULL
);

INSERT INTO staging.flat_sales
	(org_id, order_id, order_date, customer_name, customer_email, customer_city, product_name, category, quantity, unit_price)
VALUES
	('demo-company', 'o-1001', '2025-12-03', 'Acme Traders', 'acme@acetraders.pk', 'Karachi', 'Thermal label printer', 'Printers', 2, 18500.00),
	('demo-company', 'o-1001', '2025-12-03', 'Acme Traders', 'acme@acetraders.pk', 'Karachi', 'Barcode scanner', 'Scanners', 1, 7500.00),
	('demo-company', 'o-1002', '2025-12-18', 'Bluebird Retail', 'ops@bluebird.pk', 'Lahore', 'Shelving unit', 'Storage', 4, 9800.00),
	('demo-company', 'o-1003', '2026-01-09', 'Acme Traders', 'acme@acetraders.pk', 'Karachi', 'Receipt printer', 'Printers', 1, 12000.00),
	('demo-company', 'o-1004', '2026-01-22', 'Chenab Distributors', 'hello@chenab.pk', 'Faisalabad', 'Pallet rack', 'Storage', 2, 24000.00),
	('demo-company', 'o-1004', '2026-01-22', 'Chenab Distributors', 'hello@chenab.pk', 'Faisalabad', 'Handheld scanner', 'Scanners', 3, 5200.00),
	('demo-company', 'o-1005', '2026-02-05', 'Bluebird Retail', 'ops@bluebird.pk', 'Lahore', 'Barcode scanner', 'Scanners', 2, 7500.00),
	('demo-company', 'o-1006', '2026-02-19', 'Delta Wholesale', 'sales@deltawholesale.pk', 'Islamabad', 'Thermal label printer', 'Printers', 1, 18500.00),
	('demo-company', 'o-1006', '2026-02-19', 'Delta Wholesale', 'sales@deltawholesale.pk', 'Islamabad', 'Shelving unit', 'Storage', 2, 9800.00),
	('demo-company', 'o-1007', '2026-03-02', 'Acme Traders', 'acme@acetraders.pk', 'Karachi', 'Handheld scanner, Barcode scanner', 'Scanners', 1, 5200.00),
	('demo-company', 'o-1008', '2026-03-17', 'Eastern Supply Co', 'orders@easternsupply.pk', 'Peshawar', 'Receipt printer', 'Printers', 3, 12000.00),
	('demo-company', 'o-1009', '2026-04-08', 'Bluebird Retail', 'ops@bluebird.pk', 'Lahore', 'Pallet rack', 'Storage', 1, 24000.00),
	('demo-company', 'o-1010', '2026-04-21', 'Chenab Distributors', 'hello@chenab.pk', 'Faisalabad', 'Shelving unit', 'Storage', 6, 9800.00),
	('demo-company', 'o-1011', '2026-05-06', 'Acme Traders', 'acme@acetraders.pk', 'Lahore', 'Thermal label printer', 'Printers', 1, 18500.00),
	('demo-company', 'o-1012', '2026-05-19', 'Delta Wholesale', 'sales@deltawholesale.pk', 'Islamabad', 'Barcode scanner', 'Scanners', 4, 7500.00),
	('demo-company', 'o-1013', '2026-06-03', 'Eastern Supply Co', 'orders@easternsupply.pk', 'Peshawar', 'Thermal label printer, Receipt printer', 'Printers', 1, 18500.00),
	('demo-company', 'o-1014', '2026-06-16', 'Bluebird Retail', 'ops@bluebird.pk', 'Lahore', 'Handheld scanner', 'Scanners', 2, 5200.00),
	('demo-company', 'o-1015', '2026-07-01', 'Acme Traders', 'acme@acetraders.pk', 'Karachi', 'Pallet rack', 'Storage', 1, 24000.00),
	('demo-company', 'o-1016', '2026-07-14', 'Chenab Distributors', 'hello@chenab.pk', 'Faisalabad', 'Barcode scanner', 'Scanners', 3, 7500.00),
	('demo-company', 'o-1016', '2026-07-14', 'Chenab Distributors', 'hello@chenab.pk', 'Faisalabad', 'Shelving unit', 'Storage', 1, 9800.00),
	('demo-company', 'o-1017', '2026-08-04', 'Delta Wholesale', 'sales@deltawholesale.pk', 'Islamabad', 'Receipt printer', 'Printers', 2, 12000.00),
	('demo-company', 'o-1018', '2026-08-19', 'Eastern Supply Co', 'orders@easternsupply.pk', 'Peshawar', 'Handheld scanner', 'Scanners', 5, 5200.00),
	('demo-company', 'o-1019', '2026-09-02', 'Bluebird Retail', 'ops@bluebird.pk', 'Lahore', 'Thermal label printer', 'Printers', 2, 18500.00),
	('demo-company', 'o-1020', '2026-09-15', 'Acme Traders', 'acme@acetraders.pk', 'Karachi', 'Barcode scanner, Shelving unit', 'Scanners', 1, 7500.00),
	('demo-company', 'o-1021', '2026-10-01', 'Chenab Distributors', 'hello@chenab.pk', 'Faisalabad', 'Pallet rack', 'Storage', 1, 24000.00),
	('demo-company', 'o-1022', '2026-10-20', 'Delta Wholesale', 'sales@deltawholesale.pk', 'Islamabad', 'Handheld scanner', 'Scanners', 2, 5200.00),
	('demo-company', 'o-1023', '2026-11-05', 'Eastern Supply Co', 'orders@easternsupply.pk', 'Peshawar', 'Shelving unit', 'Storage', 3, 9800.00),
	('demo-company', 'o-1024', '2026-11-18', 'Bluebird Retail', 'ops@bluebird.pk', 'Lahore', 'Receipt printer', 'Printers', 1, 12000.00);
