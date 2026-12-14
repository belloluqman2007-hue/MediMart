import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  Activity,
  AlertTriangle,
  ArrowRight,
  ArrowUpRight,
  CalendarDays,
  CheckCircle2,
  Clock,
  HeartPulse,
  HelpCircle,
  Layers3,
  LockKeyhole,
  LogIn,
  Package,
  Pill,
  Plus,
  Receipt,
  ShieldCheck,
  ShoppingBag,
  ShoppingCart,
  Sparkles,
  Store,
  TrendingUp,
  UserPlus,
  Users,
  Wallet,
  Wifi,
  WifiOff,
} from 'lucide-react';
import {
  hasPermission,
  type FinancialDashboardSummary,
  type InventoryDashboard,
  type SalesDashboardSummary,
} from '@medimart/shared';
import { useApp } from '../lib/context';
import { PageHeading } from '../components/ui';
import { formatMoney, formatDateTime } from './inventory/lib';

type Loaded<T> = { userId: string; data: T | null; ready: boolean } | null;

export function Dashboard() {
  const { user, api, bootstrap, connection, runtime } = useApp();
  const userId = user?.id;
  const canSeeInventory = Boolean(user && hasPermission(user.permissions, 'inventory.view'));
  const canSeeSales = Boolean(user && hasPermission(user.permissions, 'sales.view'));
  const canSeeFinance = Boolean(user && hasPermission(user.permissions, 'reports.view'));

  const [inventory, setInventory] = useState<Loaded<InventoryDashboard>>(null);
  const [sales, setSales] = useState<Loaded<SalesDashboardSummary>>(null);
  const [finance, setFinance] = useState<Loaded<FinancialDashboardSummary>>(null);

  // Only the signed-in user may see the figures they fetched; a previous user's data is discarded.
  const inventoryReady =
    !canSeeInventory || Boolean(inventory && inventory.userId === userId && inventory.ready);
  const salesReady = !canSeeSales || Boolean(sales && sales.userId === userId && sales.ready);
  const inventoryData =
    canSeeInventory && inventory && inventory.userId === userId ? inventory.data : null;
  const salesData = canSeeSales && sales && sales.userId === userId ? sales.data : null;
  const financeData = canSeeFinance && finance && finance.userId === userId ? finance.data : null;
  const isFetching = Boolean(userId) && (!salesReady || !inventoryReady);

  useEffect(() => {
    if (!canSeeInventory || !userId) return;
    let active = true;
    void api
      .request<InventoryDashboard>('/api/inventory/dashboard')
      .then((data) => active && setInventory({ userId, data, ready: true }))
      .catch(() => active && setInventory({ userId, data: null, ready: true }));
    return () => {
      active = false;
    };
  }, [api, canSeeInventory, userId]);

  useEffect(() => {
    if (!canSeeSales || !userId) return;
    let active = true;
    void api
      .request<SalesDashboardSummary>('/api/sales/summary')
      .then((data) => active && setSales({ userId, data, ready: true }))
      .catch(() => active && setSales({ userId, data: null, ready: true }));
    return () => {
      active = false;
    };
  }, [api, canSeeSales, userId]);

  useEffect(() => {
    if (!canSeeFinance || !userId) return;
    let active = true;
    const now = new Date();
    const from = `${now.toISOString().slice(0, 7)}-01`;
    const to = now.toISOString().slice(0, 10);
    void api
      .request<FinancialDashboardSummary>(`/api/finance/dashboard?from=${from}&to=${to}`)
      .then((data) => active && setFinance({ userId, data, ready: true }))
      .catch(() => active && setFinance({ userId, data: null, ready: true }));
    return () => {
      active = false;
    };
  }, [api, canSeeFinance, userId]);

  const today = salesData?.todayFinancials;
  const date = new Intl.DateTimeFormat('en-GB', {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  }).format(new Date());

  const greeting = useMemo(() => {
    const hour = new Date().getHours();
    if (hour < 12) return 'Good morning';
    if (hour < 17) return 'Good afternoon';
    return 'Good evening';
  }, []);

  const alerts = useMemo(() => {
    const list: { tone: 'warn' | 'danger' | 'info'; title: string; detail: string; to: string }[] =
      [];
    if (inventoryData) {
      if (inventoryData.expiredBatchCount > 0)
        list.push({
          tone: 'danger',
          title: `${inventoryData.expiredBatchCount} expired batch${inventoryData.expiredBatchCount === 1 ? '' : 'es'}`,
          detail: `${inventoryData.expiredUnits} units cannot be sold. Quarantine and write them off.`,
          to: '/inventory/batches?filter=expired',
        });
      if (inventoryData.nearExpiryBatchCount > 0)
        list.push({
          tone: 'warn',
          title: `${inventoryData.nearExpiryBatchCount} batch${inventoryData.nearExpiryBatchCount === 1 ? '' : 'es'} expiring within ${inventoryData.expiryAlertDays} days`,
          detail: `${inventoryData.nearExpiryUnits} units to prioritise or return to the supplier.`,
          to: '/inventory/batches?filter=expiring',
        });
      if (inventoryData.lowStockCount > 0)
        list.push({
          tone: 'warn',
          title: `${inventoryData.lowStockCount} product${inventoryData.lowStockCount === 1 ? '' : 's'} below reorder level`,
          detail: 'Reorder before the shelf runs out.',
          to: '/inventory/products?stock=low',
        });
      if (inventoryData.outOfStockCount > 0)
        list.push({
          tone: 'info',
          title: `${inventoryData.outOfStockCount} product${inventoryData.outOfStockCount === 1 ? '' : 's'} out of stock`,
          detail: 'No sellable units available today.',
          to: '/inventory/products?stock=out',
        });
    }
    if (salesData && salesData.openDebtCount > 0)
      list.push({
        tone: 'info',
        title: `${salesData.openDebtCount} open customer debt${salesData.openDebtCount === 1 ? '' : 's'}`,
        detail: `${formatMoney(salesData.todayFinancials.outstandingCreditKobo)} owed by ${salesData.customersWithDebtCount} customer${salesData.customersWithDebtCount === 1 ? '' : 's'}.`,
        to: '/debts',
      });
    return list;
  }, [inventoryData, salesData]);

  const trend = salesData?.trends ?? [];
  const trendMax = Math.max(1, ...trend.map((point) => point.netSalesRevenueKobo));
  const online = connection === 'online';

  return (
    <div className="mm-dashboard-stage">
      <PageHeading
        title={`${greeting}${user ? `, ${user.fullName.split(' ')[0]}` : ''}`}
        description={`${date} · Live Naira (₦) ledger — sales, cash received, credit, COGS & stock separated cleanly.`}
        action={
          <div className="heading-buttons">
            <a className="button button-secondary" href="/guides/medimart-user-guide.pdf" download>
              <HelpCircle size={16} /> User guide
            </a>
            {user ? (
              <>
                {hasPermission(user.permissions, 'pos.access') && (
                  <Link className="button button-primary mm-pulse-cta" to="/pos">
                    <ShoppingBag size={16} /> Open POS
                  </Link>
                )}
                {hasPermission(user.permissions, 'products.create') && (
                  <Link className="button button-secondary" to="/inventory/products/new">
                    <Plus size={16} /> Add product
                  </Link>
                )}
              </>
            ) : bootstrap?.required && !runtime.native ? (
              <Link className="button button-primary mm-pulse-cta" to="/register">
                <UserPlus size={16} /> Create owner account
              </Link>
            ) : (
              <Link className="button button-primary mm-pulse-cta" to="/login">
                <LogIn size={16} /> Sign in
              </Link>
            )}
          </div>
        }
      />

      {/* Vibrant Hero Command Center — never blank, adapts to signed-in vs signed-out */}
      <section className="mm-hero-banner" aria-label="Workspace overview">
        <div className="mm-hero-orb mm-hero-orb-1" aria-hidden="true" />
        <div className="mm-hero-orb mm-hero-orb-2" aria-hidden="true" />
        <div className="mm-hero-orb mm-hero-orb-3" aria-hidden="true" />
        <div className="mm-hero-content">
          <div className="mm-hero-badges">
            <span className="mm-pill-badge mm-pill-coral">
              <Sparkles size={13} /> LIVE COMMAND CENTER
            </span>
            <span className={`mm-pill-badge ${online ? 'mm-pill-emerald' : 'mm-pill-amber'}`}>
              {online ? <Wifi size={13} /> : <WifiOff size={13} />}
              {online
                ? 'Central SQLite Online'
                : connection === 'unconfigured'
                  ? 'Pair Device in Settings'
                  : 'Offline Mode'}
            </span>
          </div>
          <h2>
            {user
              ? 'Pharmacy, Mini-Mart & Clinical Care — firing in real time.'
              : bootstrap?.required && !runtime.native
                ? 'Welcome to MediMart — claim your shop workspace.'
                : 'Sign in to unlock live sales, stock & clinical operations.'}
          </h2>
          <p>
            {user
              ? 'Every figure below is computed in integer kobo directly from your local ledger — zero guesswork, zero mixed cash & credit.'
              : runtime.native
                ? 'Connect this Android phone to your shop computer in Settings, approve the pairing code, and sign in with your staff account.'
                : 'Protected figures stay locked until you sign in with your individual account.'}
          </p>
          <div className="mm-hero-tiles">
            <Link to="/pharmacy" className="mm-hero-tile mm-tile-emerald">
              <span className="mm-tile-icon">
                <Pill size={20} />
              </span>
              <span>
                <strong>Pharmacy</strong>
                <small>
                  {inventoryData
                    ? `${inventoryData.totalActiveProducts} active items · FEFO`
                    : 'Medicines, batches & FEFO'}
                </small>
              </span>
              <ArrowUpRight size={16} />
            </Link>
            <Link to="/mini-mart" className="mm-hero-tile mm-tile-coral">
              <span className="mm-tile-icon">
                <Store size={20} />
              </span>
              <span>
                <strong>Mini-Mart</strong>
                <small>
                  {salesData
                    ? `${salesData.todayTransactionsCount} sales today`
                    : 'Fast barcode & retail POS'}
                </small>
              </span>
              <ArrowUpRight size={16} />
            </Link>
            <Link to="/consultations" className="mm-hero-tile mm-tile-violet">
              <span className="mm-tile-icon">
                <HeartPulse size={20} />
              </span>
              <span>
                <strong>Clinical Care</strong>
                <small>Patients, vitals, Rx &amp; dispensing</small>
              </span>
              <ArrowUpRight size={16} />
            </Link>
            <Link to="/reports/financial" className="mm-hero-tile mm-tile-ocean">
              <span className="mm-tile-icon">
                <Activity size={20} />
              </span>
              <span>
                <strong>Clear Money</strong>
                <small>
                  {today
                    ? `Net collected ${formatMoney(today.cashActuallyReceivedKobo)}`
                    : '6-pillar Naira accounting'}
                </small>
              </span>
              <ArrowUpRight size={16} />
            </Link>
          </div>
        </div>
        {!user && (
          <div className="mm-hero-cta-box">
            <div className="mm-hero-shield">
              <ShieldCheck size={26} />
            </div>
            <strong>Ready to start your shift?</strong>
            <p>
              {bootstrap?.required && !runtime.native
                ? 'Use your one-time setup token to register the first owner account.'
                : 'Sign in with your individual email and passphrase.'}
            </p>
            <div className="mm-hero-cta-buttons">
              {bootstrap?.required && !runtime.native ? (
                <Link className="button button-primary" to="/register">
                  <UserPlus size={15} /> Set up owner
                </Link>
              ) : (
                <Link className="button button-primary" to="/login">
                  <LogIn size={15} /> Sign in now
                </Link>
              )}
              {runtime.native && (
                <Link className="button button-secondary" to="/settings?tab=connection">
                  Pair phone
                </Link>
              )}
            </div>
          </div>
        )}
      </section>

      {isFetching && (
        <div className="dashboard-skeleton" aria-live="polite">
          {[0, 1, 2, 3].map((index) => (
            <div key={index} className="skeleton-card" />
          ))}
        </div>
      )}

      {/* Headline numbers, each traceable to a report — distinct vibrant color coding per money pillar */}
      <section className="stat-grid" aria-label="Today at a glance">
        <StatCard
          icon={<ShoppingBag size={19} />}
          tone="coral"
          badge="1 · REVENUE"
          label="Sales today"
          value={today ? formatMoney(today.salesRevenueKobo) : '₦0.00'}
          caption={
            salesData
              ? `${salesData.todayTransactionsCount} completed sale${salesData.todayTransactionsCount === 1 ? '' : 's'}${salesData.todayVoidedCount ? ` · ${salesData.todayVoidedCount} voided` : ''}`
              : 'Loading sales…'
          }
          to="/pos/sales"
          visible={canSeeSales}
        />
        <StatCard
          icon={<Wallet size={19} />}
          tone="teal"
          badge="2 · CASH IN HAND"
          label="Money collected today"
          value={today ? formatMoney(today.cashActuallyReceivedKobo) : '₦0.00'}
          caption={
            today
              ? `Cash ${formatMoney(today.cashMethodReceivedKobo)} · Transfer ${formatMoney(today.bankTransferReceivedKobo)} · POS ${formatMoney(today.posReceivedKobo)}`
              : 'Loading collections…'
          }
          to="/cash-register"
          visible={canSeeSales}
        />
        <StatCard
          icon={<TrendingUp size={19} />}
          tone="violet"
          badge="3 · GROSS PROFIT"
          label="Gross profit today"
          value={today ? formatMoney(today.grossProfitKobo) : '₦0.00'}
          caption={
            today ? `Sales minus ${formatMoney(today.costOfGoodsSoldKobo)} COGS` : 'Loading profit…'
          }
          to="/reports/financial"
          visible={canSeeSales}
        />
        <StatCard
          icon={<Receipt size={19} />}
          tone="amber"
          badge="4 · UNPAID CREDIT"
          label="Outstanding debts"
          value={salesData ? formatMoney(today?.outstandingCreditKobo ?? 0) : '₦0.00'}
          caption={
            salesData
              ? `${salesData.openDebtCount} open across ${salesData.customersWithDebtCount} customer${salesData.customersWithDebtCount === 1 ? '' : 's'}`
              : 'Loading debts…'
          }
          to="/debts"
          visible={canSeeSales}
        />
      </section>

      <div className="dashboard-columns">
        <div className="dashboard-main">
          <section className="card mm-lift-card">
            <div className="card-heading">
              <div>
                <h2>Last 7 days revenue</h2>
                <p>Net completed sales per day (excludes voided &amp; refunded items).</p>
              </div>
              {hasPermission(user?.permissions ?? [], 'reports.view') && (
                <Link className="text-link" to="/reports">
                  Sales breakdown <ArrowRight size={14} />
                </Link>
              )}
            </div>
            {salesData ? (
              trend.every((point) => point.netSalesRevenueKobo === 0) ? (
                <div className="chart-empty">
                  <span className="empty-icon">
                    <TrendingUp size={20} />
                  </span>
                  <h3>No sales in the last seven days</h3>
                  <p>
                    Take your first sale at the POS terminal to light up your live revenue bars.
                  </p>
                  {user && hasPermission(user.permissions, 'pos.access') && (
                    <Link className="button button-primary" to="/pos">
                      <ShoppingBag size={15} /> Take a sale
                    </Link>
                  )}
                </div>
              ) : (
                <div
                  className="bar-chart"
                  role="img"
                  aria-label="Net sales revenue for the last seven days"
                >
                  {trend.map((point, index) => {
                    const height = Math.max(
                      4,
                      Math.round((point.netSalesRevenueKobo / trendMax) * 100),
                    );
                    return (
                      <div
                        key={point.date}
                        className="bar-column"
                        style={{ animationDelay: `${index * 60}ms` }}
                      >
                        <span className="bar-value">{formatMoney(point.netSalesRevenueKobo)}</span>
                        <div className="bar-track">
                          <div
                            className="bar-fill"
                            style={{ height: `${height}%` }}
                            title={`${point.date}: ${formatMoney(point.netSalesRevenueKobo)}`}
                          />
                        </div>
                        <span className="bar-label">
                          {new Intl.DateTimeFormat('en-GB', { weekday: 'short' }).format(
                            new Date(`${point.date}T12:00:00`),
                          )}
                        </span>
                      </div>
                    );
                  })}
                </div>
              )
            ) : (
              <div className="chart-empty">
                <span className="empty-icon">
                  <LockKeyhole size={20} />
                </span>
                <h3>Protected revenue chart</h3>
                <p className="muted">
                  {user
                    ? 'Sales viewing permission is needed to display 7-day revenue.'
                    : 'Sign in to view your 7-day revenue trend.'}
                </p>
              </div>
            )}
          </section>

          <section className="card mm-lift-card">
            <div className="card-heading">
              <div>
                <h2>Recent counter sales</h2>
                <p>Latest receipts with clear Naira totals.</p>
              </div>
              <Link className="text-link" to="/pos/sales">
                All sales <ArrowRight size={14} />
              </Link>
            </div>
            {!salesData ? (
              <p className="card-empty muted">
                {user
                  ? 'Sales access is needed to display recent sales.'
                  : 'Sign in to see recent sales receipts.'}
              </p>
            ) : salesData.recentSales.length === 0 ? (
              <p className="card-empty muted">
                No sales recorded yet. Completed POS checkouts appear here immediately.
              </p>
            ) : (
              <div className="table-scroll">
                <table className="data-table compact">
                  <thead>
                    <tr>
                      <th scope="col">Receipt</th>
                      <th scope="col">Customer</th>
                      <th scope="col">When</th>
                      <th scope="col" className="numeric">
                        Total (₦)
                      </th>
                      <th scope="col">Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {salesData.recentSales.slice(0, 6).map((sale) => (
                      <tr key={sale.id}>
                        <td>
                          <Link className="table-link" to={`/pos/sales/${sale.id}`}>
                            {sale.receiptNumber}
                          </Link>
                        </td>
                        <td>{sale.customerName ?? 'Walk-in'}</td>
                        <td className="muted small">{formatDateTime(sale.createdAt)}</td>
                        <td className="numeric mm-money-cell">{formatMoney(sale.totalKobo)}</td>
                        <td>
                          <span
                            className={`status-pill status-${sale.status === 'completed' ? 'green' : 'neutral'}`}
                          >
                            {sale.status === 'completed' ? 'Completed' : capitalise(sale.status)}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <section className="card mm-lift-card">
            <div className="card-heading">
              <div>
                <h2>Recent stock ledger movements</h2>
                <p>Every receipt, sale, dispensing &amp; adjustment recorded immutably.</p>
              </div>
              <Link className="text-link" to="/inventory/movements">
                Full ledger <ArrowRight size={14} />
              </Link>
            </div>
            {!inventoryData ? (
              <p className="card-empty muted">
                {user
                  ? 'Inventory access is needed to display the stock ledger.'
                  : 'Sign in to see real-time stock movements.'}
              </p>
            ) : inventoryData.recentMovements.length === 0 ? (
              <p className="card-empty muted">No stock has moved yet.</p>
            ) : (
              <ul className="movement-list">
                {inventoryData.recentMovements.slice(0, 6).map((movement) => {
                  const positive = movement.quantity > 0;
                  return (
                    <li key={movement.id}>
                      <span className={`movement-icon ${positive ? 'is-in' : 'is-out'}`}>
                        {movement.movementType === 'stock_received' || positive ? (
                          <ArrowUpRight size={15} />
                        ) : (
                          <Layers3 size={15} />
                        )}
                      </span>
                      <div className="movement-text">
                        <strong>{movement.productName}</strong>
                        <small>
                          {humanise(movement.movementType)} · {movement.userName ?? 'System'}
                          {movement.batchNumber ? ` · batch ${movement.batchNumber}` : ''}
                        </small>
                      </div>
                      <div className="movement-numbers">
                        <span className={positive ? 'qty-in' : 'qty-out'}>
                          {positive ? '+' : ''}
                          {movement.quantity}
                        </span>
                        <small className="muted">
                          {movement.previousBalance} → {movement.newBalance}
                        </small>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        </div>

        <aside className="dashboard-side">
          <section className="card attention-card mm-lift-card">
            <div className="card-heading">
              <div>
                <h2>Needs attention</h2>
                <p>Live expiry, reorder &amp; credit alerts.</p>
              </div>
            </div>
            {alerts.length === 0 ? (
              <div className="all-clear">
                <CheckCircle2 size={20} />
                <div>
                  <strong>{user ? 'Nothing needs attention' : 'Alerts activate on sign-in'}</strong>
                  <p>
                    {user
                      ? 'No expired stock, no low stock, no overdue balances.'
                      : 'Sign in to check expired batches, low stock and open debts.'}
                  </p>
                </div>
              </div>
            ) : (
              <ul className="alert-list">
                {alerts.map((alert) => (
                  <li key={alert.title} className={`alert-${alert.tone}`}>
                    <Link to={alert.to}>
                      <span className="alert-icon">
                        {alert.tone === 'danger' ? (
                          <AlertTriangle size={15} />
                        ) : alert.tone === 'warn' ? (
                          <Clock size={15} />
                        ) : (
                          <Package size={15} />
                        )}
                      </span>
                      <span className="alert-body">
                        <strong>{alert.title}</strong>
                        <small>{alert.detail}</small>
                      </span>
                      <ArrowRight size={14} />
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="card mm-lift-card">
            <div className="card-heading">
              <div>
                <h2>Shelf valuation</h2>
                <p>Cost value vs. retail value kept distinct.</p>
              </div>
            </div>
            {inventoryData ? (
              <dl className="mini-stats">
                <div>
                  <dt>Stock at cost</dt>
                  <dd className="mm-money-emerald">
                    {formatMoney(inventoryData.stockValueCostKobo)}
                  </dd>
                </div>
                <div>
                  <dt>Retail shelf value</dt>
                  <dd className="mm-money-ocean">{formatMoney(inventoryData.retailValueKobo)}</dd>
                </div>
                <div>
                  <dt>Units on hand</dt>
                  <dd>{inventoryData.totalStockQuantity.toLocaleString()}</dd>
                </div>
                <div>
                  <dt>Active products</dt>
                  <dd>{inventoryData.totalActiveProducts.toLocaleString()}</dd>
                </div>
                <div>
                  <dt>Suppliers</dt>
                  <dd>{inventoryData.totalSuppliers.toLocaleString()}</dd>
                </div>
                <div>
                  <dt>Categories</dt>
                  <dd>{inventoryData.totalCategories.toLocaleString()}</dd>
                </div>
              </dl>
            ) : (
              <p className="card-empty muted">
                {user
                  ? 'Inventory access is needed to display stock valuation.'
                  : 'Sign in to view cost and retail shelf valuation.'}
              </p>
            )}
          </section>

          {financeData && (
            <section className="card mm-lift-card">
              <div className="card-heading">
                <div>
                  <h2>Month-to-date money</h2>
                  <p>Revenue, cash-in, expenses &amp; net operating profit.</p>
                </div>
                <Link className="text-link" to="/reports/financial">
                  Full P&amp;L <ArrowRight size={14} />
                </Link>
              </div>
              <dl className="mini-stats">
                <div>
                  <dt>Net sales revenue</dt>
                  <dd>{formatMoney(financeData.sales.netSalesRevenueKobo)}</dd>
                </div>
                <div>
                  <dt>Cash collected</dt>
                  <dd className="mm-money-emerald">
                    {formatMoney(financeData.collections.totalReceivedKobo)}
                  </dd>
                </div>
                <div>
                  <dt>Operating expenses</dt>
                  <dd className="mm-money-coral">{formatMoney(financeData.expenses.netKobo)}</dd>
                </div>
                <div>
                  <dt>Operating profit</dt>
                  <dd className="mm-money-violet">
                    {formatMoney(financeData.profitability.operatingProfitKobo)}
                  </dd>
                </div>
              </dl>
            </section>
          )}

          <section className="card quick-actions mm-lift-card">
            <div className="card-heading">
              <div>
                <h2>Quick launchpad</h2>
                <p>One-tap actions for your current role.</p>
              </div>
            </div>
            <div className="quick-grid">
              {user && hasPermission(user.permissions, 'pos.access') && (
                <Link to="/pos" className="mm-quick-coral">
                  <ShoppingBag size={17} /> Sell at POS
                </Link>
              )}
              {user && hasPermission(user.permissions, 'stock.receive') && (
                <Link to="/inventory/receive" className="mm-quick-emerald">
                  <Package size={17} /> Receive stock
                </Link>
              )}
              {user && hasPermission(user.permissions, 'products.create') && (
                <Link to="/inventory/products/new" className="mm-quick-ocean">
                  <Plus size={17} /> New product
                </Link>
              )}
              {user && hasPermission(user.permissions, 'prescriptions.dispense') && (
                <Link to="/dispensing" className="mm-quick-violet">
                  <Pill size={17} /> Dispense Rx
                </Link>
              )}
              {user && hasPermission(user.permissions, 'patients.register') && (
                <Link to="/patients/new" className="mm-quick-rose">
                  <Users size={17} /> New patient
                </Link>
              )}
              {user && hasPermission(user.permissions, 'purchases.create') && (
                <Link to="/purchases/new" className="mm-quick-amber">
                  <ShoppingCart size={17} /> Purchase order
                </Link>
              )}
              {user && hasPermission(user.permissions, 'expenses.create') && (
                <Link to="/expenses" className="mm-quick-coral">
                  <Receipt size={17} /> Record expense
                </Link>
              )}
              <Link to="/inventory/batches" className="mm-quick-teal">
                <CalendarDays size={17} /> Expiry watch
              </Link>
            </div>
          </section>
        </aside>
      </div>
    </div>
  );
}

function StatCard({
  icon,
  badge,
  label,
  value,
  caption,
  to,
  tone,
  visible,
}: {
  icon: React.ReactNode;
  badge: string;
  label: string;
  value: string;
  caption: string;
  to: string;
  tone: 'green' | 'teal' | 'amber' | 'coral' | 'violet';
  visible: boolean;
}) {
  const body = (
    <>
      <div className="stat-top">
        <span className={`stat-icon ${tone}`}>{icon}</span>
        <div className="stat-label-stack">
          <span className={`stat-pillar-tag tone-${tone}`}>{badge}</span>
          <span className="stat-label">{label}</span>
        </div>
      </div>
      <strong className="stat-value">{visible ? value : '—'}</strong>
      <span className="stat-caption">
        {visible ? caption : 'Sign in with authorized access to view'}
      </span>
    </>
  );
  return visible ? (
    <Link className={`stat-card stat-card-${tone}`} to={to}>
      {body}
    </Link>
  ) : (
    <div className={`stat-card stat-card-${tone} is-locked`}>{body}</div>
  );
}

function capitalise(value: string) {
  return value.charAt(0).toUpperCase() + value.slice(1).replace(/_/g, ' ');
}

function humanise(value: string) {
  return value.replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase());
}
