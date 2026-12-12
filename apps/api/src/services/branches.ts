import type { Database, SqlExecutor } from '@medimart/database';
import { DEFAULT_BRANCH_ID } from '@medimart/database';
import type {
  AssignBranchStaffInput,
  AssistBranchInput,
  BranchStaffMember,
  BranchStockRow,
  BranchSummary,
  CreateBranchInput,
  UpdateBranchInput,
} from '@medimart/shared';
import { ApiError } from '../errors';
import { audit } from './audit';
import type { AuthContext } from './auth';
import { assertBranchAccess, readScope } from './branch-access';
import { assertPermission } from './inventory/common';
import { createTransfer, type CreateTransferWithSource } from './transfers';

/**
 * Phase 3 branch management: creation (manual and assisted), staff assignment and per-branch
 * stock views. Access rules live in `branch-access.ts` and are applied by every service.
 */

const codeFromName = (name: string) => {
  const slug = name
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 16);
  return slug.length >= 2 ? slug : `${slug}BR`.slice(0, 16).replace(/^-+/, 'BR');
};

type BranchRow = {
  id: string;
  code: string;
  name: string;
  location: string | null;
  phone: string | null;
  email: string | null;
  notes: string | null;
  is_default: number;
  status: 'active' | 'inactive';
  created_at: string;
  updated_at: string;
};

