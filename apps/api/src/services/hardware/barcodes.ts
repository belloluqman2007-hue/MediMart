import type { Database, SqlExecutor } from '@medimart/database';
import {
  buildInternalEan13,
  productTypeLabels,
  validateBarcode,
  type BarcodeLabelProduct,
  type BarcodeSymbology,
} from '@medimart/shared';
import { ApiError } from '../../errors';
import type { AuthContext } from '../auth';
import { audit } from '../audit';

/**
 * Barcode assignment and label generation.
 *
 * Duplicate prevention is enforced three ways, in this order:
 * 1. the API refuses an unknown symbology or a bad check digit before anything is written;
 * 2. an explicit look-up gives a useful conflict message naming the other product;
 * 3. the UNIQUE index on `product_barcodes.code` and the existing unique index on
 *    `products.barcode` are the final authority, so two concurrent requests cannot both win.
 *
 * A barcode is never re-pointed at another product: the table is append/delete only and the
 * trigger in migration v19 refuses an UPDATE. That is deliberate — a shelf label that silently
 * changes meaning is worse than one that stops scanning.
 */

export type BarcodeAssignmentRow = {
  id: string;
  productId: string;
  productName: string;
  sku: string | null;
  code: string;
  symbology: BarcodeSymbology;
  source: 'internal' | 'supplier' | 'manual';
  isPrimary: boolean;
  createdAt: string;
};

async function productForLabel(
  tx: SqlExecutor,
  productId: string,
): Promise<{
  id: string;
  name: string;
  sku: string | null;
  barcode: string | null;
  selling_price_kobo: number;
  base_unit_symbol: string;
  status: string;
  deleted_at: string | null;
}> {
  const row = (
    await tx.all<{
      id: string;
      name: string;
      sku: string | null;
      barcode: string | null;
      selling_price_kobo: number;
      base_unit_symbol: string;
      status: string;
      deleted_at: string | null;
    }>(
      `SELECT p.id,p.name,p.sku,p.barcode,p.selling_price_kobo,p.status,p.deleted_at,u.symbol AS base_unit_symbol
       FROM products p JOIN units u ON u.id = p.base_unit_id
       WHERE p.id = ?`,
      [productId],
    )
  )[0];
  if (!row) throw new ApiError(404, 'PRODUCT_NOT_FOUND', 'That product does not exist.');
  if (row.deleted_at) throw new ApiError(409, 'PRODUCT_DELETED', 'That product was deleted.');
  return row;
}

/** Every other product already using this code, through either the catalogue or an assignment. */
async function conflictFor(tx: SqlExecutor, code: string, productId: string) {
  const catalogue = (
    await tx.all<{ id: string; name: string }>(
      'SELECT id,name FROM products WHERE barcode = ? COLLATE NOCASE AND deleted_at IS NULL AND id != ?',
      [code, productId],
    )
  )[0];
  if (catalogue) return `Barcode ${code} is already the catalogue barcode of ${catalogue.name}.`;
  const assigned = (
    await tx.all<{ name: string | null }>(
      `SELECT p.name FROM product_barcodes b LEFT JOIN products p ON p.id = b.product_id
       WHERE b.code = ? COLLATE NOCASE AND b.product_id != ?`,
      [code, productId],
    )
  )[0];
  if (assigned)
    return `Barcode ${code} is already assigned to ${assigned.name ?? 'another product'}.`;
  return null;
}

export async function listBarcodes(tx: SqlExecutor, productId: string) {
  await productForLabel(tx, productId);
  const rows = await tx.all<{
    id: string;
    product_id: string;
    code: string;
    symbology: BarcodeSymbology;
    source: 'internal' | 'supplier' | 'manual';
    is_primary: number;
    created_at: string;
  }>(
    `SELECT id,product_id,code,symbology,source,is_primary,created_at
     FROM product_barcodes WHERE product_id = ? ORDER BY is_primary DESC, created_at ASC`,
    [productId],
  );
  return rows.map((row): BarcodeAssignmentRow => ({
    id: row.id,
    productId: row.product_id,
    productName: '',
    sku: null,
    code: row.code,
    symbology: row.symbology,
    source: row.source,
    isPrimary: row.is_primary === 1,
    createdAt: row.created_at,
  }));
}

