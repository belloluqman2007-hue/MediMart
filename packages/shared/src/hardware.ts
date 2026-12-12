import { z } from 'zod';
import { uuidSchema } from './contracts';

/**
 * Phase 4 contracts: barcode symbologies, hardware profile, receipt printing, multi-monitor
 * workstations, CCTV linkage and power protection.
 *
 * Design rules these contracts obey:
 * - Nothing here claims to record, store or stream CCTV video. The application stores *references*
 *   (which camera, which system, which clock offset) so an authorized person can find the footage in
 *   the CCTV recorder they already own.
 * - A printer is a browser/OS device. We store a profile (which of the operating system's printers,
 *   which paper, which margins), never a direct network endpoint we do not control.
 * - Money never appears here as floating point.
 */

// --- Barcodes -----------------------------------------------------------------

export const barcodeSymbologies = ['ean13', 'ean8', 'upca', 'code128'] as const;
export type BarcodeSymbology = (typeof barcodeSymbologies)[number];

export const barcodeSymbologyLabels: Record<BarcodeSymbology, string> = {
  ean13: 'EAN-13 (retail, 13 digits)',
  ean8: 'EAN-8 (small retail, 8 digits)',
  upca: 'UPC-A (12 digits)',
  code128: 'Code 128 (letters, numbers, symbols)',
};

export type BarcodeValidation =
  | { valid: true; normalized: string; symbology: BarcodeSymbology }
  | { valid: false; message: string };

/** EAN-13 / UPC-A / EAN-8 check digit (same weighting, different lengths). */
function checkDigit(body: string, weightsStart: 3 | 1): string {
  let sum = 0;
  for (let index = 0; index < body.length; index++) {
    const digit = Number(body[index]);
    const weight = (index % 2 === 0 ? weightsStart : 4 - weightsStart) as 1 | 3;
    sum += digit * weight;
  }
  return String((10 - (sum % 10)) % 10);
}

/**
 * Parse and validate a scanned or typed barcode.
 *
 * A *valid* barcode is one this application is willing to store and print as a barcode label:
 * an EAN-13/UPC-A/EAN-8 whose check digit is correct, or a Code 128 payload of printable ASCII.
 * Plain SKUs and any other manufacturer codes are still accepted by the catalogue as free text;
 * they simply do not claim to be a scannable, printable standard code, and `barcode` label
 * printing is then refused rather than printing a symbol a scanner would misread.
 */
export function validateBarcode(raw: string): BarcodeValidation {
  const trimmed = raw.trim();
  if (!trimmed) return { valid: false, message: 'Enter or scan a barcode.' };
  if (/^\d+$/.test(trimmed)) {
    if (trimmed.length === 13) {
      const expected = checkDigit(trimmed.slice(0, 12), 1);
      if (trimmed[12] !== expected)
        return { valid: false, message: 'EAN-13 check digit does not match. Re-scan the label.' };
      return { valid: true, normalized: trimmed, symbology: 'ean13' };
    }
    if (trimmed.length === 12) {
      const expected = checkDigit(trimmed.slice(0, 11), 3);
      if (trimmed[11] !== expected)
        return { valid: false, message: 'UPC-A check digit does not match. Re-scan the label.' };
      return { valid: true, normalized: trimmed, symbology: 'upca' };
    }
    if (trimmed.length === 8) {
      const expected = checkDigit(trimmed.slice(0, 7), 3);
      if (trimmed[7] !== expected)
        return { valid: false, message: 'EAN-8 check digit does not match. Re-scan the label.' };
      return { valid: true, normalized: trimmed, symbology: 'ean8' };
    }
    return {
      valid: false,
      message:
        'A numeric barcode must be a valid EAN-13, UPC-A or EAN-8 code. Use Code 128 for other numbers.',
    };
  }
  if (!/^[\x20-\x7E]+$/.test(trimmed))
    return {
      valid: false,
      message: 'Code 128 barcodes may only contain printable ASCII characters.',
    };
  if (trimmed.length > 48)
    return { valid: false, message: 'Code 128 barcodes cannot exceed 48 characters.' };
  return { valid: true, normalized: trimmed, symbology: 'code128' };
}

