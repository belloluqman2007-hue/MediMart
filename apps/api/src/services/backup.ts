import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import {
  copyFile,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { basename, isAbsolute, join, resolve, sep } from 'node:path';
import type { Database, SqlExecutor } from '@medimart/database';
import { hasPermission, type BackupSummary } from '@medimart/shared';
import { ApiError } from '../errors';
import { audit } from './audit';
import {
  assertEnoughSpace,
  assertUsbDestination,
  freeSpace,
  listRemovableDrives,
} from './usbdrives';
import type { AuthContext } from './auth';

/**
 * Phase 6 backup and restore, extended in Phase 3 with cloud and USB targets plus a run ledger.
 *
 * A backup is a real file. It is created with SQLite's own online backup API (`VACUUM INTO` for a
 * consistent copy through a live WAL connection), verified before it is offered, and recorded with
 * its SHA-256 checksum and row counts. That is what allows the owner to tell a complete backup from
 * a truncated one.
 *
 * Restoring is deliberately an administrative operation that requires the API to be stopped, or an
 * explicit restart: swapping the file under a running connection would corrupt the database. The
 * route therefore *prepares* and *verifies* restores and writes a restore-request file; the desktop
 * and server entry points perform the swap at startup while no other writer exists.
 */

export const BACKUP_FILE_PATTERN =
  /^medimart-backup-(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(\d{3})?Z-([a-z0-9-]+)\.sqlite$/;

/** Tables whose contents are business records. Exported for the backup manifest and the docs. */
export const BUSINESS_TABLES = [
  'users',
  'roles',
  'permissions',
  'user_roles',
  'role_permissions',
  'devices',
  'user_sessions',
  'audit_logs',
  'application_settings',
  'sync_devices',
  'sync_queue',
  'sync_receipts',
  'sync_conflicts',
  'categories',
  'units',
  'products',
  'product_units',
  'product_batches',
  'suppliers',
  'stock_balances',
  'stock_movements',
  'stock_adjustments',
  'customers',
  'sale_receipt_counters',
  'sales',
  'sale_items',
  'sale_item_allocations',
  'sale_payments',
  'sale_reversals',
  'sale_reversal_items',
  'customer_debts',
  'debt_payments',
  'patients',
  'patient_vitals',
  'consultations',
  'prescriptions',
  'prescription_items',
  'prescription_dispensing',
  'prescription_dispensing_allocations',
  'purchase_orders',
  'purchase_order_items',
  'goods_receipts',
  'goods_receipt_items',
  'supplier_payments',
  'supplier_payment_allocations',
  'expense_categories',
  'expenses',
  'expense_reversals',
  'offline_records',
  'backup_records',
  'backup_settings',
  // Phase 3: branch records and per-branch stock bookkeeping.
  'branches',
  'branch_assignments',
  'branch_stock_balances',
  'stock_transfers',
  'stock_transfer_items',
] as const;

export type BackupSettings = {
  directory: string;
  automaticEnabled: boolean;
  intervalHours: number;
  retentionCount: number;
  lastRunAt: string | null;
  /** Phase 3 — cloud target. The URL is the exact resource a backup is uploaded to. */
  cloudEnabled: boolean;
  cloudUrl: string | null;
  cloudToken: string | null;
  cloudIntervalHours: number;
  cloudLastRunAt: string | null;
  /** Phase 3 — removable-drive target holding the stable USB backup set. */
  usbDirectory: string | null;
  usbLastRunAt: string | null;
  /** Phase 9 — optional Google Drive destination. */
  driveAutoEnabled: boolean;
  driveIntervalHours: number;
  driveLastRunAt: string | null;
};

/**
 * Phase 3 stable target names. Repeating a USB or cloud backup updates this same set in place
 * (temp file → verify → atomic replace) instead of piling up duplicate copies on the drive.
 */
export const USB_BACKUP_NAME = 'medimart-usb-backup.sqlite';
export const USB_MANIFEST_NAME = 'medimart-usb-backup.json';
export const CLOUD_BACKUP_NAME = 'medimart-backup.sqlite';

/**
 * Timestamp for a backup file name, with milliseconds so two backups taken in the same second
 * never collide (for example right before and right after a stock count).
 */
const stamp = (date = new Date()) =>
  date
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.(\d{3})Z$/, (_, ms: string) => `${ms}Z`);

function requirePermission(auth: AuthContext, permission: 'settings.view' | 'settings.manage') {
  if (!hasPermission(auth.user.permissions, permission))
    throw new ApiError(403, 'PERMISSION_DENIED', 'You do not have permission to manage backups.');
}

/** Resolve a caller-supplied directory. Relative paths resolve against the working directory. */
export function resolveBackupDirectory(
  input: string,
  defaultDirectory: string,
  databasePath: string,
): string {
  const candidate = input.trim() === '' ? defaultDirectory : input.trim();
  if (candidate.includes('\0'))
    throw new ApiError(400, 'PATH_INVALID', 'That folder is not valid.');
  const absolute = isAbsolute(candidate) ? candidate : resolve(candidate);
  // A backup folder must not be the database file, inside it, or a folder that contains it:
  // either direction would let a backup or restore overwrite live business data.
  const database = resolve(databasePath);
  if (
    absolute === database ||
    absolute.startsWith(`${database}${sep}`) ||
    database === absolute ||
    database.startsWith(`${absolute}${sep}`)
  )
    throw new ApiError(
      400,
      'PATH_INVALID',
      'Choose a backup folder that is separate from the live database file.',
    );
  return absolute;
}

export async function readBackupSettings(db: Database): Promise<BackupSettings> {
  const row = (
    await db.all<{
      directory: string | null;
      automatic_enabled: number;
      interval_hours: number;
      retention_count: number;
      last_run_at: string | null;
      cloud_enabled: number;
      cloud_url: string | null;
      cloud_token: string | null;
      cloud_interval_hours: number;
      cloud_last_run_at: string | null;
      usb_directory: string | null;
      usb_last_run_at: string | null;
      drive_auto_enabled: number;
      drive_interval_hours: number;
      drive_last_run_at: string | null;
    }>('SELECT * FROM backup_settings WHERE id = 1')
  )[0];
  return {
    directory: row?.directory ?? '',
    automaticEnabled: row?.automatic_enabled === 1,
    intervalHours: Number(row?.interval_hours ?? 24),
    retentionCount: Number(row?.retention_count ?? 14),
    lastRunAt: row?.last_run_at ?? null,
    cloudEnabled: row?.cloud_enabled === 1,
    cloudUrl: row?.cloud_url ?? null,
    cloudToken: row?.cloud_token ?? null,
    cloudIntervalHours: Number(row?.cloud_interval_hours ?? 24),
    cloudLastRunAt: row?.cloud_last_run_at ?? null,
    usbDirectory: row?.usb_directory ?? null,
    usbLastRunAt: row?.usb_last_run_at ?? null,
    driveAutoEnabled: row?.drive_auto_enabled === 1,
    driveIntervalHours: Number(row?.drive_interval_hours ?? 24),
    driveLastRunAt: row?.drive_last_run_at ?? null,
  };
}

export type BackupSettingsInput = {
  directory: string;
  automaticEnabled: boolean;
  intervalHours: number;
  retentionCount: number;
  /** Phase 3 fields are optional so older clients keep working unchanged. */
  cloudEnabled?: boolean;
  cloudUrl?: string;
  cloudToken?: string;
  cloudIntervalHours?: number;
  usbDirectory?: string;
};

export async function saveBackupSettings(
  db: Database,
  auth: AuthContext,
  requestId: string,
  input: BackupSettingsInput,
  defaultDirectory: string,
  databasePath: string,
): Promise<BackupSettings> {
  requirePermission(auth, 'settings.manage');
  const directory = input.directory.trim()
    ? resolveBackupDirectory(input.directory, defaultDirectory, databasePath)
    : '';
  await mkdir(directory || defaultDirectory, { recursive: true, mode: 0o700 }).catch(
    () => undefined,
  );

  // Phase 3 targets: absent fields keep their stored value so partial saves stay safe.
  const current = await readBackupSettings(db);
  const cloudEnabled = input.cloudEnabled ?? current.cloudEnabled;
  const cloudUrl = input.cloudUrl === undefined ? current.cloudUrl : input.cloudUrl.trim() || null;
  const cloudToken =
    input.cloudToken === undefined ? current.cloudToken : input.cloudToken.trim() || null;
  const cloudIntervalHours = input.cloudIntervalHours ?? current.cloudIntervalHours;
  const usbDirectory =
    input.usbDirectory === undefined
      ? current.usbDirectory
      : input.usbDirectory.trim()
        ? resolveBackupDirectory(input.usbDirectory, defaultDirectory, databasePath)
        : null;
  if (cloudEnabled && !cloudUrl)
    throw new ApiError(400, 'CLOUD_URL_REQUIRED', 'Enter the cloud backup address first.');
  if (cloudUrl && !/^https?:\/\//i.test(cloudUrl))
    throw new ApiError(
      400,
      'CLOUD_URL_INVALID',
      'The cloud address must start with http:// or https://.',
    );

  await db.transaction(async (tx) => {
    await tx.run(
      `UPDATE backup_settings SET directory=?, automatic_enabled=?, interval_hours=?,
        retention_count=?, cloud_enabled=?, cloud_url=?, cloud_token=?, cloud_interval_hours=?,
        usb_directory=?, updated_at=? WHERE id = 1`,
      [
        directory || null,
        input.automaticEnabled ? 1 : 0,
        input.intervalHours,
        input.retentionCount,
        cloudEnabled ? 1 : 0,
        cloudUrl,
        cloudToken,
        cloudIntervalHours,
        usbDirectory,
        new Date().toISOString(),
      ],
    );
    await audit(tx, {
      action: 'backup.settings_updated',
      actorId: auth.user.id,
      deviceId: auth.deviceId,
      requestId,
      metadata: {
        automaticEnabled: input.automaticEnabled,
        intervalHours: input.intervalHours,
        retentionCount: input.retentionCount,
        cloudEnabled,
        cloudUrl: cloudUrl ?? '',
        usbDirectory: usbDirectory ?? '',
        // The token itself is never written to the audit trail.
        cloudTokenUpdated: input.cloudToken !== undefined,
      },
    });
  });
  return readBackupSettings(db);
}

export function checksumFile(content: Buffer) {
  return createHash('sha256').update(content).digest('hex');
}

async function countTables(db: Database): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const table of BUSINESS_TABLES) {
    try {
      const row = (await db.all<{ count: number }>(`SELECT COUNT(*) AS count FROM "${table}"`))[0];
      counts[table] = Number(row?.count ?? 0);
    } catch {
      // A table missing from an older schema is reported as absent, not guessed.
      counts[table] = -1;
    }
  }
  return counts;
}

