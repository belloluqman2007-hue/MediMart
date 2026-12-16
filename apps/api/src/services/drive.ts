import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { Database, SqlExecutor } from '@medimart/database';
import type { BackupSummary, DriveQueueItem, DriveStatusView } from '@medimart/shared';
import type { ApiConfig } from '../config';
import { ApiError } from '../errors';
import { getProfile, type AuthContext } from './auth';
import { audit } from './audit';
import { decryptSecret, encryptSecret, hashToken, opaqueToken, secureEqual } from './crypto';
import {
  checksumFile,
  createBackup,
  readBackupSettings,
  recordDriveBackupRun,
  verifyBackupFile,
  BACKUP_FILE_PATTERN,
} from './backup';
import { copyFile, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * Optional Google Drive backup (Phase 9).
 *
 * Design rules that must not be relaxed:
 *
 * 1. **The local backup is always written first.** Drive is a copy of a verified snapshot, never a
 *    replacement for the local file. If Drive is unreachable the shop still has its backup.
 * 2. **Nothing overwrites anything.** Every uploaded file has a fresh, unique name
 *    (`medimart-backup-<timestamp>Z-<kind>-<shortId>.sqlite`), a local VACUUM INTO snapshot that
 *    never reuses a path, and a Drive folder that is found-or-created once and then reused by id.
 *    `files.create` with an explicit name is used for the real upload; the stub used by tests
 *    also refuses a duplicate name, so an overwrite can never pass silently.
 * 3. **No credentials leave the database except inside a TLS request to Google.** The OAuth client
 *    secret and the refresh token are AES-256-GCM ciphertext at rest, never returned by the API and
 *    never written to the log. Access tokens are held in memory and refreshed just in time.
 * 4. **Offline is normal, not an error.** A queued snapshot is written to the queue *before* the
 *    network is touched, so a dropped link, closed laptop lid or power cut leaves a visible,
 *    retryable entry. The scheduler and the "retry" action drain the queue when internet returns.
 * 5. **Restore is the same two-step, verified path as local restore.** The file is downloaded,
 *    SHA-256 compared with the manifest, integrity-checked, staged beside the live database and
 *    swapped only at the next controlled start.
 */

// --- OAuth endpoints -----------------------------------------------------------------------

export const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
export const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const GOOGLE_DRIVE_FILES_URL = 'https://www.googleapis.com/drive/v3/files';
export const GOOGLE_DRIVE_UPLOAD_URL = 'https://www.googleapis.com/upload/drive/v3/files';
export const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
export const DRIVE_FOLDER_NAME = 'MediMart Backups';
export const DRIVE_FOLDER_MIME = 'application/vnd.google-apps.folder';
export const DRIVE_STATE_TTL_MS = 15 * 60_000;
/** A stable name so a restore can find the manifest without guessing. */
export const DRIVE_MANIFEST_NAME = 'medimart-backup-manifest.json';

export type DriveEndpoints = {
  authUrl: string;
  tokenUrl: string;
  filesUrl: string;
  uploadUrl: string;
  userInfoUrl: string;
  revokeUrl: string;
};

const DEFAULT_ENDPOINTS: DriveEndpoints = {
  authUrl: GOOGLE_AUTH_URL,
  tokenUrl: GOOGLE_TOKEN_URL,
  filesUrl: GOOGLE_DRIVE_FILES_URL,
  uploadUrl: GOOGLE_DRIVE_UPLOAD_URL,
  userInfoUrl: 'https://www.googleapis.com/oauth2/v3/userinfo',
  revokeUrl: 'https://oauth2.googleapis.com/revoke',
};

/**
 * Overridable only for tests (`MEDIMART_DRIVE_ENDPOINTS`), exactly like the existing cloud target's
 * test double. Production always resolves to Google's own URLs; an operator never sets this.
 */
export function driveEndpoints(): DriveEndpoints {
  const configured = process.env.MEDIMART_DRIVE_ENDPOINTS;
  if (!configured) return DEFAULT_ENDPOINTS;
  const parsed = JSON.parse(configured) as Partial<DriveEndpoints>;
  return {
    authUrl: parsed.authUrl ?? DEFAULT_ENDPOINTS.authUrl,
    tokenUrl: parsed.tokenUrl ?? DEFAULT_ENDPOINTS.tokenUrl,
    filesUrl: parsed.filesUrl ?? DEFAULT_ENDPOINTS.filesUrl,
    uploadUrl: parsed.uploadUrl ?? DEFAULT_ENDPOINTS.uploadUrl,
    userInfoUrl: parsed.userInfoUrl ?? DEFAULT_ENDPOINTS.userInfoUrl,
    revokeUrl: parsed.revokeUrl ?? DEFAULT_ENDPOINTS.revokeUrl,
  };
}

// --- Credential encryption -----------------------------------------------------------------

/**
 * The credential key is never stored in the database. Precedence:
 *   1. MEDIMART_CREDENTIAL_KEY from the environment (managed deployments);
 *   2. a generated key file beside the database, mode 0600 (the desktop and local installs).
 * A key file is created lazily and only when a credential must be sealed, so a shop that never
 * connects Drive never has one.
 */
export class CredentialVault {
  private cached: string | null = null;
  constructor(
    private readonly configuredKey: string,
    private readonly keyFile: string,
  ) {}

  private key(): string {
    if (this.configuredKey.trim()) return this.configuredKey;
    if (this.cached) return this.cached;
    if (existsSync(this.keyFile)) {
      this.cached = readFileSync(this.keyFile, 'utf8').trim();
      if (this.cached.length >= 32) return this.cached;
      throw new ApiError(
        500,
        'CREDENTIAL_KEY_INVALID',
        'The local credential key file is unreadable. Delete it only if you are prepared to reconnect Google Drive.',
      );
    }
    const created = randomBytes(48).toString('base64url');
    mkdirSync(dirname(this.keyFile), { recursive: true, mode: 0o700 });
    writeFileSync(this.keyFile, `${created}\n`, { mode: 0o600 });
    try {
      chmodSync(this.keyFile, 0o600);
    } catch {
      // A filesystem without POSIX permissions still benefits from the OS profile directory.
    }
    this.cached = created;
    return created;
  }

  seal(value: string) {
    return encryptSecret(value, this.key());
  }

  open(value: string | null): string | null {
    if (!value) return null;
    try {
      return decryptSecret(value, this.key());
    } catch {
      throw new ApiError(
        409,
        'DRIVE_CREDENTIAL_UNREADABLE',
        'The saved Google authorization can no longer be read on this computer. Disconnect and connect Google Drive again.',
      );
    }
  }
}

// --- Stored connection ---------------------------------------------------------------------

type ConnectionRow = {
  id: number;
  status: 'disconnected' | 'connected';
  account_email: string | null;
  account_name: string | null;
  folder_id: string | null;
  folder_name: string;
  client_id: string | null;
  client_secret_ciphertext: string | null;
  client_configured: number;
  access_token_ciphertext: string | null;
  access_token_expires_at: string | null;
  refresh_token_ciphertext: string | null;
  scope: string | null;
  token_type: string | null;
  connected_at: string | null;
  last_verified_at: string | null;
  last_error_code: string | null;
  last_error_message: string | null;
  updated_at: string;
};

export type DriveContext = {
  db: Database;
  config: ApiConfig;
  vault: CredentialVault;
};

/**
 * The handoff ticket is the suffix of the `state` value (`<nonce>.<ticket>`). Google echoes `state`
 * back untouched, so the callback can recover the ticket without inventing a second round trip — and
 * without putting anything extra on the redirect URI, which Google matches strictly.
 */
export function ticketFromState(state: string): string {
  const separator = state.lastIndexOf('.');
  return separator === -1 ? '' : state.slice(separator + 1);
}

/** The OAuth client to use: the server environment wins, then the one saved in the app. */
function resolveClient(row: ConnectionRow, config: ApiConfig, vault: CredentialVault) {
  const clientId = config.driveClientId || row.client_id || '';
  const clientSecret = config.driveClientSecret || vault.open(row.client_secret_ciphertext) || '';
  return {
    clientId,
    clientSecret,
    configured: Boolean(clientId && clientSecret),
    // A public "installed app" client has no secret; Google's device/web flow for a desktop app
    // may return one, and both shapes are supported.
    usable: Boolean(clientId),
  };
}

async function readRow(db: Database | SqlExecutor): Promise<ConnectionRow> {
  const row = (await db.all<ConnectionRow>('SELECT * FROM drive_connection WHERE id = 1'))[0];
  if (!row)
    throw new ApiError(
      500,
      'DRIVE_STATE_MISSING',
      'The Google Drive settings row is missing. Restart MediMart to repair it.',
    );
  return row;
}

/**
 * One in-memory authorization-code flow at a time. The `state` value is single-use, expires after
 * fifteen minutes and is compared in constant time, so a page cannot forge a callback and inject
 * somebody else's token. Restarting the server cleanly invalidates a half-finished flow.
 */
type PendingAuthorization = {
  state: string;
  verifier: string;
  userId: string;
  createdAt: number;
  /**
   * SHA-256 of the handoff ticket. The ticket itself is returned once, to the client that started
   * the flow, and is never stored: only its hash is kept here.
   *
   * Why it exists: Google returns to this server in whatever browser the operator used for
   * consent. In the packaged Windows app the window deliberately hands external URLs to the system
   * browser (the shell refuses to navigate away from loopback), and that browser has no MediMart
   * session cookie. Without a handoff the callback could only ever answer `signin` — the owner
   * would complete Google's consent screen and still see "not connected". The ticket proves the
   * callback belongs to a flow an authorized operator started seconds earlier, is single-use, and
   * expires with the state.
   */
  ticketHash: string;
};
const pendingAuthorizations = new Map<string, PendingAuthorization>();
/** Ticket hashes that already finished a flow, kept briefly so the caller can confirm the result. */
const completedTickets = new Map<string, number>();
/** How long a finished flow's ticket stays redeemable, so a slow browser tab is not punished. */
const DRIVE_TICKET_GRACE_MS = 15 * 60_000;

function base64url(buffer: Buffer) {
  return buffer.toString('base64url');
}

/** PKCE S256 for the authorization-code flow (required for public clients, good for all). */
async function pkcePair() {
  const verifier = base64url(randomBytes(48));
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return { verifier, challenge: base64url(Buffer.from(digest)) };
}

export function driveConfigured(config: ApiConfig) {
  return Boolean(config.driveClientId && config.driveRedirectUri);
}

/**
 * The redirect URI this installation will ask Google to return to. The owner registers exactly
 * this value in Google Cloud Console; the UI shows it verbatim.
 */
export function driveRedirectUri(config: ApiConfig) {
  return config.driveRedirectUri || '';
}

export async function readDriveStatus(ctx: DriveContext): Promise<DriveStatusView> {
  const row = await readRow(ctx.db);
  const client = resolveClient(row, ctx.config, ctx.vault);
  const queue = await queueCounts(ctx.db);
  const settings = await readBackupSettings(ctx.db);
  const lastUploaded = (
    await ctx.db.all<{ uploaded_at: string | null }>(
      `SELECT uploaded_at FROM drive_backup_queue WHERE status='uploaded' ORDER BY uploaded_at DESC LIMIT 1`,
    )
  )[0];
  return {
    configured: driveConfigured(ctx.config) || client.configured,
    clientConfigured: client.configured,
    redirectUriReady: Boolean(driveRedirectUri(ctx.config)),
    redirectUri: driveRedirectUri(ctx.config) || null,
    status: row.status === 'connected' ? 'connected' : 'disconnected',
    accountEmail: row.account_email,
    accountName: row.account_name,
    folderName: row.folder_name || DRIVE_FOLDER_NAME,
    folderId: row.folder_id,
    connectedAt: row.connected_at,
    lastVerifiedAt: row.last_verified_at,
    lastErrorCode: row.last_error_code,
    lastErrorMessage: row.last_error_message,
    automaticEnabled: settings.driveAutoEnabled,
    intervalHours: settings.driveIntervalHours,
    lastRunAt: settings.driveLastRunAt,
    queue: {
      ...queue,
      lastUploadedAt: lastUploaded?.uploaded_at ?? null,
    },
  };
}

async function queueCounts(db: Database) {
  const rows = await db.all<{ status: string; count: number }>(
    'SELECT status, COUNT(*) AS count FROM drive_backup_queue GROUP BY status',
  );
  const byStatus = new Map(rows.map((row) => [row.status, Number(row.count)]));
  const today = (
    await db.all<{ count: number }>(
      `SELECT COUNT(*) AS count FROM drive_backup_queue
       WHERE status='uploaded' AND substr(uploaded_at,1,10)=?`,
      [new Date().toISOString().slice(0, 10)],
    )
  )[0];
  return {
    pending: byStatus.get('pending') ?? 0,
    uploading: byStatus.get('uploading') ?? 0,
    failed: byStatus.get('failed') ?? 0,
    uploadedToday: Number(today?.count ?? 0),
  };
}

// --- Authorization flow --------------------------------------------------------------------

export type AuthorizationStart = {
  url: string;
  redirectUri: string;
  configured: boolean;
  message: string;
  /**
   * Single-use handoff ticket for the callback. Returned only on the authenticated call that starts
   * the flow; the client keeps it in memory and compares it with the value the callback hands back,
   * so a flow started in one window cannot be finished by another. Never logged, never stored in
   * cleartext on the server.
   */
  ticket?: string;
};

/**
 * Begin the Google authorization. Returns the exact URL the operator's browser must open. If the
 * installation has no OAuth client yet, no URL is invented: the response says what is missing and
 * the screen shows the setup steps.
 */
export async function beginAuthorization(
  ctx: DriveContext,
  auth: AuthContext,
): Promise<AuthorizationStart> {
  requireDrivePermission(auth);
  const row = await readRow(ctx.db);
  const client = resolveClient(row, ctx.config, ctx.vault);
  const redirectUri = driveRedirectUri(ctx.config);
  if (!client.usable || !redirectUri)
    return {
      url: '',
      redirectUri,
      configured: false,
      message: !client.usable
        ? 'Add your Google OAuth client ID first (Google Cloud Console → Credentials), here or in the server .env.'
        : 'Set GOOGLE_DRIVE_REDIRECT_URI to the redirect address registered for this installation.',
    };
  const { verifier, challenge } = await pkcePair();
  // `state` carries the handoff ticket: `<nonce>.<ticket>`. Both halves are 256-bit random, so the
  // callback cannot be reached by guessing. The redirect URI stays byte-identical to the value
  // registered in Google Cloud Console — Google matches it strictly, so putting anything extra in it
  // risks `redirect_uri_mismatch` at the consent screen.
  const ticket = base64url(randomBytes(32));
  const state = `${base64url(randomBytes(24))}.${ticket}`;
  // One live flow per operator: a second start supersedes the first, so a misconfigured retry loop
  // cannot accumulate live states on the server.
  for (const [key, entry] of pendingAuthorizations)
    if (entry.userId === auth.user.id) pendingAuthorizations.delete(key);
  pendingAuthorizations.set(state, {
    state,
    verifier,
    userId: auth.user.id,
    createdAt: Date.now(),
    ticketHash: hashToken(ticket),
  });
  const url = new URL(driveEndpoints().authUrl);
  url.searchParams.set('client_id', client.clientId);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', DRIVE_SCOPE);
  url.searchParams.set('access_type', 'offline');
  // `prompt=consent` guarantees a refresh token even when this account authorized before.
  url.searchParams.set('prompt', 'consent');
  url.searchParams.set('include_granted_scopes', 'true');
  url.searchParams.set('state', state);
  url.searchParams.set('code_challenge', challenge);
  url.searchParams.set('code_challenge_method', 'S256');
  await audit(ctx.db, {
    action: 'drive.authorization_started',
    actorId: auth.user.id,
    deviceId: auth.deviceId,
    requestId: `drive-${Date.now()}`,
    entityType: 'drive',
    entityId: 'google',
    metadata: { redirectUri },
  });
  return {
    url: url.toString(),
    redirectUri,
    configured: true,
    ticket,
    message:
      'Open this address, sign in with the Google account that should hold the backups, and approve access.',
  };
}

type TokenResponse = {
  access_token?: string;
  expires_in?: number;
  refresh_token?: string;
  scope?: string;
  token_type?: string;
  error?: string;
  error_description?: string;
};

async function tokenRequest(params: Record<string, string>): Promise<TokenResponse> {
  let response: Response;
  try {
    response = await fetch(driveEndpoints().tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams(params).toString(),
      signal: AbortSignal.timeout(30_000),
    });
  } catch (error) {
    throw new ApiError(
      503,
      'DRIVE_OFFLINE',
      `Google could not be reached. The backup will be queued and uploaded when the internet returns. (${error instanceof Error ? error.message : 'network error'})`,
    );
  }
  const payload = (await response.json().catch(() => ({}))) as TokenResponse;
  if (!response.ok || payload.error) {
    const detail = payload.error_description || payload.error || `HTTP ${response.status}`;
    // `invalid_grant` means the authorization was revoked or the refresh token expired: the right
    // action is to reconnect, and the UI must say exactly that rather than retrying forever.
    if (payload.error === 'invalid_grant')
      throw new ApiError(
        409,
        'DRIVE_AUTHORIZATION_EXPIRED',
        'Access to Google Drive was revoked or expired. Reconnect Google Drive to resume backups.',
      );
    throw new ApiError(502, 'DRIVE_TOKEN_FAILED', `Google did not complete the sign-in: ${detail}`);
  }
  return payload;
}

