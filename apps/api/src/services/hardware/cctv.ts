import type { Database, SqlExecutor } from '@medimart/database';
import type {
  CctvAccessInput,
  CctvAccessLogEntry,
  CctvAccessLogQuery,
  CctvFootageWindow,
  CctvSystem,
  CctvSystemInput,
} from '@medimart/shared';
import { ApiError } from '../../errors';
import type { AuthContext } from '../auth';
import { audit } from '../audit';
import { branchFilter, readScope } from '../branch-access';

/**
 * CCTV linkage.
 *
 * MediMart does **not** record, stream, proxy or store video. It stores a description of the
 * recorder the shop already owns and the relationship between a sale's timestamp and the
 * recorder's timeline, so an authorized person can find the right minute on the right channel.
 *
 * Two honesty rules are built into this file:
 * - `clockOffsetSeconds` is applied before quoting a recorder time. A DVR clock drifts, and a
 *   viewer who is given the wrong minute concludes the camera "missed" the transaction.
 * - `retentionDays` decides whether footage is likely to still exist. Once a sale is older than
 *   the recorder's retention, the response says so instead of implying the clip is retrievable.
 *
 * Every read that names a sale writes a `cctv_access_logs` row naming the person and the purpose.
 */

const WINDOW_BEFORE_SECONDS = 30;
const WINDOW_AFTER_SECONDS = 90;

function recorderTime(isoTimestamp: string, offsetSeconds: number): string {
  return new Date(new Date(isoTimestamp).getTime() + offsetSeconds * 1000).toISOString();
}

/** A short, quotable reference: the sale's date plus its receipt number. */
function referenceFor(completedAt: string, receiptNumber: string | null, saleId: string) {
  const date = completedAt.slice(0, 10).replaceAll('-', '');
  return `CCTV-${date}-${receiptNumber ?? saleId.slice(0, 8).toUpperCase()}`;
}

export async function listCctvSystems(
  tx: SqlExecutor,
  scope: string[] | null,
): Promise<CctvSystem[]> {
  const filter = branchFilter('s.branch_id', scope);
  const systems = await tx.all<{
    id: string;
    branch_id: string | null;
    name: string;
    manufacturer: string;
    viewing_method: CctvSystem['viewingMethod'];
    recorder_address: string;
    clock_offset_seconds: number;
    retention_days: number;
    notes: string;
    updated_at: string;
  }>(
    `SELECT s.id,s.branch_id,s.name,s.manufacturer,s.viewing_method,s.recorder_address,
            s.clock_offset_seconds,s.retention_days,s.notes,s.updated_at
     FROM cctv_systems s ${filter ? `WHERE ${filter.sql}` : ''}
     ORDER BY s.name ASC`,
    filter?.values ?? [],
  );
  const cameras = await tx.all<{
    id: string;
    system_id: string;
    name: string;
    channel: number;
    zone: string | null;
  }>('SELECT id,system_id,name,channel,zone FROM cctv_cameras ORDER BY channel ASC');
  return systems.map((system) => ({
    id: system.id,
    branchId: system.branch_id ?? '',
    name: system.name,
    manufacturer: system.manufacturer,
    viewingMethod: system.viewing_method,
    recorderAddress: system.recorder_address,
    clockOffsetSeconds: system.clock_offset_seconds,
    retentionDays: system.retention_days,
    notes: system.notes,
    updatedAt: system.updated_at,
    cameras: cameras
      .filter((camera) => camera.system_id === system.id)
      .map((camera) => ({
        id: camera.id,
        name: camera.name,
        channel: camera.channel,
        zone: camera.zone,
      })),
  }));
}

