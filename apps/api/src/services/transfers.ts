import type { Database, SqlExecutor } from '@medimart/database';
import type {
  CreateTransferInput,
  StockTransferDetail,
  StockTransferItemSummary,
  StockTransferSummary,
  TransferListQuery,
  TransferStatus,
} from '@medimart/shared';
import { ApiError } from '../errors';
import { audit } from './audit';
import { requireActiveContext, type AuthContext } from './auth';
import {
  assertBranchAccess,
  branchFilter,
  readScope,
  resolveWriteBranch,
  type BranchScope,
} from './branch-access';
import { paginate } from './inventory/common';

/**
 * Controlled stock transfers between branches.
 *
 * The rule this module exists to enforce: **stock only moves when the transfer is properly
 * received.** Creating or dispatching a transfer changes no quantity anywhere. Receiving it
 * deducts the sending branch and credits the receiving branch in one transaction that also
 * flips the status — so a failure anywhere leaves both the balances and the status exactly as
 * they were. The global `stock_balances` row is untouched because a transfer is a net-zero move
 * across the business.
 */

export type CreateTransferWithSource = CreateTransferInput & {
  /** Reject the transfer up front when the sending branch does not hold enough stock. */
  precheckStock?: boolean;
};

type TransferRow = {
  id: string;
  reference: string;
  from_branch_id: string;
  from_branch_name: string;
  to_branch_id: string;
  to_branch_name: string;
  status: TransferStatus;
  note: string | null;
  created_by: string | null;
  created_by_name: string | null;
  created_at: string;
  dispatched_at: string | null;
  received_at: string | null;
  received_by_name: string | null;
  cancelled_at: string | null;
  item_count: number;
  total_quantity: number;
};

const transferSelect = `
  SELECT t.id, t.reference, t.from_branch_id, fb.name AS from_branch_name,
    t.to_branch_id, tb.name AS to_branch_name, t.status, t.note,
    t.created_by, creator.full_name AS created_by_name, t.created_at,
    t.dispatched_at, t.received_at, receiver.full_name AS received_by_name, t.cancelled_at,
    (SELECT COUNT(*) FROM stock_transfer_items i WHERE i.transfer_id = t.id) AS item_count,
    (SELECT COALESCE(SUM(i.quantity), 0) FROM stock_transfer_items i WHERE i.transfer_id = t.id) AS total_quantity
  FROM stock_transfers t
  JOIN branches fb ON fb.id = t.from_branch_id
  JOIN branches tb ON tb.id = t.to_branch_id
  LEFT JOIN users creator ON creator.id = t.created_by
  LEFT JOIN users receiver ON receiver.id = t.received_by`;

function mapTransfer(row: TransferRow): StockTransferSummary {
  return {
    id: row.id,
    reference: row.reference,
    fromBranchId: row.from_branch_id,
    fromBranchName: row.from_branch_name,
    toBranchId: row.to_branch_id,
    toBranchName: row.to_branch_name,
    status: row.status,
    note: row.note,
    itemCount: Number(row.item_count),
    totalQuantity: Number(row.total_quantity),
    createdByName: row.created_by_name,
    createdAt: row.created_at,
    dispatchedAt: row.dispatched_at,
    receivedAt: row.received_at,
    receivedByName: row.received_by_name,
    cancelledAt: row.cancelled_at,
  };
}

async function loadItems(tx: SqlExecutor, transferId: string): Promise<StockTransferItemSummary[]> {
  const rows = await tx.all<{
    id: string;
    product_id: string;
    product_name: string;
    batch_id: string | null;
    batch_number: string | null;
    quantity: number;
  }>(
    `SELECT i.id, i.product_id, p.name AS product_name, i.batch_id, b.batch_number, i.quantity
     FROM stock_transfer_items i
     JOIN products p ON p.id = i.product_id
     LEFT JOIN product_batches b ON b.id = i.batch_id
     WHERE i.transfer_id = ? ORDER BY p.name COLLATE NOCASE`,
    [transferId],
  );
  return rows.map((row) => ({
    id: row.id,
    productId: row.product_id,
    productName: row.product_name,
    batchId: row.batch_id,
    batchNumber: row.batch_number,
    quantity: Number(row.quantity),
  }));
}

async function loadDetail(tx: SqlExecutor, id: string): Promise<StockTransferDetail> {
  const row = (await tx.all<TransferRow>(`${transferSelect} WHERE t.id = ?`, [id]))[0];
  if (!row) throw new ApiError(404, 'TRANSFER_NOT_FOUND', 'That transfer does not exist.');
  return { ...mapTransfer(row), items: await loadItems(tx, id) };
}