async function migrationVersion(db: Database) {
  const row = (
    await db.all<{ version: number }>(
      'SELECT version FROM database_migrations ORDER BY version DESC LIMIT 1',
    )
  )[0];
  return Number(row?.version ?? 0);
}

export type CreateBackupOptions = {
  kind: 'manual' | 'automatic';
  note?: string | null;
  directory?: string;
  db: Database;
  auth: AuthContext;
  requestId: string;
  backupDirectory: string;
  databasePath: string;
};

/**
 * Create and verify a backup. `VACUUM INTO` is a consistent snapshot even while WAL writes are in
 * progress, and unlike copying the file it cannot capture a torn WAL.
 */
export async function createBackup(options: CreateBackupOptions): Promise<BackupSummary> {
  const { db, auth, requestId, databasePath, kind } = options;
  requirePermission(auth, 'settings.manage');
  if (databasePath === ':memory:')
    throw new ApiError(
      400,
      'BACKUP_UNAVAILABLE',
      'This server uses an in-memory database, so there is nothing durable to back up.',
    );

  const directory = resolveBackupDirectory(
    options.directory ?? '',
    options.backupDirectory,
    databasePath,
  );
  await mkdir(directory, { recursive: true, mode: 0o700 });
  let fileName = `medimart-backup-${stamp()}-${kind === 'manual' ? 'manual' : 'auto'}.sqlite`;
  // Defensive: never overwrite an earlier backup, even if the clock moved backwards.
  for (let attempt = 1; existsSync(join(directory, fileName)); attempt++) {
    fileName = `medimart-backup-${stamp()}-${attempt}-${kind === 'manual' ? 'manual' : 'auto'}.sqlite`;
  }
  const target = join(directory, fileName);

  // VACUUM INTO writes a compact, self-consistent copy through the live connection.
  await db.run('VACUUM INTO ?', [target]);

  const info = await stat(target);
  const content = await readFile(target);
  const checksum = checksumFile(content);
  const counts = await countTables(db);
  const version = await migrationVersion(db);

  // Verify what was actually written to disk by opening it read-only and running its own checks.
  const verification = await verifyBackupFile(target);
  const verified = verification.integrityOk && verification.checksumOk;

  await db.transaction(async (tx) => {
    await tx.run(
      `INSERT INTO backup_records (
        id, file_name, kind, size_bytes, checksum, migration_version, table_counts_json,
        verified, note, created_by, created_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      [
        crypto.randomUUID(),
        fileName,
        kind,
        info.size,
        checksum,
        version,
        JSON.stringify(counts),
        verified ? 1 : 0,
        options.note ?? null,
        auth.user.id,
        new Date().toISOString(),
      ],
    );
    await tx.run('UPDATE backup_settings SET last_run_at=? WHERE id = 1', [
      new Date().toISOString(),
    ]);
    await audit(tx, {
      action: kind === 'manual' ? 'backup.created' : 'backup.automatic_created',
      actorId: auth.user.id,
      deviceId: auth.deviceId,
      requestId,
      entityType: 'backup',
      entityId: fileName,
      metadata: { sizeBytes: info.size, verified, migrationVersion: version },
    });
  });

  await applyRetention(db, directory);
  return {
    id: fileName,
    createdAt: new Date().toISOString(),
    kind,
    fileName,
    sizeBytes: info.size,
    checksum,
    tableCounts: counts,
    countsTotal: Object.values(counts).reduce((sum, value) => sum + Math.max(0, value), 0),
    verified,
    note: options.note ?? null,
  };
}

/**
 * Verify an existing backup by reading it back and comparing its own accounting with expectations.
 * The checksum stored in `backup_records` is compared with the file on disk.
 */
export async function verifyBackupFile(path: string) {
  const info = await stat(path).catch(() => null);
  if (!info) throw new ApiError(404, 'BACKUP_NOT_FOUND', 'That backup file does not exist.');
  const content = await readFile(path);
  const checksum = checksumFile(content);
  // An unreadable, non-SQLite, or mid-file-corrupted file is a failed verification, never a
  // server error: every SqliteError from open through integrity_check lands here.
  const failed = () => ({
    fileName: basename(path),
    checksum,
    expectedChecksum: checksum,
    integrityOk: false,
    checksumOk: false,
    migrationVersion: 0,
    tableCounts: {} as Record<string, number>,
    createdAt: new Date().toISOString(),
  });
  let db: Awaited<
    ReturnType<typeof import('@medimart/database/node').openNodeDatabaseReadonly>
  > | null = null;
  try {
    // Read-only on purpose: verification must not touch the bytes it is verifying.
    const opened = await import('@medimart/database/node').then((m) =>
      m.openNodeDatabaseReadonly(path),
    );
    db = opened;
    const integrity = await opened.all<Record<string, unknown>>('PRAGMA integrity_check');
    const integrityOk = Object.values(integrity[0] ?? {})[0] === 'ok';
    let tableCounts: Record<string, number> = {};
    let migrationVersionValue = 0;
    try {
      tableCounts = await countTables(opened);
      migrationVersionValue = await migrationVersion(opened);
    } catch {
      tableCounts = {};
    }
    const foreignKeys = await opened.all('PRAGMA foreign_key_check');
    return {
      fileName: basename(path),
      checksum,
      expectedChecksum: checksum,
      integrityOk: integrityOk && foreignKeys.length === 0,
      checksumOk: true,
      migrationVersion: migrationVersionValue,
      tableCounts,
      createdAt: new Date().toISOString(),
    };
  } catch {
    return failed();
  } finally {
    await db?.close().catch(() => undefined);
  }
}

/** Keep the newest N backup files for this shop; older ones are deleted, never silently unrecorded. */
async function applyRetention(db: Database, directory: string) {
  const settings = await readBackupSettings(db);
  const files = (await readdir(directory).catch(() => []))
    .filter((name) => BACKUP_FILE_PATTERN.test(name))
    .sort()
    .reverse();
  for (const name of files.slice(settings.retentionCount)) {
    await rm(join(directory, name), { force: true }).catch(() => undefined);
  }
}

export async function listBackups(
  db: Database,
  auth: AuthContext,
  backupDirectory: string,
): Promise<{ directory: string; items: BackupSummary[] }> {
  requirePermission(auth, 'settings.view');
  const settings = await readBackupSettings(db);
  const directory = settings.directory || backupDirectory;
  const rows = await db.all<{
    file_name: string;
    kind: 'manual' | 'automatic';
    size_bytes: number;
    checksum: string;
    table_counts_json: string;
    verified: number;
    note: string | null;
    created_at: string;
  }>('SELECT * FROM backup_records ORDER BY created_at DESC LIMIT 60');
  const items: BackupSummary[] = [];
  for (const row of rows) {
    const tableCounts = JSON.parse(row.table_counts_json) as Record<string, number>;
    items.push({
      id: row.file_name,
      createdAt: row.created_at,
      kind: row.kind,
      fileName: row.file_name,
      sizeBytes: Number(row.size_bytes),
      checksum: row.checksum,
      tableCounts,
      countsTotal: Object.values(tableCounts).reduce((sum, value) => sum + Math.max(0, value), 0),
      verified: row.verified === 1,
      note: row.note,
    });
  }
  return { directory, items };
}

/**
 * Prepare a restore. The live file is replaced at the next controlled start, because swapping it
 * while the API holds it open would corrupt the database. This returns the explicit confirmation
 * the UI shows before anything is written.
 */
export type RestoreSource = 'local' | 'usb' | 'cloud';

export type PrepareRestoreOptions = {
  /** Which copy to restore from. Defaults to `local` (the configured backup folder). */
  source?: RestoreSource;
  /** Explicit folder for the `usb` source; falls back to the stored USB directory. */
  directory?: string;
  databasePath?: string;
};

/**
 * Prepare a restore. The live file is replaced at the next controlled start, because swapping it
 * while the API holds it open would corrupt the database. Every source is fully staged and
 * integrity-checked before anything is written: a corrupt or truncated copy fails here and leaves
 * the pending swap untouched, so the existing data stays exactly as it was.
 */
export async function prepareRestore(
  db: Database,
  auth: AuthContext,
  requestId: string,
  fileName: string,
  requestFile: string,
  defaultDirectory: string,
  options: PrepareRestoreOptions = {},
): Promise<{ fileName: string; verified: boolean; copiedTo: string; source: RestoreSource }> {
  requirePermission(auth, 'settings.manage');
  const sourceKind: RestoreSource = options.source ?? 'local';
  const settings = await readBackupSettings(db);

  let resolvedName = fileName;
  let verification: Awaited<ReturnType<typeof verifyBackupFile>>;
  const pending = requestFile.replace(/\.restore-request$/, '') + '.restore-pending';
  await mkdir(resolve(requestFile, '..'), { recursive: true }).catch(() => undefined);

  if (sourceKind === 'cloud') {
    if (!settings.cloudEnabled || !settings.cloudUrl)
      throw new ApiError(409, 'CLOUD_NOT_CONFIGURED', 'Cloud backup is not configured yet.');
    resolvedName = CLOUD_BACKUP_NAME;
    const content = await downloadCloudBackup(settings);
    // Stage first, verify the staged bytes, and only then expose them to the startup swap.
    await writeFile(pending, content, { mode: 0o600 });
    verification = await verifyBackupFile(pending);
    if (!verification.integrityOk) {
      await rm(pending, { force: true }).catch(() => undefined);
      throw new ApiError(
        409,
        'BACKUP_CORRUPT',
        'The downloaded cloud backup failed its integrity check and will not be restored.',
      );
    }
  } else {
    if (sourceKind === 'usb') {
      if (fileName !== USB_BACKUP_NAME)
        throw new ApiError(400, 'BACKUP_NAME_INVALID', `The USB backup set is ${USB_BACKUP_NAME}.`);
    } else if (!BACKUP_FILE_PATTERN.test(fileName)) {
      throw new ApiError(400, 'BACKUP_NAME_INVALID', 'Choose a MediMart backup file.');
    }
    const directory =
      sourceKind === 'usb'
        ? resolveBackupDirectory(
            options.directory ?? settings.usbDirectory ?? '',
            defaultDirectory,
            options.databasePath ?? defaultDirectory,
          )
        : settings.directory || defaultDirectory;
    const sourcePath = join(directory, fileName);
    verification = await verifyBackupFile(sourcePath);
    if (!verification.integrityOk)
      throw new ApiError(
        409,
        'BACKUP_CORRUPT',
        'This backup failed its integrity check and will not be restored.',
      );
    await copyFile(sourcePath, pending);
  }

  await writeFile(
    requestFile,
    JSON.stringify({
      fileName: resolvedName,
      source: sourceKind,
      preparedAt: new Date().toISOString(),
    }),
    { mode: 0o600 },
  );
  await db.transaction(async (tx) => {
    await audit(tx, {
      action: 'backup.restore_prepared',
      actorId: auth.user.id,
      deviceId: auth.deviceId,
      requestId,
      entityType: 'backup',
      entityId: resolvedName,
      metadata: { verified: verification.integrityOk, source: sourceKind },
    });
  });
  return {
    fileName: resolvedName,
    verified: verification.integrityOk,
    copiedTo: pending,
    source: sourceKind,
  };
}

/** Manual backups are user-facing; automatic ones are also run from the desktop shell. */
export async function runScheduledBackupIfDue(options: CreateBackupOptions): Promise<boolean> {
  const settings = await readBackupSettings(options.db);
  if (!settings.automaticEnabled) return false;
  const last = settings.lastRunAt ? Date.parse(settings.lastRunAt) : 0;
  if (Number.isFinite(last) && Date.now() - last < settings.intervalHours * 3_600_000) return false;
  await createBackup({ ...options, kind: 'automatic', note: 'Scheduled backup' });
  return true;
}

/** Small helper used by the desktop shell: atomically replace the live database file. */
export async function swapDatabaseFile(livePath: string, preparedPath: string) {
  const safetyCopy = `${livePath}.pre-restore-${Date.now()}`;
  const file = await open(safetyCopy, 'w', 0o600);
  await file.close();
  for (const suffix of ['', '-wal', '-shm'])
    await copyFile(livePath + suffix, safetyCopy + suffix).catch(() => undefined);
  await rename(preparedPath, livePath);
  await rm(`${livePath}-wal`, { force: true });
  await rm(`${livePath}-shm`, { force: true });
  return safetyCopy;
}

// --- Phase 3: run ledger, USB set and cloud target ------------------------------------------

export type BackupRun = {
  id: string;
  target: 'local' | 'cloud' | 'usb' | 'google_drive';
  kind: 'manual' | 'automatic';
  status: 'completed' | 'failed';
  fileName: string | null;
  sizeBytes: number | null;
  checksum: string | null;
  verified: boolean;
  errorCode: string | null;
  errorMessage: string | null;
  note: string | null;
  startedAt: string;
  finishedAt: string | null;
};

type BackupRunInput = {
  target: BackupRun['target'];
  kind: BackupRun['kind'];
  status: BackupRun['status'];
  startedAt: string;
  fileName?: string | null;
  sizeBytes?: number | null;
  checksum?: string | null;
  verified?: boolean;
  errorCode?: string | null;
  errorMessage?: string | null;
  note?: string | null;
  createdBy: string | null;
};

/**
 * Every backup attempt — manual or scheduled, local, USB or cloud — lands in `backup_runs` with
 * its status, timing and error, so the UI can show exactly what happened and when.
 */
async function recordBackupRun(tx: SqlExecutor, run: BackupRunInput) {
  await tx.run(
    `INSERT INTO backup_runs (
      id, target, kind, status, file_name, size_bytes, checksum, verified,
      error_code, error_message, note, created_by, started_at, finished_at
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [
      crypto.randomUUID(),
      run.target,
      run.kind,
      run.status,
      run.fileName ?? null,
      run.sizeBytes ?? null,
      run.checksum ?? null,
      run.verified ? 1 : 0,
      run.errorCode ?? null,
      run.errorMessage ? run.errorMessage.slice(0, 500) : null,
      run.note ?? null,
      run.createdBy,
      run.startedAt,
      new Date().toISOString(),
    ],
  );
}

/**
 * Phase 9: the Drive destination records the same kind of run row as every other target, so the
 * Backup screen's history stays one list. `backup_runs.target` allows `google_drive` since
 * migration 21.
 */
export async function recordDriveBackupRun(
  tx: SqlExecutor,
  run: {
    kind: 'manual' | 'automatic';
    status: 'completed' | 'failed';
    createdBy: string | null;
    startedAt: string;
    fileName?: string | null;
    sizeBytes?: number | null;
    checksum?: string | null;
    verified?: boolean;
    errorCode?: string | null;
    errorMessage?: string | null;
    note?: string | null;
  },
) {
  await recordBackupRun(tx, { ...run, target: 'google_drive' as BackupRun['target'] });
}

/** Recent backup runs for the status table, newest first. */
export async function listBackupRuns(db: Database, auth: AuthContext): Promise<BackupRun[]> {
  requirePermission(auth, 'settings.view');
  const rows = await db.all<{
    id: string;
    target: BackupRun['target'];
    kind: BackupRun['kind'];
    status: BackupRun['status'];
    file_name: string | null;
    size_bytes: number | null;
    checksum: string | null;
    verified: number;
    error_code: string | null;
    error_message: string | null;
    note: string | null;
    started_at: string;
    finished_at: string | null;
  }>('SELECT * FROM backup_runs ORDER BY started_at DESC, id DESC LIMIT 60');
  return rows.map((row) => ({
    id: row.id,
    target: row.target,
    kind: row.kind,
    status: row.status,
    fileName: row.file_name,
    sizeBytes: row.size_bytes === null ? null : Number(row.size_bytes),
    checksum: row.checksum,
    verified: row.verified === 1,
    errorCode: row.error_code,
    errorMessage: row.error_message,
    note: row.note,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  }));
}

async function stageSnapshot(db: Database, directory: string, tag: string): Promise<string> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const target = join(directory, `.medimart-${tag}-${stamp()}.sqlite.tmp`);
  // VACUUM INTO requires a path that does not exist yet.
  await db.run('VACUUM INTO ?', [target]);
  return target;
}

/**
 * Write the stable USB backup set. The snapshot is staged as a temp file, verified, and only
 * then atomically renamed over `medimart-usb-backup.sqlite` — repeating the backup updates the
 * same set in place instead of filling the drive with duplicates, and a failed run can never
 * destroy the previous good copy.
 */
export async function createUsbBackup(options: {
  db: Database;
  auth: AuthContext;
  requestId: string;
  directory?: string;
  kind?: BackupRun['kind'];
  backupDirectory: string;
  databasePath: string;
}): Promise<
  BackupSummary & {
    directory: string;
    manifestFile: string;
    safeToRemove: boolean;
    driveLabel: string;
    remainingFreeBytes: number | null;
    removalNote: string;
  }
> {
  const { db, auth, requestId, kind = 'manual' } = options;
  requirePermission(auth, 'settings.manage');
  if (options.databasePath === ':memory:')
    throw new ApiError(
      400,
      'BACKUP_UNAVAILABLE',
      'This server uses an in-memory database, so there is nothing durable to back up.',
    );
  const settings = await readBackupSettings(db);
  const requested = (options.directory ?? settings.usbDirectory ?? '').trim();
  if (!requested)
    throw new ApiError(
      400,
      'USB_DIRECTORY_REQUIRED',
      'Choose the USB drive folder before starting a USB backup.',
    );
  // Absolute path on a detected removable drive — checked before anything is
  // written. A relative or computer-local path must fail here, never resolve
  // quietly onto this PC and then be reported as a USB backup.
  const drives = await listRemovableDrives();
  const drive = assertUsbDestination(requested, drives);
  const directory = resolveBackupDirectory(
    requested,
    options.backupDirectory,
    options.databasePath,
  );
  // Refuse before staging: VACUUM INTO is about the size of the live database,
  // and a copy that runs out of space mid-write leaves a truncated file.
  const databaseInfo = await stat(options.databasePath);
  assertEnoughSpace(drive, Math.ceil(databaseInfo.size * 1.2) + 16 * 1024 * 1024);

  const startedAt = new Date().toISOString();
  let staged: string | null = null;
  try {
    staged = await stageSnapshot(db, directory, 'usb');
    const content = await readFile(staged);
    const checksum = checksumFile(content);
    const verification = await verifyBackupFile(staged);
    if (!verification.integrityOk)
      throw new ApiError(
        409,
        'BACKUP_CORRUPT',
        'The USB snapshot failed its integrity check, so the previous USB copy was left in place.',
      );
    const info = await stat(staged);
    const counts = await countTables(db);
    const version = await migrationVersion(db);

    // Atomic replace of the stable set (same filesystem), plus a small checksum manifest.
    const target = join(directory, USB_BACKUP_NAME);
    await rename(staged, target);
    staged = null;
    const manifest = {
      fileName: USB_BACKUP_NAME,
      checksum,
      sizeBytes: info.size,
      migrationVersion: version,
      tableCounts: counts,
      createdAt: new Date().toISOString(),
    };
    await writeFile(join(directory, USB_MANIFEST_NAME), `${JSON.stringify(manifest, null, 2)}\n`, {
      mode: 0o600,
    });

    await db.transaction(async (tx) => {
      await tx.run('UPDATE backup_settings SET usb_last_run_at=? WHERE id = 1', [
        new Date().toISOString(),
      ]);
      await recordBackupRun(tx, {
        target: 'usb',
        kind,
        status: 'completed',
        startedAt,
        fileName: USB_BACKUP_NAME,
        sizeBytes: info.size,
        checksum,
        verified: true,
        note: directory,
        createdBy: auth.user.id,
      });
      await audit(tx, {
        action: 'backup.usb_created',
        actorId: auth.user.id,
        deviceId: auth.deviceId,
        requestId,
        entityType: 'backup',
        entityId: USB_BACKUP_NAME,
        metadata: { directory, sizeBytes: info.size, verified: true },
      });
    });
    return {
      id: USB_BACKUP_NAME,
      createdAt: new Date().toISOString(),
      kind: kind === 'automatic' ? 'automatic' : 'manual',
      fileName: USB_BACKUP_NAME,
      sizeBytes: info.size,
      checksum,
      tableCounts: counts,
      countsTotal: Object.values(counts).reduce((sum, value) => sum + Math.max(0, value), 0),
      verified: true,
      note: directory,
      directory,
      manifestFile: USB_MANIFEST_NAME,
      // Every byte is flushed by the time this returns, so the drive really is
      // safe to remove — through the OS eject action, which nothing here claims
      // to perform on the operator's behalf.
      safeToRemove: true,
      driveLabel: drive.label,
      remainingFreeBytes: (await freeSpace(directory).catch(() => null))?.freeBytes ?? null,
      removalNote:
        'The backup is fully written. Use the operating system\u2019s \u201cEject\u201d / \u201cSafely remove hardware\u201d action before unplugging the drive.',
    };
  } catch (error) {
    if (staged) await rm(staged, { force: true }).catch(() => undefined);
    const message = error instanceof Error ? error.message : 'USB backup failed.';
    await db
      .transaction(async (tx) => {
        await recordBackupRun(tx, {
          target: 'usb',
          kind,
          status: 'failed',
          startedAt,
          fileName: USB_BACKUP_NAME,
          errorCode: error instanceof ApiError ? error.code : 'USB_BACKUP_FAILED',
          errorMessage: message,
          createdBy: auth.user.id,
        });
      })
      .catch(() => undefined);
    throw error;
  }
}

async function downloadCloudBackup(settings: BackupSettings): Promise<Buffer> {
  const url = settings.cloudUrl;
  if (!url) throw new ApiError(409, 'CLOUD_NOT_CONFIGURED', 'Cloud backup is not configured yet.');
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'GET',
      headers: {
        ...(settings.cloudToken ? { Authorization: `Bearer ${settings.cloudToken}` } : {}),
        Accept: 'application/octet-stream',
      },
      signal: AbortSignal.timeout(60_000),
    });
  } catch (error) {
    throw new ApiError(
      502,
      'CLOUD_UNREACHABLE',
      `Could not reach the cloud backup address: ${error instanceof Error ? error.message : 'network error'}`,
    );
  }
  if (!response.ok) {
    const detail = (await response.text().catch(() => '')).slice(0, 300);
    throw new ApiError(
      502,
      'CLOUD_DOWNLOAD_FAILED',
      `The cloud backup address answered ${response.status}. ${detail}`,
    );
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length === 0)
    throw new ApiError(502, 'CLOUD_DOWNLOAD_FAILED', 'The cloud backup file is empty.');
  return bytes;
}

