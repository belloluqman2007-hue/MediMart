import { useEffect, useState, type FormEvent } from 'react';
import {
  ArrowLeftRight,
  Ban,
  Building2,
  MapPin,
  PackageCheck,
  Pencil,
  Plus,
  Send,
  Sparkles,
  Trash2,
  UserPlus,
} from 'lucide-react';
import {
  hasPermission,
  transferStatusLabels,
  type BranchStaffMember,
  type BranchStockRow,
  type BranchSummary,
  type ProductSummary,
  type StockTransferDetail,
  type StockTransferSummary,
} from '@medimart/shared';
import { useApp } from '../lib/context';
import { errorMessage } from '../lib/api';
import { Badge, Button, FormError, Modal, PageHeading } from '../components/ui';
import { formatDateTime, useAsync } from './inventory/lib';
import {
  ConfirmDialog,
  ErrorBlock,
  Field,
  LoadingBlock,
  SearchField,
  StatusBadge,
} from './inventory/shared';

type StaffRow = {
  id: string;
  fullName: string;
  email: string;
  status: 'active' | 'disabled';
};

type BranchDraft = {
  code: string;
  name: string;
  location: string;
  phone: string;
  email: string;
  notes: string;
};

type TransferLine = {
  productId: string;
  productName: string;
  unitSymbol: string;
  quantity: number;
};

const emptyDraft: BranchDraft = {
  code: '',
  name: '',
  location: '',
  phone: '',
  email: '',
  notes: '',
};

const transferTone = (status: StockTransferSummary['status']) =>
  status === 'received'
    ? 'green'
    : status === 'cancelled'
      ? 'neutral'
      : status === 'in_transit'
        ? 'amber'
        : 'neutral';

/**
 * Phase 3 branch management: create locations (manually or with assisted setup), assign staff,
 * inspect per-branch stock and move stock between branches with a dispatched/received trail.
 */
