import type { Express, Request } from 'express';
import { z } from 'zod';
import type { Database } from '@medimart/database';
import { requireAuth, requirePermission } from '../middleware/security';
import type { AuthService } from '../services/auth';
import type { ApiConfig } from '../config';
import { ApiError } from '../errors';
import { resolve } from 'node:path';
import {
  backupNowToDrive,
  beginAuthorization,
  cancelDriveQueueItem,
  completeAuthorization,
  completeAuthorizationWithTicket,
  disconnectDrive,
  driveRedirectUri,
  listDriveBackups,
  listDriveQueue,
  prepareDriveRestore,
  readDriveStatus,
  retryDriveQueue,
  saveDriveClient,
  saveDriveSettings,
  CredentialVault,
  type DriveContext,
} from '../services/drive';
import { uploadExistingBackup } from '../services/drive';
import type { SyncRouteContext } from './sync';

/**
 * Google Drive backup routes (Phase 9). Every route requires `settings.manage` except the read-only
 * status/queue views, which use `settings.view` like the rest of the backup surface.
 *
 * Security notes:
 * - The OAuth callback is a **browser redirect** from Google, so it is a GET with no session cookie
 *   (the request is cross-site). It therefore never returns data: it verifies the single-use state
 *   and the signed-in user recorded at start, then issues a 302 back to the Backup screen with a
 *   short, non-secret outcome code. The token exchange happens server-side.
 * - No route ever returns a token, client secret, authorization code or verifier.
 */

const clientSchema = z.strictObject({
  clientId: z.string().trim().min(10).max(500),
  clientSecret: z.string().trim().max(500).default(''),
});

const settingsSchema = z.strictObject({
  automaticEnabled: z.boolean(),
  intervalHours: z.number().int().min(1).max(168),
});

const restoreSchema = z.strictObject({ fileId: z.string().trim().min(5).max(200) });

export type DriveRouteContext = SyncRouteContext;

const meta = (req: Request) => ({ auth: req.auth!, requestId: req.requestId });

/**
 * Run one authentication middleware and await its verdict.
 *
 * `requireAuth` is an async handler that *throws* on a missing or invalid session rather than
 * reporting through `next(error)`, so calling it inside a promise executor without awaiting the
 * returned promise produces an unhandled rejection and a request that never finishes. This runs it
 * exactly as Express would — `next()` or a rejection both settle the promise — so the callback can
 * decide between "the session is here" and "this browser has no session" without guessing.
 */
async function sessionEstablished(
  handler: import('express').RequestHandler,
  req: Request,
  res: import('express').Response,
): Promise<boolean> {
  await new Promise<void>((settle, fail) => {
    let settled = false;
    const done = (error?: unknown) => {
      if (settled) return;
      settled = true;
      if (error) fail(error);
      else settle();
    };
    try {
      const result = handler(req, res, done as import('express').NextFunction);
      if (result && typeof (result as Promise<void>).then === 'function')
        void (result as Promise<void>).then(
          () => done(),
          (error: unknown) => done(error),
        );
    } catch (error) {
      done(error);
    }
  });
  return Boolean(req.auth);
}