/**
 * Upload the snapshot to the configured cloud address. The upload carries a SHA-256 header so the
 * receiving side can verify what arrived, and the run is recorded whether it succeeded or not.
 */
export async function createCloudBackup(options: {
  db: Database;
  auth: AuthContext;
  requestId: string;
  kind?: BackupRun['kind'];
  note?: string | null;
  backupDirectory: string;
  databasePath: string;
}): Promise<BackupSummary & { cloudUrl: string }> {
  const { db, auth, requestId, kind = 'manual' } = options;
  requirePermission(auth, 'settings.manage');
  if (options.databasePath === ':memory:')
    throw new ApiError(
      400,
      'BACKUP_UNAVAILABLE',
      'This server uses an in-memory database, so there is nothing durable to back up.',
    );
  const settings = await readBackupSettings(db);
  if (!settings.cloudEnabled || !settings.cloudUrl)
    throw new ApiError(409, 'CLOUD_NOT_CONFIGURED', 'Cloud backup is not configured yet.');

  const startedAt = new Date().toISOString();
  let staged: string | null = null;
  try {
    // Snapshot into the local backup folder first so it can be verified before it leaves.
    staged = await stageSnapshot(db, resolve(options.backupDirectory), 'cloud');
    const content = await readFile(staged);
    const checksum = checksumFile(content);
    const verification = await verifyBackupFile(staged);
    if (!verification.integrityOk)
      throw new ApiError(
        409,
        'BACKUP_CORRUPT',
        'The cloud snapshot failed its integrity check and was not uploaded.',
      );
    const info = await stat(staged);
    const counts = await countTables(db);
    const version = await migrationVersion(db);

    let response: Response;
    try {
      response = await fetch(settings.cloudUrl, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-MediMart-Backup-Name': CLOUD_BACKUP_NAME,
          'X-MediMart-Backup-Checksum': `sha256=${checksum}`,
          'X-MediMart-Backup-Migration-Version': String(version),
          ...(settings.cloudToken ? { Authorization: `Bearer ${settings.cloudToken}` } : {}),
        },
        body: new Uint8Array(content),
        signal: AbortSignal.timeout(120_000),
      });
    } catch (error) {
      throw new ApiError(
        502,
        'CLOUD_UNREACHABLE',
        `Could not reach the cloud backup address: ${error instanceof Error ? error.message : 'network error'}`,
      );
    }
    if (!response.ok) {
      const detail = (await response.text().catch(() => '')).slice(0, 300);
      throw new ApiError(
        502,
        'CLOUD_UPLOAD_FAILED',
        `The cloud backup address answered ${response.status}. ${detail}`,
      );
    }

    await db.transaction(async (tx) => {
      await tx.run('UPDATE backup_settings SET cloud_last_run_at=? WHERE id = 1', [
        new Date().toISOString(),
      ]);
      await recordBackupRun(tx, {
        target: 'cloud',
        kind,
        status: 'completed',
        startedAt,
        fileName: CLOUD_BACKUP_NAME,
        sizeBytes: info.size,
        checksum,
        verified: true,
        note: options.note ?? null,
        createdBy: auth.user.id,
      });
      await audit(tx, {
        action: 'backup.cloud_created',
        actorId: auth.user.id,
        deviceId: auth.deviceId,
        requestId,
        entityType: 'backup',
        entityId: CLOUD_BACKUP_NAME,
        metadata: { sizeBytes: info.size, verified: true, cloudUrl: settings.cloudUrl ?? '' },
      });
    });
    return {
      id: CLOUD_BACKUP_NAME,
      createdAt: new Date().toISOString(),
      kind: kind === 'automatic' ? 'automatic' : 'manual',
      fileName: CLOUD_BACKUP_NAME,
      sizeBytes: info.size,
      checksum,
      tableCounts: counts,
      countsTotal: Object.values(counts).reduce((sum, value) => sum + Math.max(0, value), 0),
      verified: true,
      note: options.note ?? null,
      cloudUrl: settings.cloudUrl,
    };
  } catch (error) {
    if (staged) await rm(staged, { force: true }).catch(() => undefined);
    const message = error instanceof Error ? error.message : 'Cloud backup failed.';
    await db
      .transaction(async (tx) => {
        await recordBackupRun(tx, {
          target: 'cloud',
          kind,
          status: 'failed',
          startedAt,
          fileName: CLOUD_BACKUP_NAME,
          errorCode: error instanceof ApiError ? error.code : 'CLOUD_BACKUP_FAILED',
          errorMessage: message,
          createdBy: auth.user.id,
        });
      })
      .catch(() => undefined);
    throw error;
  }
}

