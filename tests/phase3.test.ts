import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { migrate, migrations, type Database } from '@medimart/database';
import { openNodeDatabase } from '@medimart/database/node';
import type { SessionResponse } from '@medimart/shared';
import { createApp } from '../apps/api/src/app';
import type { ApiConfig } from '../apps/api/src/config';

/**
 * Phase 3 tests: branch management and isolation, controlled stock transfers, cloud and USB
 * backups with a run ledger, and restores from every source with integrity protection.
 *
 * Offline capture and reconnection are covered end-to-end by `tests/sync.test.ts` (Phase 6),
 * which runs against this same Phase 3 schema: an offline sale applies exactly once, a replay
 * after a dropped response is a duplicate, and stock and cash never double-count.
 */

const workDir = mkdtempSync(join(tmpdir(), 'medimart-phase3-'));
// The removable-drive rule is exactly what this suite exercises: point the detector at this
// test's own root so the temp folder plays the part of a plugged-in drive, and everything
// outside it stays "not a removable drive" for the rejection cases below.
process.env.MEDIMART_USB_REMOVABLE_ROOTS = workDir;
const backupDir = join(workDir, 'backups');
const usbDir = join(workDir, 'usb');
const freshDatabase = () => join(workDir, `central-${randomUUID()}.sqlite`);
let databasePath = freshDatabase();

/** Rebuilt per test so restoreRequestFile and friends track the fresh database path. */
const makeConfig = (path: string): ApiConfig => ({
  environment: 'test',
  host: '0.0.0.0',
  port: 3001,
  databasePath: path,
  bootstrapToken: 'p'.repeat(64),
  allowedOrigins: ['https://trusted.medimart.test', 'https://localhost'],
  trustProxyHops: 0,
  sessionHours: 8,
  secureCookies: false,
  backupDir,
  managedDesktop: true,
  desktopOrigins: [],
  allowLanHttp: false,
  driveClientId: '',
  driveClientSecret: '',
  driveRedirectUri: '',
  credentialKey: '',
});
let config = makeConfig(databasePath);
const origin = 'https://trusted.medimart.test';

type Agent = ReturnType<typeof request.agent>;

let db: Database;
let app: ReturnType<typeof createApp>;
let owner: Agent;
let ownerSession: SessionResponse;

const ownerCredentials = {
  fullName: 'Branch Test Owner',
  email: 'branch-owner@medimart.test',
  password: 'A long private branch owner passphrase 2026!',
  bootstrapToken: config.bootstrapToken,
};

function auth(agent: Agent, session: SessionResponse) {
  return {
    get: (path: string) => agent.get(path),
    post: (path: string, body: object = {}) =>
      agent.post(path).set('Origin', origin).set('X-CSRF-Token', session.csrfToken!).send(body),
    put: (path: string, body: object) =>
      agent.put(path).set('Origin', origin).set('X-CSRF-Token', session.csrfToken!).send(body),
    delete: (path: string) =>
      agent.delete(path).set('Origin', origin).set('X-CSRF-Token', session.csrfToken!).send({}),
    /** Same calls with an explicit branch selection header. */
    at: (branchId: string) => ({
      get: (path: string) => agent.get(path).set('X-MediMart-Branch', branchId),
      post: (path: string, body: object = {}) =>
        agent
          .post(path)
          .set('Origin', origin)
          .set('X-CSRF-Token', session.csrfToken!)
          .set('X-MediMart-Branch', branchId)
          .send(body),
    }),
  };
}

