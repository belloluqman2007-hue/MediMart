import type { Express, Request } from 'express';
import type { Database, SqlExecutor } from '@medimart/database';
import { paymentMethods, uuidSchema, type Permission } from '@medimart/shared';
import { z } from 'zod';
import { requireAuth, requirePermission } from '../middleware/security';
import { ApiError } from '../errors';
import type { AuthService } from '../services/auth';
import { audit } from '../services/audit';
import { assertPermission, loadProduct } from '../services/inventory/common';
import { resolveSellingUnit } from '../services/sales/common';
import { loadCustomerSummary } from '../services/sales/debts';
import { returnPurchase } from '../services/finance/receiving';

const money = z.int().positive().max(1_000_000_000_000);
const reason = z.string().trim().min(3).max(200);
const method = z.enum(paymentMethods);
export function registerOperations(app: Express, db: Database, auth: AuthService) {
  const guard = (p: Permission) => [requireAuth(auth), requirePermission(p)];
  function write(
    req: Request,
    permission: Permission,
    action: string,
    work: (
      tx: SqlExecutor,
      id: string,
    ) => Promise<Record<string, string | number | null | undefined>>,
  ) {
    const id = uuidSchema.parse(req.params.id);
    return db.transaction(async (tx) => {
      const actor = req.auth!;
      await assertPermission(tx, actor, permission);
      const metadata = await work(tx, id);
      await audit(tx, {
        action,
        actorId: actor.user.id,
        deviceId: actor.deviceId,
        requestId: req.requestId,
        entityId: id,
        entityType: action.split('.')[0]!,
        metadata: Object.fromEntries(
          Object.entries(metadata).map(([k, v]) => [k, v ?? 'disabled']),
        ),
      });
      return { ok: true };
    });
  }
  app.get('/api/products/:id/wholesale', ...guard('products.edit'), async (req, res) => {
    res.json(
      await db.all(
        'SELECT unit_id AS unitId,price,minimum,factor FROM wholesale_prices WHERE product_id=?',
        [uuidSchema.parse(req.params.id)],
      ),
    );
  });
  app.put('/api/products/:id/wholesale', ...guard('products.edit'), async (req, res) => {
    const input = z
      .strictObject({
        unitId: uuidSchema,
        price: money.nullable(),
        minimum: z.int().positive().max(1000000),
      })
      .parse(req.body);
    res.json(
      await write(req, 'products.edit', 'product.wholesale_price', async (tx, id) => {
        const unit = await resolveSellingUnit(tx, await loadProduct(tx, id), input.unitId, 1);
        await tx.run('DELETE FROM wholesale_prices WHERE product_id=? AND unit_id=?', [
          id,
          input.unitId,
        ]);
        if (input.price !== null)
          await tx.run('INSERT INTO wholesale_prices VALUES(?,?,?,?,?)', [
            id,
            input.unitId,
            unit.factor,
            input.price,
            input.minimum,
          ]);
        return input;
      }),
    );
  });
  app.put('/api/customers/:id/wholesale', ...guard('products.edit'), async (req, res) => {
    const input = z.strictObject({ discount: z.int().min(0).max(99).nullable() }).parse(req.body);
    res.json(
      await write(req, 'products.edit', 'customer.wholesale', async (tx, id) => {
        await assertPermission(tx, req.auth!, 'customers.manage');
        await loadCustomerSummary(tx, id);
        await tx.run('UPDATE customers SET wholesale_discount=? WHERE id=?', [input.discount, id]);
        return input;
      }),
    );
  });
  app.post('/api/customers/:id/deposits', ...guard('payments.record'), async (req, res) => {
    const input = z
      .strictObject({
        operationId: uuidSchema,
        amount: money,
        method,
        reference: z.string().trim().max(80),
      })
      .parse(req.body);
    res.json(
      await write(req, 'payments.record', 'customer.deposit', async (tx, id) => {
        const customer = await loadCustomerSummary(tx, id);
        if (customer.status !== 'active')
          throw new ApiError(409, 'INACTIVE', 'Customer is inactive.');
        const existing = (
          await tx.all('SELECT * FROM customer_deposits WHERE id=?', [input.operationId])
        )[0];
        if (existing) {
          if (
            existing.customer_id !== id ||
            existing.amount !== input.amount ||
            existing.method !== input.method ||
            existing.reference !== input.reference
          )
            throw new ApiError(409, 'OPERATION_CONFLICT', 'Deposit ID already used.');
          return { replay: input.operationId };
        }
        await tx.run('INSERT INTO customer_deposits VALUES(?,?,?,?,?,?,?)', [
          input.operationId,
          id,
          input.amount,
          input.method,
          input.reference,
          req.auth!.user.id,
          new Date().toISOString(),
        ]);
        return { amount: input.amount, method: input.method, operationId: input.operationId };
      }),
    );
  });
  app.post('/api/payments/:id/corrections', ...guard('sales.refund'), async (req, res) => {
    const input = z.strictObject({ method, reason, operationId: uuidSchema }).parse(req.body);
    res.json(
      await write(req, 'sales.refund', 'payment.corrected', async (tx, id) => {
        await assertPermission(tx, req.auth!, 'payments.record');
        const p = (
          await tx.all(
            `SELECT p.* FROM effective_payments p JOIN sales s ON s.id=p.sale_id WHERE p.id=? AND s.status='completed' AND payment_kind='sale_payment' AND deposit_id IS NULL`,
            [id],
          )
        )[0];
        if (!p || p.method === input.method)
          throw new ApiError(
            409,
            'CORRECTION_INVALID',
            'Choose a different method for an active sale payment.',
          );
        await tx.run('INSERT INTO payment_corrections VALUES(?,?,?,?,?,?)', [
          input.operationId,
          id,
          input.method,
          input.reason,
          req.auth!.user.id,
          new Date().toISOString(),
        ]);
        return { ...input, previous: String(p.method) };
      }),
    );
  });
  app.post('/api/receipt-items/:id/returns', ...guard('purchases.receive'), async (req, res) => {
    const input = z
      .strictObject({ operationId: uuidSchema, quantity: z.int().positive(), reason })
      .parse(req.body);
    res.json(
      await write(req, 'purchases.receive', 'receipt_item.returned', async (tx, id) => {
        await assertPermission(tx, req.auth!, 'purchases.edit');
        return returnPurchase(tx, req.auth!, req.requestId, id, input);
      }),
    );
  });
}