async function branchRow(tx: SqlExecutor, id: string) {
  const row = (
    await tx.all<{ id: string; name: string; status: string }>(
      'SELECT id, name, status FROM branches WHERE id = ?',
      [id],
    )
  )[0];
  if (!row) throw new ApiError(404, 'BRANCH_NOT_FOUND', 'That branch does not exist.');
  return row;
}

async function senderBalance(
  tx: SqlExecutor,
  branchId: string,
  productId: string,
): Promise<{ quantity: number; version: number }> {
  const row = (
    await tx.all<{ quantity: number; version: number }>(
      'SELECT quantity, version FROM branch_stock_balances WHERE branch_id = ? AND product_id = ?',
      [branchId, productId],
    )
  )[0];
  return { quantity: Number(row?.quantity ?? 0), version: Number(row?.version ?? 0) };
}

async function referenceFor(tx: SqlExecutor): Promise<string> {
  const stamp = new Date().toISOString().slice(2, 10).replace(/-/g, ''); // YYMMDD
  for (let attempt = 0; attempt < 5; attempt++) {
    const candidate = `TRF-${stamp}-${crypto.randomUUID().slice(0, 4).toUpperCase()}`;
    const clash = await tx.all('SELECT id FROM stock_transfers WHERE reference = ?', [candidate]);
    if (clash.length === 0) return candidate;
  }
  throw new ApiError(409, 'TRANSFER_REFERENCE_BUSY', 'Could not allocate a transfer reference.');
}

async function assertTransferPermission(
  tx: SqlExecutor,
  auth: AuthContext,
  permission: 'stock.transfer.create' | 'stock.transfer.receive' | 'stock.transfer.view',
) {
  await requireActiveContext(tx, auth, permission);
}

/**
 * Create a transfer. Stock is NOT moved here — only recorded as an intention with quantities,
 * branches and dates, ready for dispatch and controlled receipt.
 */
async function createTransferWithin(
  tx: SqlExecutor,
  auth: AuthContext,
  requestId: string,
  input: CreateTransferWithSource,
): Promise<StockTransferDetail> {
  await assertTransferPermission(tx, auth, 'stock.transfer.create');
  const from = await resolveWriteBranch(tx, auth, input.fromBranchId);
  const to = await branchRow(tx, input.toBranchId);
  if (from === to.id)
    throw new ApiError(400, 'BRANCH_TRANSFER_SAME', 'Choose two different branches.');
  if (to.status !== 'active')
    throw new ApiError(409, 'BRANCH_INACTIVE', 'The receiving branch is not active.');

  const seen = new Set<string>();
  for (const item of input.items) {
    if (seen.has(item.productId))
      throw new ApiError(400, 'TRANSFER_DUPLICATE_PRODUCT', 'Each product may appear only once.');
    seen.add(item.productId);
    const product = (
      await tx.all<{ id: string; name: string; status: string }>(
        'SELECT id, name, status FROM products WHERE id = ? AND deleted_at IS NULL',
        [item.productId],
      )
    )[0];
    if (!product)
      throw new ApiError(404, 'PRODUCT_NOT_FOUND', 'A selected product does not exist.');
    if (product.status !== 'active')
      throw new ApiError(409, 'PRODUCT_INACTIVE', `${product.name} is not active.`);
    if (item.batchId) {
      const batch = (
        await tx.all('SELECT id FROM product_batches WHERE id = ? AND product_id = ?', [
          item.batchId,
          item.productId,
        ])
      )[0];
      if (!batch) throw new ApiError(404, 'BATCH_NOT_FOUND', 'A selected batch does not exist.');
    }
    if (input.precheckStock !== false) {
      const balance = await senderBalance(tx, from, item.productId);
      if (balance.quantity < item.quantity)
        throw new ApiError(
          409,
          'INSUFFICIENT_STOCK',
          `Only ${balance.quantity} base units of ${product.name} are available to send.`,
        );
    }
  }

  const id = crypto.randomUUID();
  const reference = await referenceFor(tx);
  await tx.run(
    `INSERT INTO stock_transfers (id,reference,from_branch_id,to_branch_id,note,created_by)
     VALUES (?,?,?,?,?,?)`,
    [id, reference, from, to.id, input.note ?? null, auth.user.id],
  );
  for (const item of input.items)
    await tx.run(
      'INSERT INTO stock_transfer_items (id,transfer_id,product_id,batch_id,quantity) VALUES (?,?,?,?,?)',
      [crypto.randomUUID(), id, item.productId, item.batchId ?? null, item.quantity],
    );
  await audit(tx, {
    action: 'transfer.created',
    actorId: auth.user.id,
    deviceId: auth.deviceId,
    requestId,
    entityType: 'stock_transfer',
    entityId: id,
    metadata: {
      reference,
      fromBranchId: from,
      toBranchId: to.id,
      items: input.items.length,
      totalQuantity: input.items.reduce((sum, item) => sum + item.quantity, 0),
    },
  });
  return loadDetail(tx, id);
}