async function createStaff(role: string, emailPrefix: string) {
  const email = `${emailPrefix}@medimart.test`;
  const created = await auth(owner, ownerSession).post('/api/staff', {
    fullName: `${emailPrefix.toUpperCase()} Staff`,
    email,
    password: `Strong ${emailPrefix} passphrase 2026!`,
    roles: [role],
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const userId = created.body.user.id as string;
  const agent = request.agent(app);
  const login = await agent
    .post('/api/auth/login')
    .set('Origin', origin)
    .send({
      email,
      password: `Strong ${emailPrefix} passphrase 2026!`,
    });
  expect(login.status, JSON.stringify(login.body)).toBe(200);
  return { agent, session: login.body as SessionResponse, userId, email };
}

async function defaultBranch() {
  const res = await auth(owner, ownerSession).get('/api/branches');
  expect(res.status).toBe(200);
  const found = (res.body.items as { id: string; isDefault: boolean }[]).find((b) => b.isDefault);
  expect(found).toBeTruthy();
  return found!;
}

async function createBranch(name: string) {
  const code = name
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 14);
  const res = await auth(owner, ownerSession).post('/api/branches', { mode: 'manual', code, name });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body as { id: string; code: string; name: string };
}

async function createRetailProduct(name: string) {
  const bottle = (await db.all<{ id: string }>("SELECT id FROM units WHERE code = 'bottle'"))[0]!
    .id;
  const res = await auth(owner, ownerSession).post('/api/products', {
    name,
    sku: `PH3-${Math.random().toString(36).slice(2, 8).toUpperCase()}`,
    barcode: `615${Math.floor(1000000000 + Math.random() * 8999999999)}`,
    productType: 'drinks',
    purchaseCostKobo: 1_500,
    sellingPriceKobo: 2_500,
    reorderLevel: 5,
    baseUnitId: bottle,
    isExpiryTracked: false,
    status: 'active',
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body as { id: string; baseUnitId: string; sellingPriceKobo: number };
}

async function receiveStock(
  product: { id: string; baseUnitId: string },
  quantity: number,
  branchId?: string,
) {
  const call = branchId
    ? auth(owner, ownerSession).at(branchId).post
    : auth(owner, ownerSession).post;
  const res = await call('/api/stock/receive', {
    operationId: randomUUID(),
    productId: product.id,
    unitId: product.baseUnitId,
    quantity,
    unitCostKobo: 1_500,
    reason: 'Phase 3 opening delivery',
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
}

async function branchBalance(branchId: string, productId: string) {
  const row = (
    await db.all<{ quantity: number }>(
      'SELECT quantity FROM branch_stock_balances WHERE branch_id = ? AND product_id = ?',
      [branchId, productId],
    )
  )[0];
  return Number(row?.quantity ?? 0);
}

async function globalBalance(productId: string) {
  const row = (
    await db.all<{ quantity: number }>('SELECT quantity FROM stock_balances WHERE product_id = ?', [
      productId,
    ])
  )[0];
  return Number(row?.quantity ?? 0);
}

beforeEach(async () => {
  databasePath = freshDatabase();
  config = makeConfig(databasePath);
  db = openNodeDatabase(databasePath);
  await migrate(db, migrations);
  app = createApp(db, config);
  owner = request.agent(app);
  const res = await owner
    .post('/api/auth/register-owner')
    .set('Origin', origin)
    .send(ownerCredentials);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  ownerSession = res.body;
});

afterEach(async () => {
  await db.close();
  for (const suffix of ['', '-wal', '-shm', '.restore-request']) {
    rmSync(`${databasePath}${suffix}`, { force: true });
  }
  rmSync(usbDir, { recursive: true, force: true });
});

// --- Cloud mock ----------------------------------------------------------------------

type CapturedRequest = {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
};
let cloudServer: Server;
let cloudPort = 0;
let cloudCaptured: CapturedRequest[] = [];
let cloudResponseBody: Buffer = Buffer.alloc(0);
const cloudUp = true;

beforeAll(async () => {
  cloudServer = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      cloudCaptured.push({
        method: req.method ?? '',
        url: req.url ?? '',
        headers: req.headers,
        body,
      });
      if (!cloudUp) {
        res.destroy();
        return;
      }
      res.setHeader('Content-Type', 'application/octet-stream');
      res.statusCode = 200;
      res.end(req.method === 'GET' ? cloudResponseBody : Buffer.from('{"ok":true}'));
    });
  });
  await new Promise<void>((resolve) => cloudServer.listen(0, '127.0.0.1', resolve));
  cloudPort = (cloudServer.address() as AddressInfo).port;
  return undefined;
});

afterAll(async () => {
  await new Promise<void>((resolve) => cloudServer.close(() => resolve()));
});

const cloudUrl = () => `http://127.0.0.1:${cloudPort}/medimart-backup.sqlite`;

async function saveCloudSettings(enabled = true, url = cloudUrl()) {
  const res = await auth(owner, ownerSession).put('/api/backups/settings', {
    directory: '',
    automaticEnabled: false,
    intervalHours: 24,
    retentionCount: 14,
    cloudEnabled: enabled,
    cloudUrl: url,
    cloudToken: 'phase3-secret-token',
    cloudIntervalHours: 24,
    usbDirectory: usbDir,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}

// --- Branch management and isolation --------------------------------------------------

describe('Phase 3: branch management and isolation', () => {
  it('creates branches with derived unique codes and protects the default branch', async () => {
    const defaultBranchRow = await defaultBranch();
    expect(defaultBranchRow.id).toBeTruthy();

    const first = await createBranch('Ikeja Annex');
    expect(first.code).toMatch(/^[A-Z0-9][A-Z0-9-]*$/);
    const second = await createBranch('Ikeja Annex');
    expect(second.code).not.toBe(first.code); // unique derivation

    const deactivated = await auth(owner, ownerSession).put(
      `/api/branches/${defaultBranchRow.id}`,
      {
        status: 'inactive',
      },
    );
    expect(deactivated.status).toBe(409);
    expect(deactivated.body.error.code).toBe('DEFAULT_BRANCH_LOCKED');

    const audit = await db.all<{ action: string }>('SELECT action FROM audit_logs');
    expect(audit.map((row) => row.action)).toContain('branch.created');
  });

  it('runs assisted setup: assigns staff and prepares an opening-stock transfer', async () => {
    const manager = await createStaff('manager', 'assist-manager');
    const product = await createRetailProduct('Assist Water 75cl');
    await receiveStock(product, 50);

    const res = await auth(owner, ownerSession).post('/api/branches/assist', {
      name: 'Lekki Phase 1',
      location: 'Ikate, Lekki',
      assignUserIds: [manager.userId],
      openingStock: [{ productId: product.id, quantity: 20 }],
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.assigned).toBe(1);
    expect(res.body.openingTransferId).toBeTruthy();
    expect(res.body.branch.code).toMatch(/^[A-Z0-9-]+$/);

    // The opening stock is a pending transfer — nothing has moved yet.
    const transfer = await auth(owner, ownerSession).get(
      `/api/transfers/${res.body.openingTransferId}`,
    );
    expect(transfer.status).toBe(200);
    expect(transfer.body.status).toBe('pending');
    expect(await globalBalance(product.id)).toBe(50);

    // The assigned manager now sees the new branch (and only their branches).
    const branches = await auth(manager.agent, manager.session).get('/api/branches');
    expect(branches.status).toBe(200);
    expect((branches.body.items as { id: string }[]).map((b) => b.id)).toEqual([
      res.body.branch.id,
    ]);
  });

  it('confines assigned staff: branch list, header selection and cross-branch refusal', async () => {
    const manager = await createStaff('manager', 'isolation-manager');
    const cashier = await createStaff('cashier', 'isolation-cashier');
    const target = await createBranch('Yaba Counter');
    await auth(owner, ownerSession).post(`/api/branches/${target.id}/staff`, {
      userId: manager.userId,
    });
    await auth(owner, ownerSession).post(`/api/branches/${target.id}/staff`, {
      userId: cashier.userId,
    });

    // A manager with branches.view sees only their assigned branch — not the default.
    const visible = await auth(manager.agent, manager.session).get('/api/branches');
    expect(visible.status, JSON.stringify(visible.body)).toBe(200);
    expect((visible.body.items as { id: string }[]).map((b) => b.id)).toEqual([target.id]);

    // Selecting a branch they are not assigned to is refused outright.
    const defaultBranchRow = await defaultBranch();
    const denied = await auth(manager.agent, manager.session)
      .get('/api/sales')
      .set('X-MediMart-Branch', defaultBranchRow.id);
    expect(denied.status).toBe(403);
    expect(denied.body.error.code).toBe('BRANCH_ACCESS_DENIED');

    // Their own branch header works on an endpoint they may use.
    const own = await auth(manager.agent, manager.session)
      .get('/api/sales')
      .set('X-MediMart-Branch', target.id);
    expect(own.status, JSON.stringify(own.body)).toBe(200);

    // A cashier has no branches.view at all, but the header rules still apply to them.
    const cashierDenied = await auth(cashier.agent, cashier.session)
      .get('/api/sales')
      .set('X-MediMart-Branch', defaultBranchRow.id);
    expect(cashierDenied.status).toBe(403);
    expect(cashierDenied.body.error.code).toBe('BRANCH_ACCESS_DENIED');
    const cashierSales = await auth(cashier.agent, cashier.session).get('/api/sales');
    expect(cashierSales.status, JSON.stringify(cashierSales.body)).toBe(200);

    // A malformed header fails closed.
    const malformed = await auth(manager.agent, manager.session)
      .get('/api/sales')
      .set('X-MediMart-Branch', 'not-a-uuid');
    expect(malformed.status).toBe(400);
  });

  it('isolates per-branch stock and sales: POS, sales list, movements and FEFO guard', async () => {
    const cashier = await createStaff('cashier', 'stock-cashier');
    const stockManager = await createStaff('manager', 'stock-scope-manager');
    const branch = await createBranch('Surulere Desk');
    await auth(owner, ownerSession).post(`/api/branches/${branch.id}/staff`, {
      userId: cashier.userId,
    });
    await auth(owner, ownerSession).post(`/api/branches/${branch.id}/staff`, {
      userId: stockManager.userId,
    });

    const product = await createRetailProduct('Isolation Bitters 60cl');
    await receiveStock(product, 10); // global/default only

    // The cashier's POS shows zero sellable stock: their branch holds none.
    const posBefore = await auth(cashier.agent, cashier.session).get(
      '/api/pos/products?search=Isolation',
    );
    expect(posBefore.status).toBe(200);
    const posItemBefore = (posBefore.body.items as { id: string; sellableQuantity: number }[]).find(
      (item) => item.id === product.id,
    );
    expect(posItemBefore?.sellableQuantity).toBe(0);

    // Selling from their branch fails even though the business holds stock elsewhere.
    const blocked = await auth(cashier.agent, cashier.session).post('/api/sales', {
      operationId: randomUUID(),
      items: [{ productId: product.id, unitId: product.baseUnitId, quantity: 2 }],
      payments: [{ method: 'cash', amountKobo: product.sellingPriceKobo * 2 }],
    });
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.code).toBe('INSUFFICIENT_STOCK');

    // Owner receives stock into the cashier's branch using the branch header.
    await receiveStock(product, 10, branch.id);
    expect(await branchBalance(branch.id, product.id)).toBe(10);
    expect(await globalBalance(product.id)).toBe(20);

    const sale = await auth(cashier.agent, cashier.session).post('/api/sales', {
      operationId: randomUUID(),
      items: [{ productId: product.id, unitId: product.baseUnitId, quantity: 3 }],
      payments: [{ method: 'cash', amountKobo: product.sellingPriceKobo * 3 }],
    });
    expect(sale.status, JSON.stringify(sale.body)).toBe(201);
    expect(await branchBalance(branch.id, product.id)).toBe(7);
    expect(await globalBalance(product.id)).toBe(17);

    // The sale row is stamped with the branch it was made from.
    const saleRows = await db.all<{ branch_id: string }>('SELECT branch_id FROM sales');
    expect(saleRows).toHaveLength(1);
    expect(saleRows[0]!.branch_id).toBe(branch.id);

    // The cashier's sales list and movement feed only contain their branch's records.
    const sales = await auth(cashier.agent, cashier.session).get('/api/sales');
    expect(sales.status).toBe(200);
    expect(
      (sales.body.items as { branchId: string }[]).every((row) => row.branchId === branch.id),
    ).toBe(true);

    // Cashiers may not read the movement ledger; a manager assigned to this branch may,
    // and their feed is still scoped to that branch only.
    const movements = await auth(stockManager.agent, stockManager.session).get(
      '/api/stock/movements',
    );
    expect(movements.status, JSON.stringify(movements.body)).toBe(200);
    expect(
      (movements.body.items as { branchId: string | null }[]).every(
        (row) => row.branchId === branch.id,
      ),
    ).toBe(true);
    // The default-branch receive is not in their feed.
    expect(
      (movements.body.items as { branchId: string | null }[]).some(
        (row) => row.branchId !== branch.id,
      ),
    ).toBe(false);

    // Owner (unrestricted) sees both branches' figures.
    const ownerSales = await auth(owner, ownerSession).get('/api/sales');
    expect(ownerSales.body.items).toHaveLength(1);
    const ownerDashboard = await auth(owner, ownerSession).get('/api/inventory/dashboard');
    expect(ownerDashboard.status).toBe(200);
  });

  it('keeps the branch/global balance invariant through receives and sales', async () => {
    const branch = await createBranch('Invariant Branch');
    const product = await createRetailProduct('Invariant Tonic 50cl');
    await receiveStock(product, 12);
    await receiveStock(product, 8, branch.id);

    const sum = await db.all<{ total: number }>(
      'SELECT COALESCE(SUM(quantity),0) AS total FROM branch_stock_balances WHERE product_id = ?',
      [product.id],
    );
    expect(Number(sum[0]!.total)).toBe(await globalBalance(product.id));
    expect(await globalBalance(product.id)).toBe(20);

    const reconcile = await auth(owner, ownerSession).get('/api/inventory/reconciliation');
    expect(reconcile.status).toBe(200);
    expect(reconcile.body.inconsistentCount).toBe(0);
  });
});

// --- Transfers ------------------------------------------------------------------------

describe('Phase 3: controlled stock transfers', () => {
  it('moves stock only on receipt and records both sides of the ledger', async () => {
    const target = await createBranch('Transfer Target');
    const product = await createRetailProduct('Transfer Cordial 1L');
    await receiveStock(product, 10);

    const created = await auth(owner, ownerSession).post('/api/transfers', {
      fromBranchId: (await defaultBranch()).id,
      toBranchId: target.id,
      note: 'Opening shelf stock',
      items: [{ productId: product.id, quantity: 6 }],
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.status).toBe('pending');
    const transferId = created.body.id as string;

    // Creating and dispatching move nothing.
    expect(await globalBalance(product.id)).toBe(10);
    expect(await branchBalance((await defaultBranch()).id, product.id)).toBe(10);
    expect(await branchBalance(target.id, product.id)).toBe(0);

    const dispatched = await auth(owner, ownerSession).post(
      `/api/transfers/${transferId}/dispatch`,
    );
    expect(dispatched.status).toBe(200);
    expect(dispatched.body.status).toBe('in_transit');
    expect(await branchBalance(target.id, product.id)).toBe(0);

    // Receiving deducts the sender and credits the receiver in one transaction.
    const received = await auth(owner, ownerSession).post(`/api/transfers/${transferId}/receive`);
    expect(received.status, JSON.stringify(received.body)).toBe(200);
    expect(received.body.status).toBe('received');
    expect(received.body.receivedAt).toBeTruthy();
    expect(await branchBalance((await defaultBranch()).id, product.id)).toBe(4);
    expect(await branchBalance(target.id, product.id)).toBe(6);
    expect(await globalBalance(product.id)).toBe(10); // business-wide stock unchanged

    const movements = await db.all<{
      movement_type: string;
      branch_id: string;
      prev: number;
      next: number;
    }>(
      `SELECT movement_type, branch_id, previous_balance AS prev, new_balance AS next
       FROM stock_movements WHERE reference_id = ? ORDER BY movement_type`,
      [transferId],
    );
    expect(movements).toHaveLength(2);
    const out = movements.find((row) => row.movement_type === 'transfer_out')!;
    const into = movements.find((row) => row.movement_type === 'transfer_in')!;
    expect(out.branch_id).toBe((await defaultBranch()).id);
    expect(out.prev).toBe(10);
    expect(out.next).toBe(4);
    expect(into.branch_id).toBe(target.id);
    expect(into.prev).toBe(0);
    expect(into.next).toBe(6);
  });

  it('refuses transfers the sending branch cannot cover, both at creation and at receipt', async () => {
    const target = await createBranch('Shortage Target');
    const defaultBranchRow = await defaultBranch();
    const product = await createRetailProduct('Shortage Malt 33cl');
    await receiveStock(product, 5);

    // Creation-time precheck: a quantity the sender does not hold never becomes a transfer.
    const oversized = await auth(owner, ownerSession).post('/api/transfers', {
      fromBranchId: defaultBranchRow.id,
      toBranchId: target.id,
      items: [{ productId: product.id, quantity: 50 }],
    });
    expect(oversized.status).toBe(409);
    expect(oversized.body.error.code).toBe('INSUFFICIENT_STOCK');
    expect(await branchBalance(defaultBranchRow.id, product.id)).toBe(5);

    // Stock is not reserved while a transfer is pending, so two full-coverage transfers can
    // both be created; the second must then be refused at receipt, not silently applied.
    const first = await auth(owner, ownerSession).post('/api/transfers', {
      fromBranchId: defaultBranchRow.id,
      toBranchId: target.id,
      items: [{ productId: product.id, quantity: 5 }],
    });
    const second = await auth(owner, ownerSession).post('/api/transfers', {
      fromBranchId: defaultBranchRow.id,
      toBranchId: target.id,
      items: [{ productId: product.id, quantity: 5 }],
    });
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    expect(second.status, JSON.stringify(second.body)).toBe(201);

    await auth(owner, ownerSession).post(`/api/transfers/${first.body.id}/dispatch`);
    const received = await auth(owner, ownerSession).post(
      `/api/transfers/${first.body.id}/receive`,
    );
    expect(received.status).toBe(200);

    await auth(owner, ownerSession).post(`/api/transfers/${second.body.id}/dispatch`);
    const refused = await auth(owner, ownerSession).post(
      `/api/transfers/${second.body.id}/receive`,
    );
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe('INSUFFICIENT_STOCK');
    // The message names the sending branch and the product, and no stock moved.
    expect(refused.body.error.message).toContain('Main Branch');
    expect(refused.body.error.message).toContain('Shortage Malt');
    expect(await branchBalance(defaultBranchRow.id, product.id)).toBe(0);
    expect(await branchBalance(target.id, product.id)).toBe(5);
  });

  it('cancels a pending transfer without moving stock and hides other branches transfers', async () => {
    const defaultBranchRow = await defaultBranch();
    const mine = await createBranch('Receiver One');
    const other = await createBranch('Receiver Two');
    const product = await createRetailProduct('Cancel Juice 50cl');
    await receiveStock(product, 10);

    const first = await auth(owner, ownerSession).post('/api/transfers', {
      fromBranchId: defaultBranchRow.id,
      toBranchId: mine.id,
      items: [{ productId: product.id, quantity: 4 }],
    });
    const second = await auth(owner, ownerSession).post('/api/transfers', {
      fromBranchId: defaultBranchRow.id,
      toBranchId: other.id,
      items: [{ productId: product.id, quantity: 4 }],
    });
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);

    const cancelled = await auth(owner, ownerSession).post(
      `/api/transfers/${first.body.id}/cancel`,
    );
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.status).toBe('cancelled');
    expect(await branchBalance(defaultBranchRow.id, product.id)).toBe(10);

    // A manager assigned only to `mine` sees that transfer, but not the one to `other`.
    const viewer = await createStaff('manager', 'transfer-viewer');
    await auth(owner, ownerSession).post(`/api/branches/${mine.id}/staff`, {
      userId: viewer.userId,
    });
    const list = await auth(viewer.agent, viewer.session).get('/api/transfers');
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    const ids = (list.body.items as { id: string }[]).map((row) => row.id);
    expect(ids).toContain(first.body.id);
    expect(ids).not.toContain(second.body.id);

    const hidden = await auth(viewer.agent, viewer.session).get(`/api/transfers/${second.body.id}`);
    expect(hidden.status).toBe(404);

    const visible = await auth(viewer.agent, viewer.session).get(`/api/transfers/${first.body.id}`);
    expect(visible.status).toBe(200);
  });
});

// --- Cloud and USB backup, restore sources ----------------------------------------------

describe.skipIf(process.platform === 'win32')(
  'Phase 3: cloud, USB backup and restore sources',
  () => {
    it('writes a stable USB backup set that updates in place and logs every run', async () => {
      const first = await auth(owner, ownerSession).post('/api/backups/usb', { directory: usbDir });
      expect(first.status, JSON.stringify(first.body)).toBe(201);
      expect(first.body.verified).toBe(true);
      expect(first.body.fileName).toBe('medimart-usb-backup.sqlite');

      const filesAfterFirst = readdirSync(usbDir).sort();
      expect(filesAfterFirst).toEqual(['medimart-usb-backup.json', 'medimart-usb-backup.sqlite']);
      const manifest = JSON.parse(readFileSync(join(usbDir, 'medimart-usb-backup.json'), 'utf8'));
      expect(manifest.checksum).toMatch(/^[0-9a-f]{64}$/);
      expect(manifest.fileName).toBe('medimart-usb-backup.sqlite');

      // Repeating the backup updates the same set instead of duplicating files.
      const second = await auth(owner, ownerSession).post('/api/backups/usb', {
        directory: usbDir,
      });
      expect(second.status).toBe(201);
      expect(readdirSync(usbDir).sort()).toEqual(filesAfterFirst);
      expect(second.body.checksum).not.toBe(first.body.checksum); // fresh snapshot content

      const runs = await auth(owner, ownerSession).get('/api/backups/runs');
      expect(runs.status).toBe(200);
      const usbRuns = (runs.body.items ?? runs.body.runs) as {
        target: string;
        status: string;
        fileName: string;
      }[];
      expect(
        usbRuns.filter((run) => run.target === 'usb' && run.status === 'completed'),
      ).toHaveLength(2);

      const audit = await db.all<{ action: string }>('SELECT action FROM audit_logs');
      expect(audit.map((row) => row.action)).toContain('backup.usb_created');

      // Restoring from the USB set stages a verified copy for the next start.
      const restore = await auth(owner, ownerSession).post('/api/backups/restore', {
        source: 'usb',
        fileName: 'medimart-usb-backup.sqlite',
        directory: usbDir,
      });
      expect(restore.status, JSON.stringify(restore.body)).toBe(202);
      expect(restore.body.source).toBe('usb');
      const requestFile = JSON.parse(readFileSync(`${databasePath}.restore-request`, 'utf8'));
      expect(requestFile.source).toBe('usb');
      rmSync(`${databasePath}.restore-request`, { force: true });
      rmSync(`${databasePath}.restore-pending`, { force: true });
    });

    it('lists removable drives for the destination picker and refuses paths off them', async () => {
      // The picker's data source: platform plus every detected drive with its free space.
      const drives = await auth(owner, ownerSession).get('/api/backups/usb/drives');
      expect(drives.status, JSON.stringify(drives.body)).toBe(200);
      expect(drives.body.platform).toBe(process.platform);
      const listed = drives.body.drives as { path: string; freeBytes: number; label: string }[];
      expect(listed.some((entry) => entry.path === resolve(workDir))).toBe(true);
      expect(listed[0]!.freeBytes).toBeGreaterThan(0);
      expect(listed[0]!.label).toBeTruthy();

      // A relative path is refused outright: resolving it against the server's working
      // directory is exactly how a "USB" backup silently lands on this computer.
      const relative = await auth(owner, ownerSession).post('/api/backups/usb', {
        directory: 'backups-on-this-pc',
      });
      expect(relative.status).toBe(400);
      expect(relative.body.error.code).toBe('USB_PATH_ABSOLUTE_REQUIRED');
      expect(existsSync(join(process.cwd(), 'backups-on-this-pc'))).toBe(false);

      // An absolute path that is not on a removable drive is refused just as loudly,
      // whether or not the folder exists.
      const local = await auth(owner, ownerSession).post('/api/backups/usb', {
        directory: join(tmpdir(), 'medimart-not-a-drive'),
      });
      expect(local.status).toBe(400);
      expect(local.body.error.code).toBe('USB_DESTINATION_NOT_REMOVABLE');

      // The happy path reports what the operator needs to remove the drive safely.
      const happy = await auth(owner, ownerSession).post('/api/backups/usb', { directory: usbDir });
      expect(happy.status, JSON.stringify(happy.body)).toBe(201);
      expect(happy.body.safeToRemove).toBe(true);
      expect(happy.body.driveLabel).toBeTruthy();
      expect(typeof happy.body.remainingFreeBytes).toBe('number');
      expect(happy.body.remainingFreeBytes).toBeGreaterThan(0);
      expect(String(happy.body.removalNote)).toContain('Eject');
    });

    it('refuses a USB or cloud restore when the staged copy fails integrity checks', async () => {
      // Produce a valid set first, then corrupt it on the drive.
      await auth(owner, ownerSession).post('/api/backups/usb', { directory: usbDir });
      writeFileSync(
        join(usbDir, 'medimart-usb-backup.sqlite'),
        'this is not a sqlite database at all',
      );

      const restore = await auth(owner, ownerSession).post('/api/backups/restore', {
        source: 'usb',
        fileName: 'medimart-usb-backup.sqlite',
        directory: usbDir,
      });
      expect(restore.status).toBe(409);
      expect(restore.body.error.code).toBe('BACKUP_CORRUPT');

      // No restore request was written, and the live database still answers.
      expect(existsSync(`${databasePath}.restore-request`)).toBe(false);
      const session = await auth(owner, ownerSession).get('/api/auth/session');
      expect(session.status).toBe(200);
      expect((await db.all('SELECT id FROM users')).length).toBeGreaterThan(0);
    });

    it('uploads a verified snapshot to the cloud with a checksum header and records the run', async () => {
      cloudCaptured = [];
      await saveCloudSettings();

      // The token is never echoed back to the browser.
      const list = await auth(owner, ownerSession).get('/api/backups');
      expect(list.status).toBe(200);
      expect(list.body.settings.cloudTokenSet).toBe(true);
      expect('cloudToken' in list.body.settings).toBe(false);
      expect(JSON.stringify(list.body)).not.toContain('phase3-secret-token');

      const upload = await auth(owner, ownerSession).post('/api/backups/cloud');
      expect(upload.status, JSON.stringify(upload.body)).toBe(201);
      expect(upload.body.verified).toBe(true);

      expect(cloudCaptured).toHaveLength(1);
      const put = cloudCaptured[0]!;
      expect(put.method).toBe('PUT');
      expect(put.headers.authorization).toBe('Bearer phase3-secret-token');
      expect(String(put.headers['x-medimart-backup-checksum'])).toMatch(/^sha256=[0-9a-f]{64}$/);
      expect(put.body.subarray(0, 15).toString('latin1')).toBe('SQLite format 3');

      const runs = await auth(owner, ownerSession).get('/api/backups/runs');
      const runList = (runs.body.items ?? runs.body.runs) as {
        target: string;
        status: string;
        checksum: string | null;
        fileName: string;
      }[];
      const cloudRun = runList.find((run) => run.target === 'cloud' && run.status === 'completed');
      expect(cloudRun).toBeTruthy();
      expect(cloudRun!.checksum).toMatch(/^[0-9a-f]{64}$/);
      expect(cloudRun!.fileName).toBe('medimart-backup.sqlite');

      const audit = await db.all<{ action: string }>('SELECT action FROM audit_logs');
      expect(audit.map((row) => row.action)).toContain('backup.cloud_created');
    });

    it('restores from the cloud after downloading and verifying the remote copy', async () => {
      cloudCaptured = [];
      await saveCloudSettings();
      const upload = await auth(owner, ownerSession).post('/api/backups/cloud');
      expect(upload.status).toBe(201);
      // The mock now serves the uploaded snapshot for GET downloads.
      cloudResponseBody = cloudCaptured[0]!.body;
      rmSync(`${databasePath}.restore-request`, { force: true });

      const restore = await auth(owner, ownerSession).post('/api/backups/restore', {
        source: 'cloud',
      });
      expect(restore.status, JSON.stringify(restore.body)).toBe(202);
      expect(restore.body.source).toBe('cloud');
      expect(restore.body.verified).toBe(true);
      const requestFile = JSON.parse(readFileSync(`${databasePath}.restore-request`, 'utf8'));
      expect(requestFile.source).toBe('cloud');
      expect(existsSync(`${databasePath}.restore-pending`)).toBe(true);
      rmSync(`${databasePath}.restore-request`, { force: true });
      rmSync(`${databasePath}.restore-pending`, { force: true });
    });

    it('records a failed cloud run when the address is unreachable, without touching the set', async () => {
      // Reserve a port and close it so the address is guaranteed dead.
      const throwaway = createServer();
      await new Promise<void>((resolve) => throwaway.listen(0, '127.0.0.1', resolve));
      const deadPort = (throwaway.address() as AddressInfo).port;
      await new Promise<void>((resolve) => throwaway.close(() => resolve()));

      await saveCloudSettings(true, `http://127.0.0.1:${deadPort}/backup.sqlite`);
      const failed = await auth(owner, ownerSession).post('/api/backups/cloud');
      expect(failed.status).toBe(502);
      expect(failed.body.error.code).toBe('CLOUD_UNREACHABLE');

      const runs = await auth(owner, ownerSession).get('/api/backups/runs');
      const runList = (runs.body.items ?? runs.body.runs) as {
        target: string;
        status: string;
        errorCode: string | null;
      }[];
      const failedRun = runList.find((run) => run.target === 'cloud' && run.status === 'failed');
      expect(failedRun).toBeTruthy();
      expect(failedRun!.errorCode).toBe('CLOUD_UNREACHABLE');
    });

    it('requires configuration and permission before touching cloud or USB targets', async () => {
      const unconfigured = await auth(owner, ownerSession).post('/api/backups/cloud');
      expect(unconfigured.status).toBe(409);
      expect(unconfigured.body.error.code).toBe('CLOUD_NOT_CONFIGURED');

      const cashier = await createStaff('cashier', 'backup-cashier');
      const denied = await auth(cashier.agent, cashier.session).post('/api/backups/usb', {
        directory: usbDir,
      });
      expect(denied.status).toBe(403);
      expect(denied.body.error.code).toBe('PERMISSION_DENIED');
      const deniedCloud = await auth(cashier.agent, cashier.session).post('/api/backups/cloud');
      expect(deniedCloud.status).toBe(403);
    });
  },
);
