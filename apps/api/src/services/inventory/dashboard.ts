import type { SqlExecutor } from '@medimart/database';
import type { InventoryDashboard } from '@medimart/shared';
import type { BranchScope } from '../branch-access';
import {
  mapMovement,
  mapProduct,
  movementSelect,
  scopedProductSelect,
  todayIso,
  type MovementRow,
  type ProductRow,
} from './common';
import { stockValuationTotals } from './valuation';

const balanceJoinSql = (scope: BranchScope | null | undefined) =>
  scope
    ? `LEFT JOIN branch_stock_balances b ON b.product_id=p.id AND b.branch_id IN (${scope
        .map(() => '?')
        .join(',')})`
    : 'LEFT JOIN stock_balances b ON b.product_id=p.id';

/**
 * The inventory dashboard. `scope` confines every stock and sales figure to the caller's
 * branches: balances come from `branch_stock_balances`, sales from `sales.branch_id`, and the
 * movement feed from `stock_movements.branch_id`. Batch expiry counters stay business-wide
 * because batches are shared across locations.
 */
export async function inventoryDashboard(
  db: SqlExecutor,
  expiryDays: number,
  scope?: BranchScope,
): Promise<InventoryDashboard> {
  const today = todayIso();
  const cutoff = new Date(`${today}T00:00:00.000Z`);
  cutoff.setUTCDate(cutoff.getUTCDate() + expiryDays);
  const alertCutoff = cutoff.toISOString().slice(0, 10);
  const scopeValues = scope ?? [];
  const salesBranchFilter = scope
    ? ` AND s.branch_id IN (${scope.map(() => '?').join(',')})`
    : '';
  const movementBranchFilter = scope
    ? ` AND m.branch_id IN (${scope.map(() => '?').join(',')})`
    : '';

  // Stock quantity, cost value and retail value all come from the shared valuation
  // (`services/inventory/valuation.ts`) so the dashboard cannot drift from the financial reports.
  const valuation = await stockValuationTotals(db, scope);
  const totals = (
    await db.all<{
      active_products: number;
      inactive_products: number;
    }>(
      `SELECT
        (SELECT COUNT(*) FROM products WHERE deleted_at IS NULL AND status='active') AS active_products,
        (SELECT COUNT(*) FROM products WHERE deleted_at IS NULL AND status='inactive') AS inactive_products`,
    )
  )[0]!;

  const balanceJoin = balanceJoinSql(scope);
  const counts = (
    await db.all<{
      low_stock: number;
      out_of_stock: number;
      expired_batches: number;
      expired_units: number;
      near_expiry_batches: number;
      near_expiry_units: number;
      suppliers: number;
      categories: number;
    }>(
      `SELECT
        (SELECT COUNT(*) FROM products p ${balanceJoin}
          WHERE p.deleted_at IS NULL AND p.status='active' AND p.reorder_level > 0
          AND COALESCE(b.quantity,0) > 0 AND COALESCE(b.quantity,0) <= p.reorder_level) AS low_stock,
        (SELECT COUNT(*) FROM products p ${balanceJoin}
          WHERE p.deleted_at IS NULL AND p.status='active' AND COALESCE(b.quantity,0) = 0) AS out_of_stock,
        (SELECT COUNT(*) FROM product_batches
          WHERE quantity_remaining > 0 AND expiry_date IS NOT NULL AND expiry_date < ?) AS expired_batches,
        (SELECT COALESCE(SUM(quantity_remaining),0) FROM product_batches
          WHERE quantity_remaining > 0 AND expiry_date IS NOT NULL AND expiry_date < ?) AS expired_units,
        (SELECT COUNT(*) FROM product_batches
          WHERE quantity_remaining > 0 AND expiry_date IS NOT NULL AND expiry_date >= ? AND expiry_date <= ?) AS near_expiry_batches,
        (SELECT COALESCE(SUM(quantity_remaining),0) FROM product_batches
          WHERE quantity_remaining > 0 AND expiry_date IS NOT NULL AND expiry_date >= ? AND expiry_date <= ?) AS near_expiry_units,
        (SELECT COUNT(*) FROM suppliers WHERE deleted_at IS NULL AND status='active') AS suppliers,
        (SELECT COUNT(*) FROM categories) AS categories`,
      [
        ...scopeValues,
        ...scopeValues,
        today,
        today,
        today,
        alertCutoff,
        today,
        alertCutoff,
      ],
    )
  )[0]!;

  const movements = await db.all<MovementRow>(
    `${movementSelect} WHERE 1=1${movementBranchFilter} ORDER BY m.created_at DESC, m.id DESC LIMIT 8`,
    scopeValues,
  );
  const productSelectScoped = scopedProductSelect(scope);
  const products = await db.all<ProductRow>(
    `${productSelectScoped.sql} WHERE p.deleted_at IS NULL ORDER BY p.created_at DESC, p.id DESC LIMIT 5`,
    productSelectScoped.values,
  );
  const bestSelling = await db.all<{
    id: string;
    name: string;
    sold_base_quantity: number;
    sales_revenue_kobo: number;
    base_unit_symbol: string;
  }>(
    `SELECT p.id,p.name,u.symbol AS base_unit_symbol,
      SUM(si.base_quantity-si.quantity_refunded_base) AS sold_base_quantity,
      SUM(si.net_total_kobo) AS sales_revenue_kobo
     FROM sale_items si JOIN sales s ON s.id=si.sale_id
     JOIN products p ON p.id=si.product_id JOIN units u ON u.id=p.base_unit_id
     WHERE p.deleted_at IS NULL AND s.status IN ('completed','partially_refunded')
       AND s.created_at >= datetime('now','-30 days')${salesBranchFilter}
     GROUP BY p.id,p.name,u.symbol
     ORDER BY sold_base_quantity DESC,p.name ASC LIMIT 5`,
    scopeValues,
  );
  const slowMoving = await db.all<{
    id: string;
    name: string;
    sold_base_quantity: number;
    stock_quantity: number;
    base_unit_symbol: string;
  }>(
    `SELECT p.id,p.name,u.symbol AS base_unit_symbol,COALESCE(b.quantity,0) AS stock_quantity,
       COALESCE(SUM(CASE WHEN s.id IS NOT NULL
         THEN si.base_quantity-si.quantity_refunded_base ELSE 0 END),0) AS sold_base_quantity
     FROM products p JOIN units u ON u.id=p.base_unit_id
     ${balanceJoin}
     LEFT JOIN sale_items si ON si.product_id=p.id
     LEFT JOIN sales s ON s.id=si.sale_id AND s.status IN ('completed','partially_refunded')
       AND s.created_at >= datetime('now','-30 days')${salesBranchFilter}
     WHERE p.deleted_at IS NULL AND p.status='active' AND b.quantity>0
     GROUP BY p.id,p.name,u.symbol,b.quantity
     ORDER BY sold_base_quantity ASC,p.name ASC LIMIT 5`,
    [...scopeValues, ...scopeValues],
  );

  const lowStock = await db.all<{
    id: string;
    name: string;
    stock_quantity: number;
    reorder_level: number;
    base_unit_symbol: string;
  }>(
    `SELECT p.id, p.name, COALESCE(b.quantity,0) AS stock_quantity, p.reorder_level, u.symbol AS base_unit_symbol
    FROM products p JOIN units u ON u.id=p.base_unit_id ${balanceJoin}
    WHERE p.deleted_at IS NULL AND p.status='active' AND p.reorder_level > 0
    AND COALESCE(b.quantity,0) <= p.reorder_level
    ORDER BY COALESCE(b.quantity,0) ASC, p.name ASC LIMIT 6`,
    scopeValues,
  );

  return {
    totalActiveProducts: Number(totals.active_products),
    totalInactiveProducts: Number(totals.inactive_products),
    totalStockQuantity: valuation.totalUnits,
    stockValueCostKobo: valuation.totalCostKobo,
    retailValueKobo: valuation.totalRetailKobo,
    lowStockCount: Number(counts.low_stock),
    outOfStockCount: Number(counts.out_of_stock),
    expiredBatchCount: Number(counts.expired_batches),
    expiredUnits: Number(counts.expired_units),
    nearExpiryBatchCount: Number(counts.near_expiry_batches),
    nearExpiryUnits: Number(counts.near_expiry_units),
    expiryAlertDays: expiryDays,
    totalSuppliers: Number(counts.suppliers),
    totalCategories: Number(counts.categories),
    recentMovements: movements.map(mapMovement),
    recentlyAddedProducts: products.map(mapProduct),
    lowStockProducts: lowStock.map((row) => ({
      id: row.id,
      name: row.name,
      stockQuantity: Number(row.stock_quantity),
      reorderLevel: Number(row.reorder_level),
      baseUnitSymbol: row.base_unit_symbol,
    })),
    bestSellingProducts: bestSelling.map((row) => ({
      id: row.id,
      name: row.name,
      soldBaseQuantity: Number(row.sold_base_quantity),
      salesRevenueKobo: Number(row.sales_revenue_kobo),
      baseUnitSymbol: row.base_unit_symbol,
    })),
    slowMovingProducts: slowMoving.map((row) => ({
      id: row.id,
      name: row.name,
      soldBaseQuantity: Number(row.sold_base_quantity),
      stockQuantity: Number(row.stock_quantity),
      baseUnitSymbol: row.base_unit_symbol,
    })),
  };
}