export async function createTransfer(
  db: Database | SqlExecutor,
  auth: AuthContext,
  requestId: string,
  input: CreateTransferWithSource,
): Promise<StockTransferDetail> {
  if ('transaction' in db && typeof db.transaction === 'function')
    return db.transaction((tx) => createTransferWithin(tx, auth, requestId, input));
  return createTransferWithin(db, auth, requestId, input);
}

/** pending → in_transit. No quantity changes: the goods have left, the ledger waits for receipt. */
export async function dispatchTransfer(
  db: Database,
  auth: AuthContext,
  requestId: string,
  id: string,
): Promise<StockTransferDetail> {
  return db.transaction(async (tx) => {
    await assertTransferPermission(tx, auth, 'stock.transfer.create');
    const transfer = (
      await tx.all<{ from_branch_id: string; status: TransferStatus; reference: string }>(
        'SELECT from_branch_id, status, reference FROM stock_transfers WHERE id = ?',
        [id],
      )
    )[0];
    if (!transfer) throw new ApiError(404, 'TRANSFER_NOT_FOUND', 'That transfer does not exist.');
    assertBranchAccess(auth, transfer.from_branch_id);
    if (transfer.status !== 'pending')
      throw new ApiError(
        409,
        'TRANSFER_STATE',
        `A ${transfer.status === 'received' ? 'received' : transfer.status === 'cancelled' ? 'cancelled' : 'dispatched'} transfer cannot be dispatched again.`,
      );
    await tx.run(
      'UPDATE stock_transfers SET status = ?, dispatched_at = ?, dispatched_by = ? WHERE id = ? AND status = ?',
      ['in_transit', new Date().toISOString(), auth.user.id, id, 'pending'],
    );
    await audit(tx, {
      action: 'transfer.dispatched',
      actorId: auth.user.id,
      deviceId: auth.deviceId,
      requestId,
      entityType: 'stock_transfer',
      entityId: id,
      metadata: { reference: transfer.reference },
    });
    return loadDetail(tx, id);
  });
}

/**
 * The only place stock moves. In one transaction: verify the transfer can still be received,
 * deduct every line from the sending branch, credit the receiving branch, append one ledger
 * movement per branch per line, and mark the transfer received.
 */
