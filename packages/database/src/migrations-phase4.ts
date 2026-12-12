import type { Migration } from './migrations';
import { timestamp, uuid } from './schema-helpers';

/**
 * Phase 4 schema: hardware and advanced integration.
 *
 * Everything here is additive. Released migrations v1–v18 are never edited.
 *
 * What it adds, and the honest boundary of each part:
 *
 * 1. **Barcode assignments.** `products.barcode` stays the fast, unique console column that the POS
 *    lookup already reads. `product_barcodes` adds *additional* scannable codes (a supplier's
 *    EAN-13 next to an in-store shelf code) and the provenance of each one. The UNIQUE index on
 *    `code` is what prevents two products being assigned the same barcode — not an application
 *    check that a race could slip past.
 * 2. **Printers and print jobs.** A printer is an operating-system device. MediMart stores the
 *    *profile* (which printer, paper size, which sections to print) and records each job that was
 *    actually sent. It does not spool raw ESC/POS data to a network port it cannot verify.
 * 3. **Workstations.** A row per extra screen on a shop computer. The unique key on the browser
 *    installation + role is what stops the same screen being counted twice, and `mode='display'`
 *    is what keeps a second screen from owning a second sale.
 * 4. **CCTV linkage.** Systems, cameras and an append-only access log. No video is stored,
 *    proxied or recorded by MediMart; a `cctv_access_logs` row records that a named user asked
 *    to see the recorder at a given time, for a given purpose.
 * 5. **Power protection.** Settings plus an append-only event journal. The database itself is
 *    prepared by WAL + `synchronous=FULL` (already set by every adapter) and the unclean-startup
 *    marker written by the API entry point so an outage is visible rather than silent.
 *
 * New capabilities are inserted with fixed ids through `INSERT OR IGNORE`, so an existing database
 * keeps every grant it already had and nothing is silently escalated beyond the seeded roles.
 */

const CAMERA_LIMIT_NOTE = 'four-camera wired setup is the supported default';

const phase4Permissions: readonly { id: string; code: string; description: string }[] = [
  {
    id: '4a000000-0000-4000-8000-000000000401',
    code: 'hardware.view',
    description: 'hardware: See barcode labels, printers and workstation settings',
  },
  {
    id: '4a000000-0000-4000-8000-000000000402',
    code: 'hardware.manage',
    description: 'hardware: Configure printers, workstations and barcode labels',
  },
  {
    id: '4a000000-0000-4000-8000-000000000403',
    code: 'cctv.view',
    description: 'cctv: See the CCTV linkage for a sale and open the recorder log',
  },
  {
    id: '4a000000-0000-4000-8000-000000000404',
    code: 'cctv.manage',
    description: 'cctv: Register the CCTV system, its cameras and clock offset',
  },
  {
    id: '4a000000-0000-4000-8000-000000000405',
    code: 'cctv.audit',
    description: 'cctv: Read the CCTV access log (who reviewed which footage, and why)',
  },
  {
    id: '4a000000-0000-4000-8000-000000000406',
    code: 'power.view',
    description: 'power: See the power-backup configuration and database safety status',
  },
  {
    id: '4a000000-0000-4000-8000-000000000407',
    code: 'power.manage',
    description: 'power: Change the power-backup configuration and run an integrity check',
  },
];

const phase4Grants: readonly { id: string; role: string; permission: string }[] = [
  // Owners and administrators run the hardware and can review CCTV footage.
  ...['hardware.view', 'hardware.manage', 'cctv.view', 'cctv.manage', 'cctv.audit'].map(
    (permission, index) => ({
      id: `40000000-0000-4000-8000-00000000041${index}`,
      role: 'owner',
      permission,
    }),
  ),
  ...['hardware.view', 'hardware.manage', 'cctv.view', 'cctv.manage', 'cctv.audit'].map(
    (permission, index) => ({
      id: `40000000-0000-4000-8000-00000000042${index}`,
      role: 'administrator',
      permission,
    }),
  ),
  // Power protection is operational, so managers see it; only owners/administrators change it.
  { id: '40000000-0000-4000-8000-000000000431', role: 'owner', permission: 'power.view' },
  { id: '40000000-0000-4000-8000-000000000432', role: 'owner', permission: 'power.manage' },
  {
    id: '40000000-0000-4000-8000-000000000433',
    role: 'administrator',
    permission: 'power.view',
  },
  {
    id: '40000000-0000-4000-8000-000000000434',
    role: 'administrator',
    permission: 'power.manage',
  },
  { id: '40000000-0000-4000-8000-000000000435', role: 'manager', permission: 'power.view' },
  // A manager prints receipts and can look at CCTV for a dispute, but does not re-configure the
  // recorder's clock or retention: a wrong offset would hide footage.
  { id: '40000000-0000-4000-8000-000000000436', role: 'manager', permission: 'hardware.view' },
  { id: '40000000-0000-4000-8000-000000000437', role: 'manager', permission: 'hardware.manage' },
  { id: '40000000-0000-4000-8000-000000000438', role: 'manager', permission: 'cctv.view' },
  // Cashiers must be able to select a printer and reprint a receipt, nothing more.
  { id: '40000000-0000-4000-8000-000000000439', role: 'cashier', permission: 'hardware.view' },
];

