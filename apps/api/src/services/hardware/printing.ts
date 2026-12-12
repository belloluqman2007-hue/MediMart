import type { Database, SqlExecutor } from '@medimart/database';
import { readSetting, writeSetting } from '@medimart/database';
import {
  defaultReceiptPreferences,
  receiptPreferencesSchema,
  type PrintJobInput,
  type PrinterKind,
  type ReceiptPreferences,
} from '@medimart/shared';
import { ApiError } from '../../errors';
import type { AuthContext } from '../auth';
import { audit } from '../audit';
import { branchFilter, readScope } from '../branch-access';
import { readShopSettings } from '../sales/common';

/**
 * Receipt printing.
 *
 * MediMart does not talk to a printer port. The browser owns the print dialog, and the operating
 * system owns the driver, so this service stores the *configuration* (which printer class, which
 * paper, which sections) and records each job that a browser told us it sent. That is the honest
 * boundary: the API cannot know whether paper came out, so `status` records what was reported and
 * the UI says "sent to printer", never "printed successfully".
 *
 * Offline printing works because the print itself is a browser operation on the same computer that
 * holds the receipt. A reprint needs no API call beyond the sale it already has in hand.
 */

const PREFERENCE_KEY = 'receipt_print_preferences';

export async function readReceiptPreferences(tx: SqlExecutor): Promise<ReceiptPreferences> {
  const stored = await readSetting<Partial<ReceiptPreferences>>(tx, PREFERENCE_KEY);
  const merged = { ...defaultReceiptPreferences, ...(stored ?? {}) };
  // A stored value written by an older build may no longer satisfy the schema; fall back rather
  // than fail every POS screen because of one stale key.
  const parsed = receiptPreferencesSchema.safeParse(merged);
  return parsed.success ? parsed.data : defaultReceiptPreferences;
}

export async function writeReceiptPreferences(
  db: Database,
  auth: AuthContext,
  requestId: string,
  input: ReceiptPreferences,
) {
  return db.transaction(async (tx) => {
    await writeSetting(tx, PREFERENCE_KEY, input, { actorId: auth.user.id });
    await audit(tx, {
      action: 'printer.preferences_updated',
      actorId: auth.user.id,
      deviceId: auth.deviceId,
      requestId,
      metadata: {
        printerKind: input.printerKind,
        thermalWidthMm: input.thermalWidthMm,
        printerName: input.printerName || 'unset',
        copies: input.copies,
      },
    });
    return readReceiptPreferences(tx);
  });
}

export type PrinterProfile = {
  id: string;
  branchId: string | null;
  name: string;
  kind: PrinterKind;
  paperMm: 58 | 80 | 210;
  isDefault: boolean;
  createdAt: string;
  updatedAt: string;
};

export async function listPrinterProfiles(tx: SqlExecutor): Promise<PrinterProfile[]> {
  const rows = await tx.all<{
    id: string;
    branch_id: string | null;
    name: string;
    kind: PrinterKind;
    paper_mm: 58 | 80 | 210;
    is_default: number;
    created_at: string;
    updated_at: string;
  }>(
    `SELECT id,branch_id,name,kind,paper_mm,is_default,created_at,updated_at
     FROM printer_profiles ORDER BY kind ASC, is_default DESC, name ASC`,
  );
  return rows.map((row) => ({
    id: row.id,
    branchId: row.branch_id,
    name: row.name,
    kind: row.kind,
    paperMm: row.paper_mm,
    isDefault: row.is_default === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }));
}

const paperFor = (kind: PrinterKind, paperMm?: 58 | 80 | 210): 58 | 80 | 210 =>
  kind === 'a4' ? 210 : (paperMm ?? 80);

export async function upsertPrinterProfile(
  db: Database,
  auth: AuthContext,
  requestId: string,
  input: { name: string; kind: PrinterKind; paperMm?: 58 | 80 | 210; isDefault: boolean },
) {
  return db.transaction(async (tx) => {
    const scope = readScope(auth);
    const branchId: string | null = scope && scope.length === 1 ? scope[0]! : null;
    if (input.isDefault) {
      // Two defaults for one paper class would make the print button ambiguous.
      await tx.run(
        `UPDATE printer_profiles SET is_default=0,updated_at=?
         WHERE kind=? AND COALESCE(branch_id,'')=COALESCE(?,'')`,
        [new Date().toISOString(), input.kind, branchId],
      );
    }
    const existing = (
      await tx.all<{ id: string }>(
        `SELECT id FROM printer_profiles WHERE name=? COLLATE NOCASE AND COALESCE(branch_id,'')=COALESCE(?,'')`,
        [input.name, branchId],
      )
    )[0];
    if (existing) {
      await tx.run(
        'UPDATE printer_profiles SET name=?,kind=?,paper_mm=?,is_default=?,updated_at=? WHERE id=?',
        [
          input.name,
          input.kind,
          paperFor(input.kind, input.paperMm),
          input.isDefault ? 1 : 0,
          new Date().toISOString(),
          existing.id,
        ],
      );
    } else {
      await tx.run(
        `INSERT INTO printer_profiles (id,branch_id,name,kind,paper_mm,is_default,created_by)
         VALUES (?,?,?,?,?,?,?)`,
        [
          crypto.randomUUID(),
          branchId,
          input.name,
          input.kind,
          paperFor(input.kind, input.paperMm),
          input.isDefault ? 1 : 0,
          auth.user.id,
        ],
      );
    }
    await audit(tx, {
      action: 'printer.profile_saved',
      actorId: auth.user.id,
      deviceId: auth.deviceId,
      requestId,
      metadata: { kind: input.kind, isDefault: input.isDefault },
    });
    return listPrinterProfiles(tx);
  });
}

