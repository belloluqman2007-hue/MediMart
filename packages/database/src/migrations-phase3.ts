import type { Migration } from './migrations';
import { optionalUuid, timestamp, uuid } from './schema-helpers';

/**
 * Phase 3 schema: branches, per-branch stock, controlled stock transfers, and multi-target
 * backup bookkeeping.
 *
 * Released migrations v1–v16 are never edited. Everything here is additive except the
 * `stock_movements` rebuild in v18, which follows the exact pattern migration v7 used: create a
 * new table, copy every row, drop the old table, rename, then recreate the indexes and
 * append-only triggers. Foreign-key enforcement is suspended for the run (`requiresForeignKeysOff`)
 * and `PRAGMA foreign_key_check` must still pass before the transaction commits.
 *
 * Backward compatibility rules honoured by this plan:
 * - A default branch ("Main Branch") is seeded and every existing sale, movement and balance is
 *   backfilled to it, so no pre-existing row loses its meaning and no query that ignores branches
 *   sees a NULL it did not see before.
 * - `stock_balances` stays the single global per-product row (the sum across branches), so every
 *   Phase 1–2 join keeps working unchanged. `branch_stock_balances` holds the per-branch detail
 *   and is maintained by the same service code that writes the global row.
 * - New permissions are inserted with fixed IDs and granted through `INSERT OR IGNORE`, so
 *   running this on an existing database never re-grants or escalates anything unexpectedly.
 */

/** Deterministic id of the seeded default branch — referenced by backfills below. */
export const DEFAULT_BRANCH_ID = '61000000-0000-4000-8000-000000000001';

const audited = `created_at ${timestamp}, updated_at ${timestamp}`;

/** Phase 3 capability codes, inserted with fixed ids so the plan is deterministic. */
const phase3Permissions: readonly { id: string; code: string; description: string }[] = [
  {
    id: '4a000000-0000-4000-8000-000000000301',
    code: 'branches.view',
    description: 'branches: See branches and their stock',
  },
  {
    id: '4a000000-0000-4000-8000-000000000302',
    code: 'branches.manage',
    description: 'branches: Create and edit branches and assign staff to them',
  },
  {
    id: '4a000000-0000-4000-8000-000000000303',
    code: 'stock.transfer.view',
    description: 'stock.transfer: See stock transfers between branches',
  },
  {
    id: '4a000000-0000-4000-8000-000000000304',
    code: 'stock.transfer.create',
    description: 'stock.transfer: Send stock to another branch',
  },
  {
    id: '4a000000-0000-4000-8000-000000000305',
    code: 'stock.transfer.receive',
    description: 'stock.transfer: Receive transferred stock into a branch',
  },
];

/** Role grants. Owners and administrators hold every Phase 3 capability; shop roles get what their
 * day-to-day work needs. Cashiers and healthcare professionals receive no branch administration. */
const phase3Grants: readonly { id: string; role: string; permission: string }[] = [
  ...[
    'branches.view',
    'branches.manage',
    'stock.transfer.view',
    'stock.transfer.create',
    'stock.transfer.receive',
  ].map((permission, index) => ({
    id: `40000000-0000-4000-8000-00000000031${index}`,
    role: 'owner',
    permission,
  })),
  ...[
    'branches.view',
    'branches.manage',
    'stock.transfer.view',
    'stock.transfer.create',
    'stock.transfer.receive',
  ].map((permission, index) => ({
    id: `40000000-0000-4000-8000-00000000032${index}`,
    role: 'administrator',
    permission,
  })),
  ...[
    'branches.view',
    'stock.transfer.view',
    'stock.transfer.create',
    'stock.transfer.receive',
  ].map((permission, index) => ({
    id: `40000000-0000-4000-8000-00000000033${index}`,
    role: 'manager',
    permission,
  })),
  ...['branches.view', 'stock.transfer.view'].map((permission, index) => ({
    id: `40000000-0000-4000-8000-00000000034${index}`,
    role: 'pharmacist',
    permission,
  })),
  ...[
    'branches.view',
    'stock.transfer.view',
    'stock.transfer.create',
    'stock.transfer.receive',
  ].map((permission, index) => ({
    id: `40000000-0000-4000-8000-00000000035${index}`,
    role: 'storekeeper',
    permission,
  })),
];

