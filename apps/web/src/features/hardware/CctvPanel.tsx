import { useState } from 'react';
import {
  Camera,
  Clock,
  Eye,
  Plus,
  RefreshCw,
  Save,
  ShieldAlert,
  Trash2,
  Video,
} from 'lucide-react';
import {
  cctvSystemSchema,
  hasPermission,
  type CctvAccessLogEntry,
  type CctvSystem,
  type CctvSystemInput,
} from '@medimart/shared';
import { useApp } from '../../lib/context';
import { errorMessage } from '../../lib/api';
import { Badge, Button, FormError, PageHeading } from '../../components/ui';
import { buildQuery, formatDateTime, useAsync } from '../inventory/lib';
import { ErrorBlock, Field, LoadingBlock } from '../inventory/shared';

type DraftSystem = {
  id?: string;
  name: string;
  manufacturer: string;
  viewingMethod: CctvSystemInput['viewingMethod'];
  recorderAddress: string;
  clockOffsetSeconds: string;
  retentionDays: string;
  notes: string;
  cameras: Array<{ name: string; channel: string; zone: string }>;
};

const emptyDraft: DraftSystem = {
  name: '',
  manufacturer: '',
  viewingMethod: 'both',
  recorderAddress: '',
  clockOffsetSeconds: '0',
  retentionDays: '30',
  notes: '',
  cameras: [
    { name: 'Counter 1', channel: '1', zone: 'Checkout' },
    { name: 'Entrance', channel: '2', zone: 'Door' },
    { name: 'Shelf view', channel: '3', zone: 'Aisle' },
    { name: 'Store room', channel: '4', zone: 'Back' },
  ],
};

const viewingMethods: Array<{ value: CctvSystemInput['viewingMethod']; label: string }> = [
  { value: 'both', label: 'Recorder monitor and phone app' },
  { value: 'dvr_monitor', label: 'Recorder monitor only' },
  { value: 'mobile_app', label: 'Phone/tablet app only' },
  { value: 'none', label: 'Not connected yet' },
];

function toDraft(system: CctvSystem): DraftSystem {
  return {
    id: system.id,
    name: system.name,
    manufacturer: system.manufacturer,
    viewingMethod: system.viewingMethod,
    recorderAddress: system.recorderAddress,
    clockOffsetSeconds: String(system.clockOffsetSeconds),
    retentionDays: String(system.retentionDays),
    notes: system.notes,
    cameras: system.cameras.map((camera) => ({
      name: camera.name,
      channel: String(camera.channel),
      zone: camera.zone ?? '',
    })),
  };
}

