import { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Cloud,
  CloudOff,
  ExternalLink,
  FolderOpen,
  KeyRound,
  LoaderCircle,
  Play,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Trash2,
  UploadCloud,
  WifiOff,
} from 'lucide-react';
import type { DriveQueueView, DriveStatusView, DriveBackupResult } from '@medimart/shared';
import { useApp } from '../lib/context';
import { errorMessage } from '../lib/api';
import { Button, FormError, Modal } from '../components/ui';
import { ConfirmDialog } from './inventory/shared';
import { formatDateTime, useAsync } from './inventory/lib';

/**
 * Google Drive backup card (Backup & Sync → Google Drive).
 *
 * The card tells the truth about state at all times:
 *   - it never says "connected" unless the server completed a real authorization and folder check;
 *   - a queued upload is shown as queued, with its reason, rather than as a success;
 *   - every credential action says where the secret goes (Google) and what MediMart keeps (an
 *     encrypted token it can revoke).
 */

type DriveFile = {
  id: string;
  name: string;
  sizeBytes: number | null;
  createdAt: string | null;
  isManifest: boolean;
};

const bytes = (value: number | null) => {
  if (value === null || Number.isNaN(value)) return '—';
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
};

const statusLabel: Record<string, string> = {
  pending: 'Waiting for internet',
  uploading: 'Uploading',
  uploaded: 'Uploaded',
  failed: 'Needs retry',
  cancelled: 'Cancelled',
};

/** The OAuth callback returns to `/#/backup-sync?drive=<outcome>`. */
function readDriveOutcome(): string | null {
  if (typeof window === 'undefined') return null;
  return new URLSearchParams(window.location.hash.split('?')[1] ?? '').get('drive');
}

/** Removes only MediMart's short-lived outcome code, leaving any other URL state untouched. */
function cleanDriveOutcomeUrl() {
  const hash = window.location.hash;
  const [route, query = ''] = hash.split('?');
  if (!query) return;
  const params = new URLSearchParams(query);
  params.delete('drive');
  const rest = params.toString();
  window.history.replaceState(
    null,
    '',
    `${window.location.pathname}${route}${rest ? `?${rest}` : ''}`,
  );
}

/** Where the single-use handoff ticket is kept for the duration of one connect attempt. */
const DRIVE_TICKET_KEY = 'medimart.drive.ticket';

const OUTCOME_MESSAGE: Record<string, { tone: 'error' | 'success'; text: string }> = {
  connected: {
    tone: 'success',
    text: 'Google Drive connected. MediMart created its own backup folder.',
  },
  denied: { tone: 'error', text: 'Google Drive access was not approved. Nothing was connected.' },
  expired: {
    tone: 'error',
    text: 'That Google sign-in expired or was already used. Start the connection again.',
  },
  signin: { tone: 'error', text: 'Sign in to MediMart first, then connect Google Drive.' },
  failed: { tone: 'error', text: 'Google Drive could not be connected. Try again.' },
};

