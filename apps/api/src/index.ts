import { resolve } from 'node:path';
import { openNodeDatabase } from '@medimart/database/node';
import { migrate } from '@medimart/database';
import { readSetting, writeSetting } from '@medimart/database';
import type { Database } from '@medimart/database';
import { createApp } from './app';
import { loadConfig } from './config';
import {
  runScheduledBackupIfDue,
  runScheduledCloudIfDue,
  systemAuthContext,
} from './services/backup';
import { runScheduledDriveIfDue } from './services/drive';
// Restrict new DB/WAL/SHM files and private configuration on POSIX systems.
process.umask(0o077);

/**
 * Power-loss bookkeeping (Phase 4).
 *
 * A shop computer on an inverter does not always get to shut down. The honest way to detect that is
 * a marker this process leaves behind while it runs and replaces when it stops:
 *
 * - `runtime_state = 'running'` is written at startup;
 * - a graceful stop writes `'clean'`.
 *
 * If the next startup finds `'running'`, the previous run died without closing the database — the
 * signature of a power cut, a pulled plug or a killed process. That fact is journaled as an
 * `unclean_startup` power event so an owner can see it in the application rather than infer it from
 * a support call. The journal is *evidence*, not a repair: SQLite's WAL replay is what keeps the
 * database consistent, and this code never "fixes" anything by deleting rows.
 */
const RUNTIME_STATE_KEY = 'runtime_state';

async function noteStartupState(db: Database) {
  try {
    const previous = await readSetting<string>(db, RUNTIME_STATE_KEY);
    if (previous === 'running')
      await db.run('INSERT INTO power_events (id,event,detail) VALUES (?,?,?)', [
        crypto.randomUUID(),
        'unclean_startup',
        'The previous session did not shut down cleanly (possible power loss). SQLite WAL recovery kept the database consistent.',
      ]);
    await writeSetting(db, RUNTIME_STATE_KEY, 'running');
  } catch (error) {
    // Never refuse to start because the marker could not be written; the database still opens.
    console.error(
      `Startup state could not be recorded: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** Write the clean marker, flush the WAL, then close. Order matters: marker last on failure. */
async function shutdownDatabase(db: Database) {
  try {
    await db.run('PRAGMA wal_checkpoint(TRUNCATE)');
  } catch {
    // A checkpoint failure is not fatal; the WAL is still replayed on the next open.
  }
  try {
    await writeSetting(db, RUNTIME_STATE_KEY, 'clean');
  } catch {
    // Ignore: the database is about to close regardless.
  }
  await db.close();
}

const config = loadConfig();
const db = openNodeDatabase(config.databasePath);
try {
  await migrate(db);
  await noteStartupState(db);
  const app = createApp(db, config, resolve(process.cwd(), 'apps/web/dist'));
  const server = app.listen(config.port, config.host, () => {
    console.log(
      `MediMart API listening on ${config.host}:${config.port}. Database migrations are current.`,
    );
    if (config.environment !== 'production')
      console.log(
        'Development/test HTTP configuration. Use HTTPS and secure cookies before handling real business or patient data.',
      );
    if (!config.bootstrapToken)
      console.log(
        'Owner setup is disabled without BOOTSTRAP_TOKEN. Existing users can still sign in.',
      );
  });
  // Phase 3: automatic local and cloud backups. Skipped under `NODE_ENV=test` so tests never
  // trigger background writes; each tick is guarded so a failure is logged, never fatal.
  if (config.environment !== 'test') {
    const backupDirectory = resolve(config.backupDir);
    const schedulerTick = async () => {
      try {
        const system = await systemAuthContext(db);
        if (!system) return; // No owner has signed up yet.
        const base = {
          db,
          auth: system,
          requestId: `scheduler-${Date.now()}`,
          backupDirectory,
          databasePath: config.databasePath,
        };
        const localDue = await runScheduledBackupIfDue({ ...base, kind: 'automatic' });
        const cloudDue = await runScheduledCloudIfDue(base);
        // Phase 9: retries anything queued while offline, then runs an automatic Drive backup when
        // its own interval has elapsed. A failure here must never stop local backups above.
        let driveDue = false;
        try {
          driveDue = await runScheduledDriveIfDue({ ...base, config });
        } catch (error) {
          console.error(
            `Google Drive backup did not complete: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
        if (localDue || cloudDue || driveDue) console.log('Scheduled backup completed.');
      } catch (error) {
        console.error(
          `Scheduled backup failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    };
    const timer = setInterval(() => void schedulerTick(), 15 * 60_000);
    timer.unref();
    setTimeout(() => void schedulerTick(), 30_000).unref();
  }

  let stopping = false;
  function stop() {
    if (stopping) return;
    stopping = true;
    console.log('MediMart is shutting down.');
    const deadline = setTimeout(() => process.exit(1), 10_000).unref();
    server.close(() => {
      void shutdownDatabase(db).then(() => {
        clearTimeout(deadline);
        process.exit(0);
      });
    });
  }
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  server.on('error', (error) => {
    console.error(`Server startup failed: ${error.message}`);
    void shutdownDatabase(db).finally(() => process.exit(1));
  });
} catch (error) {
  console.error(
    `Database startup failed: ${error instanceof Error ? error.message : 'Unknown error'}`,
  );
  await db.close();
  process.exitCode = 1;
}
