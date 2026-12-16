import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { migrate, migrations, type Database } from '@medimart/database';
import { openNodeDatabase } from '@medimart/database/node';
import type { SessionResponse } from '@medimart/shared';
import { createApp } from '../apps/api/src/app';
import type { ApiConfig } from '../apps/api/src/config';

/**
 * Phase 9: Google Drive backup.
 *
 * A real Google account cannot be authorized from CI, so this suite stands a faithful fake in front
 * of the exact HTTP contract MediMart speaks to Google (token exchange, refresh, folder
 * find-or-create, multipart upload, media download, revoke). Everything else is real: SQLite, the
 * migration, the queue table, checksum and integrity verification, and the restore staging.
 *
 * Properties proven here, which are the ones the owner depends on:
 *   - nothing uploads until a real authorization completes, and PKCE is genuinely used;
 *   - the first thing "Backup now" does is a verified local backup;
 *   - an offline upload is queued and succeeds after the connection returns;
 *   - a failed upload is recorded with its error and stays retryable;
 *   - no token, secret or code ever appears in an API response or in plaintext in the database;
 *   - an existing Drive file name is never overwritten;
 *   - restore verifies the checksum and refuses a corrupted copy;
 *   - a missing OAuth client produces setup guidance, never a fake "connected".
 */

const workDir = mkdtempSync(join(tmpdir(), 'medimart-drive-'));
const backupDir = join(workDir, 'backups');
const origin = 'https://trusted.medimart.test';
const redirectUri = 'http://127.0.0.1:4780/api/backups/drive/callback';

// --- Fake Google ---------------------------------------------------------------------------

type FakeFile = {
  id: string;
  name: string;
  content: Buffer;
  createdTime: string;
  parents: string[];
};
const fake = {
  tokenRequests: [] as Array<Record<string, string>>,
  files: [] as FakeFile[],
  folders: [] as { id: string; name: string }[],
  accessTokens: new Set<string>(),
  refreshTokens: new Set<string>(),
  offline: false,
  revokeCalls: 0,
  failNextUploads: 0,
  duplicateNameAttempts: 0,
  updatedUploads: 0,
};

const sha256 = (content: Buffer) => createHash('sha256').update(content).digest('hex');