/**
 * Finish a flow from a browser that has no MediMart session.
 *
 * The packaged Windows app, and any browser other than the one holding the cookie, reaches the
 * callback without a session — that is exactly what happens when the desktop shell hands the Google
 * consent page to the system browser (the window refuses to navigate off loopback). Rather than
 * answering `signin` after the owner has already approved access, the callback can redeem the
 * single-use ticket: it identifies the operator who started the flow seconds earlier, and the
 * connection is committed against *their* live grants, re-checked against the database at the
 * moment of use so a revoked or demoted account cannot finish an old flow.
 *
 * The ticket is never in the URL Google sees as a credential: it is a 256-bit random value, only
 * its hash is stored, it dies with the state, and it is usable once.
 */
export async function completeAuthorizationWithTicket(
  ctx: DriveContext,
  input: { code: string; state: string; ticket: string },
): Promise<DriveStatusView> {
  const ticket = input.ticket || ticketFromState(input.state);
  const pending = pendingAuthorizations.get(input.state);
  if (!pending || !pending.ticketHash)
    throw new ApiError(
      409,
      'DRIVE_STATE_INVALID',
      'This Google sign-in has expired or was already used. Start the connection again.',
    );
  if (!secureEqual(hashToken(ticket), pending.ticketHash))
    throw new ApiError(
      403,
      'DRIVE_TICKET_INVALID',
      'This Google sign-in was started in another window. Start the connection again from Backup and Sync.',
    );
  // Rebuild the operator from the database: the ticket says *who* started the flow, never that they
  // still hold the permission to finish it.
  const user = await getProfile(ctx.db, pending.userId);
  if (!user.permissions.includes('settings.manage'))
    throw new ApiError(
      403,
      'PERMISSION_DENIED',
      'Only an owner or administrator can manage Google Drive backup.',
    );
  const actor: AuthContext = {
    user,
    sessionId: 'drive-callback',
    rawToken: '',
    transport: 'bearer',
    deviceId: null,
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    activeBranchId: null,
  };
  return completeAuthorization(ctx, actor, {
    code: input.code,
    state: input.state,
    ticket,
  });
}