export async function saveCctvSystem(
  db: Database,
  auth: AuthContext,
  requestId: string,
  input: CctvSystemInput,
  id?: string,
): Promise<CctvSystem[]> {
  if (new Set(input.cameras.map((camera) => camera.channel)).size !== input.cameras.length)
    throw new ApiError(
      409,
      'CCTV_CHANNEL_DUPLICATE',
      'Two cameras cannot share the same recorder channel.',
    );
  return db.transaction(async (tx) => {
    const scope = readScope(auth);
    let systemId = id;
    if (systemId) {
      const filter = branchFilter('branch_id', scope);
      const existing = (
        await tx.all<{ id: string }>(
          `SELECT id FROM cctv_systems WHERE id=?${filter ? ` AND ${filter.sql}` : ''}`,
          [systemId, ...(filter?.values ?? [])],
        )
      )[0];
      if (!existing) throw new ApiError(404, 'CCTV_NOT_FOUND', 'That CCTV system does not exist.');
      await tx.run(
        `UPDATE cctv_systems SET name=?,manufacturer=?,viewing_method=?,recorder_address=?,
          clock_offset_seconds=?,retention_days=?,notes=?,updated_at=? WHERE id=?`,
        [
          input.name,
          input.manufacturer,
          input.viewingMethod,
          input.recorderAddress,
          input.clockOffsetSeconds,
          input.retentionDays,
          input.notes,
          new Date().toISOString(),
          systemId,
        ],
      );
      await tx.run('DELETE FROM cctv_cameras WHERE system_id=?', [systemId]);
    } else {
      systemId = crypto.randomUUID();
      const branch = (
        await tx.all<{ id: string }>('SELECT id FROM branches WHERE is_default=1 LIMIT 1')
      )[0];
      await tx.run(
        `INSERT INTO cctv_systems (id,branch_id,name,manufacturer,viewing_method,recorder_address,
          clock_offset_seconds,retention_days,notes,created_by)
         VALUES (?,?,?,?,?,?,?,?,?,?)`,
        [
          systemId,
          branch?.id ?? null,
          input.name,
          input.manufacturer,
          input.viewingMethod,
          input.recorderAddress,
          input.clockOffsetSeconds,
          input.retentionDays,
          input.notes,
          auth.user.id,
        ],
      );
    }
    for (const camera of input.cameras)
      await tx.run('INSERT INTO cctv_cameras (id,system_id,name,channel,zone) VALUES (?,?,?,?,?)', [
        crypto.randomUUID(),
        systemId,
        camera.name,
        camera.channel,
        camera.zone ?? null,
      ]);
    await audit(tx, {
      action: id ? 'cctv.system_updated' : 'cctv.system_created',
      actorId: auth.user.id,
      deviceId: auth.deviceId,
      requestId,
      entityType: 'cctv_system',
      entityId: systemId,
      metadata: {
        cameraCount: input.cameras.length,
        viewingMethod: input.viewingMethod,
        retentionDays: input.retentionDays,
      },
    });
    return listCctvSystems(tx, scope);
  });
}

export async function deleteCctvSystem(
  db: Database,
  auth: AuthContext,
  requestId: string,
  id: string,
) {
  return db.transaction(async (tx) => {
    const used = await tx.all<{ id: string }>(
      'SELECT id FROM cctv_access_logs WHERE system_id=? LIMIT 1',
      [id],
    );
    // The access log is evidence; a system that has been reviewed is retired, not deleted.
    if (used.length > 0)
      throw new ApiError(
        409,
        'CCTV_IN_USE',
        'This system has access history. Rename it instead of deleting the record it explains.',
      );
    const removed = await tx.run('DELETE FROM cctv_systems WHERE id=?', [id]);
    if (removed.changes === 0)
      throw new ApiError(404, 'CCTV_NOT_FOUND', 'That CCTV system does not exist.');
    await audit(tx, {
      action: 'cctv.system_deleted',
      actorId: auth.user.id,
      deviceId: auth.deviceId,
      requestId,
      entityType: 'cctv_system',
      entityId: id,
    });
    return { removed: true as const, systems: await listCctvSystems(tx, readScope(auth)) };
  });
}

export type FootageLookup = { systems: CctvSystem[]; windows: CctvFootageWindow[] };

/**
 * The linkage itself: given a sale, tell an authorized viewer exactly which recorder channels to
 * open, at which times on the recorder's own clock, for which reason, and whether retention has
 * already overwritten it.
 */
