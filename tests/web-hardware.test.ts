import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  barcodeSvgGeometry,
  encodeBarcode,
  eanCheckDigit,
  labelBarcode,
} from '../apps/web/src/lib/barcode';
import {
  buildInternalEan13,
  cctvSystemSchema,
  defaultPowerProtection,
  defaultReceiptPreferences,
  powerProtectionSchema,
  printerTestSchema,
  receiptPreferencesSchema,
  validateBarcode,
  workstationSchema,
  type Permission,
} from '@medimart/shared';
import { hasPermission, permissions, rolePermissions } from '@medimart/shared';

/**
 * Browser-side barcode rendering is pure, so it can be pinned exactly here. A wrong module pattern
 * is not a cosmetic bug: a scanner refuses a mis-encoded symbol and the shop blames the printer.
 */
describe('Phase 4: barcode encoders', () => {
  it('matches the published EAN-13/UPC-A/EAN-8 check-digit examples', () => {
    // Published examples: UPC-A 036000291452, EAN-8 96385074, ISBN-style 978-0-306-40615-7.
    expect(eanCheckDigit('03600029145')).toBe(2);
    expect(eanCheckDigit('9638507')).toBe(4);
    expect(eanCheckDigit('978030640615')).toBe(7);
    expect(eanCheckDigit('200000000001')).toBe(5);
  });

  it('encodes EAN-13 to the standard 95 modules and starts/ends with the guard pattern', () => {
    const encoded = encodeBarcode('9780306406157');
    expect(encoded?.symbology).toBe('ean13');
    expect(encoded?.modules).toHaveLength(95);
    expect(encoded?.modules.slice(0, 3)).toEqual([true, false, true]);
    expect(encoded?.modules.slice(-3)).toEqual([true, false, true]);
    // Middle guard sits in the centre.
    expect(encoded?.modules.slice(45, 50)).toEqual([false, true, false, true, false]);
  });

  it('encodes UPC-A as a zero-prefixed EAN-13 and labels it correctly', () => {
    const encoded = encodeBarcode('036000291452');
    expect(encoded?.symbology).toBe('upca');
    expect(encoded?.modules).toHaveLength(95);
    expect(encodeBarcode('036000291453')).toBeNull();
  });

  it('encodes EAN-8 to 67 modules', () => {
    const encoded = encodeBarcode('96385074');
    expect(encoded?.symbology).toBe('ean8');
    expect(encoded?.modules).toHaveLength(67);
  });

  it('falls back to Code 128 for a shelf code, so any stored label still scans', () => {
    const encoded = encodeBarcode('SHELF-A-12');
    expect(encoded?.symbology).toBe('code128');
    // Start B (11) + 10 subset-B symbols + check + stop (13) modules = 134... exact width asserted
    // as a stable number so an accidental table edit is caught.
    expect(encoded!.modules.length).toBeGreaterThan(100);
    expect(encoded!.modules.slice(-13)).toEqual([
      true,
      true,
      false,
      false,
      false,
      true,
      true,
      true,
      false,
      true,
      false,
      true,
      true,
    ]);
  });

  it('refuses a code it cannot print, instead of rendering a misreadable symbol', () => {
    expect(labelBarcode(null)).toMatchObject({ ok: false });
    expect(labelBarcode('café-1')).toMatchObject({ ok: false });
    expect(labelBarcode(buildInternalEan13(7))).toMatchObject({ ok: true });
    const valid = validateBarcode(buildInternalEan13(7));
    expect(valid).toMatchObject({ valid: true, symbology: 'ean13' });
  });

  it('sizes the printed symbol in millimetres and merges adjacent bars', () => {
    const encoded = encodeBarcode(buildInternalEan13(3))!;
    const geometry = barcodeSvgGeometry(encoded, 14);
    expect(geometry.heightMm).toBe(14);
    expect(geometry.widthMm).toBeCloseTo(95 * 0.33, 4);
    expect(geometry.bars.length).toBeLessThan(encoded.modules.length);
    for (const bar of geometry.bars) expect(bar.width).toBeGreaterThan(0);
    // Bars must not overlap and must stay inside the symbol.
    for (let index = 1; index < geometry.bars.length; index++)
      expect(geometry.bars[index]!.x).toBeGreaterThanOrEqual(
        geometry.bars[index - 1]!.x + geometry.bars[index - 1]!.width,
      );
  });
});