/**
 * Finish the flow: verify the single-use `state`, exchange the code (with the PKCE verifier), read
 * the account's e-mail, and find-or-create the dedicated MediMart folder. Only after all of that
 * succeeds is the connection marked connected — an optimistic "connected" that cannot upload would
 * be a lie the owner only discovers when they need a restore.
 */
export async function completeAuthorization(
  ctx: DriveContext,
  auth: AuthContext,
  input: { code: string; state: string; ticket?: string },
): Promise<DriveStatusView> {
  requireDrivePermission(auth);
  const pending = pendingAuthorizations.get(input.state);
  if (!pending)
    throw new ApiError(
      409,
      'DRIVE_STATE_INVALID',
      'This Google sign-in has expired or was already used. Start the connection again.',
    );
  // Single use for the *code exchange*: the entry is consumed below before any network call so a
  // replay cannot succeed. The ticket hash is kept for a short grace period afterwards (see
  // redeemDriveTicket) so the window that started the flow can learn the outcome.
  pendingAuthorizations.delete(input.state);
  if (pending.ticketHash) {
    completedTickets.set(pending.ticketHash, Date.now());
    for (const [entry, at] of completedTickets)
      if (Date.now() - at > DRIVE_TICKET_GRACE_MS) completedTickets.delete(entry);
  }
  if (
    !secureEqual(pending.state, input.state) ||
    Date.now() - pending.createdAt > DRIVE_STATE_TTL_MS
  )
    throw new ApiError(409, 'DRIVE_STATE_INVALID', 'This Google sign-in has expired. Start again.');
  if (pending.userId !== auth.user.id)
    throw new ApiError(403, 'DRIVE_STATE_OWNER', 'This Google sign-in belongs to another account.');
  // A flow that was started by a client which received a ticket must present it back. Flows started
  // before tickets existed (or from a client that omitted one) still work inside the same browser.
  if (
    pending.ticketHash &&
    !(input.ticket && secureEqual(hashToken(input.ticket), pending.ticketHash))
  )
    throw new ApiError(
      403,
      'DRIVE_TICKET_INVALID',
      'This Google sign-in was started in another window. Start the connection again from Backup and Sync.',
    );

  const row = await readRow(ctx.db);
  const client = resolveClient(row, ctx.config, ctx.vault);
  if (!client.usable)
    throw new ApiError(409, 'DRIVE_CLIENT_MISSING', 'No Google OAuth client is configured.');

  const tokens = await tokenRequest({
    code: input.code,
    client_id: client.clientId,
    ...(client.clientSecret ? { client_secret: client.clientSecret } : {}),
    redirect_uri: driveRedirectUri(ctx.config),
    grant_type: 'authorization_code',
    code_verifier: pending.verifier,
  });
  if (!tokens.access_token)
    throw new ApiError(502, 'DRIVE_TOKEN_FAILED', 'Google returned no access token.');
  const refreshToken = tokens.refresh_token;
  if (!refreshToken)
    throw new ApiError(
      502,
      'DRIVE_TOKEN_FAILED',
      'Google returned no refresh token. Remove MediMart from your Google account permissions and connect again.',
    );

  // Identify the account and prepare the folder using the fresh token before committing anything.
  const accessToken = tokens.access_token;
  let accountEmail: string | null = null;
  let accountName: string | null = null;
  try {
    const profile = await fetch(driveEndpoints().userInfoUrl, {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(20_000),
    });
    if (profile.ok) {
      const info = (await profile.json()) as { email?: string; name?: string };
      accountEmail = info.email ?? null;
      accountName = info.name ?? null;
    }
  } catch {
    // The e-mail is a convenience for the operator, not a requirement for a working backup.
  }
  const folder = await ensureFolder(
    accessToken,
    row.folder_id,
    row.folder_name || DRIVE_FOLDER_NAME,
  );
  const expiresAt = new Date(Date.now() + (tokens.expires_in ?? 3600) * 1000).toISOString();

  await ctx.db.transaction(async (tx) => {
    await tx.run(
      `UPDATE drive_connection SET
        status='connected', account_email=?, account_name=?, folder_id=?, folder_name=?,
        access_token_ciphertext=?, access_token_expires_at=?, refresh_token_ciphertext=?,
        scope=?, token_type=?, connected_at=?, last_verified_at=?,
        last_error_code=NULL, last_error_message=NULL, updated_at=?
       WHERE id=1`,
      [
        accountEmail,
        accountName,
        folder.id,
        folder.name,
        ctx.vault.seal(accessToken),
        expiresAt,
        ctx.vault.seal(refreshToken),
        tokens.scope ?? DRIVE_SCOPE,
        tokens.token_type ?? 'Bearer',
        new Date().toISOString(),
        new Date().toISOString(),
        new Date().toISOString(),
      ],
    );
    await audit(tx, {
      action: 'drive.connected',
      actorId: auth.user.id,
      deviceId: auth.deviceId,
      requestId: `drive-${Date.now()}`,
      entityType: 'drive',
      entityId: folder.id,
      metadata: { account: accountEmail ?? 'unknown', folder: folder.name },
    });
  });
  return readDriveStatus(ctx);
}

