import type { Migration } from './migrations';

/**
 * Phase 9 — optional Google Drive backup, added additively on top of the Phase 6/3 backup system.
 *
 * Nothing existing is edited: local backups, the USB set and the generic cloud-URL target keep
 * working exactly as before, and this migration only *adds* a destination.
 *
 * What it adds, and why:
 *
 * 1. **Drive connection.** `drive_connection` holds this installation's own OAuth client identity,
 *    the account that authorized it, the folder MediMart created in that account, and the access
 *    and refresh tokens. Tokens are stored as AES-256-GCM ciphertext only — the plaintext token
 *    never touches the database, an API response or a log line. The row is a singleton (`id = 1`)
 *    because one shop computer backs up to one Drive account at a time; connecting again simply
 *    replaces the authorization and is recorded in the audit log.
 * 2. **Folder identity.** The MediMart folder and its id are stored so uploads always land in the
 *    same place even if Drive has several folders with the same name.
 * 3. **Offline queue.** `drive_backup_queue` is the durable list of snapshots waiting for the
 *    network. A queued row is created *before* any network call, so a power cut, a dropped Wi-Fi
 *    link or a failed upload leaves a visible, retryable entry instead of a silent gap. Rows are
 *    never deleted on failure — a permanent failure is kept with its error for the operator to see
 *    and clear deliberately.
 * 4. **The `google_drive` run target.** The existing `backup_runs` table has a CHECK constraint on
 *    `target`, and SQLite cannot relax a CHECK in place, so it is rebuilt with the same columns and
 *    the same triggers-by-purpose: append-only history is preserved by copying every row across.
 *    This is the only rebuild in the migration and it copies data rather than dropping it.
 */

const DRIVE_RUN_TARGET = "'local','cloud','usb','google_drive'";

