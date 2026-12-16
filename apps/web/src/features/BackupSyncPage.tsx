import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  AlertTriangle,
  ArrowRight,
  CalendarClock,
  CheckCircle2,
  Clock,
  Database,
  DownloadCloud,
  FileCheck2,
  FolderOpen,
  HardDriveDownload,
  Lock,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Smartphone,
  Sparkles,
  UploadCloud,
  Usb,
} from 'lucide-react';
import {
  offlineRecordTypeLabels,
  offlineStatusLabels,
  type BackupSummary,
  type OfflineSummary,
  type Paginated,
  type SyncStatusResponse,
} from '@medimart/shared';
import { useApp } from '../lib/context';
import { errorMessage } from '../lib/api';
import { Badge, Button, FormError, Modal, PageHeading } from '../components/ui';
import { GoogleDriveBackup } from './GoogleDriveBackup';
import { formatDateTime, useAsync } from '../features/inventory/lib';
import {
  ConfirmDialog,
  ErrorBlock,
  Field,
  LoadingBlock,
  StatusBadge,
} from '../features/inventory/shared';
import {
  listLocalOfflineRecords,
  localOfflineSummary,
  offlineAvailable,
  pushOfflineRecords,
  type PushOutcome,
} from '../platform/offline';

type BackupSettings = {
  directory: string;
  automaticEnabled: boolean;
  intervalHours: number;
  retentionCount: number;
  lastRunAt: string | null;
  /** Phase 3 targets. The token itself never leaves the server; `cloudTokenSet` only says one is saved. */
  cloudEnabled: boolean;
  cloudUrl: string | null;
  cloudTokenSet: boolean;
  cloudIntervalHours: number;
  cloudLastRunAt: string | null;
  usbDirectory: string | null;
  usbLastRunAt: string | null;
};

/** One removable drive as the destination picker shows it (from GET /api/backups/usb/drives). */
type UsbDriveOption = {
  id: string;
  path: string;
  label: string;
  freeBytes: number;
  totalBytes: number;
  source: string;
};

type BackupRun = {
  id: string;
  target: 'local' | 'cloud' | 'usb';
  kind: 'manual' | 'automatic';
  status: 'completed' | 'failed';
  fileName: string | null;
  sizeBytes: number | null;
  verified: boolean;
  errorCode: string | null;
  errorMessage: string | null;
  startedAt: string;
  finishedAt: string | null;
};

type BackupList = {
  directory: string;
  defaultDirectory: string;
  settings: BackupSettings;
  items: BackupSummary[];
};

type RecordSummary = {
  operationId: string;
  recordType: keyof typeof offlineRecordTypeLabels;
  deviceId: string;
  clientDate: string;
  status: 'pending' | 'applied' | 'rejected' | 'conflict';
  reference: string | null;
  receiptNumber: string | null;
  message: string | null;
  attempts: number;
  createdAt: string;
  appliedAt: string | null;
};

const recordStatusLabel = (status: RecordSummary['status']) =>
  offlineStatusLabels[
    status === 'applied' ? 'synced' : (status as keyof typeof offlineStatusLabels)
  ];

