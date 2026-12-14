import * as XLSX from '@e965/xlsx';
import type { SqlExecutor } from '@medimart/database';
import { productImportColumns, type ProductImportRowInput } from '@medimart/shared';
import { readFile } from 'node:fs/promises';
import { ApiError } from '../../errors';
import { stockCostValueSql } from './valuation';

export const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
export const MAX_IMPORT_ROWS = 5_000;
export const MAX_IMPORT_BYTES = 10 * 1024 * 1024;
const MAX_UNCOMPRESSED_BYTES = 64 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 512;

const headerAliases: Record<string, (typeof productImportColumns)[number]> = {
  name: 'name',
  productname: 'name',
  genericname: 'genericName',
  brand: 'brand',
  sku: 'sku',
  barcode: 'barcode',
  producttype: 'productType',
  category: 'category',
  categoryname: 'category',
  dosageform: 'dosageForm',
  strength: 'strength',
  packsize: 'packSize',
  manufacturer: 'manufacturer',
  purchasecostkobo: 'purchaseCostKobo',
  purchasecost: 'purchaseCostKobo',
  sellingpricekobo: 'sellingPriceKobo',
  sellingprice: 'sellingPriceKobo',
  reorderlevel: 'reorderLevel',
  baseunit: 'baseUnit',
  expirytracked: 'expiryTracked',
  status: 'status',
  openingstock: 'openingStock',
  openingquantity: 'openingStock',
  openingbatchnumber: 'openingBatchNumber',
  openingexpirydate: 'openingExpiryDate',
};