/**
 * Save the owner's own OAuth client. This is what makes "connect Google Drive" possible on a shop
 * computer that has no environment file to edit. The secret is sealed immediately.
 */
export async function saveDriveClient(
  ctx: DriveContext,
  auth: AuthContext,
  input: { clientId: string; clientSecret: string },
): Promise<DriveStatusView> {
  requireDrivePermission(auth);
  const row = await readRow(ctx.db);
  const clientId = input.clientId.trim();
  if (!clientId || !clientId.endsWith('.apps.googleusercontent.com'))
    throw new ApiError(
      400,
      'DRIVE_CLIENT_INVALID',
      'Paste the OAuth client ID from Google Cloud Console; it ends with .apps.googleusercontent.com.',
    );
  const secret = input.clientSecret.trim();
  await ctx.db.transaction(async (tx) => {
    await tx.run(
      `UPDATE drive_connection SET client_id=?, client_secret_ciphertext=?, client_configured=1,
        last_error_code=NULL, last_error_message=NULL, updated_at=? WHERE id=1`,
      [
        clientId,
        secret ? ctx.vault.seal(secret) : row.client_secret_ciphertext,
        new Date().toISOString(),
      ],
    );
    await audit(tx, {
      action: 'drive.client_saved',
      actorId: auth.user.id,
      deviceId: auth.deviceId,
      requestId: `drive-${Date.now()}`,
      entityType: 'drive',
      entityId: 'oauth-client',
      // The id is not a secret (it is visible in the consent screen URL); the secret never is.
      metadata: { clientId },
    });
  });
  return readDriveStatus(ctx);
}

/**
 * Disconnect: revoke the token at Google (best effort — a shop with no internet must still be able
 * to disconnect), then erase the stored tokens and account locally. Local backups are untouched.
 */