const branchesCore: Migration = {
  version: 17,
  name: 'branches_transfers_and_backup_targets',
  statements: [
    // --- Branches ----------------------------------------------------------------------
    `CREATE TABLE branches (
      ${uuid('id')} PRIMARY KEY,
      code TEXT NOT NULL COLLATE NOCASE UNIQUE CHECK (length(code) BETWEEN 2 AND 20),
      name TEXT NOT NULL COLLATE NOCASE CHECK (length(name) BETWEEN 2 AND 120),
      location TEXT CHECK (location IS NULL OR length(location) <= 200),
      phone TEXT CHECK (phone IS NULL OR length(phone) <= 40),
      email TEXT COLLATE NOCASE CHECK (email IS NULL OR length(email) <= 254),
      notes TEXT CHECK (notes IS NULL OR length(notes) <= 500),
      is_default INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0,1)),
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','inactive')),
      created_by TEXT REFERENCES users(id) ON DELETE RESTRICT,
      ${audited}
    ) STRICT`,
    // Exactly one default branch, decided by migration and enforced from then on.
    `INSERT INTO branches (id,code,name,location,is_default,status)
      VALUES ('${DEFAULT_BRANCH_ID}','MAIN','Main Branch',NULL,1,'active')`,
    `CREATE TRIGGER branches_default_immutable BEFORE UPDATE OF is_default ON branches
      WHEN NEW.is_default != OLD.is_default
      BEGIN SELECT RAISE(ABORT, 'the default branch cannot be changed'); END`,
    'CREATE INDEX idx_branches_status ON branches(status, name)',

    // --- Staff assignment to branches ---------------------------------------------------
    `CREATE TABLE branch_assignments (
      ${uuid('id')} PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
      branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
      assigned_by TEXT REFERENCES users(id) ON DELETE RESTRICT,
      created_at ${timestamp},
      UNIQUE (user_id, branch_id)
    ) STRICT`,
    'CREATE INDEX idx_branch_assignments_user ON branch_assignments(user_id)',
    'CREATE INDEX idx_branch_assignments_branch ON branch_assignments(branch_id)',
    `CREATE TRIGGER branch_assignments_no_delete BEFORE DELETE ON branch_assignments
      BEGIN SELECT RAISE(ABORT, 'branch assignments are append-only'); END`,

    // --- Per-branch stock balances ------------------------------------------------------
    // The global `stock_balances` row remains the sum across branches; this table carries the
    // per-branch detail that transfers move between locations. Seeded so every product that has
    // stock today belongs to the default branch.
    `CREATE TABLE branch_stock_balances (
      branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
      product_id TEXT NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
      quantity INTEGER NOT NULL DEFAULT 0 CHECK (typeof(quantity) = 'integer' AND quantity >= 0),
      version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
      updated_at ${timestamp},
      PRIMARY KEY (branch_id, product_id)
    ) STRICT`,
    'CREATE INDEX idx_branch_balances_product ON branch_stock_balances(product_id)',
    // The table was just created, so a plain INSERT SELECT is safe (and avoids the
    // INSERT-SELECT/UPSERT parsing ambiguity SQLite documents for this shape).
    `INSERT INTO branch_stock_balances (branch_id, product_id, quantity, version, updated_at)
      SELECT '${DEFAULT_BRANCH_ID}', product_id, quantity, version, updated_at FROM stock_balances`,

    // --- Sales are stamped with the branch they were recorded at -------------------------
    'ALTER TABLE sales ADD COLUMN branch_id TEXT REFERENCES branches(id)',
    `UPDATE sales SET branch_id = '${DEFAULT_BRANCH_ID}' WHERE branch_id IS NULL`,
    'CREATE INDEX idx_sales_branch ON sales(branch_id, created_at, id)',

    // --- Stock transfers ----------------------------------------------------------------
    // Stock only moves when the transfer is properly received: the sending branch is deducted
    // and the receiving branch credited in the same transaction that flips the status.
    `CREATE TABLE stock_transfers (
      ${uuid('id')} PRIMARY KEY,
      reference TEXT NOT NULL COLLATE NOCASE UNIQUE CHECK (length(reference) BETWEEN 3 AND 40),
      from_branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
      to_branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','in_transit','received','cancelled')),
      note TEXT CHECK (note IS NULL OR length(note) <= 500),
      created_by TEXT REFERENCES users(id) ON DELETE RESTRICT,
      created_at ${timestamp},
      dispatched_at TEXT,
      dispatched_by TEXT REFERENCES users(id) ON DELETE RESTRICT,
      received_at TEXT,
      received_by TEXT REFERENCES users(id) ON DELETE RESTRICT,
      cancelled_at TEXT,
      cancelled_by TEXT REFERENCES users(id) ON DELETE RESTRICT,
      CHECK (from_branch_id != to_branch_id),
      CHECK (
        (status = 'pending' AND dispatched_at IS NULL AND received_at IS NULL AND cancelled_at IS NULL) OR
        (status = 'in_transit' AND dispatched_at IS NOT NULL AND received_at IS NULL AND cancelled_at IS NULL) OR
        (status = 'received' AND dispatched_at IS NOT NULL AND received_at IS NOT NULL AND cancelled_at IS NULL) OR
        (status = 'cancelled' AND cancelled_at IS NOT NULL AND received_at IS NULL)
      )
    ) STRICT`,
    'CREATE INDEX idx_transfers_status ON stock_transfers(status, created_at)',
    'CREATE INDEX idx_transfers_from ON stock_transfers(from_branch_id, created_at)',
    'CREATE INDEX idx_transfers_to ON stock_transfers(to_branch_id, created_at)',
    // Identity and direction are fixed at creation; only the status machine may advance.
    `CREATE TRIGGER stock_transfers_identity_immutable BEFORE UPDATE OF id,reference,from_branch_id,to_branch_id,created_by,created_at ON stock_transfers
      BEGIN SELECT RAISE(ABORT, 'transfer identity is immutable'); END`,
    `CREATE TABLE stock_transfer_items (
      ${uuid('id')} PRIMARY KEY,
      transfer_id TEXT NOT NULL REFERENCES stock_transfers(id) ON DELETE RESTRICT,
      product_id TEXT NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
      batch_id TEXT REFERENCES product_batches(id) ON DELETE RESTRICT,
      quantity INTEGER NOT NULL CHECK (typeof(quantity) = 'integer' AND quantity > 0),
      created_at ${timestamp}
    ) STRICT`,
    'CREATE INDEX idx_transfer_items_transfer ON stock_transfer_items(transfer_id)',
    // Requested quantities never change after the transfer exists; corrections are a new transfer.
    `CREATE TRIGGER stock_transfer_items_no_update BEFORE UPDATE ON stock_transfer_items
      BEGIN SELECT RAISE(ABORT, 'transfer items are append-only'); END`,
    `CREATE TRIGGER stock_transfer_items_no_delete BEFORE DELETE ON stock_transfer_items
      BEGIN SELECT RAISE(ABORT, 'transfer items are append-only'); END`,

    // --- Backup runs: status, date and errors for every destination ----------------------
    `CREATE TABLE backup_runs (
      ${uuid('id')} PRIMARY KEY,
      target TEXT NOT NULL CHECK (target IN ('local','cloud','usb')),
      kind TEXT NOT NULL CHECK (kind IN ('manual','automatic')),
      status TEXT NOT NULL CHECK (status IN ('completed','failed')),
      file_name TEXT CHECK (file_name IS NULL OR length(file_name) BETWEEN 3 AND 200),
      size_bytes INTEGER CHECK (size_bytes IS NULL OR (typeof(size_bytes) = 'integer' AND size_bytes >= 0)),
      checksum TEXT CHECK (checksum IS NULL OR length(checksum) = 64),
      verified INTEGER NOT NULL DEFAULT 0 CHECK (verified IN (0,1)),
      error_code TEXT CHECK (error_code IS NULL OR length(error_code) <= 64),
      error_message TEXT CHECK (error_message IS NULL OR length(error_message) <= 500),
      note TEXT CHECK (note IS NULL OR length(note) <= 200),
      created_by TEXT REFERENCES users(id) ON DELETE RESTRICT,
      started_at ${timestamp},
      finished_at TEXT
    ) STRICT`,
    'CREATE INDEX idx_backup_runs_target ON backup_runs(target, started_at DESC)',

    // --- Cloud and USB backup settings ---------------------------------------------------
    'ALTER TABLE backup_settings ADD COLUMN cloud_enabled INTEGER NOT NULL DEFAULT 0 CHECK (cloud_enabled IN (0,1))',
    'ALTER TABLE backup_settings ADD COLUMN cloud_url TEXT',
    'ALTER TABLE backup_settings ADD COLUMN cloud_token TEXT',
    `ALTER TABLE backup_settings ADD COLUMN cloud_interval_hours INTEGER NOT NULL DEFAULT 24
      CHECK (cloud_interval_hours BETWEEN 1 AND 168)`,
    'ALTER TABLE backup_settings ADD COLUMN cloud_last_run_at TEXT',
    'ALTER TABLE backup_settings ADD COLUMN usb_directory TEXT',
    'ALTER TABLE backup_settings ADD COLUMN usb_last_run_at TEXT',

    // --- Phase 3 capabilities -------------------------------------------------------------
    ...phase3Permissions.map(
      (permission) =>
        `INSERT OR IGNORE INTO permissions (id,code,description) VALUES ('${permission.id}','${permission.code}','${permission.description}')`,
    ),
    ...phase3Grants.map(
      (grant) => `INSERT OR IGNORE INTO role_permissions (id,role_id,permission_id)
      SELECT '${grant.id}', r.id, p.id FROM roles r, permissions p
      WHERE r.code='${grant.role}' AND p.code='${grant.permission}'`,
    ),
  ],
};