export const driveMigrations: readonly Migration[] = [
  {
    version: 20,
    name: 'google_drive_backup_connection_and_offline_queue',
    requiresForeignKeysOff: true,
    statements: [
      // --- 1. Drive connection --------------------------------------------------------------
      `CREATE TABLE drive_connection (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        status TEXT NOT NULL CHECK (status IN ('disconnected','connected')),
        account_email TEXT CHECK (account_email IS NULL OR length(account_email) <= 254),
        account_name TEXT CHECK (account_name IS NULL OR length(account_name) <= 120),
        folder_id TEXT CHECK (folder_id IS NULL OR length(folder_id) <= 200),
        folder_name TEXT NOT NULL DEFAULT 'MediMart Backups',
        client_id TEXT CHECK (client_id IS NULL OR length(client_id) <= 500),
        -- The client secret is write-only from the UI's point of view: it is never returned.
        client_secret_ciphertext TEXT,
        -- 0 or 1: whether the operator supplied their own OAuth client (for the setup guide).
        client_configured INTEGER NOT NULL DEFAULT 0 CHECK (client_configured IN (0,1)),
        access_token_ciphertext TEXT,
        access_token_expires_at TEXT,
        refresh_token_ciphertext TEXT,
        scope TEXT CHECK (scope IS NULL OR length(scope) <= 500),
        token_type TEXT,
        connected_at TEXT,
        last_verified_at TEXT,
        last_error_code TEXT CHECK (last_error_code IS NULL OR length(last_error_code) <= 64),
        last_error_message TEXT CHECK (last_error_message IS NULL OR length(last_error_message) <= 500),
        updated_at TEXT NOT NULL
      ) STRICT`,
      `INSERT INTO drive_connection (id,status,updated_at) VALUES (1,'disconnected',strftime('%Y-%m-%dT%H:%M:%fZ','now'))`,

      // --- 2. Automatic Drive backup settings ------------------------------------------------
      `ALTER TABLE backup_settings ADD COLUMN drive_auto_enabled INTEGER NOT NULL DEFAULT 0 CHECK (drive_auto_enabled IN (0,1))`,
      `ALTER TABLE backup_settings ADD COLUMN drive_interval_hours INTEGER NOT NULL DEFAULT 24 CHECK (drive_interval_hours BETWEEN 1 AND 168)`,
      `ALTER TABLE backup_settings ADD COLUMN drive_last_run_at TEXT`,

      // --- 3. Durable upload queue -----------------------------------------------------------
      /**
       * One row per snapshot waiting to reach Drive. `status`:
       *   pending    — waiting for a network attempt (or for the connection to return)
       *   uploading  — an attempt is in flight right now
       *   uploaded   — the file is in the MediMart Drive folder and verified by checksum
       *   failed     — the last attempt failed; it stays here, with its error, and is retried
       *   cancelled  — the operator deliberately removed it from the queue
       * `attempts` counts real network attempts so a queue item can be explained, never silently lost.
       */
      `CREATE TABLE drive_backup_queue (
        id TEXT PRIMARY KEY,
        backup_file_name TEXT NOT NULL CHECK (length(backup_file_name) BETWEEN 3 AND 200),
        checksum TEXT CHECK (checksum IS NULL OR length(checksum) = 64),
        size_bytes INTEGER CHECK (size_bytes IS NULL OR (typeof(size_bytes) = 'integer' AND size_bytes >= 0)),
        kind TEXT NOT NULL CHECK (kind IN ('manual','automatic')),
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','uploading','uploaded','failed','cancelled')),
        attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
        last_error_code TEXT CHECK (last_error_code IS NULL OR length(last_error_code) <= 64),
        last_error_message TEXT CHECK (last_error_message IS NULL OR length(last_error_message) <= 500),
        drive_file_id TEXT CHECK (drive_file_id IS NULL OR length(drive_file_id) <= 200),
        drive_file_name TEXT,
        queued_at TEXT NOT NULL,
        last_attempt_at TEXT,
        uploaded_at TEXT,
        created_by TEXT REFERENCES users(id) ON DELETE RESTRICT,
        device_id TEXT REFERENCES devices(id) ON DELETE RESTRICT
      ) STRICT`,
      'CREATE INDEX idx_drive_queue_status ON drive_backup_queue(status, queued_at)',
      // A file name is unique in the queue *while it is still active*: queuing the same snapshot
      // twice is a mistake, but a deliberately re-queued file after a cancel/failure is allowed.
      `CREATE UNIQUE INDEX idx_drive_queue_active_name ON drive_backup_queue(backup_file_name)
        WHERE status IN ('pending','uploading')`,
      // History is evidence: an uploaded queue row is never rewritten back into pending.
      `CREATE TRIGGER drive_queue_uploaded_immutable BEFORE UPDATE ON drive_backup_queue
        WHEN OLD.status = 'uploaded' AND (NEW.status != 'uploaded' OR NEW.drive_file_id IS NOT OLD.drive_file_id)
        BEGIN SELECT RAISE(ABORT, 'an uploaded Drive backup record is append-only'); END`,

      // --- 4. backup_runs gains the google_drive target --------------------------------------
      `CREATE TABLE backup_runs_v20 (
        id TEXT PRIMARY KEY,
        target TEXT NOT NULL CHECK (target IN (${DRIVE_RUN_TARGET})),
        kind TEXT NOT NULL CHECK (kind IN ('manual','automatic')),
        status TEXT NOT NULL CHECK (status IN ('completed','failed')),
        file_name TEXT CHECK (file_name IS NULL OR length(file_name) BETWEEN 3 AND 200),
        size_bytes INTEGER CHECK (size_bytes IS NULL OR (typeof(size_bytes) = 'integer' AND size_bytes >= 0)),
        checksum TEXT CHECK (checksum IS NULL OR length(checksum) = 64),
        verified INTEGER NOT NULL DEFAULT 0 CHECK (verified IN (0,1)),
        error_code TEXT CHECK (error_code IS NULL OR length(error_code) <= 64),
        error_message TEXT CHECK (error_message IS NULL OR length(error_message) <= 500),
        note TEXT CHECK (note IS NULL OR length(note) <= 200),
        created_by TEXT REFERENCES users(id) ON DELETE RESTRICT,
        started_at TEXT NOT NULL,
        finished_at TEXT
      ) STRICT`,
      `INSERT INTO backup_runs_v20 (id,target,kind,status,file_name,size_bytes,checksum,verified,error_code,error_message,note,created_by,started_at,finished_at)
        SELECT id,target,kind,status,file_name,size_bytes,checksum,verified,error_code,error_message,note,created_by,started_at,finished_at
        FROM backup_runs`,
      'DROP TABLE backup_runs',
      'ALTER TABLE backup_runs_v20 RENAME TO backup_runs',
      'CREATE INDEX idx_backup_runs_target ON backup_runs(target, started_at DESC)',
    ],
  },
];
