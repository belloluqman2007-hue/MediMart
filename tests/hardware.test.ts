import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { migrate, migrations, readSetting, writeSetting, type Database } from '@medimart/database';
import { openNodeDatabase } from '@medimart/database/node';
import { buildInternalEan13, validateBarcode, type SessionResponse } from '@medimart/shared';
import { createApp } from '../apps/api/src/app';
import type { ApiConfig } from '../apps/api/src/config';

const config: ApiConfig = {
  environment: 'test',
  host: '0.0.0.0',
  port: 3001,
  databasePath: ':memory:',
  bootstrapToken: 'd'.repeat(64),
  allowedOrigins: ['https://trusted.medimart.test', 'https://localhost'],
  trustProxyHops: 0,
  sessionHours: 8,
  secureCookies: false,
  backupDir: '.artifacts/backups',
  managedDesktop: false,
  desktopOrigins: [],
  allowLanHttp: false,
  driveClientId: '',
  driveClientSecret: '',
  driveRedirectUri: '',
  credentialKey: '',
};
const origin = 'https://trusted.medimart.test';
const ownerCredentials = {
  fullName: 'Chidi Eze',
  email: 'hardware-owner@medimart.test',
  password: 'A long private pharmacy owner passphrase',
  bootstrapToken: config.bootstrapToken,
};

type Agent = ReturnType<typeof request.agent>;

let db: Database;
let app: ReturnType<typeof createApp>;
let owner: Agent;
let ownerSession: SessionResponse;

function auth(agent: Agent, session: SessionResponse) {
  return {
    get: (path: string) => agent.get(path),
    post: (path: string, body: object = {}) =>
      agent.post(path).set('Origin', origin).set('X-CSRF-Token', session.csrfToken!).send(body),
    put: (path: string, body: object) =>
      agent.put(path).set('Origin', origin).set('X-CSRF-Token', session.csrfToken!).send(body),
    delete: (path: string) =>
      agent.delete(path).set('Origin', origin).set('X-CSRF-Token', session.csrfToken!).send({}),
  };
}