/**
 * Build an internal shelf code that is a *valid* EAN-13: a MediMart prefix plus a sequential body
 * and the correct check digit. The 20x prefix is reserved for in-store/internal use, so a generated
 * label will not collide with a supplier's retail barcode.
 */
export function buildInternalEan13(sequence: number): string {
  const body = `20${String(Math.max(0, Math.trunc(sequence)))
    .padStart(10, '0')
    .slice(-10)}`;
  return `${body}${checkDigit(body, 1)}`;
}

export type BarcodeLabelProduct = {
  id: string;
  name: string;
  sku: string | null;
  barcode: string | null;
  sellingPriceKobo: number;
  baseUnitSymbol: string;
};

/** The identity of a barcode a scanner reported, or a normalised manual entry. */
export const barcodeAssignSchema = z.strictObject({
  productId: uuidSchema,
  barcode: z.string().trim().min(1, 'Enter or scan a barcode.').max(64),
});
export type BarcodeAssignInput = z.infer<typeof barcodeAssignSchema>;

export const barcodeGenerateSchema = z.strictObject({
  /** `internal` produces a valid EAN-13 shelf code (currently the only supported mode). */
  mode: z.enum(['internal']).default('internal'),
});
export type BarcodeGenerateInput = z.infer<typeof barcodeGenerateSchema>;

// --- Receipt printing ---------------------------------------------------------

export const printerKinds = ['thermal', 'a4'] as const;
export type PrinterKind = (typeof printerKinds)[number];

export const printerKindLabels: Record<PrinterKind, string> = {
  thermal: 'Thermal receipt printer (58 / 80 mm)',
  a4: 'Ordinary paper printer (A4)',
};

export const receiptPreferencesSchema = z
  .strictObject({
    /** The paper class of the selected printer. It drives the print stylesheet, nothing else. */
    printerKind: z.enum(printerKinds).default('thermal'),
    /** 58 mm roll (handheld) or 80 mm roll (counter). */
    thermalWidthMm: z.union([z.literal(58), z.literal(80)]).default(80),
    /** The operating system's printer name, kept for the record and the print dialog hint. */
    printerName: z.string().trim().max(120).default(''),
    /** 1–3 copies; a shop usually needs one customer copy and one file copy. */
    copies: z.coerce.number().int().min(1).max(3).default(1),
    /** Print the shop logo/text header block. */
    showHeader: z.boolean().default(true),
    showBusinessDetails: z.boolean().default(true),
    showCashier: z.boolean().default(true),
    showPaymentBreakdown: z.boolean().default(true),
    showReversalRecord: z.boolean().default(true),
    /** Open the print dialog automatically after a completed sale. */
    autoPrintAfterSale: z.boolean().default(false),
  })
  .strict();
export type ReceiptPreferences = z.infer<typeof receiptPreferencesSchema>;

export const defaultReceiptPreferences: ReceiptPreferences = receiptPreferencesSchema.parse({});

export const printerTestSchema = z.strictObject({
  printerKind: z.enum(printerKinds),
  printerName: z.string().trim().max(120).default(''),
  /** A short human note printed on the test slip so a technician can identify the printer later. */
  note: z.string().trim().max(200).default('Printer test from MediMart'),
});
export type PrinterTestInput = z.infer<typeof printerTestSchema>;

/** Recorded when a print job is actually sent to the operating system, so a shop can prove it. */
export const printJobSchema = z.strictObject({
  printerKind: z.enum(printerKinds),
  printerName: z.string().trim().max(120).default(''),
  copies: z.coerce.number().int().min(1).max(3).default(1),
  documentType: z.enum(['sale_receipt', 'printer_test', 'a4_invoice']),
  saleId: uuidSchema.optional(),
  /** True when the browser reported that the print dialog opened; false when it could not print. */
  status: z.enum(['printed', 'failed']).default('printed'),
});
export type PrintJobInput = z.infer<typeof printJobSchema>;

