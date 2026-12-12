import { useState } from 'react';
import {
  CheckCircle2,
  FileText,
  MonitorSmartphone,
  Printer,
  RefreshCw,
  Save,
  Trash2,
} from 'lucide-react';
import {
  hasPermission,
  printerKindLabels,
  receiptPreferencesSchema,
  type PrintJobInput,
  type ReceiptPreferences,
} from '@medimart/shared';
import { useApp } from '../../lib/context';
import { errorMessage } from '../../lib/api';
import { Badge, Button, FormError, PageHeading } from '../../components/ui';
import { formatDateTime, useAsync } from '../inventory/lib';
import { ErrorBlock, Field, LoadingBlock } from '../inventory/shared';
import { printWithPreferences, printerEnumerationSupported } from '../../lib/print';

type PrintingBootstrap = {
  shop: {
    businessName: string;
    shopAddress: string;
    shopPhone: string;
    shopEmail: string;
    receiptFooter: string;
  };
  preferences: ReceiptPreferences;
  printers: Array<{
    id: string;
    name: string;
    kind: 'thermal' | 'a4';
    paperMm: number;
    isDefault: boolean;
  }>;
};

type PrintJob = {
  id: string;
  receipt_number: string | null;
  printer_kind: string;
  printer_name: string;
  copies: number;
  document_type: string;
  status: string;
  requested_by_name: string | null;
  created_at: string;
};

/** A test slip rendered by the same print path a real receipt uses. */
function TestSlip({
  businessName,
  printerName,
  note,
}: {
  businessName: string;
  printerName: string;
  note: string;
}) {
  return (
    <article className="receipt-sheet receipt-thermal test-slip">
      <header className="receipt-header">
        <h2>{businessName}</h2>
        <div className="receipt-badge-row">
          <span className="receipt-doc-title">PRINTER TEST SLIP</span>
        </div>
      </header>
      <div className="receipt-divider" />
      <dl className="receipt-meta">
        <div>
          <dt>Printed</dt>
          <dd>{formatDateTime(new Date().toISOString())}</dd>
        </div>
        <div>
          <dt>Printer</dt>
          <dd>{printerName || 'Operating system default'}</dd>
        </div>
        {note && (
          <div>
            <dt>Note</dt>
            <dd>{note}</dd>
          </div>
        )}
      </dl>
      <div className="receipt-divider" />
      <p className="small muted">
        MediMart sent this slip through your computer&rsquo;s own print dialog. It is not a sale; no
        stock or money was touched.
      </p>
      <footer className="receipt-footer">
        <small>If this is readable and aligned, the printer is ready.</small>
      </footer>
    </article>
  );
}