function bytes(value: number) {
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / 1024 / 1024).toFixed(2)} MB`;
}

export function BackupSyncPage() {
  const { api, runtime, user, notify, refresh } = useApp();
  const native = offlineAvailable(runtime);

  const [nonce, setNonce] = useState(0);
  const reload = useCallback(() => setNonce((value) => value + 1), []);

  /**
   * Deployment data is read with `useAsync`, which keeps request state derived from the request
   * key instead of assigning it inside an effect. Partial failures are tolerated: a browser that
   * cannot reach the server still shows backup history when that request succeeds.
   */
  const state = useAsync(async () => {
    const results = await Promise.allSettled([
      api.request<SyncStatusResponse>('/api/sync/status'),
      api.request<OfflineSummary>('/api/sync/summary'),
      api.request<Paginated<RecordSummary>>('/api/sync/records?pageSize=25'),
      api.request<BackupList>('/api/backups'),
      api.request<{ runs: BackupRun[] }>('/api/backups/runs'),
      native ? listLocalOfflineRecords(runtime, 25) : Promise.resolve([]),
      native ? localOfflineSummary(runtime) : Promise.resolve(null),
    ]);
    return {
      status: results[0].status === 'fulfilled' ? results[0].value : null,
      summary: results[1].status === 'fulfilled' ? results[1].value : null,
      records: results[2].status === 'fulfilled' ? results[2].value.items : [],
      backups: results[3].status === 'fulfilled' ? results[3].value : null,
      runs: results[4].status === 'fulfilled' ? results[4].value.runs : [],
      local: results[5].status === 'fulfilled' ? results[5].value : [],
      localSummary: results[6].status === 'fulfilled' ? results[6].value : null,
      failure: results.find((result) => result.status === 'rejected') as
        PromiseRejectedResult | undefined,
    };
  }, [nonce, native, runtime, api]);
  const status = state.data?.status ?? null;
  const summary = state.data?.summary ?? null;
  const records = state.data?.records ?? [];
  const backups = state.data?.backups ?? null;
  const runs = state.data?.runs ?? [];
  const local = state.data?.local ?? [];
  const localSummary = state.data?.localSummary ?? null;
  const load = async () => reload();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<PushOutcome | null>(null);
  const [restoreTarget, setRestoreTarget] = useState<BackupSummary | null>(null);
  /** Phase 3: restore straight from the USB set or the configured cloud address. */
  const [externalRestore, setExternalRestore] = useState<'usb' | 'cloud' | null>(null);
  /*
   * Phase 3 target forms hold only what the operator has actually edited (null = not edited
   * yet), so the displayed value is derived from the loaded settings without an effect that
   * writes state. The token is never round-tripped from the server.
   */
  const [cloudDraft, setCloudDraft] = useState<{
    enabled: boolean | null;
    url: string | null;
    token: string;
    intervalHours: number | null;
  }>({ enabled: null, url: null, token: '', intervalHours: null });
  const [usbDirectoryEdit, setUsbDirectoryEdit] = useState<string | null>(null);
  const cloudEnabled = cloudDraft.enabled ?? backups?.settings.cloudEnabled ?? false;
  const cloudUrl = cloudDraft.url ?? backups?.settings.cloudUrl ?? '';
  const cloudIntervalHours = cloudDraft.intervalHours ?? backups?.settings.cloudIntervalHours ?? 24;
  const usbDirectory = usbDirectoryEdit ?? backups?.settings.usbDirectory ?? '';
  /*
   * Detected removable drives for the destination picker. The server scans on demand so an
   * unplugged drive disappears from the list instead of lingering as a stale target, and a
   * permission or scan failure degrades to a plain message — the typed path still works.
   */
  const [usbDrives, setUsbDrives] = useState<UsbDriveOption[] | null>(null);
  const [usbDrivesError, setUsbDrivesError] = useState<string | null>(null);
  const [usbScanBusy, setUsbScanBusy] = useState(false);
  /** The safe-removal note from the last successful USB run, kept visible until the next one. */
  const [usbOutcome, setUsbOutcome] = useState<string | null>(null);
  const loadUsbDrives = useCallback(async () => {
    try {
      const result = await api.request<{ platform: string; drives: UsbDriveOption[] }>(
        '/api/backups/usb/drives',
      );
      setUsbDrives(result.drives);
      setUsbDrivesError(null);
    } catch (caught) {
      setUsbDrivesError(errorMessage(caught));
    } finally {
      setUsbScanBusy(false);
    }
  }, [api]);
  // The initial scan runs silently; only the Scan button shows its own busy state.
  // Settles in promise callbacks (like useAsync) so no state is written during the effect itself.
  useEffect(() => {
    let active = true;
    void api
      .request<{ platform: string; drives: UsbDriveOption[] }>('/api/backups/usb/drives')
      .then(
        (result) => {
          if (!active) return;
          setUsbDrives(result.drives);
          setUsbDrivesError(null);
        },
        (caught: unknown) => {
          if (active) setUsbDrivesError(errorMessage(caught));
        },
      )
      .finally(() => {
        if (active) setUsbScanBusy(false);
      });
    return () => {
      active = false;
    };
  }, [api]);
  /** The drive the current path sits on, so the picker and the free-space line agree. */
  const selectedUsbDrive =
    usbDrives?.find(
      (drive) =>
        usbDirectory === drive.path ||
        usbDirectory.startsWith(`${drive.path}/`) ||
        usbDirectory.startsWith(`${drive.path}\\`),
    ) ?? null;
  const [verifyResult, setVerifyResult] = useState<{
    fileName: string;
    ok: boolean;
    detail: string;
  } | null>(null);

  async function synchronize() {
    setBusy('sync');
    setOutcome(null);
    try {
      const result = await pushOfflineRecords(runtime, api);
      setOutcome(result);
      await load();
      notify(
        result.sent === 0
          ? 'Nothing is waiting to synchronize.'
          : `${result.applied + result.duplicates} record(s) confirmed by the shop computer.`,
        'success',
      );
      await refresh();
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(null);
    }
  }

  async function createBackup() {
    setBusy('backup');
    try {
      const created = await api.request<BackupSummary>('/api/backups', 'POST', {});
      notify(
        created.verified
          ? `Backup ${created.fileName} written and verified.`
          : 'A backup was written but its verification reported a problem. Check the list.',
        created.verified ? 'success' : 'error',
      );
      await load();
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(null);
    }
  }

  async function verify(fileName: string) {
    setBusy(`verify-${fileName}`);
    try {
      const result = await api.request<{
        integrityOk: boolean;
        checksumOk: boolean;
        migrationVersion: number;
        tableCounts: Record<string, number>;
      }>(`/api/backups/${encodeURIComponent(fileName)}/verify`);
      const total = Object.values(result.tableCounts).reduce((sum, v) => sum + Math.max(0, v), 0);
      const ok = result.integrityOk && result.checksumOk;
      setVerifyResult({
        fileName,
        ok,
        detail: ok
          ? `Integrity check passed · schema version ${result.migrationVersion} · ${total.toLocaleString()} records`
          : 'This file failed its integrity check. Do not use it to restore.',
      });
      notify(
        ok
          ? `Backup ${fileName} verified intact (${total.toLocaleString()} records).`
          : `Backup ${fileName} failed verification.`,
        ok ? 'success' : 'error',
      );
    } catch (caught) {
      setVerifyResult({ fileName, ok: false, detail: errorMessage(caught) });
    } finally {
      setBusy(null);
    }
  }

  async function confirmRestore() {
    if (!restoreTarget) return;
    setBusy('restore');
    try {
      await api.request('/api/backups/restore', 'POST', { fileName: restoreTarget.fileName });
      notify(
        'Restore prepared. Close MediMart and start it again to complete the restore; a safety copy of the current database is kept.',
        'info',
      );
      setRestoreTarget(null);
      await load();
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(null);
    }
  }

  /**
   * Phase 3: save the cloud and USB targets. The stored token is never echoed back to the
   * browser, so it is only sent when the operator types a new one.
   */
  async function saveTargets() {
    if (!backups) return;
    setBusy('targets');
    setError(null);
    try {
      await api.request('/api/backups/settings', 'PUT', {
        directory: backups.settings.directory,
        automaticEnabled: backups.settings.automaticEnabled,
        intervalHours: backups.settings.intervalHours,
        retentionCount: backups.settings.retentionCount,
        cloudEnabled,
        cloudUrl: cloudUrl.trim(),
        ...(cloudDraft.token.trim() ? { cloudToken: cloudDraft.token.trim() } : {}),
        cloudIntervalHours,
        usbDirectory: usbDirectory.trim(),
      });
      notify('Backup targets saved.', 'success');
      setCloudDraft((current) => ({ ...current, token: '' }));
      await load();
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(null);
    }
  }

  async function runCloudBackup() {
    setBusy('cloud');
    setError(null);
    try {
      const created = await api.request<BackupSummary>('/api/backups/cloud', 'POST', {});
      notify(`Cloud backup uploaded and verified (${bytes(created.sizeBytes)}).`, 'success');
      await load();
    } catch (caught) {
      setError(errorMessage(caught));
      await load();
    } finally {
      setBusy(null);
    }
  }

  async function runUsbBackup() {
    setBusy('usb');
    setError(null);
    setUsbOutcome(null);
    try {
      const created = await api.request<
        BackupSummary & {
          directory: string;
          safeToRemove: boolean;
          driveLabel: string;
          remainingFreeBytes: number | null;
          removalNote: string;
        }
      >('/api/backups/usb', 'POST', usbDirectory.trim() ? { directory: usbDirectory.trim() } : {});
      setUsbOutcome(
        created.safeToRemove
          ? `${created.removalNote} ${created.driveLabel} now has ${bytes(
              created.remainingFreeBytes ?? 0,
            )} free.`
          : `USB backup set updated in place at ${created.directory} (${bytes(created.sizeBytes)}).`,
      );
      notify(
        created.safeToRemove
          ? `USB backup verified on ${created.driveLabel}.`
          : `USB backup set updated in place at ${created.directory} (${bytes(created.sizeBytes)}).`,
        'success',
      );
      await load();
    } catch (caught) {
      setError(errorMessage(caught));
      await load();
    } finally {
      setBusy(null);
    }
  }

  async function confirmExternalRestore() {
    if (!externalRestore) return;
    setBusy('restore');
    setError(null);
    try {
      await api.request(
        '/api/backups/restore',
        'POST',
        externalRestore === 'usb'
          ? { source: 'usb', fileName: 'medimart-usb-backup.sqlite' }
          : { source: 'cloud' },
      );
      notify(
        'Restore prepared from the external copy. Close MediMart and start it again to complete the restore; a safety copy of the current database is kept.',
        'info',
      );
      setExternalRestore(null);
      await load();
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(null);
    }
  }

  const canManage = Boolean(user && user.permissions.includes('sync.manage'));
  const pendingCount = localSummary?.pending ?? status?.pending ?? 0;
  const attentionCount =
    (localSummary?.rejected ?? status?.rejected ?? 0) +
    (localSummary?.conflict ?? status?.conflict ?? 0);
  const syncedTodayCount = summary?.syncedToday ?? 0;
  const verifiedBackupCount = (backups?.items ?? []).filter((b) => b.verified).length;

  const failureMessage = state.data?.failure ? errorMessage(state.data.failure.reason) : null;
  if (state.loading && !state.data)
    return <LoadingBlock label="Reading synchronization and backup status…" />;
  if (!state.data)
    return (
      <ErrorBlock message={state.error ?? 'MediMart could not read this page.'} onRetry={reload} />
    );

  return (
    <div className="backup-workspace">
      <PageHeading
        eyebrow="Administration"
        title="Backup and Sync"
        description="Organized data vault — synchronize offline Android records and maintain checksum-verified SQLite snapshots."
        action={
          <Button variant="secondary" onClick={reload} disabled={busy !== null}>
            <RefreshCw size={15} /> Refresh
          </Button>
        }
      />
      <FormError message={error ?? failureMessage} />

      {/* 1. Top 4-Card KPI Strip for Instant Clarity */}
      <section className="stat-grid" aria-label="Backup and sync status at a glance">
        <div className="stat-card stat-card-emerald">
          <div className="stat-top">
            <span className="stat-icon green">
              <ShieldCheck size={18} />
            </span>
            <div className="stat-label-stack">
              <span className="stat-pillar-tag tone-green">DATA VAULT</span>
              <span className="stat-label">Verified backups</span>
            </div>
          </div>
          <strong className="stat-value">{verifiedBackupCount}</strong>
          <span className="stat-caption">
            {backups?.settings.lastRunAt
              ? `Latest: ${formatDateTime(backups.settings.lastRunAt)}`
              : 'Create your first verified copy'}
          </span>
        </div>

        <div className="stat-card stat-card-teal">
          <div className="stat-top">
            <span className="stat-icon teal">
              <UploadCloud size={18} />
            </span>
            <div className="stat-label-stack">
              <span className="stat-pillar-tag tone-teal">SYNCED TODAY</span>
              <span className="stat-label">Phone records applied</span>
            </div>
          </div>
          <strong className="stat-value">{syncedTodayCount.toLocaleString()}</strong>
          <span className="stat-caption">
            {summary?.lastSyncedAt
              ? `Last sync ${formatDateTime(summary.lastSyncedAt)}`
              : 'Ready for paired Android devices'}
          </span>
        </div>

        <div className="stat-card stat-card-violet">
          <div className="stat-top">
            <span className="stat-icon violet">
              <Clock size={18} />
            </span>
            <div className="stat-label-stack">
              <span className="stat-pillar-tag tone-violet">OUTBOX QUEUE</span>
              <span className="stat-label">Waiting on device</span>
            </div>
          </div>
          <strong className="stat-value">{pendingCount.toLocaleString()}</strong>
          <span className="stat-caption">
            {pendingCount === 0
              ? 'Queue is completely clear'
              : 'Queued safely for central verification'}
          </span>
        </div>

        <div className="stat-card stat-card-coral">
          <div className="stat-top">
            <span className="stat-icon coral">
              <ShieldAlert size={18} />
            </span>
            <div className="stat-label-stack">
              <span className="stat-pillar-tag tone-coral">REVIEW</span>
              <span className="stat-label">Conflicts &amp; rejected</span>
            </div>
          </div>
          <strong className="stat-value">{attentionCount.toLocaleString()}</strong>
          <span className="stat-caption">
            {attentionCount === 0
              ? 'Zero sync conflicts or rejections'
              : 'Inspect device log table below'}
          </span>
        </div>
      </section>

      {/* 2. Two Structured Side-by-Side Operational Cards */}
      <div className="backup-sync-grid">
        <section className="card backup-sync-card mm-card-violet">
          <header className="backup-card-head">
            <span className="health-section-icon tone-violet">
              <Smartphone size={20} />
            </span>
            <div className="backup-head-copy">
              <div className="backup-title-row">
                <h2>Synchronization</h2>
                <span className="mm-pill-badge mm-pill-violet">
                  {native ? 'Android Outbox' : 'Central Hub'}
                </span>
              </div>
              <p>Records kept on phones are verified by the shop computer before they count.</p>
            </div>
          </header>

          {!native && (
            <div className="backup-info-strip tone-violet">
              <Sparkles size={15} />
              <span>
                Offline capture runs on paired Android phones. Here on the shop computer you can
                audit and verify every record phones have pushed.
              </span>
            </div>
          )}

          <dl className="backup-stat-list backup-stat-grid-2x2">
            <div className="backup-stat-tile tone-violet">
              <dt>Waiting on this device</dt>
              <dd>{(localSummary?.pending ?? status?.pending ?? 0).toLocaleString()}</dd>
            </div>
            <div className="backup-stat-tile tone-amber">
              <dt>Needs attention</dt>
              <dd>{(localSummary?.rejected ?? status?.rejected ?? 0).toLocaleString()}</dd>
            </div>
            <div className="backup-stat-tile tone-coral">
              <dt>Conflicts to review</dt>
              <dd>{(localSummary?.conflict ?? status?.conflict ?? 0).toLocaleString()}</dd>
            </div>
            <div className="backup-stat-tile tone-emerald">
              <dt>Synchronized today</dt>
              <dd>{(summary?.syncedToday ?? 0).toLocaleString()}</dd>
            </div>
          </dl>

          {localSummary?.lastError && (
            <p className="small backup-warning">
              <AlertTriangle size={14} /> Latest problem: {localSummary.lastError}
            </p>
          )}
          {summary?.lastError && !localSummary?.lastError && (
            <p className="small backup-warning">
              <AlertTriangle size={14} /> Latest problem: {summary.lastError}
            </p>
          )}

          <div className="backup-card-footer">
            {native ? (
              <>
                <Button
                  onClick={() => void synchronize()}
                  disabled={busy !== null || (localSummary?.pending ?? 0) === 0}
                >
                  <UploadCloud size={15} /> Synchronize now
                </Button>
                <span className="small muted">
                  Last sync:{' '}
                  {summary?.lastSyncedAt
                    ? formatDateTime(summary.lastSyncedAt)
                    : 'not yet recorded'}
                </span>
              </>
            ) : (
              <Link className="text-link" to="/settings?tab=devices">
                Manage paired Android phones <ArrowRight size={14} />
              </Link>
            )}
          </div>

          {outcome && (
            <div className={outcome.offline ? 'backup-outcome warn' : 'backup-outcome'}>
              {outcome.offline ? <AlertTriangle size={16} /> : <CheckCircle2 size={16} />}
              <span>
                {outcome.offline
                  ? 'The shop computer is unreachable. Nothing was sent; records stay safely on this device.'
                  : `Sent ${outcome.sent}: ${outcome.applied} applied, ${outcome.duplicates} already known, ${outcome.rejected} rejected, ${outcome.conflicts} conflict(s).`}
              </span>
            </div>
          )}
        </section>

        <section className="card backup-sync-card mm-card-emerald">
          <header className="backup-card-head">
            <span className="health-section-icon tone-emerald">
              <HardDriveDownload size={20} />
            </span>
            <div className="backup-head-copy">
              <div className="backup-title-row">
                <h2>Backups</h2>
                <span
                  className={`mm-pill-badge ${backups?.settings.automaticEnabled ? 'mm-pill-emerald' : 'mm-pill-amber'}`}
                >
                  {backups?.settings.automaticEnabled ? 'Auto-Backup Active' : 'Manual Mode'}
                </span>
              </div>
              <p>
                Complete SQLite snapshot of your business ledger, SHA-256 verified immediately after
                writing.
              </p>
            </div>
          </header>

          <div className="backup-folder-callout">
            <FolderOpen size={16} />
            <div>
              <span className="backup-folder-label">Destination folder</span>
              <code className="backup-path">
                {backups?.directory || backups?.defaultDirectory || '—'}
              </code>
            </div>
          </div>

          <dl className="backup-stat-list backup-stat-grid-3">
            <div className="backup-stat-tile tone-emerald">
              <dt>Schedule</dt>
              <dd>
                {backups?.settings.automaticEnabled
                  ? `Every ${backups.settings.intervalHours}h`
                  : 'Off'}
              </dd>
            </div>
            <div className="backup-stat-tile tone-ocean">
              <dt>Retention</dt>
              <dd>{backups?.settings.retentionCount ?? 14} copies kept</dd>
            </div>
            <div className="backup-stat-tile tone-teal">
              <dt>Last snapshot</dt>
              <dd>
                {backups?.settings.lastRunAt
                  ? formatDateTime(backups.settings.lastRunAt)
                  : 'No backup yet'}
              </dd>
            </div>
          </dl>

          {canManage && (
            <div className="backup-card-footer">
              <Button onClick={() => void createBackup()} disabled={busy !== null}>
                <Database size={15} /> Create backup now
              </Button>
              <span className="small muted">
                Safe to run during live counter sales (SQLite online backup).
              </span>
            </div>
          )}
        </section>
      </div>

      {/* Phase 9: optional Google Drive destination, beside the local targets below. */}
      <GoogleDriveBackup canManage={canManage} />

      {/* Phase 3: cloud and USB backup targets */}
      <section className="card backup-sync-card mm-card-coral">
        <header className="backup-card-head">
          <span className="health-section-icon tone-coral">
            <UploadCloud size={20} />
          </span>
          <div className="backup-head-copy">
            <div className="backup-title-row">
              <h2>Cloud &amp; USB backups</h2>
              <span
                className={`mm-pill-badge ${backups?.settings.cloudEnabled ? 'mm-pill-emerald' : 'mm-pill-amber'}`}
              >
                {backups?.settings.cloudEnabled ? 'Cloud Enabled' : 'Cloud Off'}
              </span>
            </div>
            <p>
              The same verified snapshot, sent to your cloud address or written to a removable
              drive. Repeating a USB backup updates the one set in place instead of filling the
              drive with copies.
            </p>
          </div>
        </header>

        {error && <FormError message={error} />}

        <div className="backup-sync-grid" style={{ marginTop: 12 }}>
          <div>
            <h3 className="small eyebrow">Cloud target</h3>
            <Field
              label="Backup address"
              hint="The exact HTTPS address that receives the backup file."
            >
              <input
                className="input"
                value={cloudUrl}
                placeholder="https://backup.example.com/medimart.sqlite"
                onChange={(event) =>
                  setCloudDraft((current) => ({ ...current, url: event.target.value }))
                }
              />
            </Field>
            <Field
              label="Access token"
              hint={
                backups?.settings.cloudTokenSet
                  ? 'A token is saved. Leave blank to keep it.'
                  : 'Sent as a bearer token with each upload.'
              }
            >
              <input
                className="input"
                type="password"
                autoComplete="off"
                value={cloudDraft.token}
                placeholder={backups?.settings.cloudTokenSet ? '••••••••' : 'No token saved'}
                onChange={(event) =>
                  setCloudDraft((current) => ({ ...current, token: event.target.value }))
                }
              />
            </Field>
            <Field label="Automatic upload every (hours)">
              <input
                className="input"
                type="number"
                min={1}
                max={168}
                value={cloudIntervalHours}
                onChange={(event) =>
                  setCloudDraft((current) => ({
                    ...current,
                    intervalHours: Math.min(168, Math.max(1, Number(event.target.value) || 24)),
                  }))
                }
              />
            </Field>
            <label
              className="field-label"
              style={{ display: 'flex', gap: 8, alignItems: 'center' }}
            >
              <input
                type="checkbox"
                checked={cloudEnabled}
                onChange={(event) =>
                  setCloudDraft((current) => ({ ...current, enabled: event.target.checked }))
                }
              />
              Enable automatic cloud backups
            </label>
            <p className="small muted">
              Last cloud run:{' '}
              {backups?.settings.cloudLastRunAt
                ? formatDateTime(backups.settings.cloudLastRunAt)
                : 'never'}
            </p>
            {canManage && (
              <div className="table-actions" style={{ marginTop: 8 }}>
                <Button
                  variant="secondary"
                  disabled={busy !== null}
                  onClick={() => void runCloudBackup()}
                >
                  <UploadCloud size={14} /> Back up to cloud now
                </Button>
                <Button
                  variant="ghost"
                  disabled={busy !== null || !backups?.settings.cloudEnabled}
                  onClick={() => setExternalRestore('cloud')}
                >
                  <RotateCcw size={14} /> Restore from cloud
                </Button>
              </div>
            )}
          </div>

          <div>
            <h3 className="small eyebrow">USB / flash drive</h3>
            <Field
              label="Drive folder"
              hint="Pick the plugged-in drive below, or type the full path on the drive yourself. The backup only ever lands on a detected removable drive."
            >
              <div className="usb-drive-picker">
                <select
                  className="input"
                  aria-label="Detected removable drive"
                  value={selectedUsbDrive?.id ?? ''}
                  disabled={busy !== null}
                  onChange={(event) => {
                    const next =
                      usbDrives?.find((drive) => drive.id === event.target.value) ?? null;
                    setUsbDirectoryEdit(next ? `${next.path}/MediMart-backups` : null);
                  }}
                >
                  <option value="">
                    {usbDrives && usbDrives.length > 0
                      ? 'Choose a detected drive…'
                      : 'No removable drive detected'}
                  </option>
                  {usbDrives?.map((drive) => (
                    <option key={drive.id} value={drive.id}>
                      {drive.label} — {drive.path} ({bytes(drive.freeBytes)} free)
                    </option>
                  ))}
                </select>
                <Button
                  variant="ghost"
                  disabled={busy !== null || usbScanBusy}
                  onClick={() => {
                    setUsbScanBusy(true);
                    void loadUsbDrives();
                  }}
                >
                  <RefreshCw size={14} className={usbScanBusy ? 'spin' : undefined} /> Scan
                </Button>
              </div>
              <input
                className="input"
                value={usbDirectory}
                placeholder="/media/usb/medimart-backups"
                onChange={(event) => setUsbDirectoryEdit(event.target.value)}
              />
              {(usbDrivesError || (usbDrives && usbDrives.length === 0)) && (
                <p className="small muted" role="status">
                  {usbDrivesError ??
                    'Plug the drive in, wait a moment, then press Scan. A folder on this computer is refused.'}
                </p>
              )}
              {selectedUsbDrive && (
                <p className="small muted">
                  {selectedUsbDrive.label}: {bytes(selectedUsbDrive.freeBytes)} free of{' '}
                  {bytes(selectedUsbDrive.totalBytes)}.
                </p>
              )}
            </Field>
            <dl className="backup-stat-list">
              <div className="backup-stat-tile tone-teal">
                <dt>Backup set</dt>
                <dd>
                  <code className="backup-path">medimart-usb-backup.sqlite</code>
                </dd>
              </div>
              <div className="backup-stat-tile tone-ocean">
                <dt>Last USB run</dt>
                <dd>
                  {backups?.settings.usbLastRunAt
                    ? formatDateTime(backups.settings.usbLastRunAt)
                    : 'never'}
                </dd>
              </div>
            </dl>
            <p className="small muted">
              Each run stages a fresh snapshot, verifies it, then atomically replaces the existing
              set — a failed run can never damage the previous good copy.
            </p>
            {canManage && (
              <div className="table-actions" style={{ marginTop: 8 }}>
                <Button
                  variant="secondary"
                  disabled={busy !== null}
                  onClick={() => void runUsbBackup()}
                >
                  <Usb size={14} /> Back up to USB now
                </Button>
                <Button
                  variant="ghost"
                  disabled={busy !== null}
                  onClick={() => setExternalRestore('usb')}
                >
                  <RotateCcw size={14} /> Restore from USB
                </Button>
              </div>
            )}
            {usbOutcome && (
              <p className="usb-safe-note" role="status">
                <ShieldCheck size={15} />
                <span>{usbOutcome}</span>
              </p>
            )}
          </div>
        </div>

        {canManage && (
          <div className="backup-card-footer">
            <Button variant="primary" disabled={busy !== null} onClick={() => void saveTargets()}>
              <HardDriveDownload size={15} /> Save backup targets
            </Button>
            <span className="small muted">Cloud and USB settings are saved together.</span>
          </div>
        )}
      </section>

      {/* 3. Cleanly Arranged Backup History Ledger */}
      <section className="card mm-card-ocean">
        <div className="card-heading">
          <div className="backup-section-title">
            <span className="health-section-icon tone-ocean">
              <FileCheck2 size={18} />
            </span>
            <div>
              <h2>Backup history</h2>
              <p>Verify any archive’s checksum &amp; schema before relying on it for recovery.</p>
            </div>
          </div>
          <Badge tone="green">
            <ShieldCheck size={13} /> Verified on write
          </Badge>
        </div>

        {verifyResult && (
          <div className={`backup-outcome backup-verify-banner ${verifyResult.ok ? '' : 'warn'}`}>
            {verifyResult.ok ? <CheckCircle2 size={16} /> : <AlertTriangle size={16} />}
            <span>
              <strong>{verifyResult.fileName}</strong> — {verifyResult.detail}
            </span>
          </div>
        )}

        {backups?.items.length ? (
          <div className="table-scroll">
            <table className="data-table backup-history">
              <thead>
                <tr>
                  <th scope="col">Snapshot file</th>
                  <th scope="col">Trigger</th>
                  <th scope="col">Created</th>
                  <th scope="col" className="numeric">
                    Size
                  </th>
                  <th scope="col" className="numeric">
                    Rows
                  </th>
                  <th scope="col">Integrity</th>
                  <th scope="col">Actions</th>
                </tr>
              </thead>
              <tbody>
                {backups.items.map((item) => (
                  <tr key={item.id}>
                    <td>
                      <code className="backup-file-chip">{item.fileName}</code>
                    </td>
                    <td>
                      <span
                        className={`mm-type-tag ${item.kind === 'manual' ? 'tone-violet' : 'tone-teal'}`}
                      >
                        {item.kind === 'manual' ? 'Manual' : 'Automatic'}
                      </span>
                    </td>
                    <td className="small">{formatDateTime(item.createdAt)}</td>
                    <td className="numeric">{bytes(item.sizeBytes)}</td>
                    <td className="numeric">
                      <strong>{item.countsTotal.toLocaleString()}</strong>
                    </td>
                    <td>
                      {item.verified ? (
                        <StatusBadge tone="green">Verified</StatusBadge>
                      ) : (
                        <StatusBadge tone="amber">Check needed</StatusBadge>
                      )}
                    </td>
                    <td>
                      <div className="table-actions">
                        <Button
                          variant="secondary"
                          onClick={() => void verify(item.fileName)}
                          disabled={busy !== null}
                        >
                          Verify
                        </Button>
                        {canManage && runtime.native === false && (
                          <Button
                            variant="secondary"
                            onClick={() => setRestoreTarget(item)}
                            disabled={busy !== null}
                          >
                            <RotateCcw size={14} /> Restore
                          </Button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="backup-empty-state">
            <Database size={24} />
            <strong>No backup snapshots recorded yet</strong>
            <p className="small muted">
              Click “Create backup now” above before taking live counter transactions.
            </p>
          </div>
        )}
      </section>

      {/* 4. Connected Device Sync Ledger */}
      {/* Phase 3: the run ledger — status, timing and errors for every backup attempt */}
      <section className="card mm-card-coral">
        <div className="card-heading">
          <div className="backup-section-title">
            <span className="health-section-icon tone-coral">
              <CalendarClock size={18} />
            </span>
            <div>
              <h2>Backup runs</h2>
              <p>Every manual and scheduled run — local, cloud or USB — with its outcome.</p>
            </div>
          </div>
        </div>
        {runs.length ? (
          <div className="table-scroll">
            <table className="data-table">
              <thead>
                <tr>
                  <th scope="col">Target</th>
                  <th scope="col">Trigger</th>
                  <th scope="col">Status</th>
                  <th scope="col">Started</th>
                  <th scope="col">File</th>
                  <th scope="col">Detail</th>
                </tr>
              </thead>
              <tbody>
                {runs.map((run) => (
                  <tr key={run.id}>
                    <td>
                      <span
                        className={`mm-type-tag ${
                          run.target === 'cloud'
                            ? 'tone-violet'
                            : run.target === 'usb'
                              ? 'tone-teal'
                              : 'tone-ocean'
                        }`}
                      >
                        {run.target === 'cloud' ? 'Cloud' : run.target === 'usb' ? 'USB' : 'Local'}
                      </span>
                    </td>
                    <td className="small">{run.kind === 'manual' ? 'Manual' : 'Automatic'}</td>
                    <td>
                      <StatusBadge tone={run.status === 'completed' ? 'green' : 'red'}>
                        {run.status === 'completed' ? 'Completed' : 'Failed'}
                      </StatusBadge>
                    </td>
                    <td className="small">{formatDateTime(run.startedAt)}</td>
                    <td className="small">
                      {run.fileName ? (
                        <code className="backup-file-chip">{run.fileName}</code>
                      ) : (
                        '—'
                      )}
                    </td>
                    <td className="small">
                      {run.status === 'failed'
                        ? `${run.errorCode ?? 'FAILED'} — ${run.errorMessage ?? 'No detail recorded.'}`
                        : run.sizeBytes !== null
                          ? bytes(run.sizeBytes)
                          : '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="backup-empty-state">
            <Database size={24} />
            <strong>No backup runs recorded yet</strong>
            <p className="small muted">
              Manual, USB and cloud runs appear here as soon as they finish.
            </p>
          </div>
        )}
      </section>

      <section className="card backup-records mm-card-teal">
        <div className="card-heading">
          <div className="backup-section-title">
            <span className="health-section-icon tone-teal">
              <DownloadCloud size={18} />
            </span>
            <div>
              <h2>Records from connected devices</h2>
              <p>Every offline sale, debt payment or clinical record pushed from paired phones.</p>
            </div>
          </div>
          <Badge tone="green">
            <DownloadCloud size={13} /> {records.length} shown
          </Badge>
        </div>
        {native && local.length > 0 && (
          <div className="table-scroll">
            <table className="data-table backup-history">
              <thead>
                <tr>
                  <th scope="col">On this device</th>
                  <th scope="col">Business date</th>
                  <th scope="col">Reference</th>
                  <th scope="col">State</th>
                  <th scope="col">Message</th>
                </tr>
              </thead>
              <tbody>
                {local.map((item) => (
                  <tr key={item.operationId}>
                    <td>{offlineRecordTypeLabels[item.recordType]}</td>
                    <td>{item.clientDate}</td>
                    <td>
                      <code>{item.receiptNumber ?? item.reference ?? '—'}</code>
                    </td>
                    <td>
                      <StatusBadge
                        tone={
                          item.status === 'applied'
                            ? 'green'
                            : item.status === 'pending'
                              ? 'amber'
                              : 'red'
                        }
                      >
                        {recordStatusLabel(item.status)}
                      </StatusBadge>
                    </td>
                    <td className="small">{item.message ?? '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {records.length > 0 ? (
          <div className="table-scroll">
            <table className="data-table backup-history">
              <thead>
                <tr>
                  <th scope="col">Type</th>
                  <th scope="col">Business date</th>
                  <th scope="col">Reference</th>
                  <th scope="col">Device</th>
                  <th scope="col">State</th>
                  <th scope="col">Message</th>
                </tr>
              </thead>
              <tbody>
                {records.map((item) => (
                  <tr key={item.operationId}>
                    <td>{offlineRecordTypeLabels[item.recordType]}</td>
                    <td>{item.clientDate}</td>
                    <td>
                      <code>{item.receiptNumber ?? item.reference ?? '—'}</code>
                    </td>
                    <td>
                      <code className="small">{item.deviceId.slice(0, 8)}…</code>
                    </td>
                    <td>
                      <StatusBadge
                        tone={
                          item.status === 'applied'
                            ? 'green'
                            : item.status === 'pending'
                              ? 'amber'
                              : 'red'
                        }
                      >
                        {recordStatusLabel(item.status)}
                      </StatusBadge>
                    </td>
                    <td className="small">{item.message ?? '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="backup-empty-state">
            <Smartphone size={22} />
            <strong>No mobile sync records yet</strong>
            <p className="small muted">
              Pair an Android phone under{' '}
              <Link className="text-link" to="/settings?tab=devices">
                Settings → Device pairing
              </Link>{' '}
              to capture offline sales and sync them here.
            </p>
          </div>
        )}
      </section>

      {/* 5. Structured 3-Column Protection Guide ("What a backup contains") */}
      <section className="card backup-help mm-card-amber">
        <header className="backup-card-head">
          <span className="health-section-icon tone-amber">
            <FolderOpen size={20} />
          </span>
          <div>
            <h2>What a backup contains</h2>
            <p>
              Every MediMart backup is a single self-contained SQLite file stored in your Documents
              folder by default — simple to copy, verify and protect.
            </p>
          </div>
        </header>

        <div className="backup-guide-grid">
          <div className="backup-guide-item tone-emerald">
            <span className="health-section-icon tone-emerald">
              <Database size={16} />
            </span>
            <strong>Complete Business &amp; Clinical Ledger</strong>
            <p>
              Products, batches, stock movements, sales, customer debts, patient profiles,
              consultations, prescriptions, purchases, expenses, staff &amp; permissions.
            </p>
          </div>

          <div className="backup-guide-item tone-coral">
            <span className="health-section-icon tone-coral">
              <Lock size={16} />
            </span>
            <strong>Privacy &amp; Access Protection</strong>
            <p>
              Argon2id password hashes and confidential patient records travel inside the backup
              file. Keep your backup folder and external drives locked to authorized owners.
            </p>
          </div>

          <div className="backup-guide-item tone-ocean">
            <span className="health-section-icon tone-ocean">
              <Usb size={16} />
            </span>
            <strong>Recommended Weekly Routine</strong>
            <p>
              Leave automatic backups enabled, copy your backup folder to an external USB drive
              every Friday at closing, and run “Verify” once a month.
            </p>
          </div>
        </div>
      </section>

      <Modal
        open={Boolean(restoreTarget)}
        onClose={() => setRestoreTarget(null)}
        title="Restore this backup?"
      >
        <div className="modal-form">
          <div className="backup-restore-alert">
            <CalendarClock size={18} />
            <div>
              <strong>Target snapshot: {restoreTarget?.fileName}</strong>
              <small>
                Created {restoreTarget ? formatDateTime(restoreTarget.createdAt) : ''} ·{' '}
                {restoreTarget ? `${restoreTarget.countsTotal.toLocaleString()} records` : ''}
              </small>
            </div>
          </div>
          <p>
            Restoring replaces all current business data with the contents of{' '}
            <strong>{restoreTarget?.fileName}</strong>.
          </p>
          <p className="small muted">
            Anything recorded after that backup will no longer be in MediMart. A safety copy of the
            current database is kept next to it, and the restore finishes only after MediMart is
            closed and started again.
          </p>
          <Field label="Type RESTORE to confirm">
            <RestoreConfirm
              disabled={busy !== null}
              onConfirm={() => void confirmRestore()}
              onCancel={() => setRestoreTarget(null)}
            />
          </Field>
        </div>
      </Modal>
      <ConfirmDialog
        open={externalRestore !== null}
        title={
          externalRestore === 'usb' ? 'Restore from the USB set?' : 'Restore from the cloud copy?'
        }
        message={
          externalRestore === 'usb'
            ? 'The USB backup set will replace all current business data after MediMart restarts. A safety copy of the current database is kept.'
            : 'The downloaded cloud backup will replace all current business data after MediMart restarts. A safety copy of the current database is kept.'
        }
        confirmLabel="Prepare restore"
        danger
        busy={busy === 'restore'}
        onConfirm={() => void confirmExternalRestore()}
        onCancel={() => setExternalRestore(null)}
      />
    </div>
  );
}

function RestoreConfirm({
  onConfirm,
  onCancel,
  disabled,
}: {
  onConfirm: () => void;
  onCancel: () => void;
  disabled: boolean;
}) {
  const [value, setValue] = useState('');
  return (
    <>
      <input
        aria-label="Type RESTORE to confirm"
        value={value}
        onChange={(event) => setValue(event.target.value)}
        autoComplete="off"
      />
      <div className="modal-actions">
        <Button type="button" variant="secondary" onClick={onCancel}>
          Cancel
        </Button>
        <Button type="button" onClick={onConfirm} disabled={disabled || value !== 'RESTORE'}>
          Restore backup
        </Button>
      </div>
    </>
  );
}