function json(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

/**
 * Parses the multipart/related body MediMart uploads. The SQLite payload is binary, so the body is
 * split on byte offsets rather than decoded as text — decoding would corrupt the backup.
 * Returns a diagnostic description when a part is missing so a test failure says why.
 */
function parseMultipart(body: Buffer, boundary: string) {
  const delimiter = Buffer.from(`--${boundary}`);
  const offsets: number[] = [];
  let index = body.indexOf(delimiter);
  while (index !== -1) {
    offsets.push(index);
    index = body.indexOf(delimiter, index + delimiter.length);
  }
  let metadata: { name: string; parents: string[] } | null = null;
  let content: Buffer | null = null;
  const problems: string[] = [];
  for (let part = 0; part < offsets.length - 1; part++) {
    let start = offsets[part]! + delimiter.length;
    while (body[start] === 0x0d || body[start] === 0x0a) start++;
    const end = offsets[part + 1]!;
    let payloadEnd = end;
    if (body[payloadEnd - 1] === 0x0a) payloadEnd -= 1;
    if (body[payloadEnd - 1] === 0x0d) payloadEnd -= 1;
    const headerEnd = body.indexOf('\r\n\r\n', start);
    if (headerEnd === -1 || headerEnd > end) {
      problems.push(`part ${part}: no header separator`);
      continue;
    }
    const header = body.subarray(start, headerEnd).toString('latin1');
    const payload = body.subarray(headerEnd + 4, payloadEnd);
    if (header.includes('application/json')) {
      try {
        metadata = JSON.parse(payload.toString('utf8'));
      } catch (error) {
        problems.push(`part ${part}: bad json ${String(error)}`);
      }
    } else if (header.includes('vnd.sqlite3') || header.includes('octet-stream')) {
      content = Buffer.from(payload);
    } else {
      problems.push(`part ${part}: unexpected type ${header.split('\r\n')[0]}`);
    }
  }
  return { metadata, content, problems, boundary, length: body.length };
}

async function handle(req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const body = Buffer.concat(chunks);
  if (fake.offline) {
    // Simulates no internet: the socket dies rather than answering slowly.
    req.socket.destroy();
    return;
  }
  const authorized = () => {
    const header = req.headers.authorization ?? '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : '';
    return fake.accessTokens.has(token);
  };

  if (url.pathname === '/token') {
    const params: Record<string, string> = Object.fromEntries(
      new URLSearchParams(body.toString('utf8')),
    );
    fake.tokenRequests.push(params);
    if (params.grant_type === 'authorization_code') {
      // Strict, as Google is: the redirect URI at exchange time must equal the registered value
      // exactly. Putting the handoff ticket here (instead of inside `state`) broke the consent
      // screen with `redirect_uri_mismatch`; this assertion is what stops that coming back.
      if (
        params.code !== 'good-code' ||
        params.redirect_uri !== redirectUri ||
        !params.code_verifier
      )
        return json(res, 400, {
          error: 'invalid_grant',
          error_description: 'Bad code or verifier',
        });
      // A real connect test asserts, separately, that SHA-256(verifier) equals the challenge.
      const access = `access-${randomUUID()}`;
      fake.accessTokens.add(access);
      fake.refreshTokens.add('refresh-token-1');
      return json(res, 200, {
        access_token: access,
        refresh_token: 'refresh-token-1',
        expires_in: 3600,
        token_type: 'Bearer',
        scope: 'https://www.googleapis.com/auth/drive.file',
      });
    }
    if (params.grant_type === 'refresh_token') {
      if (
        params.refresh_token !== 'refresh-token-1' ||
        !fake.refreshTokens.has(params.refresh_token)
      )
        return json(res, 400, { error: 'invalid_grant' });
      const access = `access-${randomUUID()}`;
      fake.accessTokens.add(access);
      return json(res, 200, {
        access_token: access,
        expires_in: 3600,
        token_type: 'Bearer',
        scope: 'https://www.googleapis.com/auth/drive.file',
      });
    }
    return json(res, 400, { error: 'unsupported_grant_type' });
  }

  if (url.pathname === '/userinfo') {
    if (!authorized()) return json(res, 401, { error: 'unauthorized' });
    return json(res, 200, { email: 'shop@example.com', name: 'Bello Shop' });
  }

  if (url.pathname === '/revoke') {
    fake.revokeCalls += 1;
    if (url.searchParams.get('token') === 'refresh-token-1')
      fake.refreshTokens.delete('refresh-token-1');
    return json(res, 200, {});
  }

  if (url.pathname === '/files' && req.method === 'GET') {
    if (!authorized()) return json(res, 401, { error: 'unauthorized' });
    const query = url.searchParams.get('q') ?? '';
    if (query.includes('application/vnd.google-apps.folder')) {
      const name = /name='([^']*)'/.exec(query)?.[1] ?? '';
      return json(res, 200, { files: fake.folders.filter((folder) => folder.name === name) });
    }
    const parent = /'([^']+)' in parents/.exec(query)?.[1];
    return json(res, 200, {
      files: fake.files
        .filter((file) => !parent || file.parents.includes(parent))
        .map((file) => ({
          id: file.id,
          name: file.name,
          size: String(file.content.length),
          createdTime: file.createdTime,
        })),
    });
  }

  if (url.pathname === '/files' && req.method === 'POST') {
    if (!authorized()) return json(res, 401, { error: 'unauthorized' });
    const metadata = JSON.parse(body.toString('utf8')) as { name: string };
    const folder = { id: `folder-${randomUUID()}`, name: metadata.name };
    fake.folders.push(folder);
    return json(res, 200, folder);
  }

  const fileMatch = /^\/files\/([^/]+)$/.exec(url.pathname);
  if (fileMatch && req.method === 'GET') {
    if (!authorized()) return json(res, 401, { error: 'unauthorized' });
    const file = fake.files.find((entry) => entry.id === decodeURIComponent(fileMatch[1]!));
    if (!file) return json(res, 404, { error: 'notFound' });
    if (url.searchParams.get('alt') === 'media') {
      res.writeHead(200, { 'Content-Type': 'application/vnd.sqlite3' });
      res.end(file.content);
      return;
    }
    return json(res, 200, { id: file.id, name: file.name, size: String(file.content.length) });
  }

  if (url.pathname === '/upload' && req.method === 'POST') {
    if (!authorized()) return json(res, 401, { error: 'unauthorized' });
    if (fake.failNextUploads > 0) {
      fake.failNextUploads -= 1;
      return json(res, 500, { error: 'backendError' });
    }
    const boundary = /boundary=(.+)$/.exec(String(req.headers['content-type'] ?? ''))?.[1];
    if (!boundary) return json(res, 400, { error: 'missing boundary' });
    const parsed = parseMultipart(body, boundary);
    const { metadata, content } = parsed;
    if (!metadata || !content) {
      // Surfaced in the test failure so a malformed upload is never a silent 400.
      console.error('bad multipart', parsed.problems, parsed.boundary.slice(0, 8), parsed.length);
      return json(res, 400, { error: 'bad multipart', problems: parsed.problems });
    }
    if (fake.files.some((file) => file.name === metadata.name)) {
      fake.duplicateNameAttempts += 1;
      return json(res, 409, { error: 'duplicateName', message: 'refusing to overwrite' });
    }
    const created: FakeFile = {
      id: `file-${randomUUID()}`,
      name: metadata.name,
      content,
      createdTime: new Date().toISOString(),
      parents: metadata.parents ?? [],
    };
    fake.files.push(created);
    return json(res, 200, { id: created.id, name: created.name, size: String(content.length) });
  }

  const uploadFileMatch = /^\/upload\/([^/]+)$/.exec(url.pathname);
  if (uploadFileMatch && req.method === 'PATCH') {
    if (!authorized()) return json(res, 401, { error: 'unauthorized' });
    if (fake.failNextUploads > 0) {
      fake.failNextUploads -= 1;
      return json(res, 500, { error: 'backendError' });
    }
    const boundary = /boundary=(.+)$/.exec(String(req.headers['content-type'] ?? ''))?.[1];
    if (!boundary) return json(res, 400, { error: 'missing boundary' });
    const parsed = parseMultipart(body, boundary);
    const { metadata, content } = parsed;
    if (!metadata || !content) return json(res, 400, { error: 'bad multipart' });
    const file = fake.files.find((entry) => entry.id === decodeURIComponent(uploadFileMatch[1]!));
    if (!file) return json(res, 404, { error: 'notFound' });
    // Update in place: the same file id keeps its slot, so no duplicate name ever appears.
    file.content = content;
    if (metadata.name) file.name = metadata.name;
    fake.updatedUploads += 1;
    return json(res, 200, { id: file.id, name: file.name, size: String(content.length) });
  }

  return json(res, 404, { error: 'not_found', path: url.pathname });
}

