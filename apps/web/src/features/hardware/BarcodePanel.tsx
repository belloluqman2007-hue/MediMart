import { useState } from 'react';
import { Barcode, FileDown, Printer, RefreshCw, Save, Search } from 'lucide-react';
import {
  barcodeSymbologyLabels,
  hasPermission,
  validateBarcode,
  type BarcodeLabelProduct,
  type Paginated,
  type ProductSummary,
} from '@medimart/shared';
import { useApp } from '../../lib/context';
import { errorMessage } from '../../lib/api';
import { Badge, Button, FormError, PageHeading } from '../../components/ui';
import { buildQuery, useAsync } from '../inventory/lib';
import { ErrorBlock, Field, LoadingBlock, SearchField } from '../inventory/shared';
import { BarcodeLabel, BarcodeSymbol } from './BarcodeLabel';
import { printWithPreferences } from '../../lib/print';
import { encodeBarcode } from '../../lib/barcode';

type Assignment = {
  id: string;
  code: string;
  symbology: keyof typeof barcodeSymbologyLabels;
  source: string;
  isPrimary: boolean;
  createdAt: string;
};

type LabelPayload = {
  product: {
    id: string;
    name: string;
    sku: string | null;
    barcode: string;
    sellingPriceKobo: number;
    baseUnitSymbol: string;
    typeLabel: string;
  };
  symbology: keyof typeof barcodeSymbologyLabels;
  printable: boolean;
  reason: string | null;
};