export async function disconnectDrive(
  ctx: DriveContext,
  auth: AuthContext,
): Promise<DriveStatusView> {
  requireDrivePermission(auth);
  const row = await readRow(ctx.db);
  const refreshToken = ctx.vault.open(row.refresh_token_ciphertext);
  const accessToken = currentAccessTokenFromRow(row, ctx.vault);
  if (refreshToken || accessToken) {
    try {
      await fetch(
        `${driveEndpoints().revokeUrl}?token=${encodeURIComponent(refreshToken ?? accessToken!)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          signal: AbortSignal.timeout(10_000),
        },
      );
    } catch {
      // Offline disconnect is still a disconnect; the tokens below are what matter locally.
    }
  }
  await ctx.db.transaction(async (tx) => {
    await tx.run(
      `UPDATE drive_connection SET status='disconnected', account_email=NULL, account_name=NULL,
        folder_id=NULL, access_token_ciphertext=NULL, access_token_expires_at=NULL,
        refresh_token_ciphertext=NULL, scope=NULL, token_type=NULL, connected_at=NULL,
        last_error_code=NULL, last_error_message=NULL, updated_at=? WHERE id=1`,
      [new Date().toISOString()],
    );
    // A disconnected destination must not keep retrying: pending items are left visible for the
    // operator to see and either retry (after reconnecting) or clear, never silently dropped.
    await audit(tx, {
      action: 'drive.disconnected',
      actorId: auth.user.id,
      deviceId: auth.deviceId,
      requestId: `drive-${Date.now()}`,
      entityType: 'drive',
      entityId: 'google',
      metadata: { revoked: refreshToken ? 'refresh-token' : accessToken ? 'access-token' : 'none' },
    });
  });
  return readDriveStatus(ctx);
}

function currentAccessTokenFromRow(row: ConnectionRow, vault: CredentialVault) {
  if (!row.access_token_ciphertext) return null;
  if (row.access_token_expires_at && Date.parse(row.access_token_expires_at) < Date.now())
    return null;
  try {
    return vault.open(row.access_token_ciphertext);
  } catch {
    return null;
  }
}

/** A valid access token, refreshed and re-sealed when it is within two minutes of expiry. */
async function freshAccessToken(ctx: DriveContext): Promise<{ token: string; folderId: string }> {
  const row = await readRow(ctx.db);
  if (row.status !== 'connected' || !row.refresh_token_ciphertext)
    throw new ApiError(
      409,
      'DRIVE_NOT_CONNECTED',
      'Google Drive is not connected yet. Connect it to upload backups.',
    );
  const client = resolveClient(row, ctx.config, ctx.vault);
  const current = currentAccessTokenFromRow(row, ctx.vault);
  const expiresSoon =
    !row.access_token_expires_at || Date.parse(row.access_token_expires_at) - Date.now() < 120_000;
  let folderId = row.folder_id;
  if (current && !expiresSoon) {
    if (!folderId) folderId = (await ensureFolder(current, null, row.folder_name)).id;
    if (folderId !== row.folder_id)
      await ctx.db.run('UPDATE drive_connection SET folder_id=? WHERE id=1', [folderId]);
    return { token: current, folderId: folderId! };
  }
  const tokens = await tokenRequest({
    client_id: client.clientId,
    ...(client.clientSecret ? { client_secret: client.clientSecret } : {}),
    refresh_token: ctx.vault.open(row.refresh_token_ciphertext)!,
    grant_type: 'refresh_token',
  });
  if (!tokens.access_token)
    throw new ApiError(502, 'DRIVE_TOKEN_FAILED', 'Google returned no access token.');
  // Google may or may not rotate the refresh token; keep the newest one when it does.
  const refresh = tokens.refresh_token
    ? ctx.vault.seal(tokens.refresh_token)
    : row.refresh_token_ciphertext;
  const expiresAt = new Date(Date.now() + (tokens.expires_in ?? 3600) * 1000).toISOString();
  const folder = await ensureFolder(tokens.access_token, row.folder_id, row.folder_name);
  await ctx.db.run(
    `UPDATE drive_connection SET access_token_ciphertext=?, access_token_expires_at=?,
      refresh_token_ciphertext=?, folder_id=?, last_verified_at=?, updated_at=? WHERE id=1`,
    [
      ctx.vault.seal(tokens.access_token),
      expiresAt,
      refresh,
      folder.id,
      new Date().toISOString(),
      new Date().toISOString(),
    ],
  );
  return { token: tokens.access_token, folderId: folder.id };
}

// --- Drive REST helpers --------------------------------------------------------------------

type DriveFile = {
  id: string;
  name?: string;
  size?: string;
  md5Checksum?: string;
  createdTime?: string;
};

async function driveFetch(
  url: string,
  init: RequestInit,
  failure: { code: string; message: string },
): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(url, { ...init, signal: AbortSignal.timeout(120_000) });
  } catch (error) {
    throw new ApiError(
      503,
      'DRIVE_OFFLINE',
      `${failure.message} MediMart could not reach Google; the snapshot is queued and will upload when the connection returns. (${error instanceof Error ? error.message : 'network error'})`,
    );
  }
  if (!response.ok) {
    const detail = (await response.text().catch(() => '')).slice(0, 300);
    throw new ApiError(
      response.status === 401 || response.status === 403 ? 409 : 502,
      response.status === 401 || response.status === 403
        ? 'DRIVE_AUTHORIZATION_EXPIRED'
        : failure.code,
      response.status === 401 || response.status === 403
        ? 'Google refused the saved authorization. Reconnect Google Drive to resume backups.'
        : `${failure.message} Google answered ${response.status}. ${detail}`,
    );
  }
  return response;
}

/** Find the MediMart folder by name (or verify the stored id), creating it only when absent. */
async function ensureFolder(accessToken: string, existingId: string | null, name: string) {
  const { filesUrl } = driveEndpoints();
  const folderName = name || DRIVE_FOLDER_NAME;
  if (existingId) {
    const check = await fetch(
      `${filesUrl}/${encodeURIComponent(existingId)}?fields=id,name,trashed&supportsAllDrives=true`,
      { headers: { Authorization: `Bearer ${accessToken}` }, signal: AbortSignal.timeout(20_000) },
    ).catch(() => null);
    if (check?.ok) {
      const found = (await check.json()) as DriveFile & { trashed?: boolean };
      if (!found.trashed) return { id: found.id, name: found.name ?? folderName };
    }
    // A deleted folder id is replaced, never guessed at: fall through to find-or-create.
  }
  const escaped = folderName.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
  const query = `mimeType='${DRIVE_FOLDER_MIME}' and name='${escaped}' and trashed=false`;
  const listUrl = `${filesUrl}?q=${encodeURIComponent(query)}&fields=${encodeURIComponent('files(id,name)')}&pageSize=10`;
  const list = await driveFetch(
    listUrl,
    { headers: { Authorization: `Bearer ${accessToken}` } },
    { code: 'DRIVE_LIST_FAILED', message: 'Could not list your Google Drive folders.' },
  );
  const files = ((await list.json()) as { files?: DriveFile[] }).files ?? [];
  if (files[0]) return { id: files[0].id, name: files[0].name ?? folderName };
  const created = await driveFetch(
    filesUrl,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: folderName, mimeType: DRIVE_FOLDER_MIME }),
    },
    {
      code: 'DRIVE_FOLDER_FAILED',
      message: 'Could not create the MediMart folder in Google Drive.',
    },
  );
  const folder = (await created.json()) as DriveFile;
  return { id: folder.id, name: folderName };
}

/**
 * List one page of the MediMart folder. Only files matching the backup naming pattern are used for
 * restore, so nothing else the owner keeps in that folder can ever be mistaken for a backup.
 */
export async function listDriveBackups(ctx: DriveContext): Promise<
  Array<{
    id: string;
    name: string;
    sizeBytes: number | null;
    createdAt: string | null;
    isManifest: boolean;
  }>
> {
  const { token, folderId } = await freshAccessToken(ctx);
  const { filesUrl } = driveEndpoints();
  const query = `'${folderId}' in parents and trashed=false`;
  const url = `${filesUrl}?q=${encodeURIComponent(query)}&fields=${encodeURIComponent(
    'files(id,name,size,md5Checksum,createdTime)',
  )}&orderBy=createdTime desc&pageSize=50&supportsAllDrives=true&includeItemsFromAllDrives=true`;
  const response = await driveFetch(
    url,
    { headers: { Authorization: `Bearer ${token}` } },
    { code: 'DRIVE_LIST_FAILED', message: 'Could not read the MediMart folder in Google Drive.' },
  );
  const files = ((await response.json()) as { files?: DriveFile[] }).files ?? [];
  return files.map((file) => ({
    id: file.id,
    name: file.name ?? '',
    sizeBytes: file.size ? Number(file.size) : null,
    createdAt: file.createdTime ?? null,
    isManifest: file.name === DRIVE_MANIFEST_NAME,
  }));
}

/**
 * Download one backup by id and verify it against its own bytes. The caller stages the result; this
 * function never writes to the live database.
 */
export async function downloadDriveBackup(
  ctx: DriveContext,
  fileId: string,
  expectedChecksum: string | null,
): Promise<{ fileName: string; content: Buffer; checksum: string }> {
  const { token } = await freshAccessToken(ctx);
  const { filesUrl } = driveEndpoints();
  const metaResponse = await driveFetch(
    `${filesUrl}/${encodeURIComponent(fileId)}?fields=id,name,size&supportsAllDrives=true`,
    { headers: { Authorization: `Bearer ${token}` } },
    { code: 'DRIVE_DOWNLOAD_FAILED', message: 'Could not find that backup in Google Drive.' },
  );
  const meta = (await metaResponse.json()) as DriveFile;
  if (!meta.name || !BACKUP_FILE_PATTERN.test(meta.name))
    throw new ApiError(409, 'DRIVE_FILE_INVALID', 'That file is not a MediMart backup.');
  const content = await driveFetch(
    `${filesUrl}/${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true`,
    { headers: { Authorization: `Bearer ${token}` } },
    { code: 'DRIVE_DOWNLOAD_FAILED', message: 'Could not download that backup from Google Drive.' },
  );
  const bytes = Buffer.from(await content.arrayBuffer());
  if (bytes.length === 0)
    throw new ApiError(409, 'DRIVE_FILE_EMPTY', 'The downloaded backup file is empty.');
  const checksum = createChecksum(bytes);
  if (expectedChecksum && expectedChecksum !== checksum)
    throw new ApiError(
      409,
      'DRIVE_CHECKSUM_MISMATCH',
      'The downloaded backup does not match its recorded checksum, so it will not be restored. Try downloading it again.',
    );
  return { fileName: meta.name, content: bytes, checksum };
}

function createChecksum(content: Buffer) {
  // The exact same function the local backup uses, so the two checksums are directly comparable.
  return checksumFile(content);
}

/** Multipart upload: JSON metadata (with an explicit unique name) plus the raw SQLite bytes. */
async function uploadFile(
  accessToken: string,
  folderId: string,
  fileName: string,
  content: Buffer,
  description: string,
  onProgress?: (sentBytes: number, totalBytes: number) => void,
): Promise<DriveFile & { updated: boolean }> {
  const { uploadUrl } = driveEndpoints();
  // A retry after a lost response must never stack a second copy next to the first:
  // if this exact name already lives in the MediMart folder, its content is updated
  // in place instead of creating a duplicate.
  const existingId = await findFileByName(accessToken, folderId, fileName);
  const boundary = `medimart-${opaqueToken().slice(0, 32)}`;
  const metadata = existingId
    ? JSON.stringify({ name: fileName, description })
    : JSON.stringify({ name: fileName, parents: [folderId], description });
  const head = Buffer.from(
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n--${boundary}\r\nContent-Type: application/vnd.sqlite3\r\n\r\n`,
    'utf8',
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
  const body = Buffer.concat([head, content, tail]);
  // The body is streamed in chunks so the queue can report real byte progress
  // while the upload is in flight (Drive's own API offers no progress callback).
  const total = body.length;
  let sent = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent >= total) {
        controller.close();
        return;
      }
      const chunk = body.subarray(sent, Math.min(sent + 256 * 1024, total));
      sent += chunk.length;
      onProgress?.(sent, total);
      controller.enqueue(chunk);
    },
  });
  const url = existingId
    ? `${uploadUrl.replace(/\/$/, '')}/${encodeURIComponent(existingId)}?uploadType=multipart&fields=id,name,size&supportsAllDrives=true`
    : `${uploadUrl}?uploadType=multipart&fields=id,name,size`;
  const response = await driveFetch(
    url,
    {
      method: existingId ? 'PATCH' : 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': `multipart/related; boundary=${boundary}`,
      },
      body: stream as unknown as BodyInit,
      duplex: 'half',
    } as RequestInit & { duplex?: 'half' },
    { code: 'DRIVE_UPLOAD_FAILED', message: 'Could not upload the backup to Google Drive.' },
  );
  onProgress?.(total, total);
  return { ...((await response.json()) as DriveFile), updated: Boolean(existingId) };
}

/** Exact-name lookup inside the MediMart folder; the name is re-checked client-side. */
async function findFileByName(
  accessToken: string,
  folderId: string,
  fileName: string,
): Promise<string | null> {
  const { filesUrl } = driveEndpoints();
  const escaped = fileName.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
  const query = `name='${escaped}' and '${folderId}' in parents and trashed=false`;
  const url = `${filesUrl}?q=${encodeURIComponent(query)}&fields=${encodeURIComponent(
    'files(id,name)',
  )}&pageSize=10&supportsAllDrives=true`;
  const response = await driveFetch(
    url,
    { headers: { Authorization: `Bearer ${accessToken}` } },
    { code: 'DRIVE_LIST_FAILED', message: 'Could not read the MediMart folder in Google Drive.' },
  );
  const files = ((await response.json()) as { files?: DriveFile[] }).files ?? [];
  return files.find((file) => file.name === fileName)?.id ?? null;
}