export async function deletePrinterProfile(
  db: Database,
  auth: AuthContext,
  requestId: string,
  id: string,
) {
  return db.transaction(async (tx) => {
    const removed = await tx.run('DELETE FROM printer_profiles WHERE id=?', [id]);
    if (removed.changes === 0)
      throw new ApiError(404, 'PRINTER_NOT_FOUND', 'That printer profile does not exist.');
    await audit(tx, {
      action: 'printer.profile_deleted',
      actorId: auth.user.id,
      deviceId: auth.deviceId,
      requestId,
      entityType: 'printer_profile',
      entityId: id,
    });
    return listPrinterProfiles(tx);
  });
}

/**
 * Record a print job. `saleId` is verified against the sale's branch through the same scope the
 * caller reads with, so a print record cannot be attached to another branch's sale.
 */
export async function recordPrintJob(
  db: Database,
  auth: AuthContext,
  requestId: string,
  input: PrintJobInput,
) {
  return db.transaction(async (tx) => {
    if (input.saleId) {
      const scope = readScope(auth);
      const filter = branchFilter('branch_id', scope);
      const sale = (
        await tx.all<{ id: string }>(
          `SELECT id FROM sales WHERE id=?${filter ? ` AND ${filter.sql}` : ''}`,
          [input.saleId, ...(filter?.values ?? [])],
        )
      )[0];
      if (!sale)
        throw new ApiError(404, 'SALE_NOT_FOUND', 'That sale does not exist for a print record.');
    }
    const id = crypto.randomUUID();
    await tx.run(
      `INSERT INTO print_jobs (id,sale_id,printer_kind,printer_name,copies,document_type,status,is_offline,requested_by,device_id)
       VALUES (?,?,?,?,?,?,?,?,?,?)`,
      [
        id,
        input.saleId ?? null,
        input.printerKind,
        input.printerName,
        input.copies,
        input.documentType,
        input.status,
        auth.deviceId ? 0 : 1,
        auth.user.id,
        auth.deviceId,
      ],
    );
    await audit(tx, {
      action: 'print.job_recorded',
      actorId: auth.user.id,
      deviceId: auth.deviceId,
      requestId,
      entityType: input.saleId ? 'sale' : 'print_job',
      entityId: input.saleId ?? id,
      metadata: {
        documentType: input.documentType,
        printerKind: input.printerKind,
        status: input.status,
        copies: input.copies,
      },
    });
    return { id, status: input.status, createdAt: new Date().toISOString() };
  });
}

export async function listPrintJobs(tx: SqlExecutor, limit = 50) {
  const rows = await tx.all<{
    id: string;
    sale_id: string | null;
    receipt_number: string | null;
    printer_kind: string;
    printer_name: string;
    copies: number;
    document_type: string;
    status: string;
    requested_by_name: string | null;
    created_at: string;
  }>(
    `SELECT j.id,j.sale_id,s.receipt_number,j.printer_kind,j.printer_name,j.copies,j.document_type,j.status,
            u.full_name AS requested_by_name,j.created_at
     FROM print_jobs j
     LEFT JOIN sales s ON s.id = j.sale_id
     LEFT JOIN users u ON u.id = j.requested_by
     ORDER BY j.created_at DESC, j.id DESC LIMIT ?`,
    [limit],
  );
  return rows;
}

/**
 * The data a print header needs, one request. The receipt body itself is rendered from the sale the
 * POS already holds, so a disconnected browser can still reprint a receipt it has on screen.
 */
export async function printingBootstrap(tx: SqlExecutor) {
  const [shop, preferences, printers] = await Promise.all([
    readShopSettings(tx),
    readReceiptPreferences(tx),
    listPrinterProfiles(tx),
  ]);
  return {
    shop,
    preferences,
    printers,
    /** A stable identifier a browser can put on a test slip; not a secret. */
    installation: 'local',
  };
}