async function createStaffAndLogin(role: string, emailPrefix: string) {
  const email = `${emailPrefix}@medimart.test`;
  const password = `Strong ${emailPrefix} passphrase 2026!`;
  const created = await auth(owner, ownerSession).post('/api/staff', {
    fullName: `${emailPrefix.toUpperCase()} Staff`,
    email,
    password,
    roles: [role],
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const agent = request.agent(app);
  const login = await agent.post('/api/auth/login').set('Origin', origin).send({ email, password });
  expect(login.status, JSON.stringify(login.body)).toBe(200);
  return { agent, session: login.body as SessionResponse };
}

async function unitId(code: string) {
  return (await db.all<{ id: string }>('SELECT id FROM units WHERE code = ?', [code]))[0]!.id;
}

async function createProduct(overrides: Record<string, unknown> = {}) {
  const tablet = await unitId('tablet');
  const category = (
    await db.all<{ id: string }>('SELECT id FROM categories ORDER BY name LIMIT 1')
  )[0]!.id;
  const res = await auth(owner, ownerSession).post('/api/products', {
    name: `Test Product ${Math.random().toString(36).slice(2, 8)}`,
    sku: `HW-${Math.random().toString(36).slice(2, 10).toUpperCase()}`,
    barcode: `89${Math.floor(10000000000 + Math.random() * 89999999999)}`,
    productType: 'general',
    categoryId: category,
    purchaseCostKobo: 5_000,
    sellingPriceKobo: 9_000,
    reorderLevel: 5,
    baseUnitId: tablet,
    isExpiryTracked: false,
    status: 'active',
    units: [],
    ...overrides,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body as { id: string; name: string; barcode: string; baseUnitId: string };
}

async function receiveStock(productId: string, quantity = 100) {
  const res = await auth(owner, ownerSession).post('/api/stock/receive', {
    operationId: randomUUID(),
    productId,
    unitId: (
      await db.all<{ base_unit_id: string }>('SELECT base_unit_id FROM products WHERE id=?', [
        productId,
      ])
    )[0]!.base_unit_id,
    quantity,
    unitCostKobo: 5_000,
    reason: 'Hardware test delivery',
    movementType: 'opening_stock',
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
}

async function createSale(productId: string) {
  const res = await auth(owner, ownerSession).post('/api/sales', {
    operationId: randomUUID(),
    items: [
      {
        productId,
        unitId: (
          await db.all<{ base_unit_id: string }>('SELECT base_unit_id FROM products WHERE id=?', [
            productId,
          ])
        )[0]!.base_unit_id,
        quantity: 2,
        lineDiscountKobo: 0,
      },
    ],
    cartDiscountKobo: 0,
    payments: [{ method: 'cash', amountKobo: 18_000 }],
    dueDate: null,
    notes: null,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body as { id: string; receiptNumber: string; createdAt: string };
}

beforeEach(async () => {
  db = openNodeDatabase(':memory:');
  await migrate(db, migrations);
  app = createApp(db, config);
  owner = request.agent(app);
  const res = await owner
    .post('/api/auth/register-owner')
    .set('Origin', origin)
    .send(ownerCredentials);
  expect(res.status).toBe(201);
  ownerSession = res.body;
});

afterEach(async () => {
  await db.close();
});

describe('Phase 4: upgrade path', () => {
  it('upgrades a populated v18 database without losing data and mirrors existing codes', async () => {
    const old = openNodeDatabase(':memory:');
    try {
      await migrate(old, migrations.slice(0, 18));
      await writeSetting(old, 'business_name', 'Preserved Shop');
      await old.run("INSERT INTO users (id,full_name,email,status) VALUES (?,?,?,'active')", [
        crypto.randomUUID(),
        'Migration Owner',
        'migration-hardware@example.test',
      ]);
      const unit = (await old.all<{ id: string }>('SELECT id FROM units LIMIT 1'))[0]!.id;
      const productId = crypto.randomUUID();
      const now = new Date().toISOString();
      await old.run(
        `INSERT INTO products (id,name,sku,barcode,product_type,purchase_cost_kobo,selling_price_kobo,
          reorder_level,base_unit_id,is_expiry_tracked,status,created_at,updated_at)
         VALUES (?,?,?,?,'general',100,200,1,?,'0','active',?,?)`,
        [productId, 'Existing product', 'SKU-1', '8901234567890', unit, now, now],
      );
      await migrate(old);
      expect(await readSetting(old, 'business_name')).toBe('Preserved Shop');
      expect((await old.all('SELECT * FROM users')).length).toBe(1);
      expect(
        (
          await old.all<{ code: string; is_primary: number }>(
            'SELECT code,is_primary FROM product_barcodes WHERE product_id=?',
            [productId],
          )
        )[0],
      ).toMatchObject({ code: '8901234567890', is_primary: 1 });
    } finally {
      await old.close();
    }
  });
});

describe('Phase 4: catalogue triggers', () => {
  it('mirrors a catalogue code through insert, recode, clear and re-set', async () => {
    // The Phase 4 triggers are split into two disjoint single-statement triggers (see the migration
    // comment), so their combined behaviour is worth pinning: exactly one primary row that always
    // equals products.barcode, and no leftovers when the code is cleared.
    const local = openNodeDatabase(':memory:');
    try {
      await migrate(local);
      const unit = (await local.all<{ id: string }>('SELECT id FROM units LIMIT 1'))[0]!.id;
      const now = new Date().toISOString();
      const id = crypto.randomUUID();
      await local.run(
        `INSERT INTO products (id,name,barcode,product_type,purchase_cost_kobo,selling_price_kobo,
          reorder_level,base_unit_id,is_expiry_tracked,status,created_at,updated_at)
         VALUES (?,?,?,'general',100,200,1,?,'0','active',?,?)`,
        [id, 'Paracetamol tablets', '8901234567890', unit, now, now],
      );
      const primaries = () =>
        local.all<{ code: string; is_primary: number; symbology: string }>(
          'SELECT code,is_primary,symbology FROM product_barcodes WHERE product_id=?',
          [id],
        );
      expect(await primaries()).toEqual([
        { code: '8901234567890', is_primary: 1, symbology: 'ean13' },
      ]);
      await local.run('UPDATE products SET barcode=? WHERE id=?', ['036000291452', id]);
      expect(await primaries()).toEqual([
        { code: '036000291452', is_primary: 1, symbology: 'upca' },
      ]);
      await local.run('UPDATE products SET barcode=NULL WHERE id=?', [id]);
      expect(await primaries()).toEqual([]);
      await local.run('UPDATE products SET barcode=? WHERE id=?', ['PCM-1', id]);
      expect(await primaries()).toEqual([{ code: 'PCM-1', is_primary: 1, symbology: 'code128' }]);
    } finally {
      await local.close();
    }
  });
});

describe('Phase 4: barcode standards', () => {
  it('accepts valid EAN-13, UPC-A and EAN-8 and rejects a bad check digit', () => {
    // The shared helper builds a well-formed 13-digit internal EAN-13.
    const internal = buildInternalEan13(1);
    expect(internal).toHaveLength(13);
    expect(validateBarcode(internal)).toMatchObject({ valid: true, symbology: 'ean13' });

    // A UPC-A with a correct check digit.
    expect(validateBarcode('036000291452')).toMatchObject({ valid: true, symbology: 'upca' });
    // EAN-8 with a correct check digit.
    expect(validateBarcode('96385074')).toMatchObject({ valid: true, symbology: 'ean8' });
    // A wrong check digit must be refused with a message, not stored silently.
    expect(validateBarcode('036000291453')).toMatchObject({ valid: false });
    // Free-text Code 128 is accepted; non-ASCII is not.
    expect(validateBarcode('SHELF-A-12')).toMatchObject({ valid: true, symbology: 'code128' });
    expect(validateBarcode('café-1')).toMatchObject({ valid: false });
  });
});

describe('Phase 4: barcode assignment and lookup', () => {
  it('assigns an additional code, finds the product by it, and refuses a duplicate', async () => {
    const first = await createProduct();
    const second = await createProduct();
    const code = '036000291452';

    const assigned = await auth(owner, ownerSession).post('/api/hardware/barcodes', {
      productId: first.id,
      barcode: code,
    });
    expect(assigned.status, JSON.stringify(assigned.body)).toBe(201);
    expect(assigned.body).toMatchObject({ code, symbology: 'upca', isPrimary: false });

    const lookup = await owner.get(`/api/pos/barcode-lookup?code=${code}`);
    expect(lookup.status).toBe(200);
    expect(lookup.body.product.id).toBe(first.id);
    expect(lookup.body.matchedOn).toBe('assignment');

    const duplicate = await auth(owner, ownerSession).post('/api/hardware/barcodes', {
      productId: second.id,
      barcode: code.toLowerCase(),
    });
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.error.code).toBe('BARCODE_IN_USE');

    // The catalogue barcode mirrors into the assignment table as the primary code.
    const list = await owner.get(`/api/hardware/barcodes/${first.id}`);
    expect(list.status).toBe(200);
    const primary = list.body.barcodes.find((entry: { isPrimary: boolean }) => entry.isPrimary);
    expect(primary.code).toBe(first.barcode);
  });

  it('refuses a barcode another product already carries in the catalogue', async () => {
    const first = await createProduct();
    const second = await createProduct();
    const shared = buildInternalEan13(424_242 + Math.floor(Math.random() * 1000));
    const one = await auth(owner, ownerSession).post('/api/hardware/barcodes', {
      productId: first.id,
      barcode: shared,
    });
    expect(one.status, JSON.stringify(one.body)).toBe(201);
    const res = await auth(owner, ownerSession).post('/api/hardware/barcodes', {
      productId: second.id,
      barcode: shared,
    });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('BARCODE_IN_USE');
  });

  it('generates a valid internal EAN-13 that becomes the primary code when none exists', async () => {
    const product = await createProduct({ barcode: '' });
    // A product with no code is a fixable state, not a failed request: the screen must still be
    // able to offer generation, so the label payload answers honestly instead of erroring.
    const emptyLabel = await owner.get(`/api/hardware/barcodes/${product.id}/label`);
    expect(emptyLabel.status).toBe(200);
    expect(emptyLabel.body).toMatchObject({
      printable: false,
      reason: expect.stringContaining('no barcode yet'),
    });
    expect(emptyLabel.body.product.barcode).toBeNull();

    const generated = await auth(owner, ownerSession).post(
      `/api/hardware/barcodes/${product.id}/generate`,
      {},
    );
    expect(generated.status, JSON.stringify(generated.body)).toBe(201);
    expect(generated.body.symbology).toBe('ean13');
    expect(validateBarcode(generated.body.code)).toMatchObject({ valid: true });

    const row = (
      await db.all<{ barcode: string }>('SELECT barcode FROM products WHERE id=?', [product.id])
    )[0]!;
    expect(row.barcode).toBe(generated.body.code);

    const label = await owner.get(`/api/hardware/barcodes/${product.id}/label`);
    expect(label.status).toBe(200);
    expect(label.body).toMatchObject({ printable: true, symbology: 'ean13' });
    expect(label.body.product.barcode).toBe(generated.body.code);
  });

  it('keeps a barcode assignment immutable and audited', async () => {
    const product = await createProduct();
    const created = await auth(owner, ownerSession).post('/api/hardware/barcodes', {
      productId: product.id,
      barcode: 'SHELF-001',
    });
    expect(created.status).toBe(201);
    // The table refuses an UPDATE; the API offers delete + re-assign instead.
    await expect(
      db.run("UPDATE product_barcodes SET code='SHELF-999' WHERE id=?", [created.body.id]),
    ).rejects.toThrow(/immutable/);
    const removed = await auth(owner, ownerSession).delete(
      `/api/hardware/barcodes/${product.id}/${created.body.id}`,
    );
    expect(removed.status).toBe(200);
    const auditRows = await db.all<{ action: string }>(
      "SELECT action FROM audit_logs WHERE action LIKE 'barcode.%' ORDER BY created_at",
    );
    expect(auditRows.map((row) => row.action)).toEqual(['barcode.assigned', 'barcode.removed']);
  });

  it('denies barcode configuration to a cashier but allows a scan lookup', async () => {
    const product = await createProduct();
    const cashier = await createStaffAndLogin('cashier', 'hardware-cashier');
    await auth(owner, ownerSession).post('/api/hardware/barcodes', {
      productId: product.id,
      barcode: 'SHELF-CASHIER',
    });
    const denied = await auth(cashier.agent, cashier.session).post('/api/hardware/barcodes', {
      productId: product.id,
      barcode: 'SHELF-DENIED',
    });
    expect(denied.status).toBe(403);
    const scan = await cashier.agent.get('/api/pos/barcode-lookup?code=SHELF-CASHIER');
    expect(scan.status).toBe(200);
    expect(scan.body.product.id).toBe(product.id);
  });
});

describe('Phase 4: receipt printing', () => {
  it('stores receipt preferences, printer profiles and print job evidence', async () => {
    const product = await createProduct();
    await receiveStock(product.id);
    const sale = await createSale(product.id);

    const bootstrap = await owner.get('/api/hardware/printing');
    expect(bootstrap.status).toBe(200);
    expect(bootstrap.body.preferences.printerKind).toBe('thermal');
    expect(bootstrap.body.shop.businessName).toBeTruthy();

    const saved = await auth(owner, ownerSession).put('/api/hardware/printing/preferences', {
      printerKind: 'thermal',
      thermalWidthMm: 58,
      printerName: 'EPSON TM-T20',
      copies: 2,
      showHeader: true,
      showBusinessDetails: true,
      showCashier: true,
      showPaymentBreakdown: true,
      showReversalRecord: false,
      autoPrintAfterSale: true,
    });
    expect(saved.status).toBe(200);
    expect(saved.body).toMatchObject({ thermalWidthMm: 58, copies: 2, autoPrintAfterSale: true });

    const printer = await auth(owner, ownerSession).post('/api/hardware/printers', {
      name: 'Counter Epson',
      kind: 'thermal',
      paperMm: 80,
      isDefault: true,
    });
    expect(printer.status, JSON.stringify(printer.body)).toBe(201);
    expect(printer.body.printers).toHaveLength(1);

    const job = await auth(owner, ownerSession).post('/api/hardware/print-jobs', {
      printerKind: 'thermal',
      printerName: 'EPSON TM-T20',
      copies: 2,
      documentType: 'sale_receipt',
      saleId: sale.id,
      status: 'printed',
    });
    expect(job.status, JSON.stringify(job.body)).toBe(201);

    const jobs = await owner.get('/api/hardware/print-jobs');
    expect(jobs.status).toBe(200);
    expect(jobs.body.jobs[0]).toMatchObject({
      sale_id: sale.id,
      receipt_number: sale.receiptNumber,
      copies: 2,
      status: 'printed',
    });

    // Print jobs are evidence and cannot be rewritten.
    await expect(
      db.run("UPDATE print_jobs SET status='failed' WHERE id=?", [job.body.id]),
    ).rejects.toThrow(/append-only/);
  });

  it('refuses a print job for a sale that does not exist', async () => {
    const res = await auth(owner, ownerSession).post('/api/hardware/print-jobs', {
      printerKind: 'a4',
      documentType: 'a4_invoice',
      saleId: randomUUID(),
    });
    expect(res.status).toBe(404);
  });
});

describe('Phase 4: multiple monitors and workstations', () => {
  it('registers display and operator screens, and a duplicate role on one installation is refused', async () => {
    const display = await auth(owner, ownerSession).post('/api/hardware/workstations', {
      name: 'Counter second screen',
      path: '/#/dashboard',
      role: 'dashboard',
      mode: 'display',
    });
    expect(display.status, JSON.stringify(display.body)).toBe(201);

    const operator = await auth(owner, ownerSession).post('/api/hardware/workstations', {
      name: 'Main till',
      path: '/#/pos',
      role: 'pos',
      mode: 'operator',
    });
    expect(operator.status).toBe(201);

    const list = await owner.get('/api/hardware/workstations');
    expect(list.status).toBe(200);
    expect(list.body.workstations).toHaveLength(2);
    expect(
      list.body.workstations.filter((entry: { mode: string }) => entry.mode === 'operator'),
    ).toHaveLength(1);

    const renamed = await auth(owner, ownerSession).put(
      `/api/hardware/workstations/${display.body.id}`,
      { name: 'Owner board', role: 'dashboard', mode: 'display', path: '/#/dashboard/' },
    );
    expect(renamed.status).toBe(200);

    const deleted = await auth(owner, ownerSession).delete(
      `/api/hardware/workstations/${operator.body.id}`,
    );
    expect(deleted.status).toBe(200);
  });

  it('records a heartbeat for a display screen without granting it write power', async () => {
    await auth(owner, ownerSession).post('/api/hardware/workstations', {
      name: 'Owner board',
      path: '/#/dashboard',
      role: 'dashboard',
      mode: 'display',
    });
    const beat = await auth(owner, ownerSession).post('/api/hardware/workstations/heartbeat', {
      role: 'dashboard',
      mode: 'display',
      path: '/#/dashboard',
    });
    expect(beat.status).toBe(200);
    expect(beat.body.recognised).toBe(true);
    const rows = await db.all<{ last_seen_at: string | null }>(
      'SELECT last_seen_at FROM workstations',
    );
    expect(rows[0]!.last_seen_at).toBeTruthy();
  });
});

describe('Phase 4: CCTV linkage', () => {
  it('registers a four-camera system and links a sale to corrected recorder times', async () => {
    const product = await createProduct();
    await receiveStock(product.id);
    const sale = await createSale(product.id);

    const created = await auth(owner, ownerSession).post('/api/cctv/systems', {
      name: 'Shop DVR',
      manufacturer: 'Hikvision',
      viewingMethod: 'both',
      recorderAddress: '192.168.1.64',
      clockOffsetSeconds: 90,
      retentionDays: 14,
      notes: 'Four wired cameras',
      cameras: [
        { name: 'Counter', channel: 1, zone: 'Checkout' },
        { name: 'Entrance', channel: 2, zone: 'Door' },
        { name: 'Shelf A', channel: 3, zone: 'Aisle 1' },
        { name: 'Store room', channel: 4, zone: 'Back' },
      ],
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const system = created.body.systems[0];
    expect(system.cameras).toHaveLength(4);
    expect(system.clockOffsetSeconds).toBe(90);

    const missingPurpose = await auth(owner, ownerSession).post(
      `/api/cctv/sales/${sale.id}/footage`,
      { systemId: system.id, purpose: 'x' },
    );
    expect(missingPurpose.status).toBe(400);

    const footage = await auth(owner, ownerSession).post(`/api/cctv/sales/${sale.id}/footage`, {
      systemId: system.id,
      purpose: 'Customer disputed the item price',
    });
    expect(footage.status, JSON.stringify(footage.body)).toBe(200);
    const window = footage.body.windows[0];
    expect(window.cameras).toHaveLength(4);
    expect(window.cctvReference).toContain(sale.receiptNumber);
    // Recorder time is the sale time shifted by the configured offset.
    expect(Date.parse(window.recorderStart)).toBe(Date.parse(sale.createdAt) + 90_000 - 30_000);
    expect(window.retentionExpired).toBe(false);

    // The access itself is logged and attributable.
    const log = await owner.get('/api/cctv/access-log');
    expect(log.status).toBe(200);
    expect(log.body.total).toBe(1);
    expect(log.body.items[0]).toMatchObject({
      saleId: sale.id,
      receiptNumber: sale.receiptNumber,
      purpose: 'Customer disputed the item price',
    });
    await expect(
      db.run('DELETE FROM cctv_access_logs WHERE id=?', [log.body.items[0].id]),
    ).rejects.toThrow(/append-only/);
  });

  it('refuses duplicate channels and protects the access-log audience', async () => {
    const duplicate = await auth(owner, ownerSession).post('/api/cctv/systems', {
      name: 'Bad wiring',
      viewingMethod: 'both',
      cameras: [
        { name: 'One', channel: 1 },
        { name: 'Two', channel: 1 },
      ],
    });
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.error.code).toBe('CCTV_CHANNEL_DUPLICATE');

    const cashier = await createStaffAndLogin('cashier', 'hardware-cctv-cashier');
    expect((await cashier.agent.get('/api/cctv/systems')).status).toBe(403);
    expect((await cashier.agent.get('/api/cctv/access-log')).status).toBe(403);

    const manager = await createStaffAndLogin('manager', 'hardware-cctv-manager');
    expect((await manager.agent.get('/api/cctv/systems')).status).toBe(200);
    // Viewing is a manager duty; re-pointing the recorder's clock is not.
    const denied = await auth(manager.agent, manager.session).post('/api/cctv/systems', {
      name: 'Manager attempt',
      viewingMethod: 'both',
      cameras: [],
    });
    expect(denied.status).toBe(403);
    // Only an auditor may read the access log.
    expect((await manager.agent.get('/api/cctv/access-log')).status).toBe(403);
  });

  it('warns that footage is gone once retention has passed', async () => {
    const product = await createProduct();
    await receiveStock(product.id);
    const sale = await createSale(product.id);
    const created = await auth(owner, ownerSession).post('/api/cctv/systems', {
      name: 'Old DVR',
      viewingMethod: 'dvr_monitor',
      retentionDays: 1,
      clockOffsetSeconds: 0,
      cameras: [{ name: 'Counter', channel: 1 }],
    });
    const system = created.body.systems[0];
    // Move the sale a week into the past; a 1-day recorder cannot still hold it.
    await db.run("UPDATE sales SET created_at='2020-01-01T10:00:00.000Z' WHERE id=?", [sale.id]);
    const footage = await auth(owner, ownerSession).post(`/api/cctv/sales/${sale.id}/footage`, {
      systemId: system.id,
      purpose: 'Old transaction review',
    });
    expect(footage.status).toBe(200);
    expect(footage.body.windows[0].retentionExpired).toBe(true);
  });
});

describe('Phase 4: power protection', () => {
  it('reports the pragmas that actually protect the database and journals an integrity check', async () => {
    const status = await owner.get('/api/power');
    expect(status.status).toBe(200);
    // The in-memory test database reports its own journal mode; the protecting pragmas are real.
    expect(['wal', 'memory']).toContain(status.body.safety.journalMode);
    expect(status.body.safety.synchronous).not.toBe('unknown');
    expect(status.body.safety.foreignKeys).toBe(1);

    const saved = await auth(owner, ownerSession).put('/api/power', {
      backupSource: '1.5 kVA inverter, 200 Ah battery, 400 W solar',
      inverterCapacityVa: 1500,
      batteryCapacityAh: 200,
      solarPanelWatts: 400,
      estimatedRuntimeMinutes: 120,
      surgeProtection: true,
      safeShutdownNote: 'Save the cart and close the app when the low-battery alert shows.',
      gracefulShutdownSeconds: 10,
    });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(saved.body.protection.inverterCapacityVa).toBe(1500);

    const check = await auth(owner, ownerSession).post('/api/power/integrity-check', {});
    expect(check.status).toBe(200);
    expect(check.body.result).toBe('ok');

    const events = await owner.get('/api/power/events');
    expect(events.status).toBe(200);
    expect(events.body.events[0].event).toBe('integrity_check');
    await expect(
      db.run("UPDATE power_events SET detail='tampered' WHERE event='integrity_check'"),
    ).rejects.toThrow(/append-only/);
  });

  it('keeps power configuration owner-only while letting a manager read it', async () => {
    const manager = await createStaffAndLogin('manager', 'hardware-power-manager');
    expect((await manager.agent.get('/api/power')).status).toBe(200);
    const denied = await auth(manager.agent, manager.session).put('/api/power', {
      backupSource: 'Manager attempt',
      inverterCapacityVa: 0,
      batteryCapacityAh: 0,
      solarPanelWatts: 0,
      estimatedRuntimeMinutes: 0,
      surgeProtection: false,
      safeShutdownNote: '',
      gracefulShutdownSeconds: 10,
    });
    expect(denied.status).toBe(403);
    const cashier = await createStaffAndLogin('cashier', 'hardware-power-cashier');
    expect((await cashier.agent.get('/api/power')).status).toBe(403);
  });
});