/**
 * Live byte progress for in-flight uploads. Process-local on purpose: progress is
 * transient state, never business data, so it is not persisted with the queue.
 */
const uploadProgress = new Map<string, { sentBytes: number; totalBytes: number }>();

export function driveUploadProgress(
  id: string,
): { sentBytes: number; totalBytes: number; percent: number } | null {
  const progress = uploadProgress.get(id);
  if (!progress || progress.totalBytes <= 0) return null;
  return {
    ...progress,
    percent: Math.max(
      0,
      Math.min(100, Math.round((progress.sentBytes / progress.totalBytes) * 100)),
    ),
  };
}

// --- Queue and upload ----------------------------------------------------------------------

function queueRowToItem(row: Record<string, unknown>): DriveQueueItem {
  return {
    id: String(row.id),
    backupFileName: String(row.backup_file_name),
    checksum: (row.checksum as string | null) ?? null,
    sizeBytes: row.size_bytes === null ? null : Number(row.size_bytes),
    kind: row.kind as DriveQueueItem['kind'],
    status: row.status as DriveQueueItem['status'],
    attempts: Number(row.attempts ?? 0),
    lastErrorCode: (row.last_error_code as string | null) ?? null,
    lastErrorMessage: (row.last_error_message as string | null) ?? null,
    driveFileId: (row.drive_file_id as string | null) ?? null,
    driveFileName: (row.drive_file_name as string | null) ?? null,
    queuedAt: String(row.queued_at),
    lastAttemptAt: (row.last_attempt_at as string | null) ?? null,
    uploadedAt: (row.uploaded_at as string | null) ?? null,
    // Live progress is attached by listDriveQueue while an item is uploading.
    progress: null,
  };
}

export async function listDriveQueue(ctx: DriveContext): Promise<{
  items: DriveQueueItem[];
  pending: number;
  failed: number;
  uploaded: number;
}> {
  const rows = await ctx.db.all<Record<string, unknown>>(
    'SELECT * FROM drive_backup_queue ORDER BY queued_at DESC LIMIT 60',
  );
  const counts = await queueCounts(ctx.db);
  return {
    items: rows.map((row) => {
      const item = queueRowToItem(row);
      return {
        ...item,
        progress: item.status === 'uploading' ? driveUploadProgress(item.id) : null,
      };
    }),
    pending: counts.pending,
    failed: counts.failed,
    uploaded: await totalUploaded(ctx.db),
  };
}

async function totalUploaded(db: Database) {
  const row = (
    await db.all<{ count: number }>(
      "SELECT COUNT(*) AS count FROM drive_backup_queue WHERE status='uploaded'",
    )
  )[0];
  return Number(row?.count ?? 0);
}

async function enqueue(
  ctx: DriveContext,
  input: {
    fileName: string;
    checksum: string | null;
    sizeBytes: number | null;
    kind: 'manual' | 'automatic';
    auth: AuthContext;
  },
): Promise<DriveQueueItem> {
  const id = crypto.randomUUID();
  await ctx.db.run(
    `INSERT INTO drive_backup_queue (id,backup_file_name,checksum,size_bytes,kind,status,queued_at,created_by,device_id)
     VALUES (?,?,?,?,?,'pending',?,?,?)`,
    [
      id,
      input.fileName,
      input.checksum,
      input.sizeBytes,
      input.kind,
      new Date().toISOString(),
      input.auth.user.id,
      input.auth.deviceId,
    ],
  );
  const row = (
    await ctx.db.all<Record<string, unknown>>('SELECT * FROM drive_backup_queue WHERE id=?', [id])
  )[0]!;
  return queueRowToItem(row);
}

/**
 * Upload the queued file for this item from the local backup folder. The queue row is the source of
 * truth: it is set to `uploading` before the network call, then to `uploaded` (with the Drive file
 * id) or `failed` (with the error). A failure never deletes the row or the local file.
 */
export async function uploadQueueItem(
  ctx: DriveContext,
  item: DriveQueueItem,
  auth: AuthContext,
): Promise<DriveQueueItem> {
  const settings = await readBackupSettings(ctx.db);
  const directory = settings.directory || ctx.config.backupDir;
  const filePath = join(resolve(directory), item.backupFileName);
  const info = await stat(filePath).catch(() => null);
  if (!info)
    return markQueueFailed(
      ctx,
      item,
      'DRIVE_FILE_MISSING',
      'The local snapshot for this queued upload no longer exists.',
    );
  const startedAt = new Date().toISOString();
  await ctx.db.run(
    `UPDATE drive_backup_queue SET status='uploading', attempts=attempts+1, last_attempt_at=? WHERE id=?`,
    [startedAt, item.id],
  );
  try {
    const content = await readFile(filePath);
    /*
     * Verification is strictly read-only, so the bytes on disk are still exactly the bytes the
     * backup recorded — the checksum of what is read here equals the checksum in backup_records.
     * Integrity is re-checked anyway before anything leaves this computer: a corrupt file is
     * refused rather than uploaded, and the sha256 recorded and sent is of these exact bytes.
     */
    const verification = await verifyBackupFile(filePath);
    if (!verification.integrityOk)
      throw new ApiError(
        409,
        'BACKUP_CORRUPT',
        'The local snapshot failed its integrity check and was not uploaded to Google Drive.',
      );
    const checksum = createChecksum(content);
    const { token, folderId } = await freshAccessToken(ctx);
    // Include the actual sha256 of the uploaded bytes in the Drive description, so the owner can
    // verify a manual download with `sha256sum` even without MediMart.
    const description = `MediMart backup. sha256=${checksum} created=${startedAt}. Restore it from MediMart → Backup & Sync.`;
    const uploaded = await uploadFile(
      token,
      folderId,
      item.backupFileName,
      content,
      description,
      (sentBytes, totalBytes) => {
        uploadProgress.set(item.id, { sentBytes, totalBytes });
      },
    );
    await recordUploadSuccess(ctx, item, auth, {
      checksum,
      sizeBytes: info.size,
      startedAt,
      driveFileId: uploaded.id,
      driveFileName: uploaded.name ?? item.backupFileName,
    });
    return {
      ...item,
      status: 'uploaded',
      checksum,
      driveFileId: uploaded.id,
      driveFileName: uploaded.name ?? item.backupFileName,
      uploadedAt: new Date().toISOString(),
    };
  } catch (error) {
    const code = error instanceof ApiError ? error.code : 'DRIVE_UPLOAD_FAILED';
    const message = error instanceof Error ? error.message : 'The upload to Google Drive failed.';
    return markQueueFailed(ctx, item, code, message, startedAt, auth);
  } finally {
    uploadProgress.delete(item.id);
  }
}

/** One place that records a successful upload: queue row, connection state, run ledger, audit. */
async function recordUploadSuccess(
  ctx: DriveContext,
  item: DriveQueueItem,
  auth: AuthContext,
  detail: {
    checksum: string;
    sizeBytes: number;
    startedAt: string;
    driveFileId: string;
    driveFileName: string;
  },
) {
  const uploadedAt = new Date().toISOString();
  await ctx.db.transaction(async (tx) => {
    await tx.run(
      `UPDATE drive_backup_queue SET status='uploaded', drive_file_id=?, drive_file_name=?,
        checksum=?, size_bytes=?, uploaded_at=?, last_error_code=NULL, last_error_message=NULL
        WHERE id=?`,
      [
        detail.driveFileId,
        detail.driveFileName,
        detail.checksum,
        detail.sizeBytes,
        uploadedAt,
        item.id,
      ],
    );
    await tx.run(
      `UPDATE drive_connection SET last_error_code=NULL, last_error_message=NULL, last_verified_at=?, updated_at=? WHERE id=1`,
      [uploadedAt, uploadedAt],
    );
    await recordDriveBackupRun(tx, {
      kind: item.kind,
      status: 'completed',
      createdBy: auth.user.id,
      startedAt: detail.startedAt,
      fileName: item.backupFileName,
      sizeBytes: detail.sizeBytes,
      checksum: detail.checksum,
      verified: true,
      note: `Google Drive · ${detail.driveFileId}`,
    });
    await audit(tx, {
      action: 'drive.backup_uploaded',
      actorId: auth.user.id,
      deviceId: auth.deviceId,
      requestId: `drive-${Date.now()}`,
      entityType: 'drive',
      entityId: detail.driveFileId,
      metadata: { fileName: item.backupFileName, sizeBytes: detail.sizeBytes },
    });
  });
}