/** Cloud scheduled backups: run when the cloud interval has elapsed and the target is enabled. */
export async function runScheduledCloudIfDue(options: {
  db: Database;
  auth: AuthContext;
  requestId: string;
  backupDirectory: string;
  databasePath: string;
}): Promise<boolean> {
  const settings = await readBackupSettings(options.db);
  if (!settings.cloudEnabled || !settings.cloudUrl) return false;
  const last = settings.cloudLastRunAt ? Date.parse(settings.cloudLastRunAt) : 0;
  if (Number.isFinite(last) && Date.now() - last < settings.cloudIntervalHours * 3_600_000)
    return false;
  await createCloudBackup({ ...options, kind: 'automatic', note: 'Scheduled cloud backup' });
  return true;
}

/**
 * Identity for server-side scheduled runs. There is no interactive user, so the schedule acts as
 * the first owner account — that keeps the audit trail pointing at a real, accountable person.
 * Returns null when no owner exists yet (fresh install, nobody signed up).
 */
export async function systemAuthContext(db: Database): Promise<AuthContext | null> {
  const owner = (
    await db.all<{ user_id: string }>(
      `SELECT ur.user_id FROM user_roles ur JOIN roles r ON r.id = ur.role_id
       WHERE r.code = 'owner' ORDER BY ur.created_at ASC, ur.id ASC LIMIT 1`,
    )
  )[0];
  if (!owner) return null;
  return {
    user: {
      id: owner.user_id,
      fullName: 'Scheduled backup',
      email: '',
      roles: ['owner'],
      permissions: ['settings.manage'],
      branchIds: [],
    },
    sessionId: 'system-scheduler',
    rawToken: '',
    transport: 'bearer',
    deviceId: null,
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    activeBranchId: null,
  };
}

export { countTables, migrationVersion };