export function PrintingPanel() {
  const { api, user, notify, connection } = useApp();
  const canManage = Boolean(user && hasPermission(user.permissions, 'hardware.manage'));
  const bootstrap = useAsync(
    () => api.request<PrintingBootstrap>('/api/hardware/printing'),
    [canManage],
  );
  const jobs = useAsync(() => api.request<{ jobs: PrintJob[] }>('/api/hardware/print-jobs'), []);
  const [draft, setDraft] = useState<ReceiptPreferences | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [testNote, setTestNote] = useState('Alignment check from MediMart');
  const [testing, setTesting] = useState(false);
  const [newPrinterName, setNewPrinterName] = useState('');
  const preferences = draft ?? bootstrap.data?.preferences ?? null;

  function update<K extends keyof ReceiptPreferences>(key: K, value: ReceiptPreferences[K]) {
    setDraft({
      ...(preferences ?? (bootstrap.data!.preferences as ReceiptPreferences)),
      [key]: value,
    });
  }

  async function save() {
    if (!preferences) return;
    setError(null);
    const parsed = receiptPreferencesSchema.safeParse(preferences);
    if (!parsed.success) {
      setError(parsed.error.issues.map((issue) => issue.message).join(' '));
      return;
    }
    setSaving(true);
    try {
      const saved = await api.request<ReceiptPreferences>(
        '/api/hardware/printing/preferences',
        'PUT',
        parsed.data,
      );
      setDraft(saved);
      bootstrap.reload();
      notify('Receipt printing settings saved.', 'success');
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setSaving(false);
    }
  }

  async function recordJob(input: PrintJobInput) {
    // The record is best-effort: a disconnected browser must still be able to print a receipt it
    // already holds, so a failed record is reported and never blocks printing.
    try {
      await api.request('/api/hardware/print-jobs', 'POST', input);
      jobs.reload();
    } catch {
      if (connection === 'online') notify('Print event could not be recorded.', 'error');
    }
  }

  async function runTest() {
    if (!preferences || !bootstrap.data) return;
    setTesting(true);
    try {
      const outcome = await printWithPreferences(preferences);
      await recordJob({
        printerKind: preferences.printerKind,
        printerName: preferences.printerName,
        copies: preferences.copies,
        documentType: 'printer_test',
        status: outcome === 'sent' ? 'printed' : 'failed',
      });
      notify(
        outcome === 'sent'
          ? 'Test slip sent to your printer.'
          : 'The browser blocked the print dialog. Allow printing and try again.',
        outcome === 'sent' ? 'success' : 'error',
      );
    } finally {
      setTesting(false);
    }
  }

  async function addPrinter() {
    if (!preferences || !newPrinterName.trim()) return;
    setError(null);
    try {
      await api.request('/api/hardware/printers', 'POST', {
        name: newPrinterName.trim(),
        kind: preferences.printerKind,
        paperMm: preferences.printerKind === 'a4' ? 210 : preferences.thermalWidthMm,
        isDefault: (bootstrap.data?.printers.length ?? 0) === 0,
      });
      setNewPrinterName('');
      bootstrap.reload();
      notify('Printer profile saved.', 'success');
    } catch (caught) {
      setError(errorMessage(caught));
    }
  }

  async function removePrinter(id: string) {
    try {
      await api.request(`/api/hardware/printers/${id}`, 'DELETE');
      bootstrap.reload();
      notify('Printer profile removed.', 'success');
    } catch (caught) {
      setError(errorMessage(caught));
    }
  }

  if (bootstrap.loading && !bootstrap.data)
    return <LoadingBlock label="Loading printer settings…" />;
  if (bootstrap.error) return <ErrorBlock message={bootstrap.error} onRetry={bootstrap.reload} />;
  if (!bootstrap.data || !preferences) return null;

  return (
    <div className="hardware-panel">
      <PageHeading
        eyebrow="Hardware"
        title="Receipt printers"
        description="Print sales receipts on a thermal roll or on ordinary A4 paper through your computer's own print dialog."
        action={
          <Button variant="secondary" onClick={bootstrap.reload} busy={bootstrap.loading}>
            <RefreshCw size={15} /> Refresh
          </Button>
        }
      />
      <FormError message={error} />

      <div className="hardware-grid">
        <section className="card">
          <div className="card-heading">
            <div>
              <h2>Receipt configuration</h2>
              <p>
                These settings are remembered for every till on this business. Each cashier can
                still choose a printer in the print dialog.
              </p>
            </div>
          </div>
          <fieldset className="fieldset-reset" disabled={!canManage}>
            <Field label="Printer type">
              <select
                value={preferences.printerKind}
                onChange={(event) => update('printerKind', event.target.value as 'thermal' | 'a4')}
              >
                <option value="thermal">{printerKindLabels.thermal}</option>
                <option value="a4">{printerKindLabels.a4}</option>
              </select>
            </Field>
            {preferences.printerKind === 'thermal' && (
              <Field
                label="Roll width"
                hint="58 mm fits handheld printers; 80 mm is the usual counter printer."
              >
                <select
                  value={String(preferences.thermalWidthMm)}
                  onChange={(event) =>
                    update('thermalWidthMm', Number(event.target.value) as 58 | 80)
                  }
                >
                  <option value="58">58 mm</option>
                  <option value="80">80 mm</option>
                </select>
              </Field>
            )}
            <Field
              label="Printer name on receipts"
              hint="Shown in the print dialog and on the record of each print. The browser's own printer list is the authority."
            >
              <input
                value={preferences.printerName}
                maxLength={120}
                placeholder="e.g. EPSON TM-T20III"
                onChange={(event) => update('printerName', event.target.value)}
              />
            </Field>
            <Field label="Copies per receipt">
              <select
                value={String(preferences.copies)}
                onChange={(event) => update('copies', Number(event.target.value))}
              >
                <option value="1">1 copy</option>
                <option value="2">2 copies</option>
                <option value="3">3 copies</option>
              </select>
            </Field>
            <div className="hardware-checks">
              {(
                [
                  ['showHeader', 'Print the shop name header'],
                  ['showBusinessDetails', 'Print address and phone'],
                  ['showCashier', 'Print who served the customer'],
                  ['showPaymentBreakdown', 'Print the payment breakdown'],
                  ['showReversalRecord', 'Print refund/void records'],
                  ['autoPrintAfterSale', 'Open the print dialog after every sale'],
                ] as Array<[keyof ReceiptPreferences, string]>
              ).map(([key, label]) => (
                <label key={key} className="checkbox-inline">
                  <input
                    type="checkbox"
                    checked={Boolean(preferences[key])}
                    onChange={(event) => update(key, event.target.checked as never)}
                  />
                  <span>{label}</span>
                </label>
              ))}
            </div>
            {canManage && (
              <div className="form-actions">
                <Button type="button" busy={saving} onClick={() => void save()}>
                  <Save size={15} /> Save settings
                </Button>
                <Button
                  type="button"
                  variant="secondary"
                  busy={testing}
                  onClick={() => void runTest()}
                >
                  <Printer size={15} /> Print test slip
                </Button>
              </div>
            )}
          </fieldset>
          {!canManage && (
            <p className="small muted">
              Your role can print receipts but not change these settings. Ask an owner or
              administrator.
            </p>
          )}
          <Field label="Test slip note">
            <input
              value={testNote}
              maxLength={200}
              onChange={(event) => setTestNote(event.target.value)}
            />
          </Field>
          <p className="small muted">
            {printerEnumerationSupported()
              ? 'Your browser lists installed printers inside its print dialog. Choose the thermal printer there for receipts.'
              : 'This device opens the system print sheet instead of a printer list. Pick the printer there.'}
          </p>
        </section>

        <section className="card">
          <div className="card-heading">
            <div>
              <h2>Printer profiles</h2>
              <p>Named printers for each till, so a reprint goes to the right device.</p>
            </div>
          </div>
          {bootstrap.data.printers.length === 0 ? (
            <p className="small muted">No named printers yet. The print dialog still works.</p>
          ) : (
            <ul className="hardware-list">
              {bootstrap.data.printers.map((printer) => (
                <li key={printer.id}>
                  <div>
                    <strong>{printer.name}</strong>
                    <span className="small muted">
                      {printerKindLabels[printer.kind]}
                      {printer.kind === 'thermal' ? ` · ${printer.paperMm} mm` : ''}
                    </span>
                  </div>
                  <div className="hardware-list-actions">
                    {printer.isDefault && <Badge tone="green">Default</Badge>}
                    {canManage && (
                      <Button
                        type="button"
                        variant="ghost"
                        onClick={() => void removePrinter(printer.id)}
                        aria-label={`Remove ${printer.name}`}
                      >
                        <Trash2 size={15} />
                      </Button>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}
          {canManage && (
            <div className="inline-field-row">
              <input
                aria-label="New printer name"
                value={newPrinterName}
                placeholder="Add a printer name…"
                maxLength={120}
                onChange={(event) => setNewPrinterName(event.target.value)}
              />
              <Button type="button" variant="secondary" onClick={() => void addPrinter()}>
                Add
              </Button>
            </div>
          )}
          <div className="hardware-note">
            <MonitorSmartphone size={16} />
            <p>
              Printing is done by this computer. A USB or Bluetooth thermal printer therefore works
              even when the shop server is briefly unreachable, because the receipt already on
              screen prints from the browser.
            </p>
          </div>
        </section>
      </div>

      <section className="card">
        <div className="card-heading">
          <div>
            <h2>Recent print jobs</h2>
            <p>
              A record of what was sent to a printer. It proves a print was requested; it cannot
              prove paper came out.
            </p>
          </div>
          <Button variant="secondary" busy={jobs.loading} onClick={jobs.reload}>
            <RefreshCw size={15} /> Refresh
          </Button>
        </div>
        {jobs.loading && !jobs.data ? (
          <LoadingBlock label="Loading print jobs…" />
        ) : (jobs.data?.jobs.length ?? 0) === 0 ? (
          <p className="small muted">No print jobs recorded yet.</p>
        ) : (
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th>When</th>
                  <th>Document</th>
                  <th>Receipt</th>
                  <th>Printer</th>
                  <th>By</th>
                  <th>Result</th>
                </tr>
              </thead>
              <tbody>
                {jobs.data!.jobs.map((job) => (
                  <tr key={job.id}>
                    <td>{formatDateTime(job.created_at)}</td>
                    <td>{job.document_type.replaceAll('_', ' ')}</td>
                    <td>{job.receipt_number ?? '—'}</td>
                    <td>
                      {job.printer_name || 'System default'} · {job.printer_kind} · {job.copies}×
                    </td>
                    <td>{job.requested_by_name ?? '—'}</td>
                    <td>
                      <Badge tone={job.status === 'printed' ? 'green' : 'amber'}>
                        {job.status === 'printed' ? 'Sent' : 'Blocked'}
                      </Badge>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="card">
        <div className="card-heading">
          <div>
            <h2>Test slip preview</h2>
            <p>
              <CheckCircle2 size={14} /> {bootstrap.data.shop.businessName} · this is exactly what
              the test prints.
            </p>
          </div>
          <Button variant="secondary" busy={testing} onClick={() => void runTest()}>
            <FileText size={15} /> Print test
          </Button>
        </div>
        <div className="receipt-preview-stage">
          <TestSlip
            businessName={bootstrap.data.shop.businessName}
            printerName={preferences.printerName}
            note={testNote}
          />
        </div>
      </section>
    </div>
  );
}