// --- Migration 18: stock_movements rebuild -------------------------------------------------
const movementTypesV18 = `'opening_stock','stock_received','adjustment_increase','adjustment_decrease','damaged','expired','correction','sale','sale_void','sale_return','transfer_out','transfer_in'`;
const decreaseOnlyV18 = `'adjustment_decrease','damaged','expired','sale','transfer_out'`;
const increaseOnlyV18 = `'opening_stock','stock_received','adjustment_increase','sale_void','sale_return','transfer_in'`;

const stockMovementColumnsV18 = [
  'id',
  'operation_id',
  'operation_fingerprint',
  'product_id',
  'batch_id',
  'movement_type',
  'quantity',
  'previous_balance',
  'new_balance',
  'unit_cost_kobo',
  'reason',
  'reference_id',
  'supplier_id',
  'user_id',
  'device_id',
  'created_at',
  'branch_id',
].join(',');

const hexFingerprint = (column: string) =>
  `${column} TEXT CHECK (${column} IS NULL OR (length(${column}) = 64 AND ${column} NOT GLOB '*[^0-9a-f]*'))`;

const stockMovementsRebuiltV18 = `CREATE TABLE stock_movements_v18 (
      ${uuid('id')} PRIMARY KEY,
      ${optionalUuid('operation_id')} UNIQUE,
      ${hexFingerprint('operation_fingerprint')},
      product_id TEXT NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
      batch_id TEXT REFERENCES product_batches(id) ON DELETE RESTRICT,
      movement_type TEXT NOT NULL CHECK (movement_type IN (${movementTypesV18})),
      quantity INTEGER NOT NULL CHECK (typeof(quantity) = 'integer' AND quantity != 0),
      previous_balance INTEGER NOT NULL CHECK (typeof(previous_balance) = 'integer' AND previous_balance >= 0),
      new_balance INTEGER NOT NULL CHECK (typeof(new_balance) = 'integer' AND new_balance >= 0),
      unit_cost_kobo INTEGER CHECK (unit_cost_kobo IS NULL OR (typeof(unit_cost_kobo) = 'integer' AND unit_cost_kobo >= 0 AND unit_cost_kobo <= 1000000000000)),
      reason TEXT NOT NULL CHECK (length(reason) BETWEEN 1 AND 500),
      reference_id TEXT CHECK (reference_id IS NULL OR length(reference_id) <= 64),
      supplier_id TEXT REFERENCES suppliers(id) ON DELETE RESTRICT,
      user_id TEXT REFERENCES users(id) ON DELETE RESTRICT,
      device_id TEXT REFERENCES devices(id) ON DELETE RESTRICT,
      created_at ${timestamp},
      branch_id TEXT REFERENCES branches(id),
      CHECK (new_balance = previous_balance + quantity),
      CHECK ((movement_type IN (${decreaseOnlyV18}) AND quantity < 0) OR (movement_type IN (${increaseOnlyV18}) AND quantity > 0) OR movement_type = 'correction')
    ) STRICT`;