export function CctvPanel() {
  const { api, user, notify } = useApp();
  const canView = Boolean(user && hasPermission(user.permissions, 'cctv.view'));
  const canManage = Boolean(user && hasPermission(user.permissions, 'cctv.manage'));
  const canAudit = Boolean(user && hasPermission(user.permissions, 'cctv.audit'));
  const systems = useAsync(
    () =>
      canView ? api.request<{ systems: CctvSystem[] }>('/api/cctv/systems') : Promise.resolve(null),
    [canView],
  );
  const log = useAsync(
    () =>
      canAudit
        ? api.request<{ items: CctvAccessLogEntry[]; total: number }>(
            `/api/cctv/access-log${buildQuery({ pageSize: 25 })}`,
          )
        : Promise.resolve(null),
    [canAudit],
  );
  const [draft, setDraft] = useState<DraftSystem | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  async function save() {
    if (!draft) return;
    setError(null);
    const parsed = cctvSystemSchema.safeParse({
      name: draft.name,
      manufacturer: draft.manufacturer,
      viewingMethod: draft.viewingMethod,
      recorderAddress: draft.recorderAddress,
      clockOffsetSeconds: Number(draft.clockOffsetSeconds || 0),
      retentionDays: Number(draft.retentionDays || 30),
      notes: draft.notes,
      cameras: draft.cameras
        .filter((camera) => camera.name.trim() && camera.channel.trim())
        .map((camera) => ({
          name: camera.name,
          channel: Number(camera.channel),
          zone: camera.zone || null,
        })),
    });
    if (!parsed.success) {
      setError(parsed.error.issues.map((issue) => issue.message).join(' '));
      return;
    }
    setSaving(true);
    try {
      if (draft.id) await api.request(`/api/cctv/systems/${draft.id}`, 'PUT', parsed.data);
      else await api.request('/api/cctv/systems', 'POST', parsed.data);
      setDraft(null);
      systems.reload();
      notify('CCTV system saved.', 'success');
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setSaving(false);
    }
  }

  async function remove(id: string) {
    try {
      await api.request(`/api/cctv/systems/${id}`, 'DELETE');
      systems.reload();
      notify('CCTV system removed.', 'success');
    } catch (caught) {
      setError(errorMessage(caught));
    }
  }

  function updateCamera(index: number, patch: Partial<DraftSystem['cameras'][number]>) {
    if (!draft) return;
    setDraft({
      ...draft,
      cameras: draft.cameras.map((camera, position) =>
        position === index ? { ...camera, ...patch } : camera,
      ),
    });
  }

  if (!canView) {
    return (
      <div className="hardware-panel">
        <PageHeading
          eyebrow="Hardware"
          title="CCTV integration"
          description="Link sales to the CCTV recorder your shop already owns."
        />
        <div className="card hardware-access">
          <ShieldAlert size={22} />
          <p>
            Your account cannot view the CCTV linkage. Ask an owner or administrator for the
            <code> cctv.view </code> capability.
          </p>
        </div>
      </div>
    );
  }

  const list = systems.data?.systems ?? [];

  return (
    <div className="hardware-panel">
      <PageHeading
        eyebrow="Hardware"
        title="CCTV integration"
        description="Point a four-camera recorder at your sales timeline. MediMart stores the link, never the video."
        action={
          <Button variant="secondary" busy={systems.loading} onClick={systems.reload}>
            <RefreshCw size={15} /> Refresh
          </Button>
        }
      />
      <FormError message={error} />

      <section className="card hardware-honesty">
        <div>
          <ShieldAlert size={20} />
          <div>
            <h2>What this does — and does not — do</h2>
            <p>
              MediMart does not record, stream, download or store camera video, and cannot see
              inside a DVR. It records{' '}
              <strong>which recorder, which channel and which clock time</strong> correspond to each
              sale, so an authorized person can open the footage in the recorder or its phone app
              and jump straight to the right minute.
            </p>
          </div>
        </div>
      </section>

      {list.length === 0 && !draft && (
        <section className="card">
          <p className="small muted">
            No CCTV system registered yet. Add the recorder once, and every receipt can then point
            to the right channel and time.
          </p>
          {canManage && (
            <Button type="button" onClick={() => setDraft({ ...emptyDraft })}>
              <Plus size={15} /> Register a CCTV system
            </Button>
          )}
        </section>
      )}

      {list.map((system) => (
        <section className="card" key={system.id}>
          <div className="card-heading">
            <div>
              <h2>
                {system.name} <Badge tone="green">{system.cameras.length} cameras</Badge>
              </h2>
              <p>
                {system.manufacturer || 'Manufacturer not recorded'} ·{' '}
                {viewingMethods.find((method) => method.value === system.viewingMethod)?.label}
              </p>
            </div>
            {canManage && (
              <div className="hardware-list-actions">
                <Button type="button" variant="secondary" onClick={() => setDraft(toDraft(system))}>
                  Edit
                </Button>
                <Button type="button" variant="ghost" onClick={() => void remove(system.id)}>
                  <Trash2 size={15} />
                </Button>
              </div>
            )}
          </div>
          <dl className="detail-list hardware-detail">
            <div>
              <span>Recorder address</span>
              <strong>{system.recorderAddress || 'Not recorded'}</strong>
            </div>
            <div>
              <span>Clock correction</span>
              <strong>
                {system.clockOffsetSeconds === 0
                  ? 'None'
                  : `${system.clockOffsetSeconds > 0 ? '+' : ''}${system.clockOffsetSeconds}s`}
              </strong>
            </div>
            <div>
              <span>Retention</span>
              <strong>{system.retentionDays} days</strong>
            </div>
          </dl>
          <div className="camera-grid">
            {system.cameras.map((camera) => (
              <div className="camera-card" key={camera.id}>
                <Video size={16} />
                <strong>{camera.name}</strong>
                <span className="small muted">
                  Channel {camera.channel}
                  {camera.zone ? ` · ${camera.zone}` : ''}
                </span>
              </div>
            ))}
          </div>
          {system.notes && <p className="small muted">{system.notes}</p>}
        </section>
      ))}

      {draft && (
        <section className="card">
          <div className="card-heading">
            <div>
              <h2>{draft.id ? 'Edit CCTV system' : 'Register a CCTV system'}</h2>
              <p>Describe the recorder once. Cameras are channels on that recorder.</p>
            </div>
          </div>
          <div className="form-two-columns">
            <Field label="System name">
              <input
                value={draft.name}
                maxLength={120}
                placeholder="Shop DVR"
                onChange={(event) => setDraft({ ...draft, name: event.target.value })}
              />
            </Field>
            <Field label="Manufacturer">
              <input
                value={draft.manufacturer}
                maxLength={80}
                placeholder="e.g. Hikvision"
                onChange={(event) => setDraft({ ...draft, manufacturer: event.target.value })}
              />
            </Field>
            <Field label="How footage is viewed">
              <select
                value={draft.viewingMethod}
                onChange={(event) =>
                  setDraft({
                    ...draft,
                    viewingMethod: event.target.value as CctvSystemInput['viewingMethod'],
                  })
                }
              >
                {viewingMethods.map((method) => (
                  <option key={method.value} value={method.value}>
                    {method.label}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="Recorder address" hint="Its IP or DVR name on the shop network.">
              <input
                value={draft.recorderAddress}
                maxLength={120}
                placeholder="192.168.1.64"
                onChange={(event) => setDraft({ ...draft, recorderAddress: event.target.value })}
              />
            </Field>
            <Field
              label="Clock correction (seconds)"
              hint="If the recorder clock is behind MediMart, add seconds so the times line up. Positive = recorder is behind."
            >
              <input
                type="number"
                min={-7200}
                max={7200}
                value={draft.clockOffsetSeconds}
                onChange={(event) => setDraft({ ...draft, clockOffsetSeconds: event.target.value })}
              />
            </Field>
            <Field
              label="Retention (days)"
              hint="How long the recorder keeps footage before overwriting."
            >
              <input
                type="number"
                min={1}
                max={3650}
                value={draft.retentionDays}
                onChange={(event) => setDraft({ ...draft, retentionDays: event.target.value })}
              />
            </Field>
          </div>
          <Field label="Notes">
            <textarea
              className="inventory-textarea"
              value={draft.notes}
              maxLength={500}
              placeholder="Where the recorder lives, who has the app, passwords are NOT stored here."
              onChange={(event) => setDraft({ ...draft, notes: event.target.value })}
            />
          </Field>

          <h3 className="hardware-subheading">
            <Camera size={16} /> Cameras
          </h3>
          <div className="camera-edit-list">
            {draft.cameras.map((camera, index) => (
              <div className="camera-edit-row" key={index}>
                <input
                  aria-label={`Camera ${index + 1} name`}
                  value={camera.name}
                  placeholder="Camera name"
                  maxLength={80}
                  onChange={(event) => updateCamera(index, { name: event.target.value })}
                />
                <input
                  aria-label={`Camera ${index + 1} channel`}
                  type="number"
                  min={1}
                  max={64}
                  value={camera.channel}
                  onChange={(event) => updateCamera(index, { channel: event.target.value })}
                />
                <input
                  aria-label={`Camera ${index + 1} zone`}
                  value={camera.zone}
                  placeholder="Where it looks"
                  maxLength={120}
                  onChange={(event) => updateCamera(index, { zone: event.target.value })}
                />
                <Button
                  type="button"
                  variant="ghost"
                  aria-label={`Remove camera ${index + 1}`}
                  onClick={() =>
                    setDraft({
                      ...draft,
                      cameras: draft.cameras.filter((_, position) => position !== index),
                    })
                  }
                >
                  <Trash2 size={15} />
                </Button>
              </div>
            ))}
          </div>
          <Button
            type="button"
            variant="secondary"
            onClick={() =>
              setDraft({
                ...draft,
                cameras: [
                  ...draft.cameras,
                  { name: '', channel: String(draft.cameras.length + 1), zone: '' },
                ],
              })
            }
          >
            <Plus size={15} /> Add a channel
          </Button>

          <div className="form-actions">
            <Button type="button" variant="secondary" onClick={() => setDraft(null)}>
              Cancel
            </Button>
            <Button type="button" busy={saving} onClick={() => void save()}>
              <Save size={15} /> Save system
            </Button>
          </div>
        </section>
      )}

      {canAudit && (
        <section className="card">
          <div className="card-heading">
            <div>
              <h2>
                <Eye size={16} /> CCTV access log
              </h2>
              <p>
                Every time someone asked to see a sale&rsquo;s footage, with the reason they gave.
                Append-only.
              </p>
            </div>
          </div>
          {log.loading && !log.data ? (
            <LoadingBlock label="Loading access log…" />
          ) : log.error ? (
            <ErrorBlock message={log.error} onRetry={log.reload} />
          ) : (log.data?.items.length ?? 0) === 0 ? (
            <p className="small muted">No footage reviews recorded yet.</p>
          ) : (
            <div className="table-scroll">
              <table>
                <thead>
                  <tr>
                    <th>
                      <Clock size={14} /> When
                    </th>
                    <th>Who</th>
                    <th>Receipt</th>
                    <th>Reason</th>
                  </tr>
                </thead>
                <tbody>
                  {log.data!.items.map((entry) => (
                    <tr key={entry.id}>
                      <td>{formatDateTime(entry.createdAt)}</td>
                      <td>{entry.userName ?? 'Unknown user'}</td>
                      <td>{entry.receiptNumber ?? '—'}</td>
                      <td>{entry.purpose}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}
    </div>
  );
}
