import { useState } from 'react';
import {
  BatteryCharging,
  CheckCircle2,
  Database,
  Power,
  RefreshCw,
  Save,
  ShieldCheck,
  TriangleAlert,
  Zap,
} from 'lucide-react';
import {
  hasPermission,
  powerProtectionSchema,
  type DatabaseSafetyStatus,
  type PowerEvent,
  type PowerProtection,
} from '@medimart/shared';
import { useApp } from '../../lib/context';
import { errorMessage } from '../../lib/api';
import { Badge, Button, FormError, PageHeading } from '../../components/ui';
import { formatDateTime, useAsync } from '../inventory/lib';
import { ErrorBlock, Field, LoadingBlock } from '../inventory/shared';

type PowerResponse = {
  protection: PowerProtection;
  events: PowerEvent[];
  safety: DatabaseSafetyStatus;
};

const eventLabels: Record<PowerEvent['event'], string> = {
  unclean_startup: 'Unclean shutdown detected',
  graceful_shutdown: 'Clean shutdown',
  battery_low: 'Battery low',
  integrity_check: 'Integrity check',
};

export function PowerPanel() {
  const { api, user, notify } = useApp();
  const canView = Boolean(user && hasPermission(user.permissions, 'power.view'));
  const canManage = Boolean(user && hasPermission(user.permissions, 'power.manage'));
  const data = useAsync(
    () => (canView ? api.request<PowerResponse>('/api/power') : Promise.resolve(null)),
    [canView],
  );
  const [draft, setDraft] = useState<PowerProtection | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [checking, setChecking] = useState(false);

  const protection = draft ?? data.data?.protection ?? null;

  function update<K extends keyof PowerProtection>(key: K, value: PowerProtection[K]) {
    if (!protection) return;
    setDraft({ ...protection, [key]: value });
  }

  async function save() {
    if (!protection) return;
    setError(null);
    const parsed = powerProtectionSchema.safeParse(protection);
    if (!parsed.success) {
      setError(parsed.error.issues.map((issue) => issue.message).join(' '));
      return;
    }
    setSaving(true);
    try {
      await api.request('/api/power', 'PUT', parsed.data);
      setDraft(null);
      data.reload();
      notify('Power protection settings saved.', 'success');
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setSaving(false);
    }
  }

  async function integrityCheck() {
    setChecking(true);
    setError(null);
    try {
      const result = await api.request<{ result: string; messages: string[] }>(
        '/api/power/integrity-check',
        'POST',
        {},
      );
      data.reload();
      notify(
        result.result === 'ok'
          ? 'Database integrity check passed.'
          : 'The integrity check found a problem. Read the report before continuing; do not restart repeatedly.',
        result.result === 'ok' ? 'success' : 'error',
      );
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setChecking(false);
    }
  }

  if (!canView) {
    return (
      <div className="hardware-panel">
        <PageHeading
          eyebrow="Hardware"
          title="Power backup"
          description="Prepare the shop for inverter and solar interruptions."
        />
        <div className="card hardware-access">
          <TriangleAlert size={22} />
          <p>Your account cannot see the power configuration. Ask the owner.</p>
        </div>
      </div>
    );
  }

  if (data.loading && !data.data) return <LoadingBlock label="Reading database safety status…" />;
  if (data.error) return <ErrorBlock message={data.error} onRetry={data.reload} />;
  if (!data.data || !protection) return null;
  const { safety, events } = data.data;

  return (
    <div className="hardware-panel">
      <PageHeading
        eyebrow="Hardware"
        title="Power backup"
        description="Keep taking sales through an inverter cut-out, and know that a committed sale is on disk before the receipt prints."
        action={
          <Button variant="secondary" busy={data.loading} onClick={data.reload}>
            <RefreshCw size={15} /> Refresh
          </Button>
        }
      />
      <FormError message={error} />

      <div className="hardware-stat-grid">
        <div className="hardware-stat">
          <Zap size={18} />
          <span>Journal mode</span>
          <strong>{safety.journalMode.toUpperCase()}</strong>
          <small>
            {safety.journalMode === 'wal' ? 'Survives a power cut mid-write' : 'Check this'}
          </small>
        </div>
        <div className="hardware-stat">
          <ShieldCheck size={18} />
          <span>Durability</span>
          <strong>{safety.synchronous === '2' ? 'FULL' : safety.synchronous}</strong>
          <small>Every commit flushed to disk</small>
        </div>
        <div className="hardware-stat">
          <Database size={18} />
          <span>Integrity</span>
          <strong>
            {safety.integrity === 'ok' ? (
              <Badge tone="green">
                <CheckCircle2 size={13} /> ok
              </Badge>
            ) : (
              <Badge tone="amber">not yet checked</Badge>
            )}
          </strong>
          <small>
            {safety.lastGracefulShutdownAt
              ? `Last clean exit ${formatDateTime(safety.lastGracefulShutdownAt)}`
              : 'No clean exit recorded yet'}
          </small>
        </div>
        <div className="hardware-stat">
          <BatteryCharging size={18} />
          <span>Outages seen</span>
          <strong>{safety.uncleanStartupCount}</strong>
          <small>Unclean startups journaled</small>
        </div>
      </div>

      <section className="card hardware-honesty">
        <div>
          <Power size={20} />
          <div>
            <h2>Why transactions survive a power cut</h2>
            <ul className="hardware-facts">
              <li>
                Every sale is one database transaction with its stock, payments and receipt number.
                It commits completely or not at all — there is no half-sale.
              </li>
              <li>
                Write-ahead logging plus <code>synchronous=FULL</code> flushes each commit to disk
                before the API returns, so an inverter cutting out cannot lose a sale the customer
                already paid for.
              </li>
              <li>
                A missing clean-exit marker is detected at the next start and journaled above — so
                an outage is visible, not silent.
              </li>
              <li>
                The Android offline outbox keeps a sale on the phone if the shop computer is off,
                and syncs it when power returns.
              </li>
            </ul>
          </div>
        </div>
      </section>

      <div className="hardware-grid">
        <section className="card">
          <div className="card-heading">
            <div>
              <h2>Backup power setup</h2>
              <p>What the shop actually has, so staff know how long they have.</p>
            </div>
          </div>
          <fieldset className="fieldset-reset" disabled={!canManage}>
            <Field label="Backup source" hint="e.g. 1.5 kVA inverter, 200 Ah battery, 400 W solar.">
              <input
                value={protection.backupSource}
                maxLength={200}
                onChange={(event) => update('backupSource', event.target.value)}
              />
            </Field>
            <div className="form-two-columns">
              <Field label="Inverter capacity (VA)">
                <input
                  type="number"
                  min={0}
                  value={protection.inverterCapacityVa}
                  onChange={(event) =>
                    update('inverterCapacityVa', Number(event.target.value || 0))
                  }
                />
              </Field>
              <Field label="Battery capacity (Ah)">
                <input
                  type="number"
                  min={0}
                  value={protection.batteryCapacityAh}
                  onChange={(event) => update('batteryCapacityAh', Number(event.target.value || 0))}
                />
              </Field>
              <Field label="Solar panels (W)">
                <input
                  type="number"
                  min={0}
                  value={protection.solarPanelWatts}
                  onChange={(event) => update('solarPanelWatts', Number(event.target.value || 0))}
                />
              </Field>
              <Field
                label="Estimated runtime (minutes)"
                hint="Advisory. Measure it once with a real load."
              >
                <input
                  type="number"
                  min={0}
                  max={1440}
                  value={protection.estimatedRuntimeMinutes}
                  onChange={(event) =>
                    update('estimatedRuntimeMinutes', Number(event.target.value || 0))
                  }
                />
              </Field>
            </div>
            <label className="checkbox-inline">
              <input
                type="checkbox"
                checked={protection.surgeProtection}
                onChange={(event) => update('surgeProtection', event.target.checked)}
              />
              <span>Wall surge/AVR protection is installed</span>
            </label>
            <Field label="Safe shutdown advice for staff">
              <textarea
                className="inventory-textarea"
                value={protection.safeShutdownNote}
                maxLength={500}
                onChange={(event) => update('safeShutdownNote', event.target.value)}
              />
            </Field>
            <Field
              label="Graceful shutdown wait (seconds)"
              hint="How long the server waits for in-flight transactions before it is forced to stop."
            >
              <input
                type="number"
                min={1}
                max={60}
                value={protection.gracefulShutdownSeconds}
                onChange={(event) =>
                  update('gracefulShutdownSeconds', Number(event.target.value || 10))
                }
              />
            </Field>
          </fieldset>
          {canManage && (
            <div className="form-actions">
              <Button type="button" busy={saving} onClick={() => void save()}>
                <Save size={15} /> Save setup
              </Button>
              <Button
                type="button"
                variant="secondary"
                busy={checking}
                onClick={() => void integrityCheck()}
              >
                <ShieldCheck size={15} /> Run integrity check
              </Button>
            </div>
          )}
          {!canManage && (
            <p className="small muted">Only an owner or administrator can change this setup.</p>
          )}
        </section>

        <section className="card">
          <div className="card-heading">
            <div>
              <h2>Power event journal</h2>
              <p>Append-only. Every unclean startup is kept for the record.</p>
            </div>
          </div>
          {events.length === 0 ? (
            <p className="small muted">No power events recorded yet.</p>
          ) : (
            <ul className="hardware-list">
              {events.map((event) => (
                <li key={event.id}>
                  <div>
                    <strong>
                      <Badge tone={event.event === 'unclean_startup' ? 'amber' : 'green'}>
                        {eventLabels[event.event]}
                      </Badge>
                    </strong>
                    <span className="small muted">{event.detail}</span>
                    <span className="small muted">{formatDateTime(event.createdAt)}</span>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </div>
  );
}
