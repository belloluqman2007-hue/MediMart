import { useState } from 'react';
import { Monitor, MonitorCheck, Plus, RefreshCw, Trash2 } from 'lucide-react';
import {
  hasPermission,
  workstationScreenRoleLabels,
  workstationScreenRoles,
  workstationSchema,
  type WorkstationScreenRole,
} from '@medimart/shared';
import { useApp } from '../../lib/context';
import { errorMessage } from '../../lib/api';
import { Badge, Button, FormError, PageHeading } from '../../components/ui';
import { formatDateTime, useAsync } from '../inventory/lib';
import { ErrorBlock, Field, LoadingBlock } from '../inventory/shared';
import { installationKey } from '../../lib/print';

type Workstation = {
  id: string;
  name: string;
  path: string;
  role: WorkstationScreenRole;
  mode: 'operator' | 'display';
  isActive: boolean;
  lastSeenAt: string | null;
  createdAt: string;
};

const screenPaths = [
  { path: '/#/pos', label: 'Checkout terminal (POS)' },
  { path: '/#/dashboard', label: 'Owner dashboard' },
  { path: '/#/pos/sales', label: 'Sales history' },
  { path: '/#/inventory', label: 'Stock and shelves' },
  { path: '/#/reports', label: 'Reports' },
];

export function WorkstationsPanel() {
  const { api, user, notify } = useApp();
  const canManage = Boolean(user && hasPermission(user.permissions, 'hardware.manage'));
  const list = useAsync(
    () => api.request<{ workstations: Workstation[] }>('/api/hardware/workstations'),
    [],
  );
  const [name, setName] = useState('');
  const [path, setPath] = useState('/#/dashboard');
  const [role, setRole] = useState<WorkstationScreenRole>('dashboard');
  const [mode, setMode] = useState<'operator' | 'display'>('display');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  async function add() {
    setError(null);
    const parsed = workstationSchema.safeParse({ name, path, role, mode });
    if (!parsed.success) {
      setError(parsed.error.issues.map((issue) => issue.message).join(' '));
      return;
    }
    setSaving(true);
    try {
      await api.request('/api/hardware/workstations', 'POST', parsed.data);
      setName('');
      notify('Screen added to this workstation.', 'success');
      list.reload();
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setSaving(false);
    }
  }

  async function toggle(entry: Workstation) {
    try {
      await api.request(`/api/hardware/workstations/${entry.id}`, 'PUT', {
        isActive: !entry.isActive,
      });
      list.reload();
    } catch (caught) {
      setError(errorMessage(caught));
    }
  }

  async function remove(id: string) {
    try {
      await api.request(`/api/hardware/workstations/${id}`, 'DELETE');
      list.reload();
    } catch (caught) {
      setError(errorMessage(caught));
    }
  }

  /**
   * Open a display screen in a new window. The window is a normal tab on the same application, so it
   * reads the same live data through the same session — there is no second database and no second
   * sale. `noopener` keeps the two windows independent.
   */
  function openScreen(entry: Workstation) {
    const url = `${window.location.origin}${window.location.pathname}${entry.path}`;
    window.open(url, `medimart-screen-${entry.role}`, 'noopener,width=1280,height=800');
  }

  const workstations = list.data?.workstations ?? [];

  return (
    <div className="hardware-panel">
      <PageHeading
        eyebrow="Hardware"
        title="Multiple monitors"
        description="Run a checkout screen, an owner board, or a customer display from one shop computer — all reading the same live data."
        action={
          <Button variant="secondary" busy={list.loading} onClick={list.reload}>
            <RefreshCw size={15} /> Refresh
          </Button>
        }
      />
      <FormError message={error} />

      <section className="card">
        <div className="card-heading">
          <div>
            <h2>How the screens stay honest</h2>
            <p>
              One operator screen takes the sale. Every other screen is a read-only view of the same
              database over the same connection. Two screens can never create two transactions for
              one payment, and each sale carries an operation identity the server uses to collapse a
              double submit.
            </p>
          </div>
          <MonitorCheck size={22} />
        </div>
        <div className="hardware-note">
          <Monitor size={16} />
          <p>
            Connect the second monitor to the computer, extend the desktop (do not duplicate it),
            then open the screen here. This browser identifies itself as{' '}
            <code>{installationKey().slice(0, 8)}…</code> so the same screen does not register
            twice.
          </p>
        </div>
      </section>

      <div className="hardware-grid">
        <section className="card">
          <div className="card-heading">
            <div>
              <h2>Registered screens</h2>
              <p>What this shop computer is expected to display.</p>
            </div>
            <Badge tone="green">
              {workstations.length} screen{workstations.length === 1 ? '' : 's'}
            </Badge>
          </div>
          {list.loading && !list.data ? (
            <LoadingBlock label="Loading screens…" />
          ) : list.error ? (
            <ErrorBlock message={list.error} onRetry={list.reload} />
          ) : workstations.length === 0 ? (
            <p className="small muted">
              No extra screens registered yet. The main window is still a complete workstation.
            </p>
          ) : (
            <ul className="hardware-list">
              {workstations.map((entry) => (
                <li key={entry.id}>
                  <div>
                    <strong>{entry.name}</strong>
                    <span className="small muted">
                      {workstationScreenRoleLabels[entry.role]} · {entry.mode} · {entry.path}
                    </span>
                    <span className="small muted">
                      Last seen: {entry.lastSeenAt ? formatDateTime(entry.lastSeenAt) : 'not yet'}
                    </span>
                  </div>
                  <div className="hardware-list-actions">
                    <Badge tone={entry.isActive ? 'green' : 'neutral'}>
                      {entry.isActive ? 'Active' : 'Disabled'}
                    </Badge>
                    <Button type="button" variant="secondary" onClick={() => openScreen(entry)}>
                      Open
                    </Button>
                    {canManage && (
                      <>
                        <Button type="button" variant="ghost" onClick={() => void toggle(entry)}>
                          {entry.isActive ? 'Disable' : 'Enable'}
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          aria-label={`Remove ${entry.name}`}
                          onClick={() => void remove(entry.id)}
                        >
                          <Trash2 size={15} />
                        </Button>
                      </>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>

        {canManage && (
          <section className="card">
            <div className="card-heading">
              <div>
                <h2>Add a screen</h2>
                <p>Give the second monitor a name and tell MediMart what it shows.</p>
              </div>
            </div>
            <Field label="Screen name">
              <input
                value={name}
                maxLength={120}
                placeholder="e.g. Counter second monitor"
                onChange={(event) => setName(event.target.value)}
              />
            </Field>
            <Field label="What it shows">
              <select value={path} onChange={(event) => setPath(event.target.value)}>
                {screenPaths.map((option) => (
                  <option key={option.path} value={option.path}>
                    {option.label}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="Screen role">
              <select
                value={role}
                onChange={(event) => setRole(event.target.value as WorkstationScreenRole)}
              >
                {workstationScreenRoles.map((value) => (
                  <option key={value} value={value}>
                    {workstationScreenRoleLabels[value]}
                  </option>
                ))}
              </select>
            </Field>
            <Field
              label="Mode"
              hint="An operator screen may complete a sale. A display screen is read-only."
            >
              <select
                value={mode}
                onChange={(event) => setMode(event.target.value as 'operator' | 'display')}
              >
                <option value="display">Display — read only</option>
                <option value="operator">Operator — can take a sale</option>
              </select>
            </Field>
            <Button type="button" busy={saving} onClick={() => void add()}>
              <Plus size={15} /> Add screen
            </Button>
          </section>
        )}
      </div>
    </div>
  );
}