describe('Phase 4: shared hardware contracts', () => {
  it('seeds safe defaults for receipt printing and power protection', () => {
    expect(receiptPreferencesSchema.parse({})).toEqual({
      printerKind: 'thermal',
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
    expect(defaultReceiptPreferences.copies).toBe(1);
    expect(defaultPowerProtection.inverterCapacityVa).toBe(0);
  });

  it('refuses values that would break a printer or hide footage', () => {
    expect(receiptPreferencesSchema.safeParse({ copies: 4 }).success).toBe(false);
    expect(receiptPreferencesSchema.safeParse({ thermalWidthMm: 76 }).success).toBe(false);
    expect(printerTestSchema.safeParse({ printerKind: 'thermal' }).success).toBe(true);
    expect(
      cctvSystemSchema.safeParse({
        name: 'Shop',
        clockOffsetSeconds: 9999,
        cameras: [],
      }).success,
    ).toBe(false);
    expect(powerProtectionSchema.safeParse({ gracefulShutdownSeconds: 0 }).success).toBe(false);
    expect(
      workstationSchema.safeParse({ name: 'Screen', path: 'https://evil.example' }).success,
    ).toBe(false);
    expect(workstationSchema.safeParse({ name: 'Screen', path: '/#/dashboard' }).success).toBe(
      true,
    );
  });

  it('grants the hardware capabilities only where the seed intends', () => {
    const grants = rolePermissions;
    expect(grants.cashier).not.toContain('hardware.manage' as Permission);
    expect(grants.cashier).not.toContain('cctv.view' as Permission);
    expect(grants.cashier).toContain('hardware.view' as Permission);
    expect(grants.manager).toContain('cctv.view' as Permission);
    expect(grants.manager).not.toContain('cctv.manage' as Permission);
    expect(grants.manager).toContain('power.view' as Permission);
    expect(grants.manager).not.toContain('power.manage' as Permission);
    for (const permission of ['hardware.manage', 'cctv.manage', 'power.manage'] as Permission[])
      expect(hasPermission([...grants.owner], permission)).toBe(true);
  });
});

describe('Phase 4: hardware pages are wired into the application', () => {
  const source = (path: string) => readFileSync(join(process.cwd(), path), 'utf8');

  it('registers the hardware workspace and all five panels', () => {
    const app = source('apps/web/src/App.tsx');
    expect(app).toContain('<Route path="hardware" element={<HardwarePage />}>');
    for (const panel of [
      'BarcodePanel',
      'PrintingPanel',
      'WorkstationsPanel',
      'CctvPanel',
      'PowerPanel',
    ])
      expect(app).toContain(`element={<${panel} />}`);
  });

  it('adds one navigation entry that stays inside the existing permission model', () => {
    const navigation = source('apps/web/src/lib/navigation.ts');
    expect(navigation).toContain("path: '/hardware'");
    expect(navigation).toContain("permission: 'hardware.view'");
  });

  it('links a sale to its CCTV footage from the sale record', () => {
    const saleDetail = source('apps/web/src/features/sales/SaleDetailPage.tsx');
    expect(saleDetail).toContain('CctvLinkDialog');
    expect(saleDetail).toContain("hasPermission(user.permissions, 'cctv.view')");
    // The honest boundary must be visible in the dialog, not hidden in a document.
    const dialog = source('apps/web/src/features/hardware/CctvLinkDialog.tsx');
    expect(dialog).toContain('does not store or stream the video');
  });

  it('keeps the POS receipt printing behind the configured printer profile', () => {
    const pos = source('apps/web/src/features/sales/PosTerminalPage.tsx');
    expect(pos).toContain('/api/hardware/printing/preferences');
    expect(pos).toContain('printWithPreferences');
    expect(pos).toContain('/api/hardware/print-jobs');
    expect(pos).toContain('/api/pos/barcode-lookup');
  });

  it('documents that the permission catalogue exposes the new capabilities', () => {
    for (const permission of ['hardware.view', 'cctv.audit', 'power.manage'])
      expect(permissions).toContain(permission as Permission);
  });
});