export function BarcodePanel() {
  const { api, user, notify } = useApp();
  const canManage = Boolean(user && hasPermission(user.permissions, 'hardware.manage'));
  const [search, setSearch] = useState('');
  const [selected, setSelected] = useState<ProductSummary | null>(null);
  const [scan, setScan] = useState('');
  const [scanResult, setScanResult] = useState<BarcodeLabelProduct | null>(null);
  const [newCode, setNewCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [copies, setCopies] = useState(12);
  const [showPrice, setShowPrice] = useState(true);

  const products = useAsync(
    () =>
      api.request<Paginated<ProductSummary>>(
        `/api/products${buildQuery({ search: search || undefined, pageSize: 12 })}`,
      ),
    [search],
  );
  const label = useAsync(
    () =>
      selected
        ? api.request<LabelPayload>(`/api/hardware/barcodes/${selected.id}/label`)
        : Promise.resolve(null),
    [selected?.id],
  );
  const assignments = useAsync(
    () =>
      selected
        ? api.request<{ barcodes: Assignment[] }>(`/api/hardware/barcodes/${selected.id}`)
        : Promise.resolve(null),
    [selected?.id],
  );

  function reloadAll() {
    label.reload();
    assignments.reload();
    products.reload();
  }

  async function generate() {
    if (!selected) return;
    setError(null);
    setBusy(true);
    try {
      await api.request(`/api/hardware/barcodes/${selected.id}/generate`, 'POST', {});
      notify('New EAN-13 shelf code generated.', 'success');
      reloadAll();
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  }

  async function assign() {
    if (!selected) return;
    setError(null);
    const check = validateBarcode(newCode);
    if (!check.valid) {
      setError(check.message);
      return;
    }
    setBusy(true);
    try {
      await api.request('/api/hardware/barcodes', 'POST', {
        productId: selected.id,
        barcode: newCode,
      });
      setNewCode('');
      notify('Barcode assigned.', 'success');
      reloadAll();
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  }

  async function remove(id: string) {
    if (!selected) return;
    try {
      await api.request(`/api/hardware/barcodes/${selected.id}/${id}`, 'DELETE');
      reloadAll();
    } catch (caught) {
      setError(errorMessage(caught));
    }
  }

  async function lookup() {
    setError(null);
    setScanResult(null);
    try {
      const result = await api.request<{
        product: BarcodeLabelProduct | null;
        matchedOn: string | null;
      }>(`/api/pos/barcode-lookup${buildQuery({ code: scan })}`);
      if (!result.product) {
        setError('No product in this branch carries that barcode.');
        return;
      }
      setScanResult(result.product);
    } catch (caught) {
      setError(errorMessage(caught));
    }
  }

  async function printLabels() {
    await printWithPreferences({
      printerKind: 'a4',
      thermalWidthMm: 80,
      printerName: '',
      copies: 1,
      showHeader: true,
      showBusinessDetails: true,
      showCashier: true,
      showPaymentBreakdown: true,
      showReversalRecord: true,
      autoPrintAfterSale: false,
    });
  }

  return (
    <div className="hardware-panel">
      <PageHeading
        eyebrow="Hardware"
        title="Barcodes and labels"
        description="Scan into the POS, look up any product by code, and generate shelf labels that a scanner will actually read."
        action={
          <Button variant="secondary" busy={products.loading} onClick={reloadAll}>
            <RefreshCw size={15} /> Refresh
          </Button>
        }
      />
      <FormError message={error} />

      <div className="hardware-grid">
        <section className="card">
          <div className="card-heading">
            <div>
              <h2>
                <Barcode size={16} /> Scan or look up a code
              </h2>
              <p>
                A USB or Bluetooth scanner types the code and presses Enter. It works anywhere this
                box has focus.
              </p>
            </div>
          </div>
          <form
            className="inline-field-row"
            onSubmit={(event) => {
              event.preventDefault();
              void lookup();
            }}
          >
            <input
              aria-label="Scan or type a barcode"
              value={scan}
              placeholder="Scan a barcode, then press Enter…"
              onChange={(event) => setScan(event.target.value)}
              autoFocus
            />
            <Button type="submit" variant="secondary">
              <Search size={15} /> Look up
            </Button>
          </form>
          {scanResult && (
            <div className="scan-result">
              <div>
                <strong>{scanResult.name}</strong>
                <span className="small muted">
                  {scanResult.sku ?? 'No SKU'} · {scanResult.barcode ?? 'no primary code'}
                </span>
              </div>
              <p>
                Open it in the catalogue to print a label or see its codes. This lookup never
                changes stock or price.
              </p>
            </div>
          )}
        </section>

        <section className="card">
          <div className="card-heading">
            <div>
              <h2>Find a product</h2>
              <p>Search by name, SKU or barcode to manage its labels.</p>
            </div>
          </div>
          <SearchField
            value={search}
            onChange={setSearch}
            label="Search products for barcode management"
            placeholder="Search name, SKU, barcode…"
          />
          {products.loading && !products.data ? (
            <LoadingBlock label="Searching catalogue…" />
          ) : products.error ? (
            <ErrorBlock message={products.error} onRetry={products.reload} />
          ) : (
            <ul className="hardware-list">
              {(products.data?.items ?? []).map((product) => (
                <li key={product.id}>
                  <div>
                    <strong>{product.name}</strong>
                    <span className="small muted">
                      {product.sku ?? 'No SKU'} · {product.barcode ?? 'no barcode'}
                    </span>
                  </div>
                  <Button
                    type="button"
                    variant={selected?.id === product.id ? 'primary' : 'secondary'}
                    onClick={() => setSelected(product)}
                  >
                    {selected?.id === product.id ? 'Selected' : 'Select'}
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>

      {selected && (
        <section className="card">
          <div className="card-heading">
            <div>
              <h2>{selected.name}</h2>
              <p>Barcode assignments and printable labels.</p>
            </div>
            {label.data ? (
              label.data.product.barcode ? (
                <Badge tone={label.data.printable ? 'green' : 'amber'}>
                  {barcodeSymbologyLabels[label.data.symbology]}
                </Badge>
              ) : (
                <Badge tone="amber">No code yet</Badge>
              )
            ) : null}
          </div>
          {label.loading && !label.data ? (
            <LoadingBlock label="Loading label data…" />
          ) : label.error ? (
            <ErrorBlock message={label.error} onRetry={label.reload} />
          ) : label.data ? (
            <div className="barcode-workspace">
              <div className="barcode-controls">
                {label.data.product.barcode ? (
                  <div className="barcode-preview">
                    <BarcodeLabel
                      product={label.data.product}
                      quantity={1}
                      showPrice={showPrice}
                      symbology={label.data.symbology}
                    />
                  </div>
                ) : (
                  <p className="hardware-note">
                    This product has no code yet. Generate a valid in-store EAN-13 (reserved{' '}
                    <span className="mono">20</span> prefix) to print shelf labels a scanner will
                    read.
                  </p>
                )}
                {!label.data.printable && label.data.product.barcode && (
                  <p className="hardware-warning">
                    This code cannot be printed as a standard barcode: {label.data.reason}
                  </p>
                )}
                <Field label="Label copies">
                  <input
                    type="number"
                    min={1}
                    max={120}
                    value={copies}
                    onChange={(event) => setCopies(Number(event.target.value || 1))}
                  />
                </Field>
                <label className="checkbox-inline">
                  <input
                    type="checkbox"
                    checked={showPrice}
                    onChange={(event) => setShowPrice(event.target.checked)}
                  />
                  <span>Print the price on the label</span>
                </label>
                {canManage && (
                  <div className="form-actions">
                    <Button
                      type="button"
                      busy={busy}
                      variant={label.data.product.barcode ? 'secondary' : 'primary'}
                      onClick={() => void generate()}
                    >
                      <Save size={15} /> Generate EAN-13
                    </Button>
                    <Button
                      type="button"
                      variant="secondary"
                      onClick={() => void printLabels()}
                      disabled={!label.data.printable}
                    >
                      <Printer size={15} /> Print labels
                    </Button>
                  </div>
                )}
              </div>

              <div className="barcode-assignments">
                <h3 className="hardware-subheading">Codes on this product</h3>
                <ul className="hardware-list">
                  {(assignments.data?.barcodes ?? []).map((entry) => (
                    <li key={entry.id}>
                      <div>
                        <strong className="mono">{entry.code}</strong>
                        <span className="small muted">
                          {barcodeSymbologyLabels[entry.symbology]} · {entry.source}
                          {encodeBarcode(entry.code) ? '' : ' · not a standard symbol'}
                        </span>
                      </div>
                      <div className="hardware-list-actions">
                        {entry.isPrimary ? (
                          <Badge tone="green">Primary</Badge>
                        ) : (
                          canManage && (
                            <Button
                              type="button"
                              variant="ghost"
                              aria-label={`Remove ${entry.code}`}
                              onClick={() => void remove(entry.id)}
                            >
                              <FileDown size={15} />
                            </Button>
                          )
                        )}
                      </div>
                    </li>
                  ))}
                </ul>
                {canManage && (
                  <div className="form-actions">
                    <input
                      aria-label="New barcode"
                      value={newCode}
                      placeholder="Scan or type an additional code…"
                      onChange={(event) => setNewCode(event.target.value)}
                    />
                    <Button
                      type="button"
                      variant="secondary"
                      busy={busy}
                      onClick={() => void assign()}
                    >
                      Assign code
                    </Button>
                  </div>
                )}
              </div>
            </div>
          ) : null}
        </section>
      )}

      {copies > 1 && label.data?.printable && (
        <section className="card">
          <div className="card-heading">
            <div>
              <h2>Label sheet preview</h2>
              <p>
                {copies} labels · {label.data.symbology.toUpperCase()}
              </p>
            </div>
          </div>
          <BarcodeLabel
            product={label.data.product}
            quantity={Math.min(copies, 60)}
            showPrice={showPrice}
            symbology={label.data.symbology}
          />
        </section>
      )}

      {selected && label.data?.product.barcode && (
        <section className="card">
          <div className="card-heading">
            <div>
              <h2>Single symbol</h2>
              <p>The exact bars a scanner sees — generated locally, no barcode service.</p>
            </div>
          </div>
          <BarcodeSymbol text={label.data.product.barcode} heightMm={18} />
        </section>
      )}
    </div>
  );
}