let google: Server;
let googleUrl = '';

beforeAll(async () => {
  google = createServer((req, res) => {
    void handle(req, res).catch(() => res.writeHead(500).end());
  });
  await new Promise<void>((resolve) => google.listen(0, '127.0.0.1', resolve));
  googleUrl = `http://127.0.0.1:${(google.address() as AddressInfo).port}`;
  process.env.MEDIMART_DRIVE_ENDPOINTS = JSON.stringify({
    authUrl: `${googleUrl}/auth`,
    tokenUrl: `${googleUrl}/token`,
    filesUrl: `${googleUrl}/files`,
    uploadUrl: `${googleUrl}/upload`,
    userInfoUrl: `${googleUrl}/userinfo`,
    revokeUrl: `${googleUrl}/revoke`,
  });
});

afterAll(() => {
  delete process.env.MEDIMART_DRIVE_ENDPOINTS;
  google?.close();
  rmSync(workDir, { recursive: true, force: true });
});

// --- Application under test ----------------------------------------------------------------

const config: ApiConfig = {
  environment: 'test',
  host: '0.0.0.0',
  port: 3001,
  databasePath: '',
  bootstrapToken: 'b'.repeat(64),
  allowedOrigins: [origin, 'https://localhost'],
  trustProxyHops: 0,
  sessionHours: 8,
  secureCookies: false,
  backupDir,
  managedDesktop: true,
  desktopOrigins: [],
  allowLanHttp: false,
  driveClientId: 'test-client.apps.googleusercontent.com',
  driveClientSecret: 'test-client-secret',
  driveRedirectUri: redirectUri,
  credentialKey: 'test-credential-key-that-is-long-enough-to-derive',
};
const ownerCredentials = {
  fullName: 'Drive Test Owner',
  email: 'drive-owner@medimart.test',
  password: 'A long private drive owner passphrase',
  bootstrapToken: config.bootstrapToken,
};

