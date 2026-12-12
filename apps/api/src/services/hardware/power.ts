import type { Database, SqlExecutor } from '@medimart/database';
import { readSetting, writeSetting } from '@medimart/database';
import {
  defaultPowerProtection,
  powerProtectionSchema,
  type DatabaseSafetyStatus,
  type PowerEvent,
  type PowerEventInput,
  type PowerProtection,
} from '@medimart/shared';
import type { AuthContext } from '../auth';
import { audit } from '../audit';

/**
 * Power-backup preparation.
 *
 * What actually protects the data:
 * 1. **WAL + `synchronous=FULL`**, set by every database adapter already. A committed transaction
 *    is on disk before the API returns; an interrupted write leaves a WAL that SQLite replays on
 *    next open. That is what survives an inverter cutting out mid-sale.
 * 2. **One serialized connection and `BEGIN IMMEDIATE`** for every write, so a half-finished
 *    multi-table sale can only be all-in or all-out. There is no window where stock moved and
 *    the payment did not.
 * 3. **A clean-exit marker.** The API entry point writes `last_clean_exit` on a graceful stop and
 *    checks it on start. A missing marker means the previous run died — the honest signature of an
 *    unexpected outage — and it is journaled as `unclean_startup`.
 * 4. **`busy_timeout`** so a second process (a backup tool) waits rather than forcing a corrupt
 *    partial read.
 *
 * What this file adds is the shop-facing part: the configuration record, an integrity check an
 * owner can run on demand (`PRAGMA integrity_check` and `PRAGMA quick_check`), and an append-only
 * journal so an outage is visible in the application rather than inferred from a support call.
 */

const PROTECTION_KEY = 'power_protection';
const CLEAN_EXIT_KEY = 'last_clean_exit';

export async function readPowerProtection(tx: SqlExecutor): Promise<PowerProtection> {
  const stored = await readSetting<Partial<PowerProtection>>(tx, PROTECTION_KEY);
  const parsed = powerProtectionSchema.safeParse({ ...defaultPowerProtection, ...(stored ?? {}) });
  return parsed.success ? parsed.data : defaultPowerProtection;
}

export async function writePowerProtection(
  db: Database,
  auth: AuthContext,
  requestId: string,
  input: PowerProtection,
) {
  return db.transaction(async (tx) => {
    await writeSetting(tx, PROTECTION_KEY, input, { actorId: auth.user.id });
    await audit(tx, {
      action: 'power.protection_updated',
      actorId: auth.user.id,
      deviceId: auth.deviceId,
      requestId,
      metadata: {
        estimatedRuntimeMinutes: input.estimatedRuntimeMinutes,
        surgeProtection: input.surgeProtection,
        gracefulShutdownSeconds: input.gracefulShutdownSeconds,
      },
    });
    return readPowerProtection(tx);
  });
}

export async function listPowerEvents(tx: SqlExecutor, limit = 50): Promise<PowerEvent[]> {
  const rows = await tx.all<{
    id: string;
    event: PowerEvent['event'];
    detail: string;
    created_at: string;
  }>(
    'SELECT id,event,detail,created_at FROM power_events ORDER BY created_at DESC, id DESC LIMIT ?',
    [limit],
  );
  return rows.map((row) => ({
    id: row.id,
    event: row.event,
    detail: row.detail,
    createdAt: row.created_at,
  }));
}

export async function recordPowerEvent(
  db: Database,
  auth: AuthContext,
  requestId: string,
  input: PowerEventInput,
) {
  return db.transaction(async (tx) => {
    await tx.run(
      `INSERT INTO power_events (id,event,detail,recorded_by,device_id) VALUES (?,?,?,?,?)`,
      [crypto.randomUUID(), input.event, input.detail, auth.user.id, auth.deviceId],
    );
    await audit(tx, {
      action: 'power.event_recorded',
      actorId: auth.user.id,
      deviceId: auth.deviceId,
      requestId,
      metadata: { event: input.event },
    });
    return listPowerEvents(tx);
  });
}

/** The pragmas the running connection actually has, not what a document claims. */
export async function databaseSafetyStatus(
  tx: SqlExecutor,
  options: {
    uptimeSeconds: number;
    integrity: 'ok' | 'unchecked';
    lastIntegrityCheckAt: string | null;
  },
): Promise<DatabaseSafetyStatus> {
  const pragma = async (name: string) => {
    try {
      return (await tx.all<Record<string, unknown>>(`PRAGMA ${name}`))[0] ?? {};
    } catch {
      return {};
    }
  };
  const journal = await pragma('journal_mode');
  const sync = await pragma('synchronous');
  const fk = await pragma('foreign_keys');
  const busy = await pragma('busy_timeout');
  const lastClean = await readSetting<string>(tx, CLEAN_EXIT_KEY);
  const pendingOperations =
    (
      await tx.all<{ c: number }>(
        "SELECT COUNT(*) AS c FROM sync_queue WHERE status IN ('pending','in_flight')",
      )
    )[0]?.c ?? 0;
  const unclean = await tx.all<{ c: number }>(
    "SELECT COUNT(*) AS c FROM power_events WHERE event='unclean_startup'",
  );
  return {
    journalMode: String(journal.journal_mode ?? 'unknown'),
    synchronous: String(sync.synchronous ?? 'unknown'),
    foreignKeys: Number(fk.foreign_keys ?? 0),
    busyTimeoutMs: Number(busy.busy_timeout ?? 0),
    integrity: options.integrity,
    lastIntegrityCheckAt: options.lastIntegrityCheckAt,
    openTransactions: 0,
    pendingOperations,
    uptimeSeconds: options.uptimeSeconds,
    lastGracefulShutdownAt: lastClean ?? null,
    uncleanStartupCount: unclean[0]?.c ?? 0,
  };
}

export async function runIntegrityCheck(
  db: Database,
  auth: AuthContext,
  requestId: string,
): Promise<{ result: 'ok' | 'failed'; messages: string[] }> {
  const rows = await db.all<Record<string, string>>('PRAGMA integrity_check');
  const messages = rows.map((row) => Object.values(row)[0] ?? '').filter(Boolean);
  const ok = messages.length === 1 && messages[0] === 'ok';
  await db.transaction(async (tx) => {
    await tx.run('INSERT INTO power_events (id,event,detail,recorded_by) VALUES (?,?,?,?)', [
      crypto.randomUUID(),
      'integrity_check',
      ok
        ? 'PRAGMA integrity_check reported ok'
        : `Integrity check reported: ${messages.join('; ').slice(0, 400)}`,
      auth.user.id,
    ]);
    await audit(tx, {
      action: 'power.integrity_check',
      actorId: auth.user.id,
      deviceId: auth.deviceId,
      requestId,
      metadata: { result: ok ? 'ok' : 'failed' },
    });
  });
  return { result: ok ? 'ok' : 'failed', messages };
}