const permissionRows = phase4Permissions.map(
  (permission) =>
    `INSERT OR IGNORE INTO permissions (id,code,description) VALUES ('${permission.id}','${permission.code}','${permission.description}')`,
);

const grantRows = phase4Grants.map(
  (grant) => `INSERT OR IGNORE INTO role_permissions (id,role_id,permission_id)
      SELECT '${grant.id}', r.id, p.id FROM roles r, permissions p
      WHERE r.code='${grant.role}' AND p.code='${grant.permission}'`,
);

export const phase4Migrations: readonly Migration[] = [
  {
    version: 19,
    name: 'hardware_barcodes_printers_workstations_cctv_and_power',
    statements: [
      // --- 1. Barcode assignments -----------------------------------------------------------
      /**
       * An additional scannable code for a product. The primary catalogue barcode remains
       * `products.barcode`, so every existing lookup, spreadsheet import and POS scan keeps
       * working unchanged. This table is for the *second* code a shelf label or a supplier
       * carton carries, and it records where the code came from.
       *
       * `code` is globally UNIQUE: that single constraint is the duplicate-barcode guarantee.
       * It is `COLLATE NOCASE` so "abc123" and "ABC123" cannot both be assigned.
       */
      `CREATE TABLE product_barcodes (
        ${uuid('id')} PRIMARY KEY,
        product_id TEXT NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
        code TEXT NOT NULL COLLATE NOCASE UNIQUE CHECK (length(code) BETWEEN 1 AND 64),
        symbology TEXT NOT NULL CHECK (symbology IN ('ean13','ean8','upca','code128')),
        source TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('internal','supplier','manual')),
        is_primary INTEGER NOT NULL DEFAULT 0 CHECK (is_primary IN (0,1)),
        created_by TEXT REFERENCES users(id) ON DELETE RESTRICT,
        created_at ${timestamp}
      ) STRICT`,
      'CREATE INDEX idx_product_barcodes_product ON product_barcodes(product_id)',
      `CREATE UNIQUE INDEX idx_product_barcodes_primary ON product_barcodes(product_id) WHERE is_primary = 1`,
      // Barcodes are a durable assignment, not a mutable field: a label already on a shelf must
      // never silently point at a different product. Correction is delete + re-assign, audited.
      `CREATE TRIGGER product_barcodes_no_update BEFORE UPDATE ON product_barcodes BEGIN
         SELECT RAISE(ABORT, 'barcode assignments are immutable; remove and re-assign instead');
       END`,
      /**
       * Keep the primary assignment in step with the catalogue column the POS already scans.
       * `products.barcode` stays authoritative for the POS lookup; this trigger means the Phase 4
       * label generator and the catalogue can never disagree about which code is the product's
       * own, and a product can never hold two "primary" codes.
       */
      /**
       * Keep the primary assignment in step with the catalogue column the POS already scans.
       * `products.barcode` stays authoritative for the POS lookup; these triggers mean the Phase 4
       * label generator and the catalogue can never disagree about which code is the product's
       * own, and a product can never hold two "primary" codes.
       *
       * Two triggers with **disjoint** `WHERE` clauses rather than one trigger with two statements:
       * Android's SQLite bridge truncates a trigger body at its first internal `;`, so a
       * multi-statement body breaks the app on a device while passing on Node. Every trigger in
       * this schema therefore has a single-statement body, and because the conditions below are
       * mutually exclusive, the order in which SQLite fires them cannot matter.
       *
       * `INSERT OR REPLACE` resolves the one-primary-per-product partial unique index by removing
       * the previous primary row, which is a delete, never an update of an immutable assignment.
       */
      `CREATE TRIGGER product_barcodes_follow_catalogue_recode AFTER UPDATE OF barcode ON products
        WHEN NEW.barcode IS NOT NULL AND length(trim(NEW.barcode)) BETWEEN 1 AND 64
       BEGIN
         INSERT OR REPLACE INTO product_barcodes (id,product_id,code,symbology,source,is_primary)
         SELECT lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' ||
                substr(lower(hex(randomblob(2))),2) || '-' ||
                substr('89ab',abs(random()) % 4 + 1,1) ||
                substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6))),
                NEW.id, NEW.barcode,
                CASE
                  WHEN length(NEW.barcode) = 13 AND NEW.barcode NOT GLOB '*[^0-9]*' THEN 'ean13'
                  WHEN length(NEW.barcode) = 12 AND NEW.barcode NOT GLOB '*[^0-9]*' THEN 'upca'
                  WHEN length(NEW.barcode) = 8  AND NEW.barcode NOT GLOB '*[^0-9]*' THEN 'ean8'
                  ELSE 'code128'
                END,
                'internal', 1;
       END`,
      // Clearing the catalogue code must clear the primary assignment with it.
      `CREATE TRIGGER product_barcodes_follow_catalogue_clear AFTER UPDATE OF barcode ON products
        WHEN NEW.barcode IS NULL OR length(trim(NEW.barcode)) NOT BETWEEN 1 AND 64
       BEGIN
         DELETE FROM product_barcodes WHERE product_id = NEW.id AND is_primary = 1;
       END`,
      `CREATE TRIGGER product_barcodes_follow_insert AFTER INSERT ON products BEGIN
         INSERT OR IGNORE INTO product_barcodes (id,product_id,code,symbology,source,is_primary)
         SELECT lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' ||
                substr(lower(hex(randomblob(2))),2) || '-' ||
                substr('89ab',abs(random()) % 4 + 1,1) ||
                substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6))),
                NEW.id, NEW.barcode,
                CASE
                  WHEN length(NEW.barcode) = 13 AND NEW.barcode NOT GLOB '*[^0-9]*' THEN 'ean13'
                  WHEN length(NEW.barcode) = 12 AND NEW.barcode NOT GLOB '*[^0-9]*' THEN 'upca'
                  WHEN length(NEW.barcode) = 8  AND NEW.barcode NOT GLOB '*[^0-9]*' THEN 'ean8'
                  ELSE 'code128'
                END,
                'internal', 1
         WHERE NEW.barcode IS NOT NULL AND length(trim(NEW.barcode)) BETWEEN 1 AND 64;
       END`,
      // Backfill the primary catalogue barcode so an existing catalogue is immediately searchable
      // by the same code through both paths. Only valid standard codes are mirrored with their
      // true symbology; anything else is kept as Code 128 so it still scans.
      `INSERT OR IGNORE INTO product_barcodes (id,product_id,code,symbology,source,is_primary)
        SELECT lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' ||
               substr(lower(hex(randomblob(2))),2) || '-' ||
               substr('89ab',abs(random()) % 4 + 1,1) ||
               substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6))),
               id, barcode,
               CASE
                 WHEN length(barcode) = 13 AND barcode NOT GLOB '*[^0-9]*' THEN 'ean13'
                 WHEN length(barcode) = 12 AND barcode NOT GLOB '*[^0-9]*' THEN 'upca'
                 WHEN length(barcode) = 8  AND barcode NOT GLOB '*[^0-9]*' THEN 'ean8'
                 ELSE 'code128'
               END,
               'internal', 1
        FROM products
        WHERE barcode IS NOT NULL AND length(trim(barcode)) BETWEEN 1 AND 64 AND deleted_at IS NULL`,

      // --- 2. Printers and print jobs -------------------------------------------------------
      /**
       * One row per named printer profile. `kind` decides the print stylesheet (thermal roll vs
       * A4 page); `paper_mm` records the roll width so a 58 mm handheld and an 80 mm counter
       * printer produce different layouts from the same receipt.
       *
       * `is_default` is enforced by a partial unique index per branch, so two printers can never
       * both claim to be the default and a receipt is never sent nowhere.
       */
      `CREATE TABLE printer_profiles (
        ${uuid('id')} PRIMARY KEY,
        branch_id TEXT REFERENCES branches(id) ON DELETE RESTRICT,
        name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
        kind TEXT NOT NULL CHECK (kind IN ('thermal','a4')),
        paper_mm INTEGER NOT NULL DEFAULT 80 CHECK (paper_mm IN (58, 80, 210)),
        is_default INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0,1)),
        created_by TEXT REFERENCES users(id) ON DELETE RESTRICT,
        created_at ${timestamp},
        updated_at ${timestamp}
      ) STRICT`,
      `CREATE UNIQUE INDEX idx_printer_profiles_default
        ON printer_profiles(COALESCE(branch_id,''),kind) WHERE is_default = 1`,
      'CREATE INDEX idx_printer_profiles_branch ON printer_profiles(branch_id,kind)',
      /**
       * An append-only record of print jobs actually sent. This is deliberately *evidence*, not a
       * spool queue: MediMart cannot confirm the paper came out, so `status` says what the
       * browser reported and nothing more. It exists so a shop can answer "was this receipt
       * printed, and by whom".
       */
      `CREATE TABLE print_jobs (
        ${uuid('id')} PRIMARY KEY,
        sale_id TEXT REFERENCES sales(id) ON DELETE RESTRICT,
        printer_kind TEXT NOT NULL CHECK (printer_kind IN ('thermal','a4')),
        printer_name TEXT NOT NULL DEFAULT '',
        copies INTEGER NOT NULL DEFAULT 1 CHECK (copies BETWEEN 1 AND 3),
        document_type TEXT NOT NULL CHECK (document_type IN ('sale_receipt','printer_test','a4_invoice')),
        status TEXT NOT NULL CHECK (status IN ('printed','failed')),
        is_offline INTEGER NOT NULL DEFAULT 0 CHECK (is_offline IN (0,1)),
        requested_by TEXT REFERENCES users(id) ON DELETE RESTRICT,
        device_id TEXT REFERENCES devices(id) ON DELETE RESTRICT,
        created_at ${timestamp}
      ) STRICT`,
      'CREATE INDEX idx_print_jobs_sale ON print_jobs(sale_id,created_at)',
      'CREATE INDEX idx_print_jobs_created ON print_jobs(created_at DESC)',
      `CREATE TRIGGER print_jobs_no_update BEFORE UPDATE ON print_jobs BEGIN SELECT RAISE(ABORT, 'print jobs are append-only'); END`,
      `CREATE TRIGGER print_jobs_no_delete BEFORE DELETE ON print_jobs BEGIN SELECT RAISE(ABORT, 'print jobs are append-only'); END`,

      // --- 3. Workstations (multiple monitors) ------------------------------------------------
      /**
       * An extra screen attached to a shop computer. `installation_key` is a random value the
       * browser generates once and keeps in local storage — the same computer opening the same
       * display twice is one screen, not two. `mode` separates the screen that may take a payment
       * (`operator`) from a read-only board (`display`), which is what prevents a second screen
       * creating a duplicate transaction: only an operator tab holds a session that writes.
       */
      `CREATE TABLE workstations (
        ${uuid('id')} PRIMARY KEY,
        branch_id TEXT REFERENCES branches(id) ON DELETE RESTRICT,
        installation_key TEXT NOT NULL CHECK (length(installation_key) BETWEEN 8 AND 64),
        name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
        path TEXT NOT NULL DEFAULT '/#/dashboard' CHECK (length(path) BETWEEN 1 AND 160),
        role TEXT NOT NULL CHECK (role IN ('pos','dashboard','customer','floor')),
        mode TEXT NOT NULL DEFAULT 'display' CHECK (mode IN ('operator','display')),
        is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
        last_seen_at TEXT,
        created_by TEXT REFERENCES users(id) ON DELETE RESTRICT,
        created_at ${timestamp},
        updated_at ${timestamp},
        UNIQUE (installation_key, role)
      ) STRICT`,
      'CREATE INDEX idx_workstations_branch ON workstations(branch_id,role)',

      // --- 4. CCTV linkage (references only; no video is stored here) -------------------------
      /**
       * `cctv_systems` describes the recorder the shop already owns. `clock_offset_seconds` is
       * the honest part of the integration: MediMart cannot read the recorder's clock, so the
       * configured offset is applied to MediMart timestamps before pointing a viewer at the
       * recorder's timeline. `retention_days` lets the application warn that footage for an old
       * receipt has already been overwritten instead of pretending it is still available.
       */
      `CREATE TABLE cctv_systems (
        ${uuid('id')} PRIMARY KEY,
        branch_id TEXT REFERENCES branches(id) ON DELETE RESTRICT,
        name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
        manufacturer TEXT NOT NULL DEFAULT '' CHECK (length(manufacturer) <= 80),
        viewing_method TEXT NOT NULL DEFAULT 'both'
          CHECK (viewing_method IN ('dvr_monitor','mobile_app','both','none')),
        recorder_address TEXT NOT NULL DEFAULT '' CHECK (length(recorder_address) <= 120),
        clock_offset_seconds INTEGER NOT NULL DEFAULT 0
          CHECK (clock_offset_seconds BETWEEN -7200 AND 7200),
        retention_days INTEGER NOT NULL DEFAULT 30 CHECK (retention_days BETWEEN 1 AND 3650),
        notes TEXT NOT NULL DEFAULT '' CHECK (length(notes) <= 500),
        created_by TEXT REFERENCES users(id) ON DELETE RESTRICT,
        created_at ${timestamp},
        updated_at ${timestamp}
      ) STRICT`,
      'CREATE INDEX idx_cctv_systems_branch ON cctv_systems(branch_id)',
      `CREATE TABLE cctv_cameras (
        ${uuid('id')} PRIMARY KEY,
        system_id TEXT NOT NULL REFERENCES cctv_systems(id) ON DELETE CASCADE,
        name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
        channel INTEGER NOT NULL CHECK (channel BETWEEN 1 AND 64),
        zone TEXT CHECK (zone IS NULL OR length(zone) <= 120),
        created_at ${timestamp},
        UNIQUE (system_id, channel)
      ) STRICT`,
      'CREATE INDEX idx_cctv_cameras_system ON cctv_cameras(system_id)',
      /**
       * Who looked at which sale's footage, when, and why. Append-only, like the audit log:
       * reviewing a customer's transactions is itself a sensitive act and must be accountable.
       */
      `CREATE TABLE cctv_access_logs (
        ${uuid('id')} PRIMARY KEY,
        system_id TEXT NOT NULL REFERENCES cctv_systems(id) ON DELETE RESTRICT,
        sale_id TEXT REFERENCES sales(id) ON DELETE RESTRICT,
        receipt_number TEXT CHECK (receipt_number IS NULL OR length(receipt_number) <= 40),
        purpose TEXT NOT NULL CHECK (length(purpose) BETWEEN 5 AND 300),
        accessed_by TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
        device_id TEXT REFERENCES devices(id) ON DELETE RESTRICT,
        request_id TEXT NOT NULL,
        created_at ${timestamp}
      ) STRICT`,
      'CREATE INDEX idx_cctv_access_created ON cctv_access_logs(created_at DESC)',
      'CREATE INDEX idx_cctv_access_sale ON cctv_access_logs(sale_id,created_at DESC)',
      `CREATE TRIGGER cctv_access_logs_no_update BEFORE UPDATE ON cctv_access_logs BEGIN
         SELECT RAISE(ABORT, 'CCTV access logs are append-only');
       END`,
      `CREATE TRIGGER cctv_access_logs_no_delete BEFORE DELETE ON cctv_access_logs BEGIN
         SELECT RAISE(ABORT, 'CCTV access logs are append-only');
       END`,

      // --- 5. Power protection and outage journal --------------------------------------------
      /**
       * An append-only journal of power-related events. `unclean_startup` is written by the API
       * entry point when it finds the previous run never closed the database (`last_clean_exit`),
       * which is exactly what an unexpected power loss looks like. The row is evidence, not a
       * repair: SQLite's WAL recovery is what actually keeps the database consistent.
       */
      `CREATE TABLE power_events (
        ${uuid('id')} PRIMARY KEY,
        event TEXT NOT NULL CHECK (event IN ('unclean_startup','graceful_shutdown','battery_low','integrity_check')),
        detail TEXT NOT NULL CHECK (length(detail) BETWEEN 1 AND 500),
        recorded_by TEXT REFERENCES users(id) ON DELETE RESTRICT,
        device_id TEXT REFERENCES devices(id) ON DELETE RESTRICT,
        created_at ${timestamp}
      ) STRICT`,
      'CREATE INDEX idx_power_events_created ON power_events(created_at DESC)',
      `CREATE TRIGGER power_events_no_update BEFORE UPDATE ON power_events BEGIN SELECT RAISE(ABORT, 'power events are append-only'); END`,
      `CREATE TRIGGER power_events_no_delete BEFORE DELETE ON power_events BEGIN SELECT RAISE(ABORT, 'power events are append-only'); END`,

      // --- 6. Capabilities -------------------------------------------------------------------
      ...permissionRows,
      ...grantRows,
      // Documentation of the supported default, kept in the schema so it cannot drift silently.
      `INSERT OR IGNORE INTO application_settings (id,scope,scope_id,key,value_json)
        VALUES ('4a000000-0000-4000-8000-000000000499','application','global','cctv_camera_note',
                '{"note":"${CAMERA_LIMIT_NOTE}; up to 64 channels may be registered"}' )`,
    ],
  },
];