function headerKey(value: string) {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

/** Reject damaged, path-traversal, highly-expanded, or oversized ZIP containers before XLSX parsing. */
function validateXlsxZip(buffer: Buffer) {
  const minimum = Math.max(0, buffer.length - 65_557);
  let eocd = -1;
  for (let offset = buffer.length - 22; offset >= minimum; offset -= 1) {
    if (buffer.readUInt32LE(offset) === 0x06054b50) {
      eocd = offset;
      break;
    }
  }
  if (eocd < 0)
    throw new ApiError(400, 'INVALID_XLSX', 'The Excel file is not a valid ZIP workbook.');
  const entries = buffer.readUInt16LE(eocd + 10);
  const centralSize = buffer.readUInt32LE(eocd + 12);
  const centralOffset = buffer.readUInt32LE(eocd + 16);
  if (
    !entries ||
    entries > MAX_ZIP_ENTRIES ||
    entries === 0xffff ||
    centralSize === 0xffffffff ||
    centralOffset === 0xffffffff
  )
    throw new ApiError(
      400,
      'INVALID_XLSX',
      'The Excel workbook has an unsupported or excessive ZIP directory.',
    );
  if (centralOffset + centralSize > eocd)
    throw new ApiError(400, 'INVALID_XLSX', 'The Excel workbook has an invalid ZIP directory.');

  let cursor = centralOffset;
  let expandedBytes = 0;
  for (let index = 0; index < entries; index += 1) {
    if (cursor + 46 > buffer.length || buffer.readUInt32LE(cursor) !== 0x02014b50)
      throw new ApiError(
        400,
        'INVALID_XLSX',
        'The Excel workbook contains a malformed ZIP directory.',
      );
    const uncompressed = buffer.readUInt32LE(cursor + 24);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const end = cursor + 46 + nameLength + extraLength + commentLength;
    if (end > buffer.length || uncompressed === 0xffffffff)
      throw new ApiError(
        400,
        'INVALID_XLSX',
        'The Excel workbook contains unsupported ZIP metadata.',
      );
    const entryName = buffer
      .toString('utf8', cursor + 46, cursor + 46 + nameLength)
      .replaceAll('\\', '/');
    if (entryName.startsWith('/') || entryName.split('/').includes('..'))
      throw new ApiError(400, 'INVALID_XLSX', 'The Excel workbook contains an unsafe ZIP path.');
    expandedBytes += uncompressed;
    if (expandedBytes > MAX_UNCOMPRESSED_BYTES)
      throw new ApiError(
        413,
        'XLSX_EXPANSION_LIMIT',
        'The uncompressed Excel workbook exceeds the 64 MB safety limit.',
      );
    cursor = end;
  }
  if (cursor !== centralOffset + centralSize)
    throw new ApiError(
      400,
      'INVALID_XLSX',
      'The Excel workbook contains an inconsistent ZIP directory.',
    );
}

function cellText(
  cell: XLSX.CellObject | undefined,
  rowNumber: number,
  columnName: string,
): string {
  if (!cell || cell.v === null || cell.v === undefined) return '';
  if (cell.f || cell.F)
    throw new ApiError(
      400,
      'INVALID_XLSX_CELL',
      `Row ${rowNumber}, ${columnName}: formula cells are not allowed. Paste their displayed values first.`,
    );
  if (cell.t === 'e')
    throw new ApiError(
      400,
      'INVALID_XLSX_CELL',
      `Row ${rowNumber}, ${columnName}: Excel error cells are not valid product data.`,
    );
  if (cell.v instanceof Date) return cell.v.toISOString().slice(0, 10);
  if (typeof cell.v === 'object')
    throw new ApiError(
      400,
      'INVALID_XLSX_CELL',
      `Row ${rowNumber}, ${columnName}: unsupported Excel cell value.`,
    );
  return String(cell.v).trim();
}

/** Read a size-limited, bounded-expansion XLSX workbook and return validated first-sheet product rows. */
export async function readProductXlsx(path: string): Promise<ProductImportRowInput[]> {
  const buffer = await readFile(path);
  if (buffer.byteLength > MAX_IMPORT_BYTES)
    throw new ApiError(413, 'UPLOAD_TOO_LARGE', 'Excel imports are limited to 10 MB.');
  validateXlsxZip(buffer);

  let workbook: XLSX.WorkBook;
  try {
    workbook = XLSX.read(buffer, {
      type: 'buffer',
      sheets: 0,
      sheetRows: MAX_IMPORT_ROWS + 2,
      cellDates: true,
      cellFormula: true,
      cellStyles: false,
    });
  } catch {
    throw new ApiError(
      400,
      'INVALID_XLSX',
      'The Excel file is malformed or could not be read. Save it as a valid .xlsx workbook and try again.',
    );
  }
  const sheetName = workbook.SheetNames[0];
  const sheet = sheetName ? workbook.Sheets[sheetName] : undefined;
  if (!sheet || !sheet['!ref'])
    throw new ApiError(
      400,
      'INVALID_XLSX_COLUMNS',
      'The Excel workbook must contain a worksheet with a header row.',
    );

  const extendedSheet = sheet as XLSX.WorkSheet & { '!fullref'?: string };
  const fullRange = XLSX.utils.decode_range(extendedSheet['!fullref'] ?? sheet['!ref']);
  if (fullRange.e.r > MAX_IMPORT_ROWS)
    throw new ApiError(
      413,
      'IMPORT_ROW_LIMIT',
      `Excel import files may contain at most ${MAX_IMPORT_ROWS.toLocaleString()} data rows.`,
    );
  const range = XLSX.utils.decode_range(sheet['!ref']);
  const headers = new Map<number, (typeof productImportColumns)[number]>();
  const seenFields = new Set<string>();
  const headerErrors: string[] = [];
  for (let column = range.s.c; column <= range.e.c; column += 1) {
    const cell = sheet[XLSX.utils.encode_cell({ r: range.s.r, c: column })];
    if (!cell || cell.v === null || cell.v === undefined || cell.v === '') continue;
    let label: string;
    try {
      label = cellText(cell, range.s.r + 1, `column ${column + 1}`);
    } catch (error) {
      if (error instanceof ApiError) throw error;
      headerErrors.push(`Header column ${column + 1} is invalid.`);
      continue;
    }
    const field = headerAliases[headerKey(label)];
    if (!field) headerErrors.push(`Unrecognised column name "${label}".`);
    else if (seenFields.has(field)) headerErrors.push(`Column "${label}" is repeated.`);
    else {
      seenFields.add(field);
      headers.set(column, field);
    }
  }
  if (headerErrors.length) throw new ApiError(400, 'INVALID_XLSX_COLUMNS', headerErrors.join(' '));
  if (!seenFields.has('name'))
    throw new ApiError(
      400,
      'INVALID_XLSX_COLUMNS',
      'The first worksheet must include a name column.',
    );

  const rows: ProductImportRowInput[] = [];
  for (let rowIndex = range.s.r + 1; rowIndex <= range.e.r; rowIndex += 1) {
    const parsed: Record<string, string> = {};
    let hasData = false;
    for (const [column, field] of headers) {
      const value = cellText(
        sheet[XLSX.utils.encode_cell({ r: rowIndex, c: column })],
        rowIndex + 1,
        field,
      );
      parsed[field] = value;
      if (value !== '') hasData = true;
    }
    if (hasData) rows.push(parsed as ProductImportRowInput);
    if (rows.length > MAX_IMPORT_ROWS)
      throw new ApiError(
        413,
        'IMPORT_ROW_LIMIT',
        `Excel import files may contain at most ${MAX_IMPORT_ROWS.toLocaleString()} data rows.`,
      );
  }
  if (!rows.length)
    throw new ApiError(400, 'EMPTY_XLSX', 'The Excel worksheet has a header but no product rows.');
  return rows;
}

export type ProductExportFilter = {
  search?: string;
  type?: string;
  status?: string;
  stock?: 'low' | 'out' | 'in';
  categoryId?: string;
  /** Branches the exporter may see; null/undefined means business-wide stock. */
  scope?: string[] | null;
};

function safeSpreadsheetText(value: unknown): string | number {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') return value;
  const text = String(value);
  return /^[=+\-@]/.test(text.trimStart()) ? `'${text}` : text;
}

function csvCell(value: unknown) {
  const text = String(safeSpreadsheetText(value)).replaceAll('"', '""');
  return `"${text}"`;
}

const exportHeaders = [
  'name',
  'genericName',
  'brand',
  'sku',
  'barcode',
  'productType',
  'category',
  'dosageForm',
  'strength',
  'packSize',
  'manufacturer',
  'purchaseCostKobo',
  'sellingPriceKobo',
  'reorderLevel',
  'baseUnit',
  'expiryTracked',
  'status',
] as const;

type ExportProduct = {
  id: string;
  name: string;
  generic_name: string | null;
  brand: string | null;
  sku: string | null;
  barcode: string | null;
  product_type: string;
  category: string | null;
  dosage_form: string | null;
  strength: string | null;
  pack_size: number | null;
  manufacturer: string | null;
  purchase_cost_kobo: number;
  selling_price_kobo: number;
  reorder_level: number;
  base_unit: string;
  is_expiry_tracked: number;
  status: string;
  stock_quantity: number;
  nearest_expiry: string | null;
  batch_count: number;
  stock_value_cost_kobo: number;
};

async function filteredProductRows(db: SqlExecutor, filter: ProductExportFilter) {
  const clauses = ['p.deleted_at IS NULL'];
  const values: Array<string | number> = [];
  if (filter.search) {
    clauses.push("p.search_text LIKE ? ESCAPE '\\'");
    values.push(`%${filter.search.replace(/[\\%_]/g, (match) => `\\${match}`)}%`);
  }
  if (filter.type) {
    clauses.push('p.product_type=?');
    values.push(filter.type);
  }
  if (filter.status) {
    clauses.push('p.status=?');
    values.push(filter.status);
  }
  if (filter.categoryId) {
    const categories = await db.all<{ id: string; parent_id: string | null }>(
      'SELECT id,parent_id FROM categories',
    );
    if (!categories.some((item) => item.id === filter.categoryId))
      throw new ApiError(404, 'CATEGORY_NOT_FOUND', 'This category does not exist.');
    const descendants = new Set([filter.categoryId]);
    let changed = true;
    while (changed) {
      changed = false;
      for (const item of categories)
        if (item.parent_id && descendants.has(item.parent_id) && !descendants.has(item.id)) {
          descendants.add(item.id);
          changed = true;
        }
    }
    clauses.push(`p.category_id IN (${[...descendants].map(() => '?').join(',')})`);
    values.push(...descendants);
  }
  if (filter.stock === 'out') clauses.push('COALESCE(sb.quantity,0)=0');
  if (filter.stock === 'in') clauses.push('COALESCE(sb.quantity,0)>0');
  if (filter.stock === 'low')
    clauses.push(
      'p.reorder_level>0 AND COALESCE(sb.quantity,0)>0 AND COALESCE(sb.quantity,0)<=p.reorder_level',
    );
  const scopeParams = filter.scope && filter.scope.length > 0 ? filter.scope : [];
  const scoped = scopeParams.length > 0;
  const balanceJoin = scoped
    ? `LEFT JOIN branch_stock_balances sb ON sb.product_id=p.id AND sb.branch_id IN (${scopeParams
        .map(() => '?')
        .join(',')})`
    : 'LEFT JOIN stock_balances sb ON sb.product_id=p.id';
  // Batch acquisition costs are business-wide, so a branch-scoped export values stock at the
  // catalogue cost instead — the same treatment as the scoped valuation.
  const stockValueExpr = scoped
    ? 'COALESCE(sb.quantity,0) * p.purchase_cost_kobo'
    : stockCostValueSql('p', 'COALESCE(sb.quantity,0)');
  const products = await db.all<ExportProduct>(
    `SELECT p.id,p.name,p.generic_name,p.brand,p.sku,p.barcode,p.product_type,c.name AS category,
      p.dosage_form,p.strength,p.pack_size,p.manufacturer,p.purchase_cost_kobo,p.selling_price_kobo,
      p.reorder_level,u.name AS base_unit,p.is_expiry_tracked,p.status,COALESCE(sb.quantity,0) AS stock_quantity,
      (SELECT MIN(expiry_date) FROM product_batches b WHERE b.product_id=p.id AND b.quantity_remaining>0 AND b.expiry_date IS NOT NULL) AS nearest_expiry,
      (SELECT COUNT(*) FROM product_batches b WHERE b.product_id=p.id AND b.quantity_remaining>0) AS batch_count,
      ${stockValueExpr} AS stock_value_cost_kobo
     FROM products p LEFT JOIN categories c ON c.id=p.category_id JOIN units u ON u.id=p.base_unit_id
     ${balanceJoin} WHERE ${clauses.join(' AND ')} ORDER BY p.name COLLATE NOCASE,p.id LIMIT 50001`,
    [...scopeParams, ...values],
  );
  if (products.length > 50_000)
    throw new ApiError(
      413,
      'EXPORT_ROW_LIMIT',
      'Exports are limited to 50,000 products. Narrow the filters and try again.',
    );
  return products;
}

function catalogValues(product: ExportProduct) {
  return [
    product.name,
    product.generic_name,
    product.brand,
    product.sku,
    product.barcode,
    product.product_type,
    product.category,
    product.dosage_form,
    product.strength,
    product.pack_size,
    product.manufacturer,
    (Number(product.purchase_cost_kobo) / 100).toFixed(2),
    (Number(product.selling_price_kobo) / 100).toFixed(2),
    product.reorder_level,
    product.base_unit,
    Number(product.is_expiry_tracked) === 1 ? 'yes' : 'no',
    product.status,
  ];
}

/** Build a re-importable catalogue plus separate inventory and per-batch detail worksheets. */
export async function exportProductsXlsx(db: SqlExecutor, filter: ProductExportFilter) {
  const products = await filteredProductRows(db, filter);
  const workbook = XLSX.utils.book_new();
  const catalogRows: unknown[][] = [[...exportHeaders]];
  for (const product of products) catalogRows.push(catalogValues(product).map(safeSpreadsheetText));
  const catalog = XLSX.utils.aoa_to_sheet(catalogRows);
  const inventoryRows: unknown[][] = [
    [
      'productId',
      'name',
      'stockQuantity',
      'baseUnit',
      'reorderLevel',
      'batchCount',
      'nearestExpiryDate',
      'stockValueCostKobo',
    ],
  ];
  for (const product of products)
    inventoryRows.push(
      [
        product.id,
        product.name,
        Number(product.stock_quantity),
        product.base_unit,
        Number(product.reorder_level),
        Number(product.batch_count),
        product.nearest_expiry,
        Number(product.stock_value_cost_kobo),
      ].map(safeSpreadsheetText),
    );
  const inventory = XLSX.utils.aoa_to_sheet(inventoryRows);
  const batchRows: unknown[][] = [
    [
      'batchId',
      'systemBatchIdentifier',
      'productId',
      'productName',
      'manufacturerBatchNumber',
      'quantityReceived',
      'quantityRemaining',
      'purchaseCostKobo',
      'manufacturingDate',
      'expiryDate',
      'supplier',
    ],
  ];
  const ids = products.map((product) => product.id);
  let batchCount = 0;
  for (let start = 0; start < ids.length; start += 500) {
    const chunk = ids.slice(start, start + 500);
    const rows = await db.all<{
      id: string;
      system_batch_identifier: string;
      product_id: string;
      product_name: string;
      batch_number: string;
      quantity_received: number;
      quantity_remaining: number;
      purchase_cost_kobo: number;
      manufacturing_date: string | null;
      expiry_date: string | null;
      supplier: string | null;
    }>(
      `SELECT b.id,b.system_batch_identifier,b.product_id,p.name AS product_name,b.batch_number,b.quantity_received,b.quantity_remaining,
        b.purchase_cost_kobo,b.manufacturing_date,b.expiry_date,s.name AS supplier
       FROM product_batches b JOIN products p ON p.id=b.product_id LEFT JOIN suppliers s ON s.id=b.supplier_id
       WHERE b.product_id IN (${chunk.map(() => '?').join(',')}) ORDER BY p.name,b.expiry_date,b.recorded_at`,
      chunk,
    );
    batchCount += rows.length;
    if (batchCount > 100_000)
      throw new ApiError(
        413,
        'EXPORT_BATCH_LIMIT',
        'Exports are limited to 100,000 batch rows. Narrow the filters and try again.',
      );
    for (const batch of rows)
      batchRows.push(
        [
          batch.id,
          batch.system_batch_identifier,
          batch.product_id,
          batch.product_name,
          batch.batch_number,
          Number(batch.quantity_received),
          Number(batch.quantity_remaining),
          Number(batch.purchase_cost_kobo),
          batch.manufacturing_date,
          batch.expiry_date,
          batch.supplier,
        ].map(safeSpreadsheetText),
      );
  }
  const batches = XLSX.utils.aoa_to_sheet(batchRows);
  const sheets = [
    ['Products', catalog],
    ['Inventory', inventory],
    ['Batches', batches],
  ] as const;
  for (const [name, sheet] of sheets) {
    const range = sheet['!ref'] ?? 'A1';
    sheet['!cols'] =
      XLSX.utils.decode_range(range).e.c >= 0
        ? Array.from({ length: XLSX.utils.decode_range(range).e.c + 1 }, (_, index) => ({
            wch: Math.min(
              36,
              Math.max(
                14,
                name === 'Products' ? String(exportHeaders[index] ?? '').length + 3 : 20,
              ),
            ),
          }))
        : [];
    const decodedRange = XLSX.utils.decode_range(range);
    sheet['!autofilter'] = {
      ref: `A1:${XLSX.utils.encode_col(decodedRange.e.c)}${decodedRange.e.r + 1}`,
    };
    XLSX.utils.book_append_sheet(workbook, sheet, name);
  }
  return XLSX.write(workbook, { bookType: 'xlsx', type: 'buffer' });
}

export async function exportProductsCsv(db: SqlExecutor, filter: ProductExportFilter) {
  const products = await filteredProductRows(db, filter);
  return [
    exportHeaders.map(csvCell).join(','),
    ...products.map((product) => catalogValues(product).map(csvCell).join(',')),
  ].join('\r\n');
}
