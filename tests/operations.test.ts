import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { migrate, migrations, type Database } from '@medimart/database';
import { openNodeDatabase } from '@medimart/database/node';
import type { SessionResponse } from '@medimart/shared';
import { createApp } from '../apps/api/src/app';
import type { ApiConfig } from '../apps/api/src/config';

// Phase 2: business operations — patient/customer linking, dual pricing, deposits,
// payment corrections, purchase returns, and report reconciliation against real data.
const config: ApiConfig = {
  environment: 'test',
  host: '0.0.0.0',
  port: 3001,
  databasePath: ':memory:',
  bootstrapToken: '9'.repeat(64),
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
  fullName: 'Ngozi Eze',
  email: 'owner@medimart.test',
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
  const row = (await db.all<{ id: string }>('SELECT id FROM units WHERE code = ?', [code]))[0];
  if (!row) throw new Error(`Missing unit ${code}`);
  return row.id;
}

async function categoryId(name: string) {
  const row = (
    await db.all<{ id: string }>('SELECT id FROM categories WHERE name = ? COLLATE NOCASE', [name])
  )[0];
  if (!row) throw new Error(`Missing category ${name}`);
  return row.id;
}

const today = () => new Date().toISOString().slice(0, 10);
const futureDate = (days: number) =>
  new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);