export function BranchesPage() {
  const { api, user, notify, activeBranchId } = useApp();
  const canManage = Boolean(user && hasPermission(user.permissions, 'branches.manage'));
  const canCreateTransfer = Boolean(
    user && hasPermission(user.permissions, 'stock.transfer.create'),
  );
  const canReceive = Boolean(user && hasPermission(user.permissions, 'stock.transfer.receive'));

  const [tab, setTab] = useState<'branches' | 'transfers'>('branches');
  const [nonce, setNonce] = useState(0);
  const reload = () => setNonce((value) => value + 1);

  const branches = useAsync(
    () => api.request<{ items: BranchSummary[] }>('/api/branches'),
    [nonce],
  );
  const [statusFilter, setStatusFilter] = useState('');
  const transfers = useAsync(
    () =>
      api.request<{
        items: StockTransferSummary[];
        page: number;
        pageSize: number;
        total: number;
      }>(`/api/transfers?pageSize=50${statusFilter ? `&status=${statusFilter}` : ''}`),
    [nonce, statusFilter],
  );

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [stockSearch, setStockSearch] = useState('');
  const [stockPage, setStockPage] = useState(1);
  const detail = useAsync(async () => {
    if (!selectedId) return null;
    const branch = await api.request<BranchSummary>(`/api/branches/${selectedId}`);
    const staff = await api.request<{ items: BranchStaffMember[] }>(
      `/api/branches/${selectedId}/staff`,
    );
    return { branch, staff: staff.items };
  }, [selectedId, nonce]);
  const stock = useAsync(async () => {
    if (!selectedId) return null;
    const query = new URLSearchParams({ page: String(stockPage), pageSize: '25' });
    if (stockSearch) query.set('search', stockSearch);
    return api.request<{ items: BranchStockRow[]; page: number; total: number }>(
      `/api/branches/${selectedId}/stock?${query.toString()}`,
    );
  }, [selectedId, stockSearch, stockPage, nonce]);

  const [createOpen, setCreateOpen] = useState(false);
  const [draft, setDraft] = useState<BranchDraft>(emptyDraft);
  const [createError, setCreateError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const [assistOpen, setAssistOpen] = useState(false);
  const [assistName, setAssistName] = useState('');
  const [assistLocation, setAssistLocation] = useState('');
  const [assistNotes, setAssistNotes] = useState('');
  const [assistStaffIds, setAssistStaffIds] = useState<string[]>([]);
  const [assistLines, setAssistLines] = useState<TransferLine[]>([]);
  const [assistError, setAssistError] = useState<string | null>(null);

  const [staffPickerOpen, setStaffPickerOpen] = useState(false);
  const [staffSearch, setStaffSearch] = useState('');
  const staffDirectory = useAsync(
    () =>
      api.request<{ users: StaffRow[] }>(`/api/staff?search=${encodeURIComponent(staffSearch)}`),
    [staffSearch, staffPickerOpen],
  );

  const [editOpen, setEditOpen] = useState(false);
  const [editDraft, setEditDraft] = useState({
    name: '',
    location: '',
    phone: '',
    email: '',
    notes: '',
    status: 'active' as 'active' | 'inactive',
  });
  const [editError, setEditError] = useState<string | null>(null);

  const [transferOpen, setTransferOpen] = useState(false);
  const [transferFrom, setTransferFrom] = useState('');
  const [transferTo, setTransferTo] = useState('');
  const [transferNote, setTransferNote] = useState('');
  const [transferLines, setTransferLines] = useState<TransferLine[]>([]);
  const [transferError, setTransferError] = useState<string | null>(null);
  const [transferTarget, setTransferTarget] = useState<StockTransferDetail | null>(null);
  const [transferAction, setTransferAction] = useState<'dispatch' | 'receive' | 'cancel' | null>(
    null,
  );

  const activeBranches = (branches.data?.items ?? []).filter(
    (branch) => branch.status === 'active',
  );

  async function submitCreate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setCreateError(null);
    setBusy(true);
    try {
      const body = {
        mode: 'manual' as const,
        ...(draft.code.trim() ? { code: draft.code.trim() } : {}),
        name: draft.name.trim(),
        ...(draft.location.trim() ? { location: draft.location.trim() } : {}),
        ...(draft.phone.trim() ? { phone: draft.phone.trim() } : {}),
        ...(draft.email.trim() ? { email: draft.email.trim() } : {}),
        ...(draft.notes.trim() ? { notes: draft.notes.trim() } : {}),
      };
      await api.request('/api/branches', 'POST', body);
      notify('Branch created.', 'success');
      setCreateOpen(false);
      setDraft(emptyDraft);
      reload();
    } catch (caught) {
      setCreateError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  }

  async function submitAssist(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setAssistError(null);
    setBusy(true);
    try {
      const result = await api.request<{
        branch: BranchSummary;
        assigned: number;
        openingTransferId: string | null;
      }>('/api/branches/assist', 'POST', {
        name: assistName.trim(),
        ...(assistLocation.trim() ? { location: assistLocation.trim() } : {}),
        ...(assistNotes.trim() ? { notes: assistNotes.trim() } : {}),
        assignUserIds: assistStaffIds,
        openingStock: assistLines.map((line) => ({
          productId: line.productId,
          quantity: line.quantity,
        })),
      });
      notify(
        result.openingTransferId
          ? `${result.branch.name} created — ${result.assigned} staff assigned, opening-stock transfer prepared.`
          : `${result.branch.name} created — ${result.assigned} staff assigned.`,
        'success',
      );
      setAssistOpen(false);
      reload();
    } catch (caught) {
      setAssistError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  }

  async function submitEdit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selectedId) return;
    setEditError(null);
    setBusy(true);
    try {
      await api.request(`/api/branches/${selectedId}`, 'PUT', {
        name: editDraft.name.trim(),
        location: editDraft.location.trim() || null,
        phone: editDraft.phone.trim() || null,
        email: editDraft.email.trim() || null,
        notes: editDraft.notes.trim() || null,
        status: editDraft.status,
      });
      notify('Branch updated.', 'success');
      setEditOpen(false);
      reload();
    } catch (caught) {
      setEditError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  }

  async function addStaff(userId: string) {
    if (!selectedId) return;
    setBusy(true);
    try {
      await api.request(`/api/branches/${selectedId}/staff`, 'POST', { userId });
      notify('Staff assigned to this branch.', 'success');
      setStaffPickerOpen(false);
      setStaffSearch('');
      reload();
    } catch (caught) {
      notify(errorMessage(caught), 'error');
    } finally {
      setBusy(false);
    }
  }

  async function removeStaff(userId: string) {
    if (!selectedId) return;
    setBusy(true);
    try {
      await api.request(`/api/branches/${selectedId}/staff/${userId}`, 'DELETE');
      notify('Staff assignment removed.', 'success');
      reload();
    } catch (caught) {
      notify(errorMessage(caught), 'error');
    } finally {
      setBusy(false);
    }
  }

  async function submitTransfer(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setTransferError(null);
    if (transferFrom === transferTo) {
      setTransferError('Choose two different branches.');
      return;
    }
    setBusy(true);
    try {
      const created = await api.request<StockTransferDetail>('/api/transfers', 'POST', {
        fromBranchId: transferFrom,
        toBranchId: transferTo,
        ...(transferNote.trim() ? { note: transferNote.trim() } : {}),
        items: transferLines.map((line) => ({
          productId: line.productId,
          quantity: line.quantity,
        })),
      });
      notify(`Transfer ${created.reference} created.`, 'success');
      setTransferOpen(false);
      setTransferLines([]);
      setTransferNote('');
      reload();
    } catch (caught) {
      setTransferError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  }

  async function runTransferAction() {
    if (!transferTarget || !transferAction) return;
    setBusy(true);
    try {
      const updated = await api.request<StockTransferDetail>(
        `/api/transfers/${transferTarget.id}/${transferAction}`,
        'POST',
      );
      notify(
        transferAction === 'receive'
          ? `Transfer ${updated.reference} received — stock added to ${updated.toBranchName}.`
          : transferAction === 'dispatch'
            ? `Transfer ${updated.reference} dispatched.`
            : `Transfer ${updated.reference} cancelled.`,
        'success',
      );
      setTransferTarget(null);
      setTransferAction(null);
      reload();
    } catch (caught) {
      notify(errorMessage(caught), 'error');
    } finally {
      setBusy(false);
    }
  }

  const selected = detail.data?.branch ?? null;

  return (
    <>
      <PageHeading
        eyebrow="Workspace"
        title="Branches"
        description="Locations with their own stock, staff and transfer trail. Confined staff only ever see their assigned branches."
        action={
          canManage ? (
            <div className="heading-action" style={{ display: 'flex', gap: 8 }}>
              <Button
                variant="secondary"
                onClick={() => {
                  setAssistName('');
                  setAssistLocation('');
                  setAssistNotes('');
                  setAssistStaffIds([]);
                  setAssistLines([]);
                  setAssistError(null);
                  setAssistOpen(true);
                }}
              >
                <Sparkles size={16} /> Assisted setup
              </Button>
              <Button
                onClick={() => {
                  setDraft(emptyDraft);
                  setCreateError(null);
                  setCreateOpen(true);
                }}
              >
                <Plus size={16} /> New branch
              </Button>
            </div>
          ) : undefined
        }
      />

      <div
        className="segmented-control"
        role="tablist"
        aria-label="Branch views"
        style={{ marginBottom: 16 }}
      >
        <button
          role="tab"
          aria-selected={tab === 'branches'}
          className={tab === 'branches' ? 'active' : ''}
          onClick={() => setTab('branches')}
        >
          <Building2 size={15} /> Branches
        </button>
        <button
          role="tab"
          aria-selected={tab === 'transfers'}
          className={tab === 'transfers' ? 'active' : ''}
          onClick={() => setTab('transfers')}
        >
          <ArrowLeftRight size={15} /> Stock transfers
        </button>
      </div>

      {tab === 'branches' && (
        <section className="card">
          {branches.loading && !branches.data ? (
            <LoadingBlock label="Loading branches…" />
          ) : branches.error ? (
            <ErrorBlock message={branches.error} onRetry={reload} />
          ) : (branches.data?.items.length ?? 0) === 0 ? (
            <div className="empty-state compact">
              <div className="empty-icon">
                <Building2 size={28} />
              </div>
              <h3>No branches yet</h3>
              <p className="small muted">
                Create your first location manually, or use assisted setup to derive a branch code,
                assign staff and prepare an opening-stock transfer in one step.
              </p>
            </div>
          ) : (
            <div className="table-scroll">
              <table className="data-table">
                <thead>
                  <tr>
                    <th scope="col">Code</th>
                    <th scope="col">Branch</th>
                    <th scope="col">Location</th>
                    <th scope="col">Status</th>
                    <th scope="col" className="numeric">
                      Staff
                    </th>
                    <th scope="col" className="numeric">
                      Stock units
                    </th>
                    <th scope="col">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {(branches.data?.items ?? []).map((branch) => (
                    <tr key={branch.id}>
                      <td>
                        <code className="backup-file-chip">{branch.code}</code>
                      </td>
                      <td>
                        <strong>{branch.name}</strong>
                        {branch.isDefault && (
                          <Badge tone="neutral">
                            <span style={{ marginRight: 4 }}>Default</span>
                          </Badge>
                        )}
                      </td>
                      <td className="small">{branch.location ?? '—'}</td>
                      <td>
                        <StatusBadge tone={branch.status === 'active' ? 'green' : 'neutral'}>
                          {branch.status === 'active' ? 'Active' : 'Inactive'}
                        </StatusBadge>
                      </td>
                      <td className="numeric">{branch.staffCount}</td>
                      <td className="numeric">{branch.stockQuantity.toLocaleString()}</td>
                      <td>
                        <div className="table-actions">
                          <Button
                            variant="secondary"
                            onClick={() => {
                              setSelectedId(branch.id);
                              setStockPage(1);
                              setStockSearch('');
                            }}
                          >
                            Open
                          </Button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      {tab === 'transfers' && (
        <section className="card">
          <div className="card-heading">
            <div>
              <h2>Stock transfers</h2>
              <p>
                Stock leaves the sending branch only when the receiving branch confirms receipt, so
                nothing disappears in between.
              </p>
            </div>
            {canCreateTransfer && activeBranches.length >= 2 && (
              <Button
                onClick={() => {
                  setTransferFrom(
                    activeBranches.find((b) => b.id === activeBranchId)?.id ??
                      activeBranches[0]?.id ??
                      '',
                  );
                  setTransferTo('');
                  setTransferNote('');
                  setTransferLines([]);
                  setTransferError(null);
                  setTransferOpen(true);
                }}
              >
                <Plus size={16} /> New transfer
              </Button>
            )}
          </div>
          <div style={{ marginBottom: 12, maxWidth: 260 }}>
            <select
              aria-label="Filter transfers by status"
              className="input"
              value={statusFilter}
              onChange={(event) => setStatusFilter(event.target.value)}
            >
              <option value="">All statuses</option>
              {(['pending', 'in_transit', 'received', 'cancelled'] as const).map((status) => (
                <option key={status} value={status}>
                  {transferStatusLabels[status]}
                </option>
              ))}
            </select>
          </div>
          {transfers.loading && !transfers.data ? (
            <LoadingBlock label="Loading transfers…" />
          ) : transfers.error ? (
            <ErrorBlock message={transfers.error} onRetry={reload} />
          ) : (transfers.data?.items.length ?? 0) === 0 ? (
            <div className="empty-state compact">
              <div className="empty-icon">
                <ArrowLeftRight size={28} />
              </div>
              <h3>No transfers yet</h3>
              <p className="small muted">
                Move stock between branches and track dispatch to receipt.
              </p>
            </div>
          ) : (
            <div className="table-scroll">
              <table className="data-table">
                <thead>
                  <tr>
                    <th scope="col">Reference</th>
                    <th scope="col">Route</th>
                    <th scope="col">Status</th>
                    <th scope="col" className="numeric">
                      Items
                    </th>
                    <th scope="col">Created</th>
                    <th scope="col">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {(transfers.data?.items ?? []).map((transfer) => (
                    <tr key={transfer.id}>
                      <td>
                        <code className="backup-file-chip">{transfer.reference}</code>
                      </td>
                      <td className="small">
                        {transfer.fromBranchName} → {transfer.toBranchName}
                      </td>
                      <td>
                        <StatusBadge tone={transferTone(transfer.status)}>
                          {transferStatusLabels[transfer.status]}
                        </StatusBadge>
                      </td>
                      <td className="numeric">
                        {transfer.itemCount} · {transfer.totalQuantity.toLocaleString()} units
                      </td>
                      <td className="small">{formatDateTime(transfer.createdAt)}</td>
                      <td>
                        <div className="table-actions">
                          <Button
                            variant="secondary"
                            onClick={async () => {
                              try {
                                const detailRow = await api.request<StockTransferDetail>(
                                  `/api/transfers/${transfer.id}`,
                                );
                                setTransferTarget(detailRow);
                              } catch (caught) {
                                notify(errorMessage(caught), 'error');
                              }
                            }}
                          >
                            View
                          </Button>
                          {transfer.status === 'pending' && canCreateTransfer && (
                            <Button
                              variant="secondary"
                              onClick={() => {
                                setTransferTarget({ ...transfer, items: [] });
                                setTransferAction('dispatch');
                              }}
                            >
                              <Send size={14} /> Dispatch
                            </Button>
                          )}
                          {transfer.status === 'in_transit' && canReceive && (
                            <Button
                              onClick={() => {
                                setTransferTarget({ ...transfer, items: [] });
                                setTransferAction('receive');
                              }}
                            >
                              <PackageCheck size={14} /> Receive
                            </Button>
                          )}
                          {transfer.status === 'pending' && canCreateTransfer && (
                            <Button
                              variant="ghost"
                              onClick={() => {
                                setTransferTarget({ ...transfer, items: [] });
                                setTransferAction('cancel');
                              }}
                            >
                              <Ban size={14} /> Cancel
                            </Button>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      {/* Branch detail ------------------------------------------------------------ */}
      <Modal
        open={Boolean(selected)}
        onClose={() => setSelectedId(null)}
        title={selected ? `${selected.code} · ${selected.name}` : 'Branch'}
      >
        {detail.loading && !detail.data ? (
          <LoadingBlock label="Loading branch…" />
        ) : detail.error ? (
          <ErrorBlock message={detail.error} onRetry={reload} />
        ) : detail.data ? (
          <div className="modal-form">
            <div className="info-box">
              <MapPin size={18} />
              <p className="small">
                {detail.data.branch.location ?? 'No location recorded'}
                {detail.data.branch.phone ? ` · ${detail.data.branch.phone}` : ''}
                {detail.data.branch.isDefault ? ' · Default branch' : ''}
              </p>
            </div>
            {canManage && (
              <div className="form-actions" style={{ justifyContent: 'flex-start' }}>
                <Button
                  variant="secondary"
                  onClick={() => {
                    setEditDraft({
                      name: detail.data!.branch.name,
                      location: detail.data!.branch.location ?? '',
                      phone: detail.data!.branch.phone ?? '',
                      email: detail.data!.branch.email ?? '',
                      notes: detail.data!.branch.notes ?? '',
                      status: detail.data!.branch.status,
                    });
                    setEditError(null);
                    setEditOpen(true);
                  }}
                >
                  <Pencil size={14} /> Edit branch
                </Button>
                <Button variant="secondary" onClick={() => setStaffPickerOpen(true)}>
                  <UserPlus size={14} /> Assign staff
                </Button>
              </div>
            )}

            <h3 className="small eyebrow">Assigned staff</h3>
            {detail.data.staff.length === 0 ? (
              <p className="small muted">No staff assigned yet.</p>
            ) : (
              <ul className="notification-list">
                {detail.data.staff.map((member) => (
                  <li key={member.userId}>
                    <span>
                      <strong>{member.fullName}</strong>
                      <span className="small muted">
                        {' '}
                        · {member.roles.join(', ') || 'no roles'}
                      </span>
                    </span>
                    {canManage && (
                      <Button
                        variant="ghost"
                        onClick={() => void removeStaff(member.userId)}
                        disabled={busy}
                        aria-label={`Remove ${member.fullName}`}
                      >
                        <Trash2 size={14} />
                      </Button>
                    )}
                  </li>
                ))}
              </ul>
            )}

            <h3 className="small eyebrow">Branch stock</h3>
            <SearchField
              value={stockSearch}
              onChange={(value) => {
                setStockSearch(value);
                setStockPage(1);
              }}
              placeholder="Search this branch's stock…"
              label="Search branch stock"
            />
            {stock.loading && !stock.data ? (
              <LoadingBlock label="Loading stock…" />
            ) : stock.error ? (
              <ErrorBlock message={stock.error} onRetry={reload} />
            ) : (
              <>
                <div className="table-scroll">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th scope="col">Product</th>
                        <th scope="col" className="numeric">
                          Quantity
                        </th>
                        <th scope="col" className="numeric">
                          Reorder at
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {(stock.data?.items ?? []).map((row) => (
                        <tr key={row.productId}>
                          <td>
                            {row.productName}
                            {row.sku ? <span className="small muted"> · {row.sku}</span> : null}
                          </td>
                          <td className="numeric">
                            {row.quantity.toLocaleString()} {row.baseUnitSymbol}
                          </td>
                          <td className="numeric">{row.reorderLevel}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                {(stock.data?.total ?? 0) > 25 && (
                  <div className="form-actions" style={{ justifyContent: 'space-between' }}>
                    <Button
                      variant="secondary"
                      disabled={stockPage <= 1}
                      onClick={() => setStockPage((page) => Math.max(1, page - 1))}
                    >
                      Previous
                    </Button>
                    <span className="small muted">
                      Page {stockPage} of {Math.max(1, Math.ceil((stock.data?.total ?? 0) / 25))}
                    </span>
                    <Button
                      variant="secondary"
                      disabled={stockPage * 25 >= (stock.data?.total ?? 0)}
                      onClick={() => setStockPage((page) => page + 1)}
                    >
                      Next
                    </Button>
                  </div>
                )}
              </>
            )}
          </div>
        ) : null}
      </Modal>

      {/* Manual create ------------------------------------------------------------ */}
      <Modal open={createOpen} onClose={() => setCreateOpen(false)} title="New branch">
        <form className="modal-form" onSubmit={submitCreate}>
          <FormError message={createError} />
          <Field label="Branch name">
            <input
              className="input"
              required
              value={draft.name}
              onChange={(event) => setDraft({ ...draft, name: event.target.value })}
              placeholder="Ikeja Main"
            />
          </Field>
          <Field
            label="Code"
            hint="Letters, numbers and hyphens. Leave blank to derive it from the name."
          >
            <input
              className="input"
              required
              value={draft.code}
              onChange={(event) => setDraft({ ...draft, code: event.target.value.toUpperCase() })}
              placeholder="IKEJA"
            />
          </Field>
          <Field label="Location">
            <input
              className="input"
              value={draft.location}
              onChange={(event) => setDraft({ ...draft, location: event.target.value })}
              placeholder="12 Allen Avenue, Ikeja"
            />
          </Field>
          <Field label="Phone">
            <input
              className="input"
              value={draft.phone}
              onChange={(event) => setDraft({ ...draft, phone: event.target.value })}
            />
          </Field>
          <Field label="Email">
            <input
              className="input"
              type="email"
              value={draft.email}
              onChange={(event) => setDraft({ ...draft, email: event.target.value })}
            />
          </Field>
          <Field label="Notes">
            <textarea
              className="input"
              rows={2}
              value={draft.notes}
              onChange={(event) => setDraft({ ...draft, notes: event.target.value })}
            />
          </Field>
          <div className="form-actions">
            <Button type="button" variant="secondary" onClick={() => setCreateOpen(false)}>
              Cancel
            </Button>
            <Button busy={busy}>Create branch</Button>
          </div>
        </form>
      </Modal>

      {/* Assisted setup ----------------------------------------------------------- */}
      <Modal open={assistOpen} onClose={() => setAssistOpen(false)} title="Assisted branch setup">
        <form className="modal-form" onSubmit={submitAssist}>
          <p className="small muted">
            Creates the branch (deriving its code), assigns the staff you pick and prepares an
            opening-stock transfer from your default branch.
          </p>
          <FormError message={assistError} />
          <Field label="Branch name">
            <input
              className="input"
              required
              value={assistName}
              onChange={(event) => setAssistName(event.target.value)}
              placeholder="Lekki Phase 1"
            />
          </Field>
          <Field label="Location">
            <input
              className="input"
              value={assistLocation}
              onChange={(event) => setAssistLocation(event.target.value)}
            />
          </Field>
          <Field label="Notes">
            <input
              className="input"
              value={assistNotes}
              onChange={(event) => setAssistNotes(event.target.value)}
            />
          </Field>
          <PickerList
            title="Assign staff"
            search={staffSearch}
            onSearch={setStaffSearch}
            rows={(staffDirectory.data?.users ?? [])
              .filter((row) => row.status === 'active')
              .map((row) => ({
                id: row.id,
                label: row.fullName,
                sub: row.email,
                selected: assistStaffIds.includes(row.id),
              }))}
            loading={staffDirectory.loading}
            error={staffDirectory.error}
            onToggle={(id) =>
              setAssistStaffIds((current) =>
                current.includes(id) ? current.filter((value) => value !== id) : [...current, id],
              )
            }
          />
          <ProductPicker
            lines={assistLines}
            onAdd={(product) =>
              setAssistLines((current) =>
                current.some((line) => line.productId === product.id)
                  ? current
                  : [
                      ...current,
                      {
                        productId: product.id,
                        productName: product.name,
                        unitSymbol: product.baseUnitSymbol,
                        quantity: 1,
                      },
                    ],
              )
            }
            onRemove={(id) =>
              setAssistLines((current) => current.filter((line) => line.productId !== id))
            }
            onQuantity={(id, quantity) =>
              setAssistLines((current) =>
                current.map((line) => (line.productId === id ? { ...line, quantity } : line)),
              )
            }
          />
          <div className="form-actions">
            <Button type="button" variant="secondary" onClick={() => setAssistOpen(false)}>
              Cancel
            </Button>
            <Button busy={busy}>Create with setup</Button>
          </div>
        </form>
      </Modal>

      {/* Edit branch -------------------------------------------------------------- */}
      <Modal open={editOpen} onClose={() => setEditOpen(false)} title="Edit branch">
        <form className="modal-form" onSubmit={submitEdit}>
          <FormError message={editError} />
          <Field label="Branch name">
            <input
              className="input"
              required
              value={editDraft.name}
              onChange={(event) => setEditDraft({ ...editDraft, name: event.target.value })}
            />
          </Field>
          <Field label="Location">
            <input
              className="input"
              value={editDraft.location}
              onChange={(event) => setEditDraft({ ...editDraft, location: event.target.value })}
            />
          </Field>
          <Field label="Phone">
            <input
              className="input"
              value={editDraft.phone}
              onChange={(event) => setEditDraft({ ...editDraft, phone: event.target.value })}
            />
          </Field>
          <Field label="Email">
            <input
              className="input"
              type="email"
              value={editDraft.email}
              onChange={(event) => setEditDraft({ ...editDraft, email: event.target.value })}
            />
          </Field>
          <Field label="Notes">
            <textarea
              className="input"
              rows={2}
              value={editDraft.notes}
              onChange={(event) => setEditDraft({ ...editDraft, notes: event.target.value })}
            />
          </Field>
          <Field label="Status" hint="The default branch cannot be deactivated.">
            <select
              className="input"
              value={editDraft.status}
              onChange={(event) =>
                setEditDraft({ ...editDraft, status: event.target.value as 'active' | 'inactive' })
              }
            >
              <option value="active">Active</option>
              <option value="inactive">Inactive</option>
            </select>
          </Field>
          <div className="form-actions">
            <Button type="button" variant="secondary" onClick={() => setEditOpen(false)}>
              Cancel
            </Button>
            <Button busy={busy}>Save changes</Button>
          </div>
        </form>
      </Modal>

      {/* Staff picker ------------------------------------------------------------- */}
      <Modal open={staffPickerOpen} onClose={() => setStaffPickerOpen(false)} title="Assign staff">
        <div className="modal-form">
          <SearchField
            value={staffSearch}
            onChange={setStaffSearch}
            placeholder="Search staff by name or email…"
            label="Search staff"
          />
          {staffDirectory.loading && !staffDirectory.data ? (
            <LoadingBlock label="Loading staff…" />
          ) : staffDirectory.error ? (
            <ErrorBlock message={staffDirectory.error} onRetry={() => staffDirectory.reload()} />
          ) : (
            <ul className="notification-list">
              {(staffDirectory.data?.users ?? [])
                .filter((row) => row.status === 'active')
                .map((row) => (
                  <li key={row.id}>
                    <span>
                      <strong>{row.fullName}</strong>
                      <span className="small muted"> · {row.email}</span>
                    </span>
                    <Button
                      variant="secondary"
                      disabled={busy}
                      onClick={() => void addStaff(row.id)}
                    >
                      Assign
                    </Button>
                  </li>
                ))}
            </ul>
          )}
        </div>
      </Modal>

      {/* New transfer ------------------------------------------------------------- */}
      <Modal open={transferOpen} onClose={() => setTransferOpen(false)} title="New stock transfer">
        <form className="modal-form" onSubmit={submitTransfer}>
          <FormError message={transferError} />
          <Field label="Sending branch">
            <select
              className="input"
              required
              value={transferFrom}
              onChange={(event) => setTransferFrom(event.target.value)}
            >
              <option value="">Choose a branch…</option>
              {activeBranches.map((branch) => (
                <option key={branch.id} value={branch.id}>
                  {branch.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Receiving branch">
            <select
              className="input"
              required
              value={transferTo}
              onChange={(event) => setTransferTo(event.target.value)}
            >
              <option value="">Choose a branch…</option>
              {activeBranches
                .filter((branch) => branch.id !== transferFrom)
                .map((branch) => (
                  <option key={branch.id} value={branch.id}>
                    {branch.name}
                  </option>
                ))}
            </select>
          </Field>
          <Field label="Note">
            <input
              className="input"
              value={transferNote}
              onChange={(event) => setTransferNote(event.target.value)}
              placeholder="Opening stock for the new location"
            />
          </Field>
          <ProductPicker
            lines={transferLines}
            onAdd={(product) =>
              setTransferLines((current) =>
                current.some((line) => line.productId === product.id)
                  ? current
                  : [
                      ...current,
                      {
                        productId: product.id,
                        productName: product.name,
                        unitSymbol: product.baseUnitSymbol,
                        quantity: 1,
                      },
                    ],
              )
            }
            onRemove={(id) =>
              setTransferLines((current) => current.filter((line) => line.productId !== id))
            }
            onQuantity={(id, quantity) =>
              setTransferLines((current) =>
                current.map((line) => (line.productId === id ? { ...line, quantity } : line)),
              )
            }
          />
          <p className="small muted">
            Stock is deducted from the sending branch only when the receiver confirms the transfer.
          </p>
          <div className="form-actions">
            <Button type="button" variant="secondary" onClick={() => setTransferOpen(false)}>
              Cancel
            </Button>
            <Button busy={busy} disabled={transferLines.length === 0}>
              Create transfer
            </Button>
          </div>
        </form>
      </Modal>

      {/* Transfer detail + actions ------------------------------------------------ */}
      <Modal
        open={Boolean(transferTarget)}
        onClose={() => {
          setTransferTarget(null);
          setTransferAction(null);
        }}
        title={transferTarget ? `Transfer ${transferTarget.reference}` : 'Transfer'}
      >
        {transferTarget && (
          <div className="modal-form">
            <div className="info-box">
              <ArrowLeftRight size={18} />
              <p className="small">
                {transferTarget.fromBranchName} → {transferTarget.toBranchName} ·{' '}
                <StatusBadge tone={transferTone(transferTarget.status)}>
                  {transferStatusLabels[transferTarget.status]}
                </StatusBadge>
              </p>
            </div>
            {transferTarget.items.length > 0 && (
              <div className="table-scroll">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th scope="col">Product</th>
                      <th scope="col">Batch</th>
                      <th scope="col" className="numeric">
                        Quantity
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {transferTarget.items.map((item) => (
                      <tr key={item.id}>
                        <td>{item.productName}</td>
                        <td className="small">{item.batchNumber ?? '—'}</td>
                        <td className="numeric">{item.quantity}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {transferTarget.note && <p className="small muted">{transferTarget.note}</p>}
            {transferAction === null && (
              <div className="form-actions">
                <Button variant="secondary" onClick={() => setTransferTarget(null)}>
                  Close
                </Button>
              </div>
            )}
          </div>
        )}
      </Modal>

      <ConfirmDialog
        open={Boolean(transferAction)}
        title={
          transferAction === 'receive'
            ? 'Receive this transfer?'
            : transferAction === 'dispatch'
              ? 'Dispatch this transfer?'
              : 'Cancel this transfer?'
        }
        message={
          transferAction === 'receive'
            ? `Stock from ${transferTarget?.fromBranchName ?? ''} will be added to ${transferTarget?.toBranchName ?? ''}. This cannot be undone.`
            : transferAction === 'dispatch'
              ? 'The transfer moves to in-transit. Stock leaves the sending branch when it is received.'
              : 'The transfer will be cancelled. No stock has moved.'
        }
        confirmLabel={
          transferAction === 'receive'
            ? 'Receive'
            : transferAction === 'dispatch'
              ? 'Dispatch'
              : 'Cancel transfer'
        }
        danger={transferAction === 'cancel'}
        busy={busy}
        onConfirm={() => void runTransferAction()}
        onCancel={() => {
          setTransferTarget(null);
          setTransferAction(null);
        }}
      />
    </>
  );
}

/** Simple multi-select list used by the assisted-setup staff step. */
function PickerList({
  title,
  search,
  onSearch,
  rows,
  loading,
  error,
  onToggle,
}: {
  title: string;
  search: string;
  onSearch: (value: string) => void;
  rows: { id: string; label: string; sub: string; selected: boolean }[];
  loading: boolean;
  error: string | null;
  onToggle: (id: string) => void;
}) {
  return (
    <div>
      <h3 className="small eyebrow">{title}</h3>
      <SearchField value={search} onChange={onSearch} placeholder="Search staff…" label={title} />
      {loading && !rows.length ? (
        <LoadingBlock label="Loading staff…" />
      ) : error ? (
        <p className="small field-error">{error}</p>
      ) : (
        <ul className="notification-list">
          {rows.map((row) => (
            <li key={row.id}>
              <span>
                <strong>{row.label}</strong>
                <span className="small muted"> · {row.sub}</span>
              </span>
              <Button
                variant={row.selected ? 'primary' : 'secondary'}
                onClick={() => onToggle(row.id)}
              >
                {row.selected ? 'Selected' : 'Add'}
              </Button>
            </li>
          ))}
          {!rows.length && <li className="small muted">No staff match that search.</li>}
        </ul>
      )}
    </div>
  );
}

/** Search products and collect quantities for transfers or opening stock. */
function ProductPicker({
  lines,
  onAdd,
  onRemove,
  onQuantity,
}: {
  lines: TransferLine[];
  onAdd: (product: ProductSummary) => void;
  onRemove: (productId: string) => void;
  onQuantity: (productId: string, quantity: number) => void;
}) {
  const { api } = useApp();
  const [search, setSearch] = useState('');
  const [deferred, setDeferred] = useState('');
  useEffect(() => {
    const timer = setTimeout(() => setDeferred(search), 250);
    return () => clearTimeout(timer);
  }, [search]);
  const matches = useAsync(async () => {
    if (deferred.trim().length < 2) return [] as ProductSummary[];
    const page = await api.request<{ items: ProductSummary[] }>(
      `/api/products?search=${encodeURIComponent(deferred)}&pageSize=8`,
    );
    return page.items;
  }, [deferred, api]);

  return (
    <div>
      <h3 className="small eyebrow">Products</h3>
      <SearchField
        value={search}
        onChange={setSearch}
        placeholder="Search products to add…"
        label="Search products"
      />
      {deferred.trim().length >= 2 && (
        <ul className="notification-list">
          {(matches.data ?? []).map((product) => (
            <li key={product.id}>
              <span>
                <strong>{product.name}</strong>
                <span className="small muted">
                  {' '}
                  · {product.stockQuantity.toLocaleString()} {product.baseUnitSymbol} on hand
                </span>
              </span>
              <Button variant="secondary" onClick={() => onAdd(product)}>
                <Plus size={14} />
              </Button>
            </li>
          ))}
          {matches.loading && !matches.data && <li className="small muted">Searching…</li>}
          {!matches.loading && deferred.trim().length >= 2 && (matches.data ?? []).length === 0 && (
            <li className="small muted">No products match.</li>
          )}
        </ul>
      )}
      {lines.length > 0 && (
        <div className="table-scroll" style={{ marginTop: 8 }}>
          <table className="data-table">
            <thead>
              <tr>
                <th scope="col">Product</th>
                <th scope="col" className="numeric">
                  Quantity
                </th>
                <th scope="col" />
              </tr>
            </thead>
            <tbody>
              {lines.map((line) => (
                <tr key={line.productId}>
                  <td>{line.productName}</td>
                  <td className="numeric">
                    <input
                      className="input"
                      style={{ width: 90 }}
                      type="number"
                      min={1}
                      value={line.quantity}
                      aria-label={`Quantity for ${line.productName}`}
                      onChange={(event) =>
                        onQuantity(line.productId, Math.max(1, Number(event.target.value) || 1))
                      }
                    />{' '}
                    <span className="small muted">{line.unitSymbol}</span>
                  </td>
                  <td>
                    <Button
                      variant="ghost"
                      onClick={() => onRemove(line.productId)}
                      aria-label={`Remove ${line.productName}`}
                    >
                      <Trash2 size={14} />
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