export async function footageForSale(
  db: Database,
  auth: AuthContext,
  requestId: string,
  saleId: string,
  input: CctvAccessInput,
): Promise<FootageLookup> {
  const scope = readScope(auth);
  const filter = branchFilter('branch_id', scope);
  return db.transaction(async (tx) => {
    const sale = (
      await tx.all<{
        id: string;
        receipt_number: string;
        created_at: string;
        branch_id: string | null;
      }>(
        `SELECT id,receipt_number,created_at,branch_id FROM sales WHERE id=?${filter ? ` AND ${filter.sql}` : ''}`,
        [saleId, ...(filter?.values ?? [])],
      )
    )[0];
    if (!sale) throw new ApiError(404, 'SALE_NOT_FOUND', 'That sale does not exist.');

    const systems = await listCctvSystems(tx, scope);
    const target = systems.find((system) => system.id === input.systemId);
    if (!target) throw new ApiError(404, 'CCTV_NOT_FOUND', 'That CCTV system does not exist.');

    await tx.run(
      `INSERT INTO cctv_access_logs (id,system_id,sale_id,receipt_number,purpose,accessed_by,device_id,request_id)
       VALUES (?,?,?,?,?,?,?,?)`,
      [
        crypto.randomUUID(),
        target.id,
        sale.id,
        sale.receipt_number,
        input.purpose,
        auth.user.id,
        auth.deviceId,
        requestId,
      ],
    );
    await audit(tx, {
      action: 'cctv.sale_footage_viewed',
      actorId: auth.user.id,
      deviceId: auth.deviceId,
      requestId,
      entityType: 'sale',
      entityId: sale.id,
      metadata: { systemId: target.id, retentionDays: target.retentionDays },
    });

    const saleTime = new Date(sale.created_at).getTime();
    const start = new Date(saleTime - WINDOW_BEFORE_SECONDS * 1000).toISOString();
    const end = new Date(saleTime + WINDOW_AFTER_SECONDS * 1000).toISOString();
    const retentionExpiresAt = new Date(saleTime + target.retentionDays * 86_400_000).toISOString();
    const window: CctvFootageWindow = {
      saleId: sale.id,
      receiptNumber: sale.receipt_number,
      completedAt: sale.created_at,
      recorderStart: recorderTime(start, target.clockOffsetSeconds),
      recorderEnd: recorderTime(end, target.clockOffsetSeconds),
      cctvReference: referenceFor(sale.created_at, sale.receipt_number, sale.id),
      retentionExpiresAt,
      retentionExpired: Date.parse(retentionExpiresAt) < Date.now(),
      cameras: target.cameras.map((camera) => ({
        id: camera.id,
        name: camera.name,
        channel: camera.channel,
        zone: camera.zone,
      })),
    };
    return { systems: [target], windows: [window] };
  });
}

export async function recentCctvAccess(
  tx: SqlExecutor,
  query: CctvAccessLogQuery,
): Promise<{ items: CctvAccessLogEntry[]; total: number }> {
  const where: string[] = [];
  const values: (string | number)[] = [];
  if (query.systemId) {
    where.push('l.system_id = ?');
    values.push(query.systemId);
  }
  if (query.saleId) {
    where.push('l.sale_id = ?');
    values.push(query.saleId);
  }
  if (query.from) {
    where.push('substr(l.created_at,1,10) >= ?');
    values.push(query.from);
  }
  if (query.to) {
    where.push('substr(l.created_at,1,10) <= ?');
    values.push(query.to);
  }
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total =
    (
      await tx.all<{ c: number }>(`SELECT COUNT(*) AS c FROM cctv_access_logs l ${clause}`, values)
    )[0]?.c ?? 0;
  const rows = await tx.all<{
    id: string;
    accessed_by: string;
    user_name: string | null;
    system_id: string;
    system_name: string | null;
    sale_id: string | null;
    receipt_number: string | null;
    purpose: string;
    created_at: string;
  }>(
    `SELECT l.id,l.accessed_by,u.full_name AS user_name,l.system_id,s.name AS system_name,
            l.sale_id,l.receipt_number,l.purpose,l.created_at
     FROM cctv_access_logs l
     LEFT JOIN users u ON u.id = l.accessed_by
     LEFT JOIN cctv_systems s ON s.id = l.system_id
     ${clause} ORDER BY l.created_at DESC LIMIT ? OFFSET ?`,
    [...values, query.pageSize, (query.page - 1) * query.pageSize],
  );
  return {
    total,
    items: rows.map((row) => ({
      id: row.id,
      userId: row.accessed_by,
      userName: row.user_name,
      systemId: row.system_id,
      systemName: row.system_name,
      saleId: row.sale_id,
      receiptNumber: row.receipt_number,
      purpose: row.purpose,
      createdAt: row.created_at,
    })),
  };
}

/** Batched timestamps for a day's transactions, so a reviewer can scan the recorder timeline. */
export async function cctvTimeline(
  tx: SqlExecutor,
  auth: AuthContext,
  date: string,
): Promise<{
  sales: Array<{ saleId: string; receiptNumber: string; createdAt: string; reference: string }>;
}> {
  const scope = readScope(auth);
  const filter = branchFilter('branch_id', scope);
  const rows = await tx.all<{ id: string; receipt_number: string; created_at: string }>(
    `SELECT id,receipt_number,created_at FROM sales
     WHERE substr(created_at,1,10) = ?${filter ? ` AND ${filter.sql}` : ''}
     ORDER BY created_at ASC LIMIT 500`,
    [date, ...(filter?.values ?? [])],
  );
  return {
    sales: rows.map((row) => ({
      saleId: row.id,
      receiptNumber: row.receipt_number,
      createdAt: row.created_at,
      reference: referenceFor(row.created_at, row.receipt_number, row.id),
    })),
  };
}