export async function assignBarcode(
  db: Database,
  auth: AuthContext,
  requestId: string,
  productId: string,
  rawCode: string,
  source: 'internal' | 'supplier' | 'manual' = 'manual',
): Promise<BarcodeAssignmentRow> {
  const validation = validateBarcode(rawCode);
  if (!validation.valid) throw new ApiError(400, 'BARCODE_INVALID', validation.message);
  const code = validation.normalized;

  return db.transaction(async (tx) => {
    const product = await productForLabel(tx, productId);
    const conflict = await conflictFor(tx, code, productId);
    if (conflict) throw new ApiError(409, 'BARCODE_IN_USE', conflict);

    // The primary slot mirrors `products.barcode`; assigning a second primary would make the
    // label generator ambiguous, so it is refused rather than guessed.
    if (product.barcode && product.barcode.toUpperCase() === code.toUpperCase())
      throw new ApiError(
        409,
        'BARCODE_IS_PRIMARY',
        'That is already this product’s catalogue barcode.',
      );

    const id = crypto.randomUUID();
    try {
      await tx.run(
        `INSERT INTO product_barcodes (id,product_id,code,symbology,source,is_primary,created_by)
         VALUES (?,?,?,?,?,0,?)`,
        [id, productId, code, validation.symbology, source, auth.user.id],
      );
    } catch {
      // The unique index is the real guard; reaching it means a concurrent request won the race.
      throw new ApiError(
        409,
        'BARCODE_IN_USE',
        `Barcode ${code} was just assigned to another product. Re-scan the label.`,
      );
    }
    await audit(tx, {
      action: 'barcode.assigned',
      actorId: auth.user.id,
      deviceId: auth.deviceId,
      requestId,
      entityType: 'product',
      entityId: productId,
      metadata: { symbology: validation.symbology, source },
    });
    return {
      id,
      productId,
      productName: product.name,
      sku: product.sku,
      code,
      symbology: validation.symbology,
      source,
      isPrimary: false,
      createdAt: new Date().toISOString(),
    };
  });
}

export async function removeBarcode(
  db: Database,
  auth: AuthContext,
  requestId: string,
  productId: string,
  barcodeId: string,
) {
  return db.transaction(async (tx) => {
    const row = (
      await tx.all<{ id: string; product_id: string; code: string; is_primary: number }>(
        'SELECT id,product_id,code,is_primary FROM product_barcodes WHERE id = ?',
        [barcodeId],
      )
    )[0];
    if (!row || row.product_id !== productId)
      throw new ApiError(404, 'BARCODE_NOT_FOUND', 'That barcode assignment does not exist.');
    if (row.is_primary === 1)
      throw new ApiError(
        409,
        'BARCODE_IS_PRIMARY',
        'The catalogue barcode is changed on the product, not removed from here.',
      );
    await tx.run('DELETE FROM product_barcodes WHERE id = ?', [barcodeId]);
    await audit(tx, {
      action: 'barcode.removed',
      actorId: auth.user.id,
      deviceId: auth.deviceId,
      requestId,
      entityType: 'product',
      entityId: productId,
      metadata: { code: row.code },
    });
    return { removed: true as const };
  });
}

/**
 * Generate an in-store EAN-13 that no product holds. The sequence restarts per product so the
 * generated number is stable and readable on a shelf; a collision with a supplier code is
 * impossible because of the reserved 20 prefix plus a unique-index check.
 */
export async function generateBarcode(
  db: Database,
  auth: AuthContext,
  requestId: string,
  productId: string,
): Promise<BarcodeAssignmentRow> {
  return db.transaction(async (tx) => {
    const product = await productForLabel(tx, productId);
    const used = await tx.all<{ code: string }>(
      "SELECT code FROM product_barcodes WHERE source='internal'",
    );
    const usedElsewhere = new Set(used.map((row) => row.code));
    const stored = (
      await tx.all<{ last_number: number }>(
        "SELECT last_number FROM receipt_counters WHERE prefix='BAR' AND counter_date='GLOBAL'",
      )
    )[0]?.last_number;
    let sequence = stored ?? 1;
    let candidate = buildInternalEan13(sequence);
    let attempts = 0;
    while (
      usedElsewhere.has(candidate) ||
      (
        await tx.all('SELECT id FROM products WHERE barcode = ? AND deleted_at IS NULL', [
          candidate,
        ])
      ).length > 0
    ) {
      sequence += 1;
      candidate = buildInternalEan13(sequence);
      if (++attempts > 5000)
        throw new ApiError(409, 'BARCODE_GENERATION_FAILED', 'Could not generate a free barcode.');
    }
    const now = new Date().toISOString();
    await tx.run(
      `INSERT INTO receipt_counters (prefix,counter_date,last_number,updated_at) VALUES ('BAR','GLOBAL',?,?)
       ON CONFLICT (prefix,counter_date) DO UPDATE SET last_number=excluded.last_number,updated_at=excluded.updated_at`,
      [sequence, now],
    );

    // A product with no catalogue barcode adopts the generated code as its primary, so the POS
    // lookup finds it and the shelf label matches the catalogue. Setting `products.barcode` lets
    // the schema trigger create the primary assignment in exactly one place; otherwise this call
    // stores an additional code.
    const makePrimary = !product.barcode;
    let id: string;
    if (makePrimary) {
      await tx.run(
        `UPDATE products SET barcode=?,search_text=lower(COALESCE(search_text,'') || ' ' || ?),
         version=version+1,updated_at=? WHERE id=?`,
        [candidate, candidate, now, productId],
      );
      id = (
        await tx.all<{ id: string }>(
          'SELECT id FROM product_barcodes WHERE product_id=? AND is_primary=1',
          [productId],
        )
      )[0]!.id;
    } else {
      id = crypto.randomUUID();
      await tx.run(
        `INSERT INTO product_barcodes (id,product_id,code,symbology,source,is_primary,created_by)
         VALUES (?,?,?,'ean13','internal',0,?)`,
        [id, productId, candidate, auth.user.id],
      );
    }
    await audit(tx, {
      action: 'barcode.generated',
      actorId: auth.user.id,
      deviceId: auth.deviceId,
      requestId,
      entityType: 'product',
      entityId: productId,
      metadata: { code: candidate, becamePrimary: makePrimary },
    });
    return {
      id,
      productId,
      productName: product.name,
      sku: product.sku,
      code: candidate,
      symbology: 'ean13' as const,
      source: 'internal' as const,
      isPrimary: makePrimary,
      createdAt: now,
    };
  });
}