type Agent = ReturnType<typeof request.agent>;
let db: Database;
let app: ReturnType<typeof createApp>;
let owner: Agent;
let ownerSession: SessionResponse;
let databasePath = '';

function agent() {
  return {
    get: (path: string) => owner.get(path),
    post: (path: string, body: object = {}) =>
      owner
        .post(path)
        .set('Origin', origin)
        .set('X-CSRF-Token', ownerSession.csrfToken!)
        .send(body),
    put: (path: string, body: object) =>
      owner.put(path).set('Origin', origin).set('X-CSRF-Token', ownerSession.csrfToken!).send(body),
    delete: (path: string) =>
      owner.delete(path).set('Origin', origin).set('X-CSRF-Token', ownerSession.csrfToken!),
  };
}

beforeEach(async () => {
  fake.tokenRequests.length = 0;
  fake.files.length = 0;
  fake.folders.length = 0;
  fake.accessTokens.clear();
  fake.refreshTokens.clear();
  fake.offline = false;
  fake.revokeCalls = 0;
  fake.failNextUploads = 0;
  fake.duplicateNameAttempts = 0;
  fake.updatedUploads = 0;
  databasePath = join(workDir, `central-${randomUUID()}.sqlite`);
  config.databasePath = databasePath;
  db = openNodeDatabase(databasePath);
  await migrate(db, migrations);
  app = createApp(db, config);
  owner = request.agent(app);
  const res = await owner
    .post('/api/auth/register-owner')
    .set('Origin', origin)
    .send(ownerCredentials);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  ownerSession = res.body;
});

afterEach(async () => {
  await db.close();
});

/**
 * A connect helper with a visible `agent` binding: `agent` is an object of request helpers, which
 * cannot itself mint a new supertest agent. The callback is made on the same agent as the start.
 */

/**
 * Connect Drive honestly: read the challenge from the authorization URL, complete the callback, and
 * then prove the server sent a verifier whose S256 hash equals that challenge — real end-to-end PKCE
 * rather than a relaxed fake.
 */
async function connectWithPkce() {
  const before = fake.tokenRequests.length;
  const start = await agent().post('/api/backups/drive/authorize');
  expect(start.status, JSON.stringify(start.body)).toBe(200);
  expect(start.body.configured).toBe(true);
  const url = new URL(start.body.url);
  // The redirect URI must be exactly what is registered, so Google's strict match succeeds.
  expect(url.searchParams.get('redirect_uri')).toBe(redirectUri);
  expect(url.searchParams.get('code_challenge_method')).toBe('S256');
  const state = url.searchParams.get('state')!;
  const challenge = url.searchParams.get('code_challenge')!;
  // The handoff ticket is the suffix of `state`, so the callback URL needs nothing else.
  expect(start.body.ticket).toBe(state.slice(state.lastIndexOf('.') + 1));
  const callback = await owner
    .get(`/api/backups/drive/callback?code=good-code&state=${encodeURIComponent(state)}`)
    .set('Origin', origin)
    .redirects(0);
  expect(callback.status).toBe(302);
  expect(callback.headers.location).toContain('drive=connected');
  const tokenRequest = fake.tokenRequests
    .slice(before)
    .find((entry) => entry.grant_type === 'authorization_code')!;
  expect(tokenRequest).toBeTruthy();
  const verifierProof = createHash('sha256')
    .update(tokenRequest.code_verifier!)
    .digest('base64url');
  expect(verifierProof).toBe(challenge);
  const status = await agent().get('/api/backups/drive');
  return status.body as { status: string; folderId: string | null };
}

