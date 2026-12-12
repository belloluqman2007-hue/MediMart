import type { Migration } from './migrations';

const immutable = (table: string) =>
  ['UPDATE', 'DELETE'].map(
    (operation) =>
      `CREATE TRIGGER ${table}_no_${operation} BEFORE ${operation} ON ${table} BEGIN SELECT RAISE(ABORT, '${table} is append-only'); END`,
  );

export const operations: Migration = {
  version: 16,
  name: 'business_operations',
  statements: [
    `ALTER TABLE sales ADD COLUMN pricing TEXT NOT NULL DEFAULT 'retail' CHECK(pricing IN ('retail','wholesale'))`,
    `ALTER TABLE customers ADD COLUMN wholesale_discount INTEGER CHECK(wholesale_discount BETWEEN 0 AND 99)`,
    `CREATE TABLE wholesale_prices(product_id TEXT NOT NULL REFERENCES products(id),unit_id TEXT NOT NULL REFERENCES units(id),factor INTEGER NOT NULL CHECK(factor>0),price INTEGER NOT NULL CHECK(price>0),minimum INTEGER NOT NULL CHECK(minimum>0),PRIMARY KEY(product_id,unit_id)) STRICT`,
    `CREATE TABLE customer_deposits(id TEXT PRIMARY KEY,customer_id TEXT NOT NULL REFERENCES customers(id),amount INTEGER NOT NULL CHECK(amount>0),method TEXT NOT NULL CHECK(method IN ('cash','bank_transfer','pos_terminal')),reference TEXT, recorded_by TEXT NOT NULL REFERENCES users(id),created_at TEXT NOT NULL) STRICT`,
    `CREATE INDEX deposits_customer ON customer_deposits(customer_id)`,
    `ALTER TABLE sale_payments ADD COLUMN deposit_id TEXT REFERENCES customer_deposits(id)`,
    `CREATE INDEX used_deposits ON sale_payments(deposit_id)`,
    `CREATE VIEW available_deposits AS SELECT d.*,d.amount-COALESCE((SELECT SUM(net_amount_kobo) FROM sale_payments WHERE deposit_id=d.id),0) AS remaining FROM customer_deposits d`,
    `CREATE TABLE payment_corrections(id TEXT PRIMARY KEY,payment_id TEXT NOT NULL REFERENCES sale_payments(id),method TEXT NOT NULL CHECK(method IN ('cash','bank_transfer','pos_terminal')),reason TEXT NOT NULL,recorded_by TEXT NOT NULL REFERENCES users(id),created_at TEXT NOT NULL) STRICT`,
    `CREATE INDEX corrections_payment ON payment_corrections(payment_id)`,
    `CREATE VIEW effective_payments AS SELECT p.id,p.sale_id,p.operation_id,p.payment_kind,COALESCE((SELECT method FROM payment_corrections WHERE payment_id=p.id ORDER BY rowid DESC LIMIT 1),p.method) method,p.tendered_kobo,p.change_kobo,p.net_amount_kobo,p.reference,p.recorded_by,p.device_id,p.created_at,p.deposit_id FROM sale_payments p`,
    `CREATE VIEW cash_events AS SELECT id,sale_id,payment_kind,method,net_amount_kobo,reference,created_at FROM effective_payments WHERE deposit_id IS NULL UNION ALL SELECT id,NULL,'sale_payment',method,amount,reference,created_at FROM customer_deposits`,
    `CREATE TABLE purchase_returns(id TEXT PRIMARY KEY,item_id TEXT NOT NULL REFERENCES goods_receipt_items(id),quantity INTEGER NOT NULL CHECK(quantity>0),amount INTEGER NOT NULL CHECK(amount>=0),reason TEXT NOT NULL,movement_id TEXT NOT NULL REFERENCES stock_movements(id),recorded_by TEXT NOT NULL REFERENCES users(id),created_at TEXT NOT NULL) STRICT`,
    `CREATE INDEX returns_item ON purchase_returns(item_id)`,
    `CREATE VIEW net_receipt_items AS SELECT i.*,COALESCE((SELECT SUM(amount) FROM purchase_returns WHERE item_id=i.id),0) returned_cost,COALESCE((SELECT SUM(quantity) FROM purchase_returns WHERE item_id=i.id),0) returned_quantity FROM goods_receipt_items i`,
    ...immutable('purchase_returns'),
    ...immutable('payment_corrections'),
    ...immutable('customer_deposits'),
  ],
};