const movementLedgerBranch: Migration = {
  version: 18,
  name: 'stock_movements_branch_and_transfer_types',
  requiresForeignKeysOff: true,
  statements: [
    // Rebuild with the branch stamp and the transfer ledger types, preserving every row.
    stockMovementsRebuiltV18,
    `INSERT INTO stock_movements_v18 (${stockMovementColumnsV18})
      SELECT ${stockMovementColumnsV18.replace('branch_id', `'${DEFAULT_BRANCH_ID}'`)} FROM stock_movements`,
    'DROP TABLE stock_movements',
    'ALTER TABLE stock_movements_v18 RENAME TO stock_movements',
    'CREATE INDEX idx_movements_product_created ON stock_movements(product_id, created_at, id)',
    'CREATE INDEX idx_movements_created ON stock_movements(created_at, id)',
    'CREATE INDEX idx_movements_batch ON stock_movements(batch_id, created_at)',
    'CREATE INDEX idx_movements_type ON stock_movements(movement_type, created_at)',
    'CREATE INDEX idx_movements_supplier ON stock_movements(supplier_id, created_at)',
    'CREATE INDEX idx_movements_branch ON stock_movements(branch_id, created_at, id)',
    `CREATE TRIGGER stock_movements_no_update BEFORE UPDATE ON stock_movements BEGIN SELECT RAISE(ABORT, 'stock movements are append-only'); END`,
    `CREATE TRIGGER stock_movements_no_delete BEFORE DELETE ON stock_movements BEGIN SELECT RAISE(ABORT, 'stock movements are append-only'); END`,
  ],
};

export const phase3Migrations: readonly Migration[] = [branchesCore, movementLedgerBranch];