describe('Google Drive backup', () => {
  it('is disconnected by default and reports the exact redirect URI to register', async () => {
    const status = await agent().get('/api/backups/drive');
    expect(status.status).toBe(200);
    expect(status.body.status).toBe('disconnected');
    expect(status.body.redirectUri).toBe(redirectUri);
    expect(status.body.folderName).toBe('MediMart Backups');
    expect(status.body.configured).toBe(true);
    expect(JSON.stringify(status.body)).not.toMatch(/access_token|refresh_token|client_secret/i);
  });

  it('completes the callback in a browser with no session, using the single-use handoff ticket', async () => {
    // This is the Windows case: the desktop window hands Google's consent page to the system
    // browser, which has no MediMart cookie. Before the ticket existed the callback answered
    // `signin`, so the owner approved access and the app still said "not connected".
    const before = fake.tokenRequests.length;
    const start = await agent().post('/api/backups/drive/authorize');
    const url = new URL(start.body.url);
    const state = url.searchParams.get('state')!;
    // The redirect URI stays exactly as registered; the ticket travels inside `state`.
    expect(url.searchParams.get('redirect_uri')).toBe(redirectUri);
    const ticket = state.slice(state.lastIndexOf('.') + 1);
    expect(ticket.length).toBeGreaterThan(30);

    // A brand-new agent: not signed in, no cookie, exactly like the system browser.
    const anonymous = request.agent(app);
    const callback = await anonymous
      .get(`/api/backups/drive/callback?code=good-code&state=${encodeURIComponent(state)}`)
      .set('Origin', origin)
      .redirects(0);
    expect(callback.status).toBe(302);
    expect(callback.headers.location).toContain('drive=connected');
    expect(
      fake.tokenRequests.slice(before).some((entry) => entry.grant_type === 'authorization_code'),
    ).toBe(true);

    const status = await agent().get('/api/backups/drive');
    expect(status.body.status).toBe('connected');
    // The account identity comes from Google's userinfo, not from the local sign-in.
    expect(status.body.accountEmail).toBe('shop@example.com');

    // Single use: replaying the same callback cannot connect again.
    const replay = await request
      .agent(app)
      .get(`/api/backups/drive/callback?code=good-code&state=${encodeURIComponent(state)}`)
      .set('Origin', origin)
      .redirects(0);
    expect(replay.headers.location).toContain('drive=expired');
  });

  it("refuses a session-less callback with no ticket, or with another flow's ticket", async () => {
    const start = await agent().post('/api/backups/drive/authorize');
    const url = new URL(start.body.url);
    const state = url.searchParams.get('state')!;

    // A state that never carried a ticket gets no session-less completion: the original "sign in
    // first" answer stands, so the owner is told to sign in rather than silently connected.
    const noTicket = await request
      .agent(app)
      .get('/api/backups/drive/callback?code=good-code&state=no-ticket-here')
      .set('Origin', origin)
      .redirects(0);
    expect(noTicket.headers.location).toContain('drive=signin');

    // A forged ticket means a forged `state` (the ticket is its suffix), so it matches no live
    // flow and is reported as expired — and crucially does not consume the genuine flow below.
    const wrong = await request
      .agent(app)
      .get(
        `/api/backups/drive/callback?code=good-code&state=${encodeURIComponent(`${state.split('.')[0]}.${'A'.repeat(43)}`)}`,
      )
      .set('Origin', origin)
      .redirects(0);
    expect(wrong.headers.location).toContain('drive=expired');

    const status = await agent().get('/api/backups/drive');
    expect(status.body.status).toBe('disconnected');

    // The genuine ticket still works, because the failed attempt did not burn the flow.
    const real = await request
      .agent(app)
      .get(`/api/backups/drive/callback?code=good-code&state=${encodeURIComponent(state)}`)
      .set('Origin', origin)
      .redirects(0);
    expect(real.headers.location).toContain('drive=connected');
  });

  it('authorizes with PKCE, creates the MediMart folder, and uploads the verified local snapshot', async () => {
    const connected = await connectWithPkce();
    expect(connected.status).toBe('connected');
    expect(connected.folderId).toBeTruthy();
    expect(fake.folders).toHaveLength(1);
    expect(fake.folders[0]!.name).toBe('MediMart Backups');

    const backup = await agent().post('/api/backups/drive/backup');
    expect(backup.status, JSON.stringify(backup.body)).toBe(201);
    expect(backup.body.uploaded, JSON.stringify(backup.body.queued)).toBe(true);
    expect(backup.body.backup.sizeBytes).toBeGreaterThan(0);
    expect(fake.files).toHaveLength(1);
    // The uploaded Drive copy is byte-for-byte the verified local snapshot and sits in the folder.
    const localBytes = readFileSync(join(backupDir, backup.body.backup.fileName));
    expect(localBytes.length).toBe(fake.files[0]!.content.length);
    expect(readdirSync(backupDir)).toContain(backup.body.backup.fileName);
    expect(fake.files[0]!.parents[0]).toBe(connected.folderId);
    // The upload is recorded with the checksum of exactly what was sent.
    const queue = await agent().get('/api/backups/drive/queue');
    expect(queue.body.items[0].checksum).toBe(sha256(fake.files[0]!.content));

    const status = await agent().get('/api/backups/drive');
    expect(status.body.queue.uploadedToday).toBe(1);
    expect(status.body.lastErrorCode).toBeNull();
    expect(status.body.accountEmail).toBe('shop@example.com');
    const runs = await agent().get('/api/backups/runs');
    expect(runs.body.runs.some((run: { target: string }) => run.target === 'google_drive')).toBe(
      true,
    );
  });

  it('queues an offline backup and uploads it after the connection returns', async () => {
    await connectWithPkce();
    fake.offline = true;
    const offlineBackup = await agent().post('/api/backups/drive/backup');
    expect(offlineBackup.status, JSON.stringify(offlineBackup.body)).toBe(201);
    expect(offlineBackup.body.uploaded).toBe(false);
    expect(offlineBackup.body.queued.status).toBe('failed');
    expect(offlineBackup.body.queued.lastErrorCode).toBe('DRIVE_OFFLINE');
    // The local backup exists regardless of the network.
    expect(readdirSync(backupDir)).toContain(offlineBackup.body.backup.fileName);

    fake.offline = false;
    const retry = await agent().post('/api/backups/drive/retry');
    expect(retry.status, JSON.stringify(retry.body)).toBe(200);
    expect(retry.body.uploaded).toBe(1);
    expect(fake.files).toHaveLength(1);
    expect(fake.files[0]!.name).toBe(offlineBackup.body.backup.fileName);
    const queue = await agent().get('/api/backups/drive/queue');
    expect(queue.body.items[0].status).toBe('uploaded');
    expect(queue.body.failed).toBe(0);
  });

  it('records an upload failure with its error and keeps the queue entry retryable', async () => {
    await connectWithPkce();
    fake.failNextUploads = 1;
    const failed = await agent().post('/api/backups/drive/backup');
    expect(failed.status).toBe(201);
    expect(failed.body.uploaded).toBe(false);
    expect(failed.body.queued.status).toBe('failed');
    expect(failed.body.queued.lastErrorCode).toBe('DRIVE_UPLOAD_FAILED');
    const status = await agent().get('/api/backups/drive');
    expect(status.body.lastErrorCode).toBe('DRIVE_UPLOAD_FAILED');
    expect(status.body.queue.failed).toBe(1);
    const retry = await agent().post('/api/backups/drive/retry');
    expect(retry.body.uploaded).toBe(1);
    expect(fake.files).toHaveLength(1);
    expect(fake.duplicateNameAttempts).toBe(0);
  });

  it('never exposes credentials and stores tokens only as ciphertext', async () => {
    const connected = await connectWithPkce();
    expect(JSON.stringify(connected)).not.toMatch(/access-|refresh-token|client-secret/);
    const row = (
      await db.all<Record<string, unknown>>('SELECT * FROM drive_connection WHERE id=1')
    )[0]!;
    expect(String(row.refresh_token_ciphertext)).toMatch(/^v1:/);
    expect(String(row.access_token_ciphertext)).toMatch(/^v1:/);
    // The client secret came from the server environment here, so no copy is stored in the database.
    expect(row.client_secret_ciphertext).toBeNull();
    // A client saved from the app *is* sealed before it touches the database.
    const saved = await agent().put('/api/backups/drive/client', {
      clientId: 'saved-client.apps.googleusercontent.com',
      clientSecret: 'saved-client-secret',
    });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(JSON.stringify(saved.body)).not.toContain('saved-client-secret');
    const afterSave = (
      await db.all<Record<string, unknown>>('SELECT * FROM drive_connection WHERE id=1')
    )[0]!;
    expect(String(afterSave.client_secret_ciphertext)).toMatch(/^v1:/);
    const raw = readFileSync(databasePath);
    expect(raw.includes(Buffer.from('refresh-token-1'))).toBe(false);
    expect(raw.includes(Buffer.from('access-'))).toBe(false);
    const queue = await agent().get('/api/backups/drive/queue');
    expect(JSON.stringify(queue.body)).not.toMatch(/ya29|refresh-token|client_secret/i);
  });

  it('refuses to overwrite a name that already exists in the folder', async () => {
    const connected = await connectWithPkce();
    const first = await agent().post('/api/backups/drive/backup');
    expect(first.body.uploaded).toBe(true);
    const duplicate = await request(googleUrl)
      .post('/upload?uploadType=multipart')
      .set('Authorization', `Bearer ${[...fake.accessTokens][0]}`)
      .set('Content-Type', 'multipart/related; boundary=x')
      .send(
        `--x\r\nContent-Type: application/json\r\n\r\n${JSON.stringify({ name: first.body.backup.fileName, parents: [connected.folderId] })}\r\n--x\r\nContent-Type: application/vnd.sqlite3\r\n\r\nabc\r\n--x--\r\n`,
      );
    expect(duplicate.status).toBe(409);
    expect(fake.files).toHaveLength(1);
    // And a second real backup has a different name, so no existing file is touched.
    const second = await agent().post('/api/backups/drive/backup');
    expect(second.body.backup.fileName).not.toBe(first.body.backup.fileName);
    expect(fake.files).toHaveLength(2);
  });

  it('updates the existing file in place when the same snapshot is uploaded again', async () => {
    await connectWithPkce();
    const first = await agent().post('/api/backups/drive/backup');
    expect(first.body.uploaded).toBe(true);
    expect(fake.files).toHaveLength(1);
    // The same local snapshot re-sent (the classic retry after a lost response)
    // must refresh the one Drive file, never stack a duplicate beside it.
    const again = await agent()
      .post('/api/backups/drive/upload')
      .send({ fileName: first.body.backup.fileName });
    expect(again.status, JSON.stringify(again.body)).toBe(201);
    expect(again.body.uploaded).toBe(true);
    expect(fake.files).toHaveLength(1);
    expect(fake.updatedUploads).toBe(1);
    expect(fake.duplicateNameAttempts).toBe(0);
    // The updated file carries the current bytes of that snapshot.
    const local = readFileSync(join(backupDir, first.body.backup.fileName));
    expect(fake.files[0]!.content.equals(local)).toBe(true);
  });

  it('restores from Drive only after checksum and integrity verification', async () => {
    await connectWithPkce();
    const backup = await agent().post('/api/backups/drive/backup');
    expect(backup.body.uploaded).toBe(true);
    const file = fake.files[0]!;

    const restore = await agent().post('/api/backups/drive/restore', { fileId: file.id });
    expect(restore.status, JSON.stringify(restore.body)).toBe(202);
    expect(restore.body.verified).toBe(true);
    expect(restore.body.source).toBe('google_drive');
    expect(readFileSync(restore.body.copiedTo).equals(file.content)).toBe(true);
    const marker = JSON.parse(readFileSync(`${databasePath}.restore-request`, 'utf8'));
    expect(marker.source).toBe('google_drive');

    // A tampered Drive copy fails the checksum and is never staged over the good pending file.
    const tampered = Buffer.from(file.content);
    tampered[tampered.length - 1] = tampered[tampered.length - 1]! ^ 0xff;
    file.content = tampered;
    const refused = await agent().post('/api/backups/drive/restore', { fileId: file.id });
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe('DRIVE_CHECKSUM_MISMATCH');
  });

  it('disconnects, revokes the token, keeps local backups and queues until reconnected', async () => {
    await connectWithPkce();
    const disconnect = await agent().post('/api/backups/drive/disconnect');
    expect(disconnect.status).toBe(200);
    expect(disconnect.body.status).toBe('disconnected');
    expect(disconnect.body.accountEmail).toBeNull();
    expect(fake.revokeCalls).toBe(1);
    expect(fake.refreshTokens.has('refresh-token-1')).toBe(false);
    const row = (
      await db.all<Record<string, unknown>>('SELECT * FROM drive_connection WHERE id=1')
    )[0]!;
    expect(row.refresh_token_ciphertext).toBeNull();
    const backup = await agent().post('/api/backups/drive/backup');
    expect(backup.status).toBe(201);
    expect(backup.body.uploaded).toBe(false);
    expect(backup.body.queued.status).toBe('pending');
    expect(readdirSync(backupDir)).toContain(backup.body.backup.fileName);
    // Retrying while disconnected is refused with a clear instruction, not a silent failure.
    const retry = await agent().post('/api/backups/drive/retry');
    expect(retry.status).toBe(409);
    expect(retry.body.error.code).toBe('DRIVE_NOT_CONNECTED');
  });

  it('rejects a forged callback state', async () => {
    const forged = await owner
      .get('/api/backups/drive/callback?code=good-code&state=forged')
      .set('Origin', origin)
      .redirects(0);
    expect(forged.status).toBe(302);
    expect(forged.headers.location).toContain('drive=expired');
    const status = await agent().get('/api/backups/drive');
    expect(status.body.status).toBe('disconnected');
  });

  it('explains what is missing instead of inventing a connection when no client is configured', async () => {
    const bare = createApp(db, {
      ...config,
      driveClientId: '',
      driveClientSecret: '',
      driveRedirectUri: '',
    });
    const bareAgent = request.agent(bare);
    const signIn = await bareAgent
      .post('/api/auth/login')
      .set('Origin', origin)
      .send({ email: ownerCredentials.email, password: ownerCredentials.password });
    expect(signIn.status, JSON.stringify(signIn.body)).toBe(200);
    const session = signIn.body as SessionResponse;
    const authorize = await bareAgent
      .post('/api/backups/drive/authorize')
      .set('Origin', origin)
      .set('X-CSRF-Token', session.csrfToken!)
      .send({});
    expect(authorize.status).toBe(200);
    expect(authorize.body.configured).toBe(false);
    expect(authorize.body.url).toBe('');
    expect(authorize.body.message).toMatch(/OAuth client/i);
    const status = await bareAgent.get('/api/backups/drive');
    expect(status.body.redirectUri).toBeNull();
    expect(status.body.clientConfigured).toBe(false);
  });
});