export async function receiveTransfer(
  db: Database,
  auth: AuthContext,
  requestId: string,
  id: string,
): Promise<StockTransferDetail> {
  return db.transaction(async (tx) => {
    await assertTransferPermission(tx, auth, 'stock.transfer.receive');
    const transfer = (
      await tx.all<{
        from_branch_id: string;
        to_branch_id: string;
        status: TransferStatus;
        reference: string;
      }>(
        'SELECT from_branch_id, to_branch_id, status, reference FROM stock_transfers WHERE id = ?',
        [id],
      )
    )[0];
    if (!transfer) throw new ApiError(404, 'TRANSFER_NOT_FOUND', 'That transfer does not exist.');
    if (transfer.status === 'received')
      throw new ApiError(409, 'TRANSFER_STATE', 'This transfer has already been received.');
    if (transfer.status === 'cancelled')
      throw new ApiError(409, 'TRANSFER_STATE', 'This transfer was cancelled.');
    // Only the receiving side (or an unrestricted account) may complete a receipt.
    assertBranchAccess(auth, transfer.to_branch_id);
    await requireActiveContext(tx, auth, 'stock.transfer.receive');

    const from = await branchRow(tx, transfer.from_branch_id);
    const to = await branchRow(tx, transfer.to_branch_id);
    const items = await tx.all<{
      product_id: string;
      batch_id: string | null;
      quantity: number;
      product_name: string;
      purchase_cost_kobo: number;
      batch_cost: number | null;
    }>(
      `SELECT i.product_id, i.batch_id, i.quantity, p.name AS product_name,
         p.purchase_cost_kobo, b.purchase_cost_kobo AS batch_cost
       FROM stock_transfer_items i
       JOIN products p ON p.id = i.product_id
       LEFT JOIN product_batches b ON b.id = i.batch_id
       WHERE i.transfer_id = ?`,
      [id],
    );
    if (items.length === 0)
      throw new ApiError(409, 'TRANSFER_EMPTY', 'This transfer has no items to receive.');

    const now = new Date().toISOString();
    const movements: Array<{
      branchId: string;
      productId: string;
      batchId: string | null;
      delta: number;
      previous: number;
      next: number;
      unitCost: number | null;
      reason: string;
    }> = [];

    for (const item of items) {
      const sender = await senderBalance(tx, transfer.from_branch_id, item.product_id);
      if (sender.quantity < item.quantity)
        throw new ApiError(
          409,
          'INSUFFICIENT_STOCK',
          `Only ${sender.quantity} base units of ${item.product_name} remain at ${from.name}; the transfer was not received.`,
        );
      const senderNext = sender.quantity - item.quantity;
      const senderUpdate = await tx.run(
        `UPDATE branch_stock_balances SET quantity = ?, version = version + 1, updated_at = ?
         WHERE branch_id = ? AND product_id = ? AND version = ?`,
        [senderNext, now, transfer.from_branch_id, item.product_id, sender.version],
      );
      if (senderUpdate.changes !== 1)
        throw new ApiError(
          409,
          'STOCK_CONFLICT',
          `${item.product_name} changed while receiving. Reload and try again.`,
        );

      // Credit the receiving branch: insert its first balance row, or bump the existing one
      // with an optimistic version guard (version 0 can never be a real row: CHECK version > 0).
      const receiver = await senderBalance(tx, transfer.to_branch_id, item.product_id);
      const receiverNext = receiver.quantity + item.quantity;
      if (receiver.version === 0) {
        await tx.run(
          'INSERT INTO branch_stock_balances (branch_id,product_id,quantity,version,updated_at) VALUES (?,?,?,1,?)',
          [transfer.to_branch_id, item.product_id, receiverNext, now],
        );
      } else {
        const update = await tx.run(
          `UPDATE branch_stock_balances SET quantity = ?, version = version + 1, updated_at = ?
           WHERE branch_id = ? AND product_id = ? AND version = ?`,
          [receiverNext, now, transfer.to_branch_id, item.product_id, receiver.version],
        );
        if (update.changes !== 1)
          throw new ApiError(
            409,
            'STOCK_CONFLICT',
            `${item.product_name} changed while receiving. Reload and try again.`,
          );
      }

      const unitCost = item.batch_cost ?? item.purchase_cost_kobo ?? 0;
      movements.push({
        branchId: transfer.from_branch_id,
        productId: item.product_id,
        batchId: item.batch_id,
        delta: -item.quantity,
        previous: sender.quantity,
        next: senderNext,
        unitCost,
        reason: `Transfer ${transfer.reference} out to ${to.name}`,
      });
      movements.push({
        branchId: transfer.to_branch_id,
        productId: item.product_id,
        batchId: item.batch_id,
        delta: item.quantity,
        previous: receiver.quantity,
        next: receiverNext,
        unitCost,
        reason: `Transfer ${transfer.reference} in from ${from.name}`,
      });
    }

    for (const movement of movements)
      await tx.run(
        `INSERT INTO stock_movements (id,product_id,batch_id,movement_type,quantity,previous_balance,new_balance,unit_cost_kobo,reason,reference_id,user_id,device_id,branch_id)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [
          crypto.randomUUID(),
          movement.productId,
          movement.batchId,
          movement.delta < 0 ? 'transfer_out' : 'transfer_in',
          movement.delta,
          movement.previous,
          movement.next,
          movement.unitCost,
          movement.reason,
          id,
          auth.user.id,
          auth.deviceId,
          movement.branchId,
        ],
      );

    const statusUpdate = await tx.run(
      `UPDATE stock_transfers SET status = 'received', received_at = ?, received_by = ?
       WHERE id = ? AND status IN ('pending','in_transit')`,
      [now, auth.user.id, id],
    );
    if (statusUpdate.changes !== 1)
      throw new ApiError(409, 'TRANSFER_STATE', 'The transfer changed while receiving.');

    await audit(tx, {
      action: 'transfer.received',
      actorId: auth.user.id,
      deviceId: auth.deviceId,
      requestId,
      entityType: 'stock_transfer',
      entityId: id,
      metadata: {
        reference: transfer.reference,
        fromBranchId: transfer.from_branch_id,
        toBranchId: transfer.to_branch_id,
        items: items.length,
        totalQuantity: items.reduce((sum, item) => sum + item.quantity, 0),
      },
    });
    return loadDetail(tx, id);
  });
}

/** pending/in_transit → cancelled. No stock ever moved, so nothing is returned. */
export async function cancelTransfer(
  db: Database,
  auth: AuthContext,
  requestId: string,
  id: string,
): Promise<StockTransferDetail> {
  return db.transaction(async (tx) => {
    await assertTransferPermission(tx, auth, 'stock.transfer.create');
    const transfer = (
      await tx.all<{ from_branch_id: string; status: TransferStatus; reference: string }>(
        'SELECT from_branch_id, status, reference FROM stock_transfers WHERE id = ?',
        [id],
      )
    )[0];
    if (!transfer) throw new ApiError(404, 'TRANSFER_NOT_FOUND', 'That transfer does not exist.');
    assertBranchAccess(auth, transfer.from_branch_id);
    if (transfer.status !== 'pending' && transfer.status !== 'in_transit')
      throw new ApiError(
        409,
        'TRANSFER_STATE',
        'Only pending or in-transit transfers can be cancelled.',
      );
    await tx.run(
      `UPDATE stock_transfers SET status = 'cancelled', cancelled_at = ?, cancelled_by = ?
       WHERE id = ? AND status IN ('pending','in_transit')`,
      [new Date().toISOString(), auth.user.id, id],
    );
    await audit(tx, {
      action: 'transfer.cancelled',
      actorId: auth.user.id,
      deviceId: auth.deviceId,
      requestId,
      entityType: 'stock_transfer',
      entityId: id,
      metadata: { reference: transfer.reference },
    });
    return loadDetail(tx, id);
  });
}

export async function getTransfer(
  db: SqlExecutor,
  auth: AuthContext,
  id: string,
): Promise<StockTransferDetail> {
  const scope = readScope(auth);
  if (scope) {
    const visible = await db.all(
      `SELECT id FROM stock_transfers WHERE id = ?
        AND (from_branch_id IN (${scope.map(() => '?').join(',')})
          OR to_branch_id IN (${scope.map(() => '?').join(',')}))`,
      [id, ...scope, ...scope],
    );
    // A confined account must not learn whether another branch's transfer exists.
    if (!visible[0]) throw new ApiError(404, 'TRANSFER_NOT_FOUND', 'That transfer does not exist.');
  }
  return loadDetail(db, id);
}

export async function listTransfers(
  db: SqlExecutor,
  auth: AuthContext,
  query: TransferListQuery,
): Promise<{ items: StockTransferSummary[]; page: number; pageSize: number; total: number }> {
  const scope = readScope(auth);
  const where: string[] = [];
  const values: Array<string | number> = [];
  if (scope) {
    const filter = branchFilter('t.from_branch_id', scope)!;
    const toFilter = branchFilter('t.to_branch_id', scope)!;
    where.push(`(${filter.sql} OR ${toFilter.sql})`);
    values.push(...filter.values, ...toFilter.values);
  }
  if (query.status) {
    where.push('t.status = ?');
    values.push(query.status);
  }
  if (query.branchId) {
    where.push('(t.from_branch_id = ? OR t.to_branch_id = ?)');
    values.push(query.branchId, query.branchId);
  }
  if (query.from) {
    where.push('t.created_at >= ?');
    values.push(`${query.from}T00:00:00.000Z`);
  }
  if (query.to) {
    where.push('t.created_at <= ?');
    values.push(`${query.to}T23:59:59.999Z`);
  }
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = (
    await db.all<{ count: number }>(
      `SELECT COUNT(*) AS count FROM stock_transfers t ${clause}`,
      values,
    )
  )[0]!.count;
  const rows = await db.all<TransferRow>(
    `${transferSelect} ${clause} ORDER BY t.created_at DESC, t.id DESC LIMIT ? OFFSET ?`,
    [...values, query.pageSize, (query.page - 1) * query.pageSize],
  );
  return paginate(rows.map(mapTransfer), query.page, query.pageSize, Number(total));
}

export type { BranchScope };