export function registerDriveRoutes(
  app: Express,
  db: Database,
  auth: AuthService,
  config: ApiConfig,
  context: DriveRouteContext,
) {
  const ctx: DriveContext = {
    db,
    config,
    vault: new CredentialVault(
      config.credentialKey,
      resolve(`${context.databasePath}.credentials.key`),
    ),
  };
  const authenticated = requireAuth(auth);
  const guard = (permission: Parameters<typeof requirePermission>[0]) => [
    authenticated,
    requirePermission(permission),
  ];

  /** Status, connection details, queue health and the exact redirect URI to register. */
  app.get('/api/backups/drive', ...guard('settings.view'), async (_req, res) => {
    res.json(await readDriveStatus(ctx));
  });

  /** The queue: everything waiting for Drive and everything that already arrived. */
  app.get('/api/backups/drive/queue', ...guard('settings.view'), async (_req, res) => {
    res.json(await listDriveQueue(ctx));
  });

  /** Save this installation's OAuth client (from Google Cloud Console). Secret is sealed at rest. */
  app.put('/api/backups/drive/client', ...guard('settings.manage'), async (req, res) => {
    res.json(await saveDriveClient(ctx, meta(req).auth, clientSchema.parse(req.body)));
  });

  /** Begin authorization: returns the Google consent URL for the operator's browser. */
  app.post('/api/backups/drive/authorize', ...guard('settings.manage'), async (req, res) => {
    res.json(await beginAuthorization(ctx, meta(req).auth));
  });

  /**
   * The OAuth redirect target Google returns to. It is intentionally not JSON: a browser lands
   * here. The user's own session identifies who started the flow, so the connection can only ever
   * be attached to the account that asked for it.
   */
  app.get('/api/backups/drive/callback', async (req, res) => {
    const query = z
      .object({
        code: z.string().max(4096).optional(),
        state: z.string().max(256).optional(),
        error: z.string().max(200).optional(),
        // The single-use handoff ticket the flow started with (see beginAuthorization).
        t: z.string().max(200).optional(),
      })
      .parse(req.query);
    const fallback = '/#/backup-sync?drive=';
    if (query.error) {
      res.redirect(302, `${fallback}denied`);
      return;
    }
    if (!query.code || !query.state) {
      res.redirect(302, `${fallback}invalid`);
      return;
    }
    try {
      // Preferred path: the same browser that started the flow still holds its session cookie.
      let signedIn = false;
      try {
        signedIn = await sessionEstablished(authenticated, req, res);
      } catch (sessionError) {
        // No session in this browser. This is the normal case in the packaged desktop app, whose
        // window hands the consent page to the system browser, and on any second browser. The
        // single-use ticket issued to that window identifies the operator who started the flow;
        // without one there is no unauthenticated way to complete it.
        if (!query.t) throw sessionError;
      }
      if (signedIn)
        await completeAuthorization(ctx, meta(req).auth, {
          code: query.code,
          state: query.state,
          ticket: query.t,
        });
      else
        await completeAuthorizationWithTicket(ctx, {
          code: query.code,
          state: query.state,
          ticket: query.t!,
        });
      res.redirect(302, `${fallback}connected`);
    } catch (error) {
      const code = error instanceof ApiError ? error.code : 'DRIVE_CONNECT_FAILED';
      const reason =
        code === 'DRIVE_STATE_INVALID'
          ? 'expired'
          : code === 'DRIVE_AUTHORIZATION_EXPIRED'
            ? 'revoked'
            : code === 'PERMISSION_DENIED' || code === 'SIGN_IN_REQUIRED'
              ? 'signin'
              : 'failed';
      res.redirect(302, `${fallback}${reason}`);
    }
  });

  /** Disconnect and erase the saved authorization. Local backups are unaffected. */
  app.post('/api/backups/drive/disconnect', ...guard('settings.manage'), async (req, res) => {
    res.json(await disconnectDrive(ctx, meta(req).auth));
  });

  /** Save automatic Drive backup settings. */
  app.put('/api/backups/drive/settings', ...guard('settings.manage'), async (req, res) => {
    res.json(await saveDriveSettings(ctx, meta(req).auth, settingsSchema.parse(req.body)));
  });

  /**
   * Backup now: a fresh verified local snapshot, then an immediate upload. If Google is unreachable
   * the snapshot is queued and the response says so — it never reports a Drive upload that did not
   * happen.
   */
  app.post('/api/backups/drive/backup', ...guard('settings.manage'), async (req, res) => {
    const result = await backupNowToDrive(ctx, meta(req).auth, {
      backupDirectory: context.backupDirectory,
      databasePath: context.databasePath,
    });
    res.status(201).json(result);
  });

  /**
   * Upload an existing, already-verified local snapshot. The file must be named like a MediMart
   * backup and exist in the configured backup folder; its checksum is re-computed before upload so
   * a file that changed on disk is never presented as the verified snapshot.
   */
  app.post('/api/backups/drive/upload', ...guard('settings.manage'), async (req, res) => {
    const input = z.strictObject({ fileName: z.string().trim().min(3).max(200) }).parse(req.body);
    res.status(201).json(
      await uploadExistingBackup(ctx, meta(req).auth, {
        fileName: input.fileName,
        backupDirectory: context.backupDirectory,
      }),
    );
  });

  /** Retry one row, or drain the queue. Safe to call when offline: items stay queued. */
  app.post('/api/backups/drive/retry', ...guard('settings.manage'), async (req, res) => {
    const input = z.strictObject({ queueId: z.string().uuid().optional() }).parse(req.body ?? {});
    res.json(await retryDriveQueue(ctx, meta(req).auth, input.queueId));
  });

  /** Remove a queued item deliberately (an uploaded item cannot be removed). */
  app.delete('/api/backups/drive/queue/:id', ...guard('settings.manage'), async (req, res) => {
    const id = z.string().uuid().parse(req.params.id);
    res.json(await cancelDriveQueueItem(ctx, meta(req).auth, id));
  });

  /** What is actually in the MediMart folder, read back from Drive. */
  app.get('/api/backups/drive/files', ...guard('settings.view'), async (_req, res) => {
    res.json({ files: await listDriveBackups(ctx) });
  });

  /**
   * Restore from Drive. Downloads and verifies the file, stages it, and writes the restore request
   * that the desktop/server applies at the next controlled start — exactly like a local restore.
   */
  app.post('/api/backups/drive/restore', ...guard('settings.manage'), async (req, res) => {
    if (config.environment === 'production' && !config.managedDesktop)
      throw new ApiError(
        409,
        'RESTORE_REQUIRES_STOP',
        'Stop the MediMart server, then restore the backup file from your backup folder.',
      );
    const input = restoreSchema.parse(req.body);
    res.status(202).json(
      await prepareDriveRestore(ctx, meta(req).auth, {
        fileId: input.fileId,
        requestFile: context.restoreRequestFile,
      }),
    );
  });

  // Surfaced so the Settings screen can explain a misconfigured redirect without guessing.
  app.get('/api/backups/drive/setup', ...guard('settings.view'), async (_req, res) => {
    res.json({
      redirectUri: driveRedirectUri(config),
      clientFromEnvironment: Boolean(config.driveClientId),
      folderName: 'MediMart Backups',
    });
  });
}