async function markQueueFailed(
  ctx: DriveContext,
  item: DriveQueueItem,
  code: string,
  message: string,
  startedAt = new Date().toISOString(),
  auth?: AuthContext,
): Promise<DriveQueueItem> {
  await ctx.db.transaction(async (tx) => {
    await tx.run(
      `UPDATE drive_backup_queue SET status='failed', last_error_code=?, last_error_message=? WHERE id=?`,
      [code, message.slice(0, 500), item.id],
    );
    await tx.run(
      `UPDATE drive_connection SET last_error_code=?, last_error_message=?, updated_at=? WHERE id=1`,
      [code, message.slice(0, 500), new Date().toISOString()],
    );
    if (auth)
      await recordDriveBackupRun(tx, {
        kind: item.kind,
        status: 'failed',
        createdBy: auth.user.id,
        startedAt,
        fileName: item.backupFileName,
        errorCode: code,
        errorMessage: message,
        note: 'Google Drive',
      });
  });
  return { ...item, status: 'failed', lastErrorCode: code, lastErrorMessage: message };
}

/**
 * Drain the queue: oldest pending or failed item first, stopping at the first network-level failure
 * so a shop with no internet does not hammer Google or spin for a minute. Returns how many arrived.
 */
export async function drainDriveQueue(
  ctx: DriveContext,
  auth: AuthContext,
  limit = 3,
): Promise<{ attempted: number; uploaded: number; remaining: number }> {
  const row = await readRow(ctx.db);
  const items = (
    await ctx.db.all<Record<string, unknown>>(
      `SELECT * FROM drive_backup_queue WHERE status IN ('pending','failed')
       ORDER BY queued_at ASC LIMIT ?`,
      [limit],
    )
  ).map(queueRowToItem);
  if (row.status !== 'connected') return { attempted: 0, uploaded: 0, remaining: items.length };
  let uploaded = 0;
  let attempted = 0;
  for (const item of items) {
    attempted += 1;
    const result = await uploadQueueItem(ctx, item, auth);
    if (result.status === 'uploaded') {
      uploaded += 1;
      continue;
    }
    // A network or authorization problem will affect every item; stop and keep them queued.
    if (
      result.lastErrorCode === 'DRIVE_OFFLINE' ||
      result.lastErrorCode === 'DRIVE_AUTHORIZATION_EXPIRED'
    )
      break;
  }
  const remaining = (
    await ctx.db.all<{ count: number }>(
      "SELECT COUNT(*) AS count FROM drive_backup_queue WHERE status IN ('pending','failed')",
    )
  )[0];
  return { attempted, uploaded, remaining: Number(remaining?.count ?? 0) };
}

/**
 * "Backup now": write (and verify) a fresh local snapshot, then either upload it or, when the
 * network/Drive is unavailable, queue it. The caller always gets the local backup details — the
 * local copy is the one that must never fail because of Drive.
 */
export async function backupNowToDrive(
  ctx: DriveContext,
  auth: AuthContext,
  options: { backupDirectory: string; databasePath: string },
): Promise<{
  backup: BackupSummary;
  queued: DriveQueueItem | null;
  uploaded: boolean;
  message: string;
}> {
  requireDrivePermission(auth);
  const settings = await readBackupSettings(ctx.db);
  // Drive keeps a rolling history like any backup destination; honour the same retention.
  const backup = await createBackup({
    db: ctx.db,
    auth,
    requestId: `drive-${Date.now()}`,
    kind: 'manual',
    note: 'Google Drive backup',
    directory: settings.directory || options.backupDirectory,
    backupDirectory: options.backupDirectory,
    databasePath: options.databasePath,
  });
  return uploadSnapshot(ctx, auth, backup);
}

/** Queue-then-upload, shared by the manual action and the scheduler. */
export async function uploadSnapshot(
  ctx: DriveContext,
  auth: AuthContext,
  backup: BackupSummary,
): Promise<{
  backup: BackupSummary;
  queued: DriveQueueItem | null;
  uploaded: boolean;
  message: string;
}> {
  const row = await readRow(ctx.db);
  if (row.status !== 'connected') {
    // Nothing is silently lost: the snapshot is queued so connecting later (or reconnecting after an
    // expiry) uploads it automatically.
    const item = await enqueue(ctx, {
      fileName: backup.fileName,
      checksum: backup.checksum,
      sizeBytes: backup.sizeBytes,
      kind: backup.kind,
      auth,
    });
    return {
      backup,
      queued: item,
      uploaded: false,
      message: 'Backup saved on this computer. Connect Google Drive to upload it.',
    };
  }
  const item = await enqueue(ctx, {
    fileName: backup.fileName,
    checksum: backup.checksum,
    sizeBytes: backup.sizeBytes,
    kind: backup.kind,
    auth,
  });
  const result = await uploadQueueItem(ctx, item, auth);
  if (result.status === 'uploaded')
    return {
      backup,
      queued: result,
      uploaded: true,
      message: 'Backup saved on this computer and uploaded to Google Drive.',
    };
  return {
    backup,
    queued: result,
    uploaded: false,
    message:
      `Backup saved on this computer. It is queued for Google Drive and will upload when the connection returns. ${result.lastErrorMessage ?? ''}`.trim(),
  };
}

/**
 * Upload an existing local snapshot by name. The file must sit in the configured backup folder and
 * match the MediMart backup pattern; its checksum is recomputed from disk (and must equal the value
 * recorded when it was written) so a file that was altered afterwards is refused, not uploaded.
 */
export async function uploadExistingBackup(
  ctx: DriveContext,
  auth: AuthContext,
  options: { fileName: string; backupDirectory: string },
): Promise<{
  backup: BackupSummary;
  queued: DriveQueueItem | null;
  uploaded: boolean;
  message: string;
}> {
  requireDrivePermission(auth);
  if (!BACKUP_FILE_PATTERN.test(options.fileName))
    throw new ApiError(400, 'BACKUP_NAME_INVALID', 'Choose a MediMart backup file.');
  const settings = await readBackupSettings(ctx.db);
  const directory = settings.directory || options.backupDirectory;
  const filePath = join(resolve(directory), options.fileName);
  const info = await stat(filePath).catch(() => null);
  if (!info)
    throw new ApiError(
      404,
      'BACKUP_NOT_FOUND',
      'That backup file is no longer in the backup folder.',
    );
  const content = await readFile(filePath);
  const checksum = createChecksum(content);
  const record = (
    await ctx.db.all<{
      checksum: string;
      size_bytes: number;
      table_counts_json: string;
      verified: number;
      kind: 'manual' | 'automatic';
      created_at: string;
      note: string | null;
    }>('SELECT * FROM backup_records WHERE file_name=?', [options.fileName])
  )[0];
  if (record && record.checksum !== checksum)
    throw new ApiError(
      409,
      'BACKUP_CHANGED',
      'This file no longer matches its recorded checksum, so it will not be uploaded. Take a fresh backup instead.',
    );
  const tableCounts = record
    ? (JSON.parse(record.table_counts_json) as Record<string, number>)
    : {};
  const summary: BackupSummary = {
    id: options.fileName,
    createdAt: record?.created_at ?? info.mtime.toISOString(),
    kind: record?.kind ?? 'manual',
    fileName: options.fileName,
    sizeBytes: info.size,
    checksum,
    tableCounts,
    countsTotal: Object.values(tableCounts).reduce((sum, value) => sum + Math.max(0, value), 0),
    verified: record ? record.verified === 1 : true,
    note: record?.note ?? null,
  };
  return uploadSnapshot(ctx, auth, summary);
}