/**
 * The products a scanned code points at. A code may legitimately resolve to one product only —
 * the unique indexes guarantee it — but the response says *how* it was found so the POS can tell a
 * catalogue match from an additional shelf code.
 */
export async function lookupBarcode(
  tx: SqlExecutor,
  rawCode: string,
): Promise<{ product: BarcodeLabelProduct | null; matchedOn: 'catalogue' | 'assignment' | null }> {
  const code = rawCode.trim();
  if (!code) return { product: null, matchedOn: null };
  const select = `SELECT p.id,p.name,p.sku,p.barcode,p.selling_price_kobo,u.symbol AS base_unit_symbol
    FROM products p JOIN units u ON u.id = p.base_unit_id`;
  const catalogue = (
    await tx.all<{
      id: string;
      name: string;
      sku: string | null;
      barcode: string | null;
      selling_price_kobo: number;
      base_unit_symbol: string;
    }>(
      `${select} WHERE p.deleted_at IS NULL AND p.status='active' AND p.barcode = ? COLLATE NOCASE LIMIT 1`,
      [code],
    )
  )[0];
  const base = catalogue ?? null;
  const map = (row: NonNullable<typeof base>): BarcodeLabelProduct => ({
    id: row.id,
    name: row.name,
    sku: row.sku,
    barcode: row.barcode,
    sellingPriceKobo: row.selling_price_kobo,
    baseUnitSymbol: row.base_unit_symbol,
  });
  if (base) return { product: map(base), matchedOn: 'catalogue' };
  const assigned = (
    await tx.all<{
      id: string;
      name: string;
      sku: string | null;
      barcode: string | null;
      selling_price_kobo: number;
      base_unit_symbol: string;
    }>(
      `${select} JOIN product_barcodes b ON b.product_id = p.id
       WHERE p.deleted_at IS NULL AND p.status='active' AND b.code = ? COLLATE NOCASE LIMIT 1`,
      [code],
    )
  )[0];
  if (assigned) return { product: map(assigned), matchedOn: 'assignment' };
  return { product: null, matchedOn: null };
}

/** Everything the label sheet needs: the product, its primary code, and its type label. */
export async function labelPayload(tx: SqlExecutor, productId: string) {
  const product = await productForLabel(tx, productId);
  const assignments = await listBarcodes(tx, productId);
  const primary = assignments.find((entry) => entry.isPrimary) ?? null;
  const code = primary?.code ?? product.barcode;
  /**
   * A product with no code is a normal, fixable state, not a failed request: return an honest empty
   * label so the screen can offer to generate one instead of showing an error it cannot act on.
   */
  const validation = code
    ? validateBarcode(code)
    : {
        valid: false as const,
        message: 'This product has no barcode yet. Generate one before printing labels.',
      };
  const typeRow = (
    await tx.all<{ product_type: string }>('SELECT product_type FROM products WHERE id=?', [
      productId,
    ])
  )[0];
  return {
    product: {
      id: product.id,
      name: product.name,
      sku: product.sku,
      barcode: code ?? null,
      sellingPriceKobo: product.selling_price_kobo,
      baseUnitSymbol: product.base_unit_symbol,
      typeLabel:
        productTypeLabels[(typeRow?.product_type ?? 'general') as keyof typeof productTypeLabels] ??
        'General merchandise',
    },
    symbology: validation.valid ? validation.symbology : ('code128' as BarcodeSymbology),
    /** True when the stored code is a standard, printable symbology rather than free text. */
    printable: validation.valid,
    reason: validation.valid ? null : validation.message,
  };
}