export function GoogleDriveBackup({ canManage }: { canManage: boolean }) {
  const { api, notify } = useApp();
  // Read once for the first render (a pure read), then drop the code from the address bar so a
  // reload cannot replay a stale message. No state is written from the effect.
  const [outcome] = useState(readDriveOutcome);
  const outcomeMessage = outcome ? OUTCOME_MESSAGE[outcome] : undefined;
  const [reloadNonce, setReloadNonce] = useState(0);
  const state = useAsync(async () => {
    const [nextStatus, nextQueue] = await Promise.all([
      api.request<DriveStatusView>('/api/backups/drive'),
      api.request<DriveQueueView>('/api/backups/drive/queue'),
    ]);
    // Listing the folder is a live check; a failure here must not hide the connection state.
    const files =
      nextStatus.status === 'connected'
        ? await api
            .request<{ files: DriveFile[] }>('/api/backups/drive/files')
            .then((result) => result.files)
            .catch(() => null)
        : null;
    return { status: nextStatus, queue: nextQueue, files };
  }, [api, reloadNonce]);
  const status = state.data?.status ?? null;
  const queue = state.data?.queue ?? null;
  const files = state.data?.files ?? null;
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(
    outcomeMessage?.tone === 'error' ? outcomeMessage.text : null,
  );
  const [notice, setNotice] = useState<string | null>(
    outcomeMessage?.tone === 'success' ? outcomeMessage.text : null,
  );
  const [setupOpen, setSetupOpen] = useState(false);
  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  const [disconnectOpen, setDisconnectOpen] = useState(false);
  const [restoreFile, setRestoreFile] = useState<DriveFile | null>(null);
  const [intervalHours, setIntervalHours] = useState(24);
  const [automatic, setAutomatic] = useState(false);
  /** True while waiting for a consent tab that this window cannot read (desktop handoff). */
  const [awaitingDrive, setAwaitingDrive] = useState(false);
  /** The consent address to show when no tab could be opened for the owner. */
  const [manualUrl, setManualUrl] = useState<string | null>(null);

  // The schedule controls mirror the server's saved values whenever a load finishes.
  const [syncedSettings, setSyncedSettings] = useState<string | null>(null);
  const settingsKey = status ? `${status.automaticEnabled}:${status.intervalHours}` : null;
  if (settingsKey && settingsKey !== syncedSettings && status) {
    setSyncedSettings(settingsKey);
    setAutomatic(status.automaticEnabled);
    setIntervalHours(status.intervalHours);
  }

  const load = useCallback(() => setReloadNonce((value) => value + 1), []);

  useEffect(() => {
    if (readDriveOutcome()) cleanDriveOutcomeUrl();
    // Run once: the code belongs to this page load only.
  }, []);

  /**
   * Waiting for a consent tab this window cannot read.
   *
   * In the packaged Windows app the shell opens Google in the system browser, so the callback and
   * its `drive=connected` redirect happen where this component cannot see them. The window then
   * asks the server directly: the status flips to connected as soon as the exchange succeeds, and
   * the ticket disappears once it has been redeemed. Polling stops on success, on the ticket being
   * consumed, or after five minutes of nothing happening.
   */
  useEffect(() => {
    if (!awaitingDrive) return;
    let cancelled = false;
    let attempts = 0;
    const tick = async () => {
      attempts += 1;
      try {
        const next = await api.request<DriveStatusView>('/api/backups/drive');
        if (cancelled) return;
        if (next.status === 'connected') {
          setAwaitingDrive(false);
          setManualUrl(null);
          sessionStorage.removeItem(DRIVE_TICKET_KEY);
          setNotice('Google Drive connected. MediMart created its own backup folder.');
          notify('Google Drive connected.', 'success');
          load();
          return;
        }
      } catch {
        // A transient failure must not end the wait; the next tick tries again.
      }
      if (cancelled) return;
      if (attempts >= 100) {
        setAwaitingDrive(false);
        sessionStorage.removeItem(DRIVE_TICKET_KEY);
        setError(
          'No confirmation arrived from Google. Finish the consent in the browser tab, or start again.',
        );
        return;
      }
      timer = window.setTimeout(() => void tick(), 3000);
    };
    let timer = window.setTimeout(() => void tick(), 2500);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
    // `load`/`notify` are stable for the lifetime of this card.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [awaitingDrive, api]);

  const connected = status?.status === 'connected';
  /** The account itself needs re-authorizing; anything else is a transient failure. */
  const authExpired = /AUTHORIZ|EXPIRED|REVOK|INVALID_GRANT/i.test(status?.lastErrorCode ?? '');
  const uploadingCount = status?.queue.uploading ?? 0;
  const waitingCount = (status?.queue.pending ?? 0) + (status?.queue.failed ?? 0);
  const needsAttention = connected && Boolean(status?.lastErrorCode);

  /*
   * Live truth without the owner clicking Refresh: while a stream is in flight the queue
   * refreshes every two seconds so the progress bar moves; while something waits or the
   * account needs attention it refreshes slowly, so a scheduled retry or a completed
   * reconnect clears itself.
   */
  useEffect(() => {
    if (uploadingCount > 0) {
      const timer = window.setInterval(() => load(), 2000);
      return () => window.clearInterval(timer);
    }
    if (waitingCount > 0 || needsAttention) {
      const timer = window.setInterval(() => load(), 15000);
      return () => window.clearInterval(timer);
    }
    return undefined;
  }, [uploadingCount, waitingCount, needsAttention, load]);

  async function run(key: string, work: () => Promise<void>) {
    setBusy(key);
    setError(null);
    setNotice(null);
    try {
      await work();
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(null);
    }
  }

  async function connect() {
    await run('connect', async () => {
      if (!status?.clientConfigured) {
        setSetupOpen(true);
        return;
      }
      const result = await api.request<{
        url: string;
        configured: boolean;
        message: string;
        ticket?: string;
      }>('/api/backups/drive/authorize', 'POST', {});
      if (!result.configured || !result.url) {
        setSetupOpen(true);
        setNotice(result.message);
        return;
      }
      // A full navigation, not a popup: Google must show its own account chooser in a top-level
      // context, and the browser must be able to show the address bar for the consent screen.
      if (result.ticket) {
        // The Windows shell hands any non-loopback URL to the system browser, and the consent page
        // then finishes in a browser with no MediMart session. Remember the single-use ticket so
        // this window can ask the server what happened when it comes back, instead of watching a
        // browser tab it cannot read.
        sessionStorage.setItem(DRIVE_TICKET_KEY, result.ticket);
        const opened = window.open(result.url, '_blank', 'noopener,noreferrer');
        if (opened) {
          setNotice(
            'Finish the Google sign-in in the browser tab that just opened. This window will confirm it automatically.',
          );
          setAwaitingDrive(true);
          return;
        }
        // The window refused to open a tab (or a popup blocker did). Say so plainly instead of
        // turning Connect into a no-op, and keep the ticket so a manual visit still completes.
        setNotice(
          'Your browser blocked the Google sign-in tab. Open the address below in any browser, sign in, and approve; this window will confirm it automatically.',
        );
        setManualUrl(result.url);
        setAwaitingDrive(true);
        return;
      }
      window.location.assign(result.url);
    });
  }

  async function saveClient() {
    await run('client', async () => {
      await api.request<DriveStatusView>('/api/backups/drive/client', 'PUT', {
        clientId,
        clientSecret,
      });
      setClientSecret('');
      load();
      setSetupOpen(false);
      notify('Google OAuth client saved. Now connect your account.', 'success');
    });
  }

  async function backupNow() {
    await run('backup', async () => {
      const result = await api.request<DriveBackupResult>('/api/backups/drive/backup', 'POST', {});
      setNotice(result.message);
      notify(
        result.uploaded
          ? `Backup ${result.backup.fileName} uploaded to Google Drive.`
          : 'Backup saved on this computer and queued for Google Drive.',
        result.uploaded ? 'success' : 'info',
      );
      await load();
    });
  }

  async function retry(queueId?: string) {
    await run(queueId ? `retry-${queueId}` : 'retry', async () => {
      const result = await api.request<{ attempted: number; uploaded: number; remaining: number }>(
        '/api/backups/drive/retry',
        'POST',
        queueId ? { queueId } : {},
      );
      setNotice(
        result.uploaded > 0
          ? `${result.uploaded} queued backup(s) uploaded. ${result.remaining} still waiting.`
          : `Nothing could be uploaded yet. ${result.remaining} backup(s) stay queued and will retry automatically.`,
      );
      await load();
    });
  }

  async function saveSchedule(nextAutomatic: boolean, nextInterval: number) {
    await run('schedule', async () => {
      await api.request<DriveStatusView>('/api/backups/drive/settings', 'PUT', {
        automaticEnabled: nextAutomatic,
        intervalHours: nextInterval,
      });
      setAutomatic(nextAutomatic);
      setIntervalHours(nextInterval);
      load();
      notify('Google Drive schedule saved.', 'success');
    });
  }

  async function disconnect() {
    await run('disconnect', async () => {
      await api.request<DriveStatusView>('/api/backups/drive/disconnect', 'POST', {});
      setDisconnectOpen(false);
      notify('Google Drive disconnected. Local backups are untouched.', 'success');
      await load();
    });
  }

  async function restore() {
    if (!restoreFile) return;
    await run('restore', async () => {
      await api.request('/api/backups/drive/restore', 'POST', { fileId: restoreFile.id });
      setRestoreFile(null);
      notify(
        'Restore prepared from Google Drive. Close MediMart and start it again to complete it; a safety copy of the current database is kept.',
        'info',
      );
    });
  }

  if (state.loading && !state.data)
    return (
      <section className="card drive-card">
        <div className="drive-loading">
          <LoaderCircle size={18} className="spin" /> Reading Google Drive status…
        </div>
      </section>
    );

  const queueItems = queue?.items ?? [];

  return (
    <section className={`card drive-card ${connected ? 'is-connected' : ''}`}>
      <header className="backup-card-head">
        <span className={`health-section-icon ${connected ? 'tone-emerald' : 'tone-violet'}`}>
          {connected ? <Cloud size={20} /> : <CloudOff size={20} />}
        </span>
        <div className="backup-head-copy">
          <div className="backup-title-row">
            <h2>Google Drive backup</h2>
            <span
              className={`mm-pill-badge ${connected ? 'mm-pill-emerald' : 'mm-pill-amber'}`}
              aria-live="polite"
            >
              {connected ? 'Connected' : 'Not connected'}
            </span>
            {status && status.queue.uploading > 0 && (
              <span className="mm-pill-badge mm-pill-violet" aria-live="polite">
                Uploading {status.queue.uploading}…
              </span>
            )}
            {status && status.queue.pending + status.queue.failed > 0 && (
              <span className="mm-pill-badge mm-pill-amber">
                {status.queue.pending + status.queue.failed} waiting to upload
              </span>
            )}
          </div>
          <p>
            An optional second copy of the same verified snapshot, kept in a MediMart folder in your
            own Google Drive. Local, USB and offline backups keep working exactly as before.
          </p>
        </div>
      </header>

      <FormError message={error ?? state.error} />
      {notice && (
        <div className="drive-notice" role="status">
          <CheckCircle2 size={15} />
          <span>{notice}</span>
        </div>
      )}
      {connected && status?.lastErrorCode && (
        <div className="drive-reconnect" role="alert">
          <AlertTriangle size={16} />
          <div className="drive-reconnect-copy">
            <strong>
              {authExpired
                ? 'Google Drive needs to be reconnected.'
                : 'The last Google Drive operation did not finish.'}
            </strong>
            <span>{status.lastErrorMessage ?? status.lastErrorCode}</span>
            <span className="small">
              Nothing was lost: every snapshot stays on this computer, and queued uploads resume
              as soon as {authExpired ? 'the account is reconnected' : 'the connection returns'}.
            </span>
          </div>
          {canManage && (
            <Button
              variant="secondary"
              busy={busy === (authExpired ? 'connect' : 'retry')}
              disabled={busy !== null}
              onClick={() => (authExpired ? void connect() : void retry())}
            >
              {authExpired ? <RotateCcw size={14} /> : <RefreshCw size={14} />}
              {authExpired ? 'Reconnect' : 'Retry now'}
            </Button>
          )}
        </div>
      )}
      {manualUrl && !connected && (
        <div className="drive-manual" role="group" aria-label="Open Google sign-in manually">
          <p className="small muted">
            Copy this address into any browser on this computer. It expires in 15 minutes and works
            only once.
          </p>
          <div className="drive-manual-row">
            <input
              className="input"
              readOnly
              value={manualUrl}
              onFocus={(event) => event.target.select()}
            />
            <Button
              variant="secondary"
              onClick={() => {
                void navigator.clipboard?.writeText(manualUrl).catch(() => undefined);
              }}
            >
              Copy
            </Button>
          </div>
          <Button
            variant="ghost"
            onClick={() => {
              setManualUrl(null);
              setAwaitingDrive(false);
            }}
          >
            Cancel
          </Button>
        </div>
      )}

      {!connected ? (
        <div className="drive-connect">
          <div className="drive-connect-copy">
            <h3>Connect your Google account</h3>
            <p>
              You sign in on Google’s own page and approve access only to MediMart’s backup folder.
              MediMart never receives your Google password, and the permission it keeps is a single,
              revocable token stored encrypted on this computer.
            </p>
            <ul className="drive-points">
              <li>
                <ShieldCheck size={14} /> Stores the token AES-256 encrypted; never shows it in the
                app or its logs.
              </li>
              <li>
                <FolderOpen size={14} /> Creates one folder, “MediMart Backups”, and never touches
                anything else in your Drive.
              </li>
              <li>
                <WifiOff size={14} /> Works while you are offline: backups wait and upload when the
                internet returns.
              </li>
            </ul>
          </div>
          <div className="drive-connect-actions">
            <Button onClick={() => void connect()} busy={busy === 'connect'} disabled={!canManage}>
              <Cloud size={16} /> Connect Google Drive
            </Button>
            {canManage && (
              <Button
                variant="secondary"
                onClick={() => setSetupOpen(true)}
                disabled={busy !== null}
              >
                <KeyRound size={15} /> Setup instructions
              </Button>
            )}
            {!canManage && (
              <p className="small muted">An owner or administrator can connect this backup.</p>
            )}
          </div>
        </div>
      ) : (
        <>
          <div className="drive-connected-strip">
            <div className="drive-account">
              <span className="drive-account-badge">G</span>
              <div>
                <strong>{status?.accountName || status?.accountEmail || 'Google account'}</strong>
                <span>{status?.accountEmail}</span>
              </div>
            </div>
            <dl className="drive-meta">
              <div>
                <dt>Folder</dt>
                <dd>
                  <FolderOpen size={13} /> {status?.folderName}
                </dd>
              </div>
              <div>
                <dt>Connected</dt>
                <dd>{status?.connectedAt ? formatDateTime(status.connectedAt) : '—'}</dd>
              </div>
              <div>
                <dt>Last upload</dt>
                <dd>
                  {status?.queue.lastUploadedAt
                    ? formatDateTime(status.queue.lastUploadedAt)
                    : 'Nothing uploaded yet'}
                </dd>
              </div>
              <div>
                <dt>Uploaded today</dt>
                <dd>{status?.queue.uploadedToday ?? 0}</dd>
              </div>
            </dl>
          </div>

          <div className="drive-actions">
            <Button
              onClick={() => void backupNow()}
              busy={busy === 'backup'}
              disabled={!canManage || busy !== null}
            >
              <UploadCloud size={16} /> Backup now
            </Button>
            <Button
              variant="secondary"
              onClick={() => void retry()}
              busy={busy === 'retry'}
              disabled={
                !canManage || busy !== null || (queue?.pending ?? 0) + (queue?.failed ?? 0) === 0
              }
            >
              <RefreshCw size={15} /> Retry queued uploads
            </Button>
            <Button variant="secondary" onClick={() => void load()} disabled={busy !== null}>
              <RefreshCw size={15} /> Refresh
            </Button>
            <Button
              variant="ghost"
              onClick={() => setDisconnectOpen(true)}
              disabled={!canManage || busy !== null}
            >
              <Trash2 size={15} /> Disconnect
            </Button>
          </div>

          <div className="drive-schedule">
            <label className="drive-toggle">
              <input
                type="checkbox"
                checked={automatic}
                disabled={!canManage || busy !== null}
                onChange={(event) => void saveSchedule(event.target.checked, intervalHours)}
              />
              <span>
                Automatic Google Drive backup
                <small>
                  {automatic
                    ? `Every ${intervalHours} hours. A queued upload is also retried every 15 minutes.`
                    : 'Off — use “Backup now”, or the local schedule above.'}
                </small>
              </span>
            </label>
            <label className="drive-interval">
              Every
              <select
                value={intervalHours}
                disabled={!canManage || busy !== null || !automatic}
                onChange={(event) => void saveSchedule(automatic, Number(event.target.value))}
              >
                {[1, 3, 6, 12, 24, 48, 72, 168].map((hours) => (
                  <option key={hours} value={hours}>
                    {hours} {hours === 1 ? 'hour' : 'hours'}
                  </option>
                ))}
              </select>
            </label>
          </div>
        </>
      )}

      {(queueItems.length > 0 || (status && status.queue.failed > 0)) && (
        <div className="drive-queue">
          <div className="drive-queue-head">
            <h3>Upload queue</h3>
            <span className="small muted">
              A backup is written on this computer first, then queued here until Google confirms it.
              Nothing is ever overwritten in Drive.
            </span>
          </div>
          <div className="table-scroll">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Snapshot</th>
                  <th>Status</th>
                  <th className="numeric">Attempts</th>
                  <th>Queued</th>
                  <th>Detail</th>
                  <th aria-label="Actions" />
                </tr>
              </thead>
              <tbody>
                {queueItems.map((item) => (
                  <tr key={item.id}>
                    <td>
                      <span className="table-primary">{item.backupFileName}</span>
                      <small className="drive-size">{bytes(item.sizeBytes)}</small>
                    </td>
                    <td>
                      <span className={`drive-status is-${item.status}`}>
                        {statusLabel[item.status] ?? item.status}
                      </span>
                    </td>
                    <td className="numeric">{item.attempts}</td>
                    <td>{formatDateTime(item.queuedAt)}</td>
                    <td className="drive-detail">
                      {item.status === 'uploading' && item.progress ? (
                        <>
                          <div
                            className="drive-progress"
                            role="progressbar"
                            aria-label={`Uploading ${item.backupFileName}`}
                            aria-valuenow={item.progress.percent}
                            aria-valuemin={0}
                            aria-valuemax={100}
                          >
                            <span style={{ width: `${item.progress.percent}%` }} />
                          </div>
                          <small className="drive-progress-text">
                            {bytes(item.progress.sentBytes)} of {bytes(item.progress.totalBytes)} ·{' '}
                            {item.progress.percent}%
                          </small>
                        </>
                      ) : item.status === 'uploading' ? (
                        <small className="drive-progress-text">Starting upload…</small>
                      ) : item.status === 'uploaded' ? (
                        `In MediMart Backups · ${item.uploadedAt ? formatDateTime(item.uploadedAt) : ''}`
                      ) : (
                        (item.lastErrorMessage ?? '—')
                      )}
                    </td>
                    <td>
                      {(item.status === 'failed' || item.status === 'pending') &&
                        canManage &&
                        connected && (
                          <button
                            type="button"
                            className="text-link"
                            disabled={busy !== null}
                            onClick={() => void retry(item.id)}
                          >
                            Retry
                          </button>
                        )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {connected && files && files.length > 0 && (
        <div className="drive-files">
          <h3>In your MediMart folder</h3>
          <p className="small muted">
            Read back from Google Drive. Restoring prepares the file and completes at the next
            start.
          </p>
          <ul className="drive-file-list">
            {files
              .filter((file) => !file.isManifest)
              .slice(0, 8)
              .map((file) => (
                <li key={file.id}>
                  <span className="drive-file-icon">
                    <FolderOpen size={15} />
                  </span>
                  <span className="drive-file-name">{file.name}</span>
                  <span className="drive-file-size">{bytes(file.sizeBytes)}</span>
                  <span className="drive-file-date">
                    {file.createdAt ? formatDateTime(file.createdAt) : ''}
                  </span>
                  {canManage && (
                    <Button variant="ghost" onClick={() => setRestoreFile(file)}>
                      <RotateCcw size={14} /> Restore
                    </Button>
                  )}
                </li>
              ))}
          </ul>
        </div>
      )}

      {connected && files === null && (
        <p className="drive-offline-note">
          <AlertTriangle size={15} /> The folder could not be read from Google Drive right now.
          Backups are queued locally and will upload when the connection returns.
        </p>
      )}

      <Modal open={setupOpen} onClose={() => setSetupOpen(false)} title="Connect Google Drive">
        <div className="drive-setup">
          <p>
            Google requires each installation to identify itself with an OAuth client you create in
            your own Google Cloud project. This is free, takes about five minutes, and only has to
            be done once.
          </p>
          <ol className="drive-setup-steps">
            <li>
              <strong>Create the client.</strong> In Google Cloud Console open{' '}
              <em>APIs &amp; Services → Credentials</em>, choose{' '}
              <em>Create credentials → OAuth client ID</em>, and pick the platform{' '}
              <em>Web application</em> (or <em>Desktop app</em>).
            </li>
            <li>
              <strong>Enable the Drive API.</strong> In <em>APIs &amp; Services → Library</em>,
              enable <em>Google Drive API</em>.
            </li>
            <li>
              <strong>Add the redirect URI.</strong> Copy this exact address into{' '}
              <em>Authorised redirect URIs</em>:
              <code className="drive-redirect">
                {status?.redirectUri ?? 'Not configured on the server'}
              </code>
              {!status?.redirectUriReady && (
                <span className="drive-setup-warning">
                  The server has no GOOGLE_DRIVE_REDIRECT_URI set, so Google has nothing to return
                  to. Add it to the server’s .env (see docs/GOOGLE_DRIVE.md) and restart MediMart.
                </span>
              )}
            </li>
            <li>
              <strong>Paste the client ID and secret below.</strong> They are stored encrypted and
              never shown again.
            </li>
          </ol>
          <p className="small muted">
            MediMart asks only for <code>drive.file</code>: it can see and manage files it creates,
            nothing else in your Drive. You can revoke access at any time at
            myaccount.google.com/permissions.
            <a
              className="text-link"
              href="https://console.cloud.google.com/apis/credentials"
              target="_blank"
              rel="noreferrer noopener"
            >
              {' '}
              Open Google Cloud Console <ExternalLink size={12} />
            </a>
          </p>
          {canManage && (
            <form
              className="drive-setup-form"
              onSubmit={(event) => {
                event.preventDefault();
                void saveClient();
              }}
            >
              <label className="field-label">
                OAuth client ID
                <input
                  className="input"
                  value={clientId}
                  placeholder="1234567890-abc.apps.googleusercontent.com"
                  autoComplete="off"
                  onChange={(event) => setClientId(event.target.value)}
                  required
                />
              </label>
              <label className="field-label">
                Client secret <small>(leave empty for a public/desktop client)</small>
                <input
                  className="input"
                  type="password"
                  value={clientSecret}
                  placeholder="GOCSPX-…"
                  autoComplete="off"
                  onChange={(event) => setClientSecret(event.target.value)}
                />
              </label>
              <Button type="submit" busy={busy === 'client'}>
                <Play size={15} /> Save and connect
              </Button>
            </form>
          )}
        </div>
      </Modal>

      <ConfirmDialog
        open={disconnectOpen}
        title="Disconnect Google Drive?"
        message="MediMart will revoke its access token at Google and forget the saved authorization. Your local backups, and every file already in Google Drive, stay exactly where they are."
        confirmLabel="Disconnect"
        danger
        busy={busy === 'disconnect'}
        onCancel={() => setDisconnectOpen(false)}
        onConfirm={() => void disconnect()}
      />

      <ConfirmDialog
        open={restoreFile !== null}
        title="Restore from Google Drive?"
        message={
          restoreFile
            ? `MediMart will download ${restoreFile.name}, verify its checksum and integrity, and prepare it to replace the current database at the next start. A safety copy of the current database is kept. Nothing is replaced while the application is running.`
            : ''
        }
        confirmLabel="Prepare restore"
        danger
        busy={busy === 'restore'}
        onCancel={() => setRestoreFile(null)}
        onConfirm={() => void restore()}
      />
    </section>
  );
}