async function createMedicineWithPack(overrides: Record<string, unknown> = {}) {
  const tablet = await unitId('tablet');
  const pack = await unitId('pack');
  const res = await auth(owner, ownerSession).post('/api/products', {
    name: 'Amoxicillin 500mg',
    genericName: 'Amoxicillin',
    brand: 'GSK',
    sku: `MED-${Math.random().toString(36).slice(2, 8).toUpperCase()}`,
    barcode: `890${Math.floor(1000000000 + Math.random() * 8999999999)}`,
    productType: 'medicine',
    categoryId: await categoryId('Antibiotics'),
    description: 'Broad spectrum antibiotic capsules',
    manufacturer: 'GSK',
    purchaseCostKobo: 4_000,
    sellingPriceKobo: 10_000,
    reorderLevel: 20,
    baseUnitId: tablet,
    isExpiryTracked: true,
    status: 'active',
    units: [{ unitId: pack, factor: 10 }],
    ...overrides,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body as { id: string; name: string; baseUnitId: string };
}

async function receiveBatch(input: {
  productId: string;
  unitId: string;
  quantity: number;
  unitCostKobo: number;
  batchNumber: string;
  expiryDate: string;
}) {
  const res = await auth(owner, ownerSession).post('/api/stock/receive', {
    operationId: randomUUID(),
    productId: input.productId,
    unitId: input.unitId,
    quantity: input.quantity,
    unitCostKobo: input.unitCostKobo,
    reason: 'Supplier delivery',
    batchNumber: input.batchNumber,
    expiryDate: input.expiryDate,
    movementType: 'stock_received',
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
}

async function createCustomer(fullName: string, phone: string) {
  const res = await auth(owner, ownerSession).post('/api/customers', { fullName, phone });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body as { id: string; fullName: string };
}

async function registerPatient(body: Record<string, unknown>) {
  const res = await auth(owner, ownerSession).post('/api/patients', body);
  return { status: res.status, body: res.body as { id: string; customerId?: string } };
}

async function supplierWithReceivedPack(costPerPack: number) {
  const supplierRes = await auth(owner, ownerSession).post('/api/suppliers', {
    name: 'Kola Wholesalers',
    contactPerson: 'Kola Ade',
    phone: '+2348023456789',
    address: '5 Trade Fair Road, Lagos',
    status: 'active',
  });
  expect(supplierRes.status).toBe(201);
  const supplier = supplierRes.body as { id: string };
  const product = await createMedicineWithPack();
  const pack = await unitId('pack');
  const purchaseRes = await auth(owner, ownerSession).post('/api/purchases', {
    operationId: randomUUID(),
    supplierId: supplier.id,
    items: [{ productId: product.id, unitId: pack, quantity: 2, unitCostKobo: costPerPack }],
    status: 'ordered',
    orderDiscountKobo: 0,
    additionalChargesKobo: 0,
  });
  expect(purchaseRes.status, JSON.stringify(purchaseRes.body)).toBe(201);
  const purchase = purchaseRes.body as { id: string; items: Array<{ id: string }> };
  const receiptRes = await auth(owner, ownerSession).post(
    `/api/purchases/${purchase.id}/receipts`,
    {
      operationId: randomUUID(),
      receivedDate: today(),
      items: [
        {
          purchaseOrderItemId: purchase.items[0]!.id,
          quantityReceived: 1,
          unitCostKobo: costPerPack,
          batchNumber: 'RET-B1',
          expiryDate: futureDate(400),
        },
      ],
    },
  );
  expect(receiptRes.status, JSON.stringify(receiptRes.body)).toBe(201);
  const receipt = receiptRes.body as { receipt: { items: Array<{ id: string }> } };
  return { supplier, product, purchase, itemId: receipt.receipt.items[0]!.id };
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

describe('Phase 2: business operations', () => {
  it('links patient registration to customer accounts without duplicate registration', async () => {
    // A brand-new patient automatically gets a billing account.
    const first = await registerPatient({
      fullName: 'Chinedu Bale',
      dateOfBirth: '1992-02-02',
      gender: 'male',
      phone: '0801-234-5678',
    });
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    const accounts = await db.all<{ id: string }>(
      "SELECT id FROM customers WHERE full_name = 'Chinedu Bale' AND deleted_at IS NULL",
    );
    expect(accounts).toHaveLength(1);
    const patientRow = (
      await db.all<{ customer_id: string | null }>(
        'SELECT customer_id FROM patients WHERE id = ?',
        [first.body.id],
      )
    )[0]!;
    expect(patientRow.customer_id).toBe(accounts[0]!.id);

    // Registering a customer first, then a patient with the same formatted phone and name,
    // links to the existing account instead of creating a second one.
    const existing = await createCustomer('Ada Source', '0803-999-8888');
    const linked = await registerPatient({
      fullName: 'Ada Source',
      dateOfBirth: '1988-06-10',
      gender: 'female',
      phone: '0803 999 8888',
    });
    expect(linked.status, JSON.stringify(linked.body)).toBe(201);
    expect(linked.body.customerId).toBe(existing.id);
    const adaAccounts = await db.all<{ id: string }>(
      "SELECT id FROM customers WHERE full_name = 'Ada Source' AND deleted_at IS NULL",
    );
    expect(adaAccounts).toHaveLength(1);

    // A distinct person who happens to share a name gets their own account (with a reason).
    const sameName = await registerPatient({
      fullName: 'Chinedu Bale',
      dateOfBirth: '2001-01-01',
      gender: 'male',
      phone: '0802-111-2222',
      duplicateReason: 'Namesake referred by the first patient',
    });
    expect(sameName.status, JSON.stringify(sameName.body)).toBe(201);
    expect(sameName.body.customerId).not.toBe(accounts[0]!.id);
    const baleAccounts = await db.all<{ id: string }>(
      "SELECT id FROM customers WHERE full_name = 'Chinedu Bale' AND deleted_at IS NULL",
    );
    expect(baleAccounts).toHaveLength(2);

    // Manual duplicate registration is refused: the phone already belongs to a customer.
    const duplicate = await auth(owner, ownerSession).post('/api/customers', {
      fullName: 'Ada Copy',
      phone: '08039998888',
    });
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.error.code).toBe('CUSTOMER_PHONE_IN_USE');
  });

  it('applies retail and wholesale pricing with minimums and real batch costs', async () => {
    const product = await createMedicineWithPack();
    const tablet = await unitId('tablet');
    const pack = await unitId('pack');
    await receiveBatch({
      productId: product.id,
      unitId: tablet,
      quantity: 50,
      unitCostKobo: 4_000,
      batchNumber: 'EARLY',
      expiryDate: futureDate(300),
    });
    await receiveBatch({
      productId: product.id,
      unitId: tablet,
      quantity: 50,
      unitCostKobo: 6_000,
      batchNumber: 'SOON',
      expiryDate: futureDate(60),
    });

    const setPrice = (unitId: string, price: number, minimum: number) =>
      auth(owner, ownerSession).put(`/api/products/${product.id}/wholesale`, {
        unitId,
        price,
        minimum,
      });
    expect((await setPrice(tablet, 7_000, 20)).status).toBe(200);
    expect((await setPrice(pack, 65_000, 2)).status).toBe(200);
    const configured = await auth(owner, ownerSession).get(`/api/products/${product.id}/wholesale`);
    expect(configured.status).toBe(200);
    expect(configured.body).toHaveLength(2);

    const wholesaleCustomer = await createCustomer('Wholesale Mart', '0805-222-3344');
    expect(
      (
        await auth(owner, ownerSession).put(`/api/customers/${wholesaleCustomer.id}/wholesale`, {
          discount: 10,
        })
      ).status,
    ).toBe(200);

    // Retail checkout stays on the retail price by default.
    const retail = await auth(owner, ownerSession).post('/api/sales', {
      operationId: randomUUID(),
      items: [{ productId: product.id, unitId: tablet, quantity: 25, lineDiscountKobo: 0 }],
      payments: [{ method: 'cash', amountKobo: 250_000 }],
    });
    expect(retail.status, JSON.stringify(retail.body)).toBe(201);
    expect(retail.body.pricing).toBe('retail');
    expect(retail.body.totalKobo).toBe(250_000);

    // A small retail basket must never pick up the wholesale price.
    const smallRetail = await auth(owner, ownerSession).post('/api/sales', {
      operationId: randomUUID(),
      items: [{ productId: product.id, unitId: tablet, quantity: 10, lineDiscountKobo: 0 }],
      payments: [{ method: 'cash', amountKobo: 100_000 }],
    });
    expect(smallRetail.body.totalKobo).toBe(100_000);

    // Wholesale checkout applies the configured unit price and customer discount.
    const wholesale = await auth(owner, ownerSession).post('/api/sales', {
      operationId: randomUUID(),
      pricing: 'wholesale',
      customerId: wholesaleCustomer.id,
      items: [
        {
          productId: product.id,
          unitId: tablet,
          quantity: 20,
          lineDiscountKobo: 0,
          expectedPriceKobo: 6_300,
        },
      ],
      payments: [{ method: 'pos_terminal', amountKobo: 126_000, reference: 'WS-1' }],
    });
    expect(wholesale.status, JSON.stringify(wholesale.body)).toBe(201);
    expect(wholesale.body.pricing).toBe('wholesale');
    expect(wholesale.body.totalKobo).toBe(126_000);

    // Minimum wholesale quantities and eligibility are enforced on the server.
    const belowMinimum = await auth(owner, ownerSession).post('/api/sales', {
      operationId: randomUUID(),
      pricing: 'wholesale',
      customerId: wholesaleCustomer.id,
      items: [{ productId: product.id, unitId: tablet, quantity: 15, lineDiscountKobo: 0 }],
      payments: [{ method: 'cash', amountKobo: 100_000 }],
    });
    expect(belowMinimum.status).toBe(409);
    expect(belowMinimum.body.error.code).toBe('WHOLESALE_MINIMUM');

    const stalePrice = await auth(owner, ownerSession).post('/api/sales', {
      operationId: randomUUID(),
      pricing: 'wholesale',
      customerId: wholesaleCustomer.id,
      items: [
        {
          productId: product.id,
          unitId: tablet,
          quantity: 20,
          lineDiscountKobo: 0,
          expectedPriceKobo: 7_000,
        },
      ],
      payments: [{ method: 'cash', amountKobo: 126_000 }],
    });
    expect(stalePrice.status).toBe(409);
    expect(stalePrice.body.error.code).toBe('PRICE_CHANGED');

    const unapproved = await createCustomer('Street Kiosk', '0807-333-4455');
    const notEligible = await auth(owner, ownerSession).post('/api/sales', {
      operationId: randomUUID(),
      pricing: 'wholesale',
      customerId: unapproved.id,
      items: [{ productId: product.id, unitId: tablet, quantity: 30, lineDiscountKobo: 0 }],
      payments: [{ method: 'cash', amountKobo: 200_000 }],
    });
    expect(notEligible.status).toBe(409);
    expect(notEligible.body.error.code).toBe('WHOLESALE_CUSTOMER');

    const noCustomer = await auth(owner, ownerSession).post('/api/sales', {
      operationId: randomUUID(),
      pricing: 'wholesale',
      items: [{ productId: product.id, unitId: tablet, quantity: 30, lineDiscountKobo: 0 }],
      payments: [{ method: 'cash', amountKobo: 200_000 }],
    });
    expect(noCustomer.status).toBe(409);

    const cashier = await createStaffAndLogin('cashier', 'tierclerk');
    const forbiddenTier = await auth(cashier.agent, cashier.session).post('/api/sales', {
      operationId: randomUUID(),
      pricing: 'wholesale',
      customerId: wholesaleCustomer.id,
      items: [{ productId: product.id, unitId: tablet, quantity: 30, lineDiscountKobo: 0 }],
      payments: [{ method: 'cash', amountKobo: 200_000 }],
    });
    expect(forbiddenTier.status).toBe(403);
    expect(
      (
        await auth(cashier.agent, cashier.session).put(`/api/products/${product.id}/wholesale`, {
          unitId: tablet,
          price: 1,
          minimum: 1,
        })
      ).status,
    ).toBe(403);

    // Profit is costed from the batches actually sold (FEFO: SOON batch first).
    const cogs = async (saleId: string) =>
      Number(
        (
          await db.all<{ cogs: number }>('SELECT cogs_kobo AS cogs FROM sales WHERE id = ?', [
            saleId,
          ])
        )[0]!.cogs,
      );
    expect(await cogs(retail.body.id)).toBe(150_000); // 25 × 6,000 from SOON
    expect(await cogs(smallRetail.body.id)).toBe(60_000); // 10 × 6,000 from SOON
    expect(await cogs(wholesale.body.id)).toBe(110_000); // 15 × 6,000 + 5 × 4,000

    // Sales history can be filtered by pricing tier.
    const wholesaleOnly = await auth(owner, ownerSession).get('/api/sales?pricing=wholesale');
    expect(wholesaleOnly.status).toBe(200);
    expect(wholesaleOnly.body.items).toHaveLength(1);
    expect(wholesaleOnly.body.items[0]!.pricing).toBe('wholesale');

    // Reports reconcile to the real transactions: per-tier revenue, cost and profit.
    const report = await auth(owner, ownerSession).get(
      `/api/reports/sales?from=${today()}&to=${today()}`,
    );
    expect(report.status, JSON.stringify(report.body)).toBe(200);
    const pricingRows = report.body.breakdown.filter(
      (row: { dimension: string }) => row.dimension === 'Pricing',
    );
    const retailRow = pricingRows.find((row: { key: string }) => row.key === 'retail');
    const wholesaleRow = pricingRows.find((row: { key: string }) => row.key === 'wholesale');
    expect(retailRow.revenue).toBe(350_000);
    expect(retailRow.cost).toBe(210_000);
    expect(wholesaleRow.revenue).toBe(126_000);
    expect(wholesaleRow.cost).toBe(110_000);
    const cashierRows = report.body.breakdown.filter(
      (row: { dimension: string }) => row.dimension === 'Cashier',
    );
    expect(cashierRows).toHaveLength(1);
    expect(cashierRows[0]!.revenue).toBe(476_000);
    const customerRow = report.body.breakdown.find(
      (row: { dimension: string; key: string }) =>
        row.dimension === 'Customer' && row.key === wholesaleCustomer.id,
    );
    expect(customerRow.revenue).toBe(126_000);
    const turnover = report.body.turnover.find((row: { id: string }) => row.id === product.id);
    expect(turnover.sold).toBe(55);
    expect(turnover.opening).toBe(0);
    expect(turnover.closing).toBe(45);
    expect(turnover.turns).toBe(2.44);
  });

  it('reconciles deposits, split payments and audited payment corrections', async () => {
    const product = await createMedicineWithPack();
    const tablet = await unitId('tablet');
    await receiveBatch({
      productId: product.id,
      unitId: tablet,
      quantity: 40,
      unitCostKobo: 5_000,
      batchNumber: 'DEP-B1',
      expiryDate: futureDate(200),
    });
    const customer = await createCustomer('Deposit Buyer', '0806-444-5566');

    const operationId = randomUUID();
    const deposit = await auth(owner, ownerSession).post(`/api/customers/${customer.id}/deposits`, {
      operationId,
      amount: 50_000,
      method: 'cash',
      reference: 'advance for clinic order',
    });
    expect(deposit.status, JSON.stringify(deposit.body)).toBe(200);

    // Exactly-once: a replayed deposit is acknowledged but never recorded twice.
    const replay = await auth(owner, ownerSession).post(`/api/customers/${customer.id}/deposits`, {
      operationId,
      amount: 50_000,
      method: 'cash',
      reference: 'advance for clinic order',
    });
    expect(replay.status).toBe(200);
    expect(
      await db.all('SELECT id FROM customer_deposits WHERE customer_id = ?', [customer.id]),
    ).toHaveLength(1);

    // The deposit covers part of a sale; the rest is paid in cash with change.
    const sale = await auth(owner, ownerSession).post('/api/sales', {
      operationId: randomUUID(),
      customerId: customer.id,
      items: [{ productId: product.id, unitId: tablet, quantity: 2, lineDiscountKobo: 0 }],
      deposit: { id: operationId, amountKobo: 4_000 },
      payments: [{ method: 'cash', amountKobo: 18_000 }],
    });
    expect(sale.status, JSON.stringify(sale.body)).toBe(201);
    expect(sale.body.totalKobo).toBe(20_000);
    expect(sale.body.changeDueKobo).toBe(2_000);
    expect(sale.body.initialOutstandingKobo).toBe(0);

    const legs = await db.all<{
      method: string;
      net: number;
      deposit_id: string | null;
      reference: string | null;
    }>(
      'SELECT method,net_amount_kobo AS net,deposit_id,reference FROM effective_payments WHERE sale_id = ? ORDER BY net',
      [sale.body.id],
    );
    expect(legs).toHaveLength(2);
    const depositLeg = legs.find((leg) => leg.deposit_id !== null)!;
    const cashLeg = legs.find((leg) => leg.deposit_id === null)!;
    expect(depositLeg.net).toBe(4_000);
    expect(cashLeg).toMatchObject({ method: 'cash', net: 16_000 });
    expect(Number(cashLeg.net) + Number(depositLeg.net)).toBe(20_000);

    const remaining = (
      await db.all<{ remaining: number }>('SELECT remaining FROM available_deposits WHERE id = ?', [
        operationId,
      ])
    )[0]!;
    expect(remaining.remaining).toBe(46_000);

    // Deposit uses are not double-counted as drawer cash; the original deposit is.
    const events = await db.all<{ sale_id: string | null; net: number }>(
      'SELECT sale_id,net_amount_kobo AS net FROM cash_events WHERE created_at >= ? ORDER BY net',
      [`${today()}T00:00:00.000Z`],
    );
    expect(events.filter((row) => row.sale_id === sale.body.id)).toEqual([
      { sale_id: sale.body.id, net: 16_000 },
    ]);
    expect(events.filter((row) => row.sale_id === null)).toEqual([{ sale_id: null, net: 50_000 }]);

    // Deposits cannot be overspent or applied without a customer.
    const overspent = await auth(owner, ownerSession).post('/api/sales', {
      operationId: randomUUID(),
      customerId: customer.id,
      items: [{ productId: product.id, unitId: tablet, quantity: 1, lineDiscountKobo: 0 }],
      deposit: { id: operationId, amountKobo: 50_000 },
      payments: [],
    });
    expect(overspent.status).toBe(409);
    expect(overspent.body.error.code).toBe('DEPOSIT_UNAVAILABLE');

    const anonymousDeposit = await auth(owner, ownerSession).post('/api/sales', {
      operationId: randomUUID(),
      items: [{ productId: product.id, unitId: tablet, quantity: 1, lineDiscountKobo: 0 }],
      deposit: { id: operationId, amountKobo: 1_000 },
      payments: [{ method: 'cash', amountKobo: 9_000 }],
    });
    expect(anonymousDeposit.status).toBe(409);

    // Correcting a payment method keeps the audit trail and moves the money between drawers.
    const detail = await auth(owner, ownerSession).get(`/api/sales/${sale.body.id}`);
    const cashPayment = detail.body.payments.find(
      (payment: { reference: string | null; paymentKind: string }) =>
        payment.paymentKind === 'sale_payment' && payment.reference === null,
    );
    expect(cashPayment).toBeTruthy();
    const corrected = await auth(owner, ownerSession).post(
      `/api/payments/${cashPayment!.id}/corrections`,
      {
        operationId: randomUUID(),
        method: 'bank_transfer',
        reason: 'Teller logged the wrong drawer',
      },
    );
    expect(corrected.status, JSON.stringify(corrected.body)).toBe(200);
    const after = await auth(owner, ownerSession).get(`/api/sales/${sale.body.id}`);
    expect(
      after.body.payments.find((payment: { id: string }) => payment.id === cashPayment!.id).method,
    ).toBe('bank_transfer');
    expect(
      await db.all<{ method: string }>(
        'SELECT method FROM payment_corrections WHERE payment_id = ?',
        [cashPayment!.id],
      ),
    ).toHaveLength(1);
    expect(
      await db.all(
        "SELECT id FROM audit_logs WHERE action = 'payment.corrected' AND entity_id = ?",
        [cashPayment!.id],
      ),
    ).toHaveLength(1);

    const sameMethod = await auth(owner, ownerSession).post(
      `/api/payments/${cashPayment!.id}/corrections`,
      {
        operationId: randomUUID(),
        method: 'bank_transfer',
        reason: 'Duplicate correction attempt',
      },
    );
    expect(sameMethod.status).toBe(409);
    const depositCorrection = await auth(owner, ownerSession).post(
      `/api/payments/${depositLeg.reference!.replace('Deposit ', '')}/corrections`,
      { operationId: randomUUID(), method: 'pos_terminal', reason: 'Deposit legs are immutable' },
    );
    expect(depositCorrection.status).toBe(409);
  });

  it('returns purchased goods, updates batches and reconciles supplier balances', async () => {
    const { supplier, product, purchase, itemId } = await supplierWithReceivedPack(40_000);
    expect(
      Number(
        (
          await db.all<{ quantity: number }>(
            'SELECT quantity FROM stock_balances WHERE product_id = ?',
            [product.id],
          )
        )[0]!.quantity,
      ),
    ).toBe(10);

    const operationId = randomUUID();
    const returned = await auth(owner, ownerSession).post(`/api/receipt-items/${itemId}/returns`, {
      operationId,
      quantity: 1,
      reason: 'Blister seals broken in transit',
    });
    expect(returned.status, JSON.stringify(returned.body)).toBe(200);

    // Exactly-once replay.
    const replay = await auth(owner, ownerSession).post(`/api/receipt-items/${itemId}/returns`, {
      operationId,
      quantity: 1,
      reason: 'Blister seals broken in transit',
    });
    expect(replay.status).toBe(200);
    expect(
      await db.all('SELECT id FROM purchase_returns WHERE item_id = ?', [itemId]),
    ).toHaveLength(1);

    // Stock, batch and supplier balance all reflect the return.
    expect(
      Number(
        (
          await db.all<{ quantity: number }>(
            'SELECT quantity FROM stock_balances WHERE product_id = ?',
            [product.id],
          )
        )[0]!.quantity,
      ),
    ).toBe(0);
    expect(
      Number(
        (
          await db.all<{ remaining: number }>(
            'SELECT quantity_remaining AS remaining FROM product_batches WHERE batch_number = ?',
            ['RET-B1'],
          )
        )[0]!.remaining,
      ),
    ).toBe(0);

    const accountRes = await auth(owner, ownerSession).get(`/api/suppliers/${supplier.id}/account`);
    expect(accountRes.status).toBe(200);
    expect(accountRes.body.totalGoodsReceivedKobo).toBe(0);
    expect(accountRes.body.outstandingBalanceKobo).toBe(0);

    const statement = await auth(owner, ownerSession).get(
      `/api/suppliers/${supplier.id}/statement?from=${today()}&to=${today()}`,
    );
    expect(statement.status).toBe(200);
    const returnEntry = statement.body.entries.find(
      (entry: { type: string }) => entry.type === 'purchase_return',
    );
    expect(returnEntry.creditKobo).toBe(40_000);

    // Returning more than was received is refused.
    const overReturn = await auth(owner, ownerSession).post(
      `/api/receipt-items/${itemId}/returns`,
      {
        operationId: randomUUID(),
        quantity: 1,
        reason: 'Nothing left to return',
      },
    );
    expect(overReturn.status).toBe(409);
    expect(overReturn.body.error.code).toBe('RETURN_QUANTITY');

    // The second delivery can be received after the first was fully returned…
    const secondReceipt = await auth(owner, ownerSession).post(
      `/api/purchases/${purchase.id}/receipts`,
      {
        operationId: randomUUID(),
        receivedDate: today(),
        items: [
          {
            purchaseOrderItemId: purchase.items[0]!.id,
            quantityReceived: 1,
            unitCostKobo: 40_000,
            batchNumber: 'RET-B2',
            expiryDate: futureDate(400),
          },
        ],
      },
    );
    expect(secondReceipt.status, JSON.stringify(secondReceipt.body)).toBe(201);
    const secondItemId = (secondReceipt.body as { receipt: { items: Array<{ id: string }> } })
      .receipt.items[0]!.id;

    // …but once the supplier has been paid, goods cannot be returned without reversing money.
    const paid = await auth(owner, ownerSession).post('/api/supplier-payments', {
      operationId: randomUUID(),
      supplierId: supplier.id,
      amountKobo: 40_000,
      method: 'bank_transfer',
      paidAt: today(),
      reference: 'TRX-RET-1',
      allocations: [{ purchaseOrderId: purchase.id, amountKobo: 40_000 }],
    });
    expect(paid.status, JSON.stringify(paid.body)).toBe(201);
    const paidReturn = await auth(owner, ownerSession).post(
      `/api/receipt-items/${secondItemId}/returns`,
      { operationId: randomUUID(), quantity: 1, reason: 'Paid invoices must be reversed first' },
    );
    expect(paidReturn.status).toBe(409);
    expect(paidReturn.body.error.code).toBe('PAYMENT_EXCEEDS_INVOICE');
  });
});