async function mapBranch(tx: SqlExecutor, row: BranchRow): Promise<BranchSummary> {
  const staff = (
    await tx.all<{ count: number }>(
      'SELECT COUNT(*) AS count FROM branch_assignments WHERE branch_id = ?',
      [row.id],
    )
  )[0];
  const stock = (
    await tx.all<{ count: number }>(
      'SELECT COALESCE(SUM(quantity), 0) AS count FROM branch_stock_balances WHERE branch_id = ?',
      [row.id],
    )
  )[0];
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    location: row.location,
    phone: row.phone,
    email: row.email,
    notes: row.notes,
    isDefault: row.is_default === 1,
    status: row.status,
    staffCount: Number(staff?.count ?? 0),
    stockQuantity: Number(stock?.count ?? 0),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export async function listBranches(db: SqlExecutor, auth: AuthContext): Promise<BranchSummary[]> {
  const scope = readScope(auth);
  const where = scope ? `WHERE id IN (${scope.map(() => '?').join(',')})` : '';
  const rows = await db.all<BranchRow>(
    `SELECT * FROM branches ${where} ORDER BY is_default DESC, name COLLATE NOCASE ASC`,
    scope ?? [],
  );
  const items: BranchSummary[] = [];
  for (const row of rows) items.push(await mapBranch(db, row));
  return items;
}

export async function getBranch(
  db: SqlExecutor,
  auth: AuthContext,
  id: string,
): Promise<BranchSummary> {
  assertBranchAccess(auth, id);
  const row = (await db.all<BranchRow>('SELECT * FROM branches WHERE id = ?', [id]))[0];
  if (!row) throw new ApiError(404, 'BRANCH_NOT_FOUND', 'That branch does not exist.');
  return mapBranch(db, row);
}

async function uniqueCode(tx: SqlExecutor, base: string): Promise<string> {
  const taken = async (code: string) =>
    (await tx.all('SELECT id FROM branches WHERE code = ? COLLATE NOCASE', [code])).length > 0;
  if (!(await taken(base))) return base;
  for (let suffix = 2; suffix < 100; suffix++) {
    const trimmed = base.slice(0, 16 - String(suffix).length - 1);
    const candidate = `${trimmed}-${suffix}`;
    if (!(await taken(candidate))) return candidate;
  }
  throw new ApiError(409, 'BRANCH_CODE_IN_USE', 'Could not derive a free branch code.');
}

/**
 * Manual creation fills every field the operator supplies; assisted creation derives the code
 * from the name and applies safe defaults so a branch can be stood up in one step.
 */
export async function createBranch(
  db: Database,
  auth: AuthContext,
  requestId: string,
  input: CreateBranchInput,
): Promise<BranchSummary> {
  return db.transaction(async (tx) => {
    await assertPermission(tx, auth, 'branches.manage');
    if (input.mode === 'manual' && !input.code)
      throw new ApiError(400, 'BRANCH_CODE_REQUIRED', 'Enter a branch code.');
    const code = input.code
      ? await uniqueCode(tx, input.code)
      : await uniqueCode(tx, codeFromName(input.name));
    const id = crypto.randomUUID();
    await tx.run(
      `INSERT INTO branches (id,code,name,location,phone,email,notes,is_default,created_by)
       VALUES (?,?,?,?,?,?,?,0,?)`,
      [
        id,
        code,
        input.name,
        input.location ?? null,
        input.phone ?? null,
        input.email || null,
        input.notes ?? null,
        auth.user.id,
      ],
    );
    await audit(tx, {
      action: 'branch.created',
      actorId: auth.user.id,
      deviceId: auth.deviceId,
      requestId,
      entityType: 'branch',
      entityId: id,
      metadata: { code, mode: input.mode },
    });
    const row = (await tx.all<BranchRow>('SELECT * FROM branches WHERE id = ?', [id]))[0]!;
    return mapBranch(tx, row);
  });
}

export async function assistBranchSetup(
  db: Database,
  auth: AuthContext,
  requestId: string,
  input: AssistBranchInput,
): Promise<{ branch: BranchSummary; assigned: number; openingTransferId: string | null }> {
  return db.transaction(async (tx) => {
    await assertPermission(tx, auth, 'branches.manage');
    const code = await uniqueCode(tx, codeFromName(input.name));
    const id = crypto.randomUUID();
    await tx.run(
      `INSERT INTO branches (id,code,name,location,phone,notes,is_default,created_by)
       VALUES (?,?,?,?,?,?,0,?)`,
      [
        id,
        code,
        input.name,
        input.location ?? null,
        input.phone ?? null,
        input.notes ?? null,
        auth.user.id,
      ],
    );
    for (const userId of new Set(input.assignUserIds)) {
      const user = await tx.all('SELECT id FROM users WHERE id = ? AND deleted_at IS NULL', [
        userId,
      ]);
      if (!user[0])
        throw new ApiError(404, 'USER_NOT_FOUND', 'A selected staff account does not exist.');
      await tx.run(
        'INSERT OR IGNORE INTO branch_assignments (id,user_id,branch_id,assigned_by) VALUES (?,?,?,?)',
        [crypto.randomUUID(), userId, id, auth.user.id],
      );
    }
    await audit(tx, {
      action: 'branch.assisted_created',
      actorId: auth.user.id,
      deviceId: auth.deviceId,
      requestId,
      entityType: 'branch',
      entityId: id,
      metadata: {
        code,
        assigned: new Set(input.assignUserIds).size,
        openingStockItems: input.openingStock.length,
      },
    });

    let openingTransferId: string | null = null;
    if (input.openingStock.length > 0) {
      /*
       * Opening stock arrives as a normal transfer out of the default branch. Nothing is moved
       * here — the sending branch is deducted only when the transfer is received, exactly like
       * any other transfer.
       */
      const transfer = await createTransfer(tx, auth, requestId, {
        fromBranchId: DEFAULT_BRANCH_ID,
        toBranchId: id,
        note: `Opening stock for ${input.name}`,
        items: input.openingStock.map((item) => ({
          productId: item.productId,
          batchId: item.batchId,
          quantity: item.quantity,
        })),
        precheckStock: true,
      } satisfies CreateTransferWithSource);
      openingTransferId = transfer.id;
    }
    const row = (await tx.all<BranchRow>('SELECT * FROM branches WHERE id = ?', [id]))[0]!;
    return {
      branch: await mapBranch(tx, row),
      assigned: new Set(input.assignUserIds).size,
      openingTransferId,
    };
  });
}

export async function updateBranch(
  db: Database,
  auth: AuthContext,
  requestId: string,
  id: string,
  input: UpdateBranchInput,
): Promise<BranchSummary> {
  return db.transaction(async (tx) => {
    await assertPermission(tx, auth, 'branches.manage');
    const existing = (await tx.all<BranchRow>('SELECT * FROM branches WHERE id = ?', [id]))[0];
    if (!existing) throw new ApiError(404, 'BRANCH_NOT_FOUND', 'That branch does not exist.');
    // The default branch keeps its name and location editable but can never be deactivated:
    // every legacy row and fallback write depends on it.
    if (input.status === 'inactive' && existing.is_default === 1)
      throw new ApiError(409, 'DEFAULT_BRANCH_LOCKED', 'The default branch cannot be deactivated.');
    const sets: string[] = [];
    const values: Array<string | null> = [];
    const assign = (column: string, value: string | null | undefined) => {
      if (value === undefined) return;
      sets.push(`${column} = ?`);
      values.push(value === '' ? null : value);
    };
    assign('name', input.name);
    assign('location', input.location);
    assign('phone', input.phone);
    assign('email', input.email);
    assign('notes', input.notes);
    if (input.status !== undefined) {
      sets.push('status = ?');
      values.push(input.status);
    }
    if (sets.length === 0) return mapBranch(tx, existing);
    sets.push('updated_at = ?');
    values.push(new Date().toISOString());
    await tx.run(`UPDATE branches SET ${sets.join(', ')} WHERE id = ?`, [...values, id]);
    await audit(tx, {
      action: 'branch.updated',
      actorId: auth.user.id,
      deviceId: auth.deviceId,
      requestId,
      entityType: 'branch',
      entityId: id,
      metadata: { fields: Object.keys(input) },
    });
    const row = (await tx.all<BranchRow>('SELECT * FROM branches WHERE id = ?', [id]))[0]!;
    return mapBranch(tx, row);
  });
}

export async function listBranchStaff(
  db: SqlExecutor,
  auth: AuthContext,
  branchId: string,
): Promise<BranchStaffMember[]> {
  assertBranchAccess(auth, branchId);
  const exists = await db.all('SELECT id FROM branches WHERE id = ?', [branchId]);
  if (!exists[0]) throw new ApiError(404, 'BRANCH_NOT_FOUND', 'That branch does not exist.');
  const rows = await db.all<{
    user_id: string;
    full_name: string;
    email: string;
    roles_json: string | null;
    created_at: string;
    assigned_by_name: string | null;
  }>(
    `SELECT ba.user_id, u.full_name, u.email, ba.created_at, by_user.full_name AS assigned_by_name,
       (SELECT GROUP_CONCAT(r.code) FROM user_roles ur JOIN roles r ON r.id = ur.role_id
         WHERE ur.user_id = ba.user_id) AS roles_json
     FROM branch_assignments ba
     JOIN users u ON u.id = ba.user_id
     LEFT JOIN users by_user ON by_user.id = ba.assigned_by
     WHERE ba.branch_id = ? AND u.deleted_at IS NULL
     ORDER BY u.full_name COLLATE NOCASE`,
    [branchId],
  );
  return rows.map((row) => ({
    userId: row.user_id,
    fullName: row.full_name,
    email: row.email,
    roles: row.roles_json ? row.roles_json.split(',') : [],
    assignedAt: row.created_at,
    assignedByName: row.assigned_by_name,
  }));
}

export async function assignBranchStaff(
  db: Database,
  auth: AuthContext,
  requestId: string,
  branchId: string,
  input: AssignBranchStaffInput,
): Promise<BranchStaffMember[]> {
  return db.transaction(async (tx) => {
    await assertPermission(tx, auth, 'branches.manage');
    assertBranchAccess(auth, branchId);
    const branch = (await tx.all<BranchRow>('SELECT * FROM branches WHERE id = ?', [branchId]))[0];
    if (!branch) throw new ApiError(404, 'BRANCH_NOT_FOUND', 'That branch does not exist.');
    const user = (
      await tx.all<{ id: string }>(
        'SELECT id FROM users WHERE id = ? AND deleted_at IS NULL AND status = ?',
        [input.userId, 'active'],
      )
    )[0];
    if (!user) throw new ApiError(404, 'USER_NOT_FOUND', 'That staff account does not exist.');
    await tx.run(
      'INSERT OR IGNORE INTO branch_assignments (id,user_id,branch_id,assigned_by) VALUES (?,?,?,?)',
      [crypto.randomUUID(), input.userId, branchId, auth.user.id],
    );
    await audit(tx, {
      action: 'branch.staff_assigned',
      actorId: auth.user.id,
      deviceId: auth.deviceId,
      requestId,
      entityType: 'branch',
      entityId: branchId,
      metadata: { userId: input.userId },
    });
    return listBranchStaff(tx, auth, branchId);
  });
}

export async function unassignBranchStaff(
  db: Database,
  auth: AuthContext,
  requestId: string,
  branchId: string,
  userId: string,
): Promise<void> {
  await db.transaction(async (tx) => {
    await assertPermission(tx, auth, 'branches.manage');
    assertBranchAccess(auth, branchId);
    const result = await tx.run(
      'DELETE FROM branch_assignments WHERE branch_id = ? AND user_id = ?',
      [branchId, userId],
    );
    if (result.changes !== 1)
      throw new ApiError(404, 'ASSIGNMENT_NOT_FOUND', 'That staff assignment does not exist.');
    await audit(tx, {
      action: 'branch.staff_removed',
      actorId: auth.user.id,
      deviceId: auth.deviceId,
      requestId,
      entityType: 'branch',
      entityId: branchId,
      metadata: { userId },
    });
  });
}

/** Per-branch stock: what this location holds, in base units. */
export async function listBranchStock(
  db: SqlExecutor,
  auth: AuthContext,
  branchId: string,
  query: { search?: string; page: number; pageSize: number },
): Promise<{ items: BranchStockRow[]; page: number; pageSize: number; total: number }> {
  assertBranchAccess(auth, branchId);
  const exists = await db.all('SELECT id FROM branches WHERE id = ?', [branchId]);
  if (!exists[0]) throw new ApiError(404, 'BRANCH_NOT_FOUND', 'That branch does not exist.');
  const where: string[] = ['b.branch_id = ?'];
  const values: Array<string | number> = [branchId];
  if (query.search) {
    where.push("(p.name LIKE ? ESCAPE '\\' OR p.sku LIKE ? ESCAPE '\\')");
    const pattern = `%${query.search.replace(/[\\%_]/g, (match) => `\\${match}`)}%`;
    values.push(pattern, pattern);
  }
  const clause = `WHERE ${where.join(' AND ')}`;
  const total = (
    await db.all<{ count: number }>(
      `SELECT COUNT(*) AS count FROM branch_stock_balances b JOIN products p ON p.id = b.product_id ${clause}`,
      values,
    )
  )[0]!.count;
  const rows = await db.all<{
    product_id: string;
    name: string;
    sku: string | null;
    symbol: string;
    quantity: number;
    reorder_level: number;
  }>(
    `SELECT p.id AS product_id, p.name, p.sku, u.symbol, b.quantity, p.reorder_level
     FROM branch_stock_balances b
     JOIN products p ON p.id = b.product_id
     JOIN units u ON u.id = p.base_unit_id
     ${clause}
     ORDER BY p.name COLLATE NOCASE ASC LIMIT ? OFFSET ?`,
    [...values, query.pageSize, (query.page - 1) * query.pageSize],
  );
  return {
    items: rows.map((row) => ({
      productId: row.product_id,
      productName: row.name,
      sku: row.sku,
      baseUnitSymbol: row.symbol,
      quantity: Number(row.quantity),
      reorderLevel: Number(row.reorder_level),
    })),
    page: query.page,
    pageSize: query.pageSize,
    total: Number(total),
  };
}

/** Re-exported so route modules can recheck live grants inside a transaction. */