// --- Multi-monitor workstations ----------------------------------------------

export const workstationScreenRoles = ['pos', 'dashboard', 'customer', 'floor'] as const;
export type WorkstationScreenRole = (typeof workstationScreenRoles)[number];

export const workstationScreenRoleLabels: Record<WorkstationScreenRole, string> = {
  pos: 'Checkout terminal',
  dashboard: 'Owner dashboard',
  customer: 'Customer-facing display',
  floor: 'Stock and shelf view',
};

export const workstationSchema = z
  .strictObject({
    name: z.string().trim().min(2, 'Give the workstation a name.').max(120),
    /** Fixed path the second screen opens, for example `/#/dashboard` or `/#/pos/customer`. */
    path: z
      .string()
      .trim()
      .regex(/^\/#\/[a-z0-9/_-]*$/i, 'Use an in-app path such as /#/dashboard.')
      .default('/#/dashboard'),
    role: z.enum(workstationScreenRoles).default('dashboard'),
    /** `operator` sessions own the sale; `display` screens are read-only observers. */
    mode: z.enum(['operator', 'display']).default('display'),
  })
  .strict();
export type WorkstationInput = z.infer<typeof workstationSchema>;

export type Workstation = WorkstationInput & {
  id: string;
  branchId: string;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
};

export const workstationReportSchema = z.strictObject({
  role: z.enum(workstationScreenRoles),
  mode: z.enum(['operator', 'display']).default('display'),
  path: z.string().trim().max(120).default(''),
});
export type WorkstationReportInput = z.infer<typeof workstationReportSchema>;

// --- CCTV linkage -------------------------------------------------------------

export type CctvCameraInput = {
  name: string;
  channel: number;
  zone: string | null;
};
export const cctvCameraSchema = z.strictObject({
  name: z.string().trim().min(1, 'Name the camera.').max(80),
  /** The recorder's channel number; a four-camera DVR normally uses 1–4. */
  channel: z.coerce.number().int().min(1).max(64),
  /** Where it looks, e.g. "Counter 1" — this is what a viewer is told when finding footage. */
  zone: z
    .string()
    .trim()
    .max(120)
    .nullable()
    .optional()
    .transform((value) => (value === '' ? null : (value ?? null))),
});
export type CctvCameraInputParsed = z.infer<typeof cctvCameraSchema>;

export const cctvSystemSchema = z
  .strictObject({
    name: z.string().trim().min(2, 'Name the CCTV system.').max(120),
    /** e.g. Hikvision, Dahua, CP Plus. Free text: we do not integrate with recorder APIs. */
    manufacturer: z.string().trim().max(80).default(''),
    /** How the footage is viewed today: recorder monitor, mobile app, or both. */
    viewingMethod: z.enum(['dvr_monitor', 'mobile_app', 'both', 'none']).default('both'),
    /** Address of the recorder's own viewer on the shop network, for the record only. */
    recorderAddress: z.string().trim().max(120).default(''),
    /**
     * Seconds to add to MediMart's timestamps to get the recorder's on-screen time. A DVR clock
     * drifts; without this offset a receipt at 14:03 can be minutes away from the footage.
     */
    clockOffsetSeconds: z.coerce.number().int().min(-7200).max(7200).default(0),
    /** How long the recorder keeps footage, in days. Used to warn before evidence is overwritten. */
    retentionDays: z.coerce.number().int().min(1).max(3650).default(30),
    notes: z.string().trim().max(500).default(''),
    cameras: z.array(cctvCameraSchema).max(64).default([]),
  })
  .strict();
export type CctvSystemInput = z.infer<typeof cctvSystemSchema>;

export type CctvCamera = CctvCameraInputParsed & { id: string };
export type CctvSystem = {
  id: string;
  branchId: string;
  name: string;
  manufacturer: string;
  viewingMethod: CctvSystemInput['viewingMethod'];
  recorderAddress: string;
  clockOffsetSeconds: number;
  retentionDays: number;
  notes: string;
  cameras: CctvCamera[];
  updatedAt: string;
};

/** Times the viewer should look at on the recorder, derived from the sale timestamp. */
export type CctvFootageWindow = {
  saleId: string;
  receiptNumber: string | null;
  completedAt: string;
  /** Recorder-clock start/end, corrected by the configured offset. */
  recorderStart: string;
  recorderEnd: string;
  /** 0.85 style short reference so a viewer can quote a single time. */
  cctvReference: string;
  /** Days until the recorder overwrites footage that contains this sale. */
  retentionExpiresAt: string;
  retentionExpired: boolean;
  cameras: Array<{ id: string; name: string; channel: number; zone: string | null }>;
};

export type CctvAccessLogEntry = {
  id: string;
  userId: string;
  userName: string | null;
  systemId: string;
  systemName: string | null;
  saleId: string | null;
  receiptNumber: string | null;
  purpose: string;
  createdAt: string;
};

export const cctvAccessLogQuerySchema = z
  .strictObject({
    systemId: uuidSchema.optional(),
    saleId: uuidSchema.optional(),
    from: z.string().trim().max(10).optional(),
    to: z.string().trim().max(10).optional(),
    page: z.coerce.number().int().min(1).max(100_000).default(1),
    pageSize: z.coerce.number().int().min(1).max(100).default(25),
  })
  .strict();
export type CctvAccessLogQuery = z.infer<typeof cctvAccessLogQuerySchema>;

export const cctvAccessSchema = z.strictObject({
  systemId: uuidSchema,
  saleId: uuidSchema.optional(),
  /** Why this person is looking. Required, stored, and readable by an auditor later. */
  purpose: z
    .string()
    .trim()
    .min(5, 'Say why you are reviewing footage (at least 5 characters).')
    .max(300),
});
export type CctvAccessInput = z.infer<typeof cctvAccessSchema>;

// --- Power backup -------------------------------------------------------------

export const powerProtectionSchema = z
  .strictObject({
    /** e.g. "1.5 kVA inverter + 200 Ah battery, solar 400 W". Free text for the shop's record. */
    backupSource: z.string().trim().max(200).default(''),
    inverterCapacityVa: z.coerce.number().int().min(0).max(100000).default(0),
    batteryCapacityAh: z.coerce.number().int().min(0).max(100000).default(0),
    solarPanelWatts: z.coerce.number().int().min(0).max(100000).default(0),
    /** Estimated minutes the shop computer survives on battery. Advisory only. */
    estimatedRuntimeMinutes: z.coerce.number().int().min(0).max(1440).default(0),
    /** Automatic voltage regulator / surge protection present at the wall. */
    surgeProtection: z.boolean().default(false),
    /** Safe shutdown advice shown to staff when the battery is nearly empty. */
    safeShutdownNote: z.string().trim().max(500).default(''),
    /** Extra seconds to wait for in-flight transactions before declaring a forced stop. */
    gracefulShutdownSeconds: z.coerce.number().int().min(1).max(60).default(10),
  })
  .strict();
export type PowerProtection = z.infer<typeof powerProtectionSchema>;
export const defaultPowerProtection: PowerProtection = powerProtectionSchema.parse({});

export type DatabaseSafetyStatus = {
  journalMode: string;
  synchronous: string;
  foreignKeys: number;
  busyTimeoutMs: number;
  integrity: 'ok' | 'unchecked';
  lastIntegrityCheckAt: string | null;
  openTransactions: number;
  pendingOperations: number;
  uptimeSeconds: number;
  lastGracefulShutdownAt: string | null;
  uncleanStartupCount: number;
};

export type PowerEvent = {
  id: string;
  event: 'unclean_startup' | 'graceful_shutdown' | 'battery_low' | 'integrity_check';
  detail: string;
  createdAt: string;
};

export const powerEventSchema = z.strictObject({
  event: z.enum(['battery_low', 'integrity_check']),
  detail: z.string().trim().min(3).max(300),
});
export type PowerEventInput = z.infer<typeof powerEventSchema>;
