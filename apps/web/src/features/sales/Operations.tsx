import { useRef, useState, type ReactNode, type FormEvent } from 'react';
import {
  paymentMethods,
  paymentMethodLabels,
  type CustomerDetail,
  type ProductDetail,
  type WholesalePrice,
} from '@medimart/shared';
import { Button, FormError } from '../../components/ui';
import { useApp } from '../../lib/context';
import { errorMessage } from '../../lib/api';
import {
  formatDateTime,
  formatMoney,
  koboToNairaInput,
  nairaToKobo,
  useAsync,
} from '../inventory/lib';

function Operation({
  path,
  children,
  label,
  reload,
  put = false,
}: {
  path: string;
  children: ReactNode;
  label: string;
  reload: () => void;
  put?: boolean;
}) {
  const { api, notify } = useApp();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const operation = useRef<string | null>(null);
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const payload: Record<string, unknown> = {};
    for (const [key, value] of new FormData(form)) {
      const v = String(value).trim();
      if (key === 'amount' || key === 'price') {
        const amount = nairaToKobo(v);
        if ((v || key === 'amount') && !amount) {
          setError('Enter a positive price or amount in naira.');
          return;
        }
        payload[key] = v ? amount : null;
      } else if (['minimum', 'quantity', 'discount'].includes(key))
        payload[key] = v ? Number(v) : null;
      else payload[key] = v;
    }
    if (!put) payload.operationId = operation.current ??= crypto.randomUUID();
    setBusy(true);
    setError(null);
    try {
      await api.request(path, put ? 'PUT' : 'POST', payload);
      operation.current = null;
      form.reset();
      reload();
      notify('Saved successfully.', 'success');
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }
  return (
    <form
      onSubmit={submit}
      className="inventory-filters"
      onChange={() => {
        operation.current = null;
      }}
    >
      {children}
      <Button type="submit" busy={busy}>
        {label}
      </Button>
      <FormError message={error} />
    </form>
  );
}
function Method() {
  return (
    <label className="field-label">
      Payment method
      <select name="method">
        {paymentMethods.map((m) => (
          <option key={m} value={m}>
            {paymentMethodLabels[m]}
          </option>
        ))}
      </select>
    </label>
  );
}
function Reason() {
  return (
    <label className="field-label">
      Reason
      <input required name="reason" minLength={3} maxLength={200} />
    </label>
  );
}
export function CorrectPayment({ id, reload }: { id: string; reload: () => void }) {
  return (
    <details>
      <summary>Correct method</summary>
      <Operation path={`/api/payments/${id}/corrections`} label="Correct payment" reload={reload}>
        <Method />
        <Reason />
      </Operation>
    </details>
  );
}
export function ReturnGoods({ id, max, reload }: { id: string; max: number; reload: () => void }) {
  return (
    <details>
      <summary>Return goods</summary>
      <Operation
        path={`/api/receipt-items/${id}/returns`}
        label="Return to supplier"
        reload={reload}
      >
        <label className="field-label">
          Purchase units
          <input type="number" name="quantity" required min={1} max={max} />
        </label>
        <Reason />
      </Operation>
    </details>
  );
}
export function AccountTerms({
  customer: c,
  reload,
}: {
  customer: CustomerDetail;
  reload: () => void;
}) {
  const { user } = useApp();
  const grants = user?.permissions ?? [];
  return (
    <section className="card inventory-card">
      <h2>
        Customer deposits · {formatMoney(c.deposits.reduce((sum, d) => sum + d.remaining, 0))}{' '}
        available
      </h2>
      {grants.includes('payments.record') && (
        <Operation path={`/api/customers/${c.id}/deposits`} label="Receive deposit" reload={reload}>
          <label className="field-label">
            Amount (₦)
            <input inputMode="decimal" name="amount" required />
          </label>
          <Method />
          <label className="field-label">
            Reference
            <input name="reference" maxLength={80} />
          </label>
        </Operation>
      )}
      {c.deposits.map((d) => (
        <p key={d.id}>
          {formatDateTime(d.created_at)} · {paymentMethodLabels[d.method]} · {d.reference} ·{' '}
          {formatMoney(d.amount)} received · {formatMoney(d.remaining)} left
        </p>
      ))}
      <h2>
        {c.wholesaleDiscount === null
          ? 'Retail only'
          : `Wholesale approved · ${c.wholesaleDiscount}% additional discount`}
      </h2>
      {grants.includes('products.edit') && grants.includes('customers.manage') && (
        <Operation
          key={String(c.wholesaleDiscount)}
          path={`/api/customers/${c.id}/wholesale`}
          put
          label="Save eligibility"
          reload={reload}
        >
          <label className="field-label">
            Wholesale discount % (0 to approve, blank to disable)
            <input
              name="discount"
              type="number"
              min={0}
              max={99}
              defaultValue={c.wholesaleDiscount ?? ''}
            />
          </label>
        </Operation>
      )}
    </section>
  );
}
export function WholesaleEditor({ product: p }: { product: ProductDetail }) {
  const { api } = useApp();
  const path = `/api/products/${p.id}/wholesale`;
  const prices = useAsync(() => api.request<WholesalePrice[]>(path), [path]);
  return (
    <section className="card inventory-card">
      <h2>Wholesale pricing</h2>
      <p>Set a price per selling unit. Leave blank to disable. Only approved customers qualify.</p>
      <FormError message={prices.error} />
      {prices.data &&
        [{ unitId: p.baseUnitId, factor: 1, symbol: p.baseUnitSymbol }, ...p.units].map((u) => {
          const price = prices.data?.find((r) => r.unitId === u.unitId && r.factor === u.factor);
          return (
            <Operation
              key={`${u.unitId}:${price?.price}:${price?.minimum}`}
              path={path}
              label="Save unit"
              reload={prices.reload}
              put
            >
              <input type="hidden" name="unitId" value={u.unitId} />
              <label className="field-label">
                ₦ per {u.symbol}
                <input
                  inputMode="decimal"
                  name="price"
                  defaultValue={price ? koboToNairaInput(price.price) : ''}
                />
              </label>
              <label className="field-label">
                Minimum {u.symbol}
                <input
                  type="number"
                  required
                  min={1}
                  name="minimum"
                  defaultValue={price?.minimum ?? 1}
                />
              </label>
            </Operation>
          );
        })}
    </section>
  );
}
