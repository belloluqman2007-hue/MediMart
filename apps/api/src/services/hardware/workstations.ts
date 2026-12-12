import type { Database, SqlExecutor } from '@medimart/database';
import type {
  Workstation,
  WorkstationInput,
  WorkstationReportInput,
  WorkstationScreenRole,
} from '@medimart/shared';
import { ApiError } from '../../errors';
import type { AuthContext } from '../auth';
import { audit } from '../audit';
import { readScope, resolveWriteBranch } from '../branch-access';

/**
 * Multiple monitors on one shop computer.
 *
 * The rule that keeps two screens honest is the `mode`:
 * - an **operator** screen holds the signed-in cashier's session and is allowed to complete a sale;
 * - a **display** screen is a read-only window on the same live data. Every write still goes
 *   through the one API and the one SQLite connection, so two screens cannot create two sales for
 *   one payment. A duplicate can only happen if the same operator submits twice, and the existing
 *   `operationId` idempotency key in `POST /api/sales` already collapses that.
 *
 * A workstation row is a record of what the shop *expects* to be open, not a session. Disabling it
 * stops the pairing screen from offering it; it does not and cannot log anyone out of a browser
 * that is already signed in (revoking that session is a separate, explicit action).
 */

export async function listWorkstations(tx: SqlExecutor, scope: string[] | null) {
  const rows = await tx.all<{
    id: string;
    branch_id: string | null;
    installation_key: string;
    name: string;
    path: string;
    role: WorkstationScreenRole;
    mode: 'operator' | 'display';
    is_active: number;
    last_seen_at: string | null;
    created_at: string;
    updated_at: string;
  }>(
    `SELECT id,branch_id,installation_key,name,path,role,mode,is_active,last_seen_at,created_at,updated_at
     FROM workstations
     ${scope ? `WHERE COALESCE(branch_id,'') = '' OR branch_id IN (${scope.map(() => '?').join(',')})` : ''}
     ORDER BY role ASC, name ASC`,
    scope ?? [],
  );
  return rows.map((row): Workstation & { installationKey: string; lastSeenAt: string | null } => ({
    id: row.id,
    branchId: row.branch_id ?? '',
    name: row.name,
    path: row.path,
    role: row.role,
    mode: row.mode,
    isActive: row.is_active === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    installationKey: row.installation_key,
    lastSeenAt: row.last_seen_at,
  }));
}

export async function createWorkstation(
  db: Database,
  auth: AuthContext,
  requestId: string,
  input: WorkstationInput,
) {
  return db.transaction(async (tx) => {
    const branchId = await resolveWriteBranch(tx, auth);
    const id = crypto.randomUUID();
    await tx.run(
      `INSERT INTO workstations (id,branch_id,installation_key,name,path,role,mode,created_by)
       VALUES (?,?,?,?,?,?,?,?)`,
      [
        id,
        branchId,
        crypto.randomUUID(),
        input.name,
        input.path,
        input.role,
        input.mode,
        auth.user.id,
      ],
    );
    await audit(tx, {
      action: 'workstation.created',
      actorId: auth.user.id,
      deviceId: auth.deviceId,
      requestId,
      entityType: 'workstation',
      entityId: id,
      metadata: { role: input.role, mode: input.mode },
    });
    return { id };
  });
}

export async function updateWorkstation(
  db: Database,
  auth: AuthContext,
  requestId: string,
  id: string,
  input: Partial<WorkstationInput> & { isActive?: boolean },
) {
  return db.transaction(async (tx) => {
    const existing = (
      await tx.all<{ id: string }>('SELECT id FROM workstations WHERE id=?', [id])
    )[0];
    if (!existing)
      throw new ApiError(404, 'WORKSTATION_NOT_FOUND', 'That workstation does not exist.');
    const now = new Date().toISOString();
    await tx.run(
      `UPDATE workstations SET
        name=COALESCE(?,name), path=COALESCE(?,path), role=COALESCE(?,role), mode=COALESCE(?,mode),
        is_active=COALESCE(?,is_active), updated_at=? WHERE id=?`,
      [
        input.name ?? null,
        input.path ?? null,
        input.role ?? null,
        input.mode ?? null,
        input.isActive === undefined ? null : input.isActive ? 1 : 0,
        now,
        id,
      ],
    );
    await audit(tx, {
      action: 'workstation.updated',
      actorId: auth.user.id,
      deviceId: auth.deviceId,
      requestId,
      entityType: 'workstation',
      entityId: id,
      metadata: {
        ...(input.isActive === undefined ? {} : { isActive: input.isActive }),
        ...(input.role ? { role: input.role } : {}),
      },
    });
    return { id };
  });
}

export async function deleteWorkstation(
  db: Database,
  auth: AuthContext,
  requestId: string,
  id: string,
) {
  return db.transaction(async (tx) => {
    const removed = await tx.run('DELETE FROM workstations WHERE id=?', [id]);
    if (removed.changes === 0)
      throw new ApiError(404, 'WORKSTATION_NOT_FOUND', 'That workstation does not exist.');
    await audit(tx, {
      action: 'workstation.deleted',
      actorId: auth.user.id,
      deviceId: auth.deviceId,
      requestId,
      entityType: 'workstation',
      entityId: id,
    });
    return { removed: true as const };
  });
}

/**
 * A display screen announces itself so an operator can confirm which shop screen is which. It only
 * ever updates `last_seen_at` plus the declared role/mode/path, and it never changes money or
 * stock. A browser that claims `operator` here is NOT thereby authorised to sell: the sale
 * endpoint rechecks the session and `sales.create` on every write.
 */
export async function reportWorkstation(
  tx: SqlExecutor,
  auth: AuthContext,
  requestId: string,
  input: WorkstationReportInput,
) {
  const scope = readScope(auth);
  const visible = await tx.all<{ id: string; branch_id: string | null; mode: string }>(
    `SELECT id,branch_id,mode FROM workstations
     ${scope ? `WHERE COALESCE(branch_id,'') = '' OR branch_id IN (${scope.map(() => '?').join(',')})` : ''}
     ORDER BY last_seen_at IS NULL, last_seen_at ASC LIMIT 1`,
    scope ?? [],
  );
  const target = visible[0];
  if (!target) return { recognised: false as const };
  const now = new Date().toISOString();
  await tx.run(
    'UPDATE workstations SET last_seen_at=?, mode=?, path=COALESCE(?,path), updated_at=? WHERE id=?',
    [now, input.mode, input.path || null, now, target.id],
  );
  await audit(tx, {
    action: 'workstation.seen',
    actorId: auth.user.id,
    deviceId: auth.deviceId,
    requestId,
    entityType: 'workstation',
    entityId: target.id,
    metadata: { role: input.role, mode: input.mode },
  });
  return { recognised: true as const, id: target.id };
}