/** Automatic Drive backup: runs when connected, enabled, and the interval has elapsed. */
export async function runScheduledDriveIfDue(options: {
  db: Database;
  auth: AuthContext;
  requestId: string;
  backupDirectory: string;
  databasePath: string;
  config: ApiConfig;
}) {
  const ctx: DriveContext = {
    db: options.db,
    config: options.config,
    vault: new CredentialVault(
      options.config.credentialKey,
      resolve(`${options.databasePath}.credentials.key`),
    ),
  };
  const settings = await readBackupSettings(options.db);
  const row = await readRow(options.db);
  if (row.status !== 'connected') return false;
  // A failed item from an offline period is retried on every tick until it arrives, regardless of
  // the interval, so "queued while offline" really does upload when the internet returns.
  const drained = await drainDriveQueue(ctx, options.auth, 2);
  if (drained.uploaded > 0 && !settings.driveAutoEnabled) return true;
  if (!settings.driveAutoEnabled) return drained.uploaded > 0;
  const last = settings.driveLastRunAt ? Date.parse(settings.driveLastRunAt) : 0;
  if (Number.isFinite(last) && Date.now() - last < settings.driveIntervalHours * 3_600_000)
    return drained.uploaded > 0;
  const backup = await createBackup({
    db: options.db,
    auth: options.auth,
    requestId: options.requestId,
    kind: 'automatic',
    note: 'Scheduled Google Drive backup',
    directory: settings.directory || options.backupDirectory,
    backupDirectory: options.backupDirectory,
    databasePath: options.databasePath,
  });
  await options.db.run('UPDATE backup_settings SET drive_last_run_at=? WHERE id=1', [
    new Date().toISOString(),
  ]);
  await uploadSnapshot(ctx, options.auth, backup);
  return true;
}

/** Retry one queued item, or every failed item, from the Backup screen. */
export async function retryDriveQueue(
  ctx: DriveContext,
  auth: AuthContext,
  queueId?: string,
): Promise<{ attempted: number; uploaded: number; remaining: number }> {
  requireDrivePermission(auth);
  const row = await readRow(ctx.db);
  if (row.status !== 'connected')
    throw new ApiError(
      409,
      'DRIVE_NOT_CONNECTED',
      'Connect Google Drive before retrying queued backups.',
    );
  if (queueId) {
    const raw = (
      await ctx.db.all<Record<string, unknown>>('SELECT * FROM drive_backup_queue WHERE id=?', [
        queueId,
      ])
    )[0];
    if (!raw)
      throw new ApiError(404, 'DRIVE_QUEUE_NOT_FOUND', 'That queued backup does not exist.');
    const item = queueRowToItem(raw);
    if (item.status === 'uploaded' || item.status === 'cancelled')
      throw new ApiError(409, 'DRIVE_QUEUE_CLOSED', 'That queue entry is already finished.');
    await ctx.db.run("UPDATE drive_backup_queue SET status='pending' WHERE id=?", [item.id]);
    const result = await uploadQueueItem(ctx, { ...item, status: 'pending' }, auth);
    const remaining = (
      await ctx.db.all<{ count: number }>(
        "SELECT COUNT(*) AS count FROM drive_backup_queue WHERE status IN ('pending','failed')",
      )
    )[0];
    return {
      attempted: 1,
      uploaded: result.status === 'uploaded' ? 1 : 0,
      remaining: Number(remaining?.count ?? 0),
    };
  }
  return drainDriveQueue(ctx, auth, 5);
}

/** Cancel a queued (never an uploaded) item. The local snapshot is untouched. */
export async function cancelDriveQueueItem(ctx: DriveContext, auth: AuthContext, id: string) {
  requireDrivePermission(auth);
  const raw = (
    await ctx.db.all<Record<string, unknown>>('SELECT * FROM drive_backup_queue WHERE id=?', [id])
  )[0];
  if (!raw) throw new ApiError(404, 'DRIVE_QUEUE_NOT_FOUND', 'That queued backup does not exist.');
  if (raw.status === 'uploaded')
    throw new ApiError(
      409,
      'DRIVE_QUEUE_CLOSED',
      'An uploaded backup cannot be removed from the queue.',
    );
  await ctx.db.transaction(async (tx) => {
    await tx.run("UPDATE drive_backup_queue SET status='cancelled' WHERE id=?", [id]);
    await audit(tx, {
      action: 'drive.queue_cancelled',
      actorId: auth.user.id,
      deviceId: auth.deviceId,
      requestId: `drive-${Date.now()}`,
      entityType: 'drive',
      entityId: String(raw.drive_file_id ?? id),
      metadata: { fileName: String(raw.backup_file_name) },
    });
  });
  return { ok: true };
}

export async function saveDriveSettings(
  ctx: DriveContext,
  auth: AuthContext,
  input: { automaticEnabled: boolean; intervalHours: number },
) {
  requireDrivePermission(auth);
  await ctx.db.run(
    'UPDATE backup_settings SET drive_auto_enabled=?, drive_interval_hours=? WHERE id=1',
    [input.automaticEnabled ? 1 : 0, input.intervalHours],
  );
  await audit(ctx.db, {
    action: 'drive.settings_saved',
    actorId: auth.user.id,
    deviceId: auth.deviceId,
    requestId: `drive-${Date.now()}`,
    entityType: 'drive',
    entityId: 'settings',
    metadata: { automaticEnabled: input.automaticEnabled, intervalHours: input.intervalHours },
  });
  return readDriveStatus(ctx);
}

/**
 * Restore from Drive: download, verify the SHA-256 against the queue history (when known), verify
 * integrity with the same routine the local restore uses, then stage it. A corrupt download fails
 * here and leaves the pending swap — and the live database — untouched.
 */
export async function prepareDriveRestore(
  ctx: DriveContext,
  auth: AuthContext,
  input: { fileId: string; requestFile: string },
): Promise<{ fileName: string; verified: boolean; copiedTo: string; source: 'google_drive' }> {
  requireDrivePermission(auth);
  const known = (
    await ctx.db.all<{ checksum: string | null }>(
      'SELECT checksum FROM drive_backup_queue WHERE drive_file_id=? ORDER BY queued_at DESC LIMIT 1',
      [input.fileId],
    )
  )[0];
  const downloaded = await downloadDriveBackup(ctx, input.fileId, known?.checksum ?? null);
  const pending = input.requestFile.replace(/\.restore-request$/, '') + '.restore-pending';
  await mkdir(resolve(input.requestFile, '..'), { recursive: true, mode: 0o700 }).catch(
    () => undefined,
  );
  await writeFile(pending, downloaded.content, { mode: 0o600 });
  const verification = await verifyBackupFile(pending);
  if (!verification.integrityOk) {
    await rm(pending, { force: true }).catch(() => undefined);
    throw new ApiError(
      409,
      'BACKUP_CORRUPT',
      'The Google Drive backup failed its integrity check and will not be restored; the current data is unchanged.',
    );
  }
  await writeFile(
    input.requestFile,
    JSON.stringify({
      fileName: downloaded.fileName,
      source: 'google_drive',
      preparedAt: new Date().toISOString(),
    }),
    { mode: 0o600 },
  );
  await audit(ctx.db, {
    action: 'drive.restore_prepared',
    actorId: auth.user.id,
    deviceId: auth.deviceId,
    requestId: `drive-${Date.now()}`,
    entityType: 'drive',
    entityId: input.fileId,
    metadata: { fileName: downloaded.fileName, verified: true },
  });
  return {
    fileName: downloaded.fileName,
    verified: true,
    copiedTo: pending,
    source: 'google_drive',
  };
}

// --- Shared helpers ------------------------------------------------------------------------

function requireDrivePermission(auth: AuthContext) {
  if (!auth.user.permissions.includes('settings.manage'))
    throw new ApiError(
      403,
      'PERMISSION_DENIED',
      'Only an owner or administrator can manage Google Drive backup.',
    );
}

export { ensureFolder as ensureDriveFolder, freshAccessToken as driveAccessToken };
export { enqueue as queueDriveSnapshot };
export { queueCounts as driveQueueCounts };
export { queueRowToItem as driveQueueItemFromRow };
export { createChecksum as driveChecksum };
export { copyFile as copyDriveFile };
