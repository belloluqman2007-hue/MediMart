import type { Express, RequestHandler } from 'express';
import { z } from 'zod';
import type { Database } from '@medimart/database';
import {
  barcodeAssignSchema,
  cctvAccessLogQuerySchema,
  cctvAccessSchema,
  cctvSystemSchema,
  powerEventSchema,
  powerProtectionSchema,
  printJobSchema,
  receiptPreferencesSchema,
  uuidSchema,
  workstationReportSchema,
  workstationSchema,
} from '@medimart/shared';
import { requireAuth, requirePermission } from '../middleware/security';
import type { AuthService } from '../services/auth';
import { readScope } from '../services/branch-access';
import {
  assignBarcode,
  generateBarcode,
  labelPayload,
  listBarcodes,
  lookupBarcode,
  removeBarcode,
} from '../services/hardware/barcodes';
import {
  deletePrinterProfile,
  listPrintJobs,
  listPrinterProfiles,
  printingBootstrap,
  readReceiptPreferences,
  recordPrintJob,
  upsertPrinterProfile,
  writeReceiptPreferences,
} from '../services/hardware/printing';
import {
  createWorkstation,
  deleteWorkstation,
  listWorkstations,
  reportWorkstation,
  updateWorkstation,
} from '../services/hardware/workstations';
import {
  cctvTimeline,
  deleteCctvSystem,
  footageForSale,
  listCctvSystems,
  recentCctvAccess,
  saveCctvSystem,
} from '../services/hardware/cctv';
import {
  databaseSafetyStatus,
  listPowerEvents,
  readPowerProtection,
  recordPowerEvent,
  runIntegrityCheck,
  writePowerProtection,
} from '../services/hardware/power';

const meta = (req: Parameters<RequestHandler>[0]) => ({
  auth: req.auth!,
  requestId: req.requestId,
});

const dateOnly = z
  .string()
  .trim()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date such as 2026-12-12.');

const printerUpsertSchema = z
  .strictObject({
    name: z.string().trim().min(1, 'Name the printer.').max(120),
    kind: z.enum(['thermal', 'a4']),
    paperMm: z.union([z.literal(58), z.literal(80), z.literal(210)]).optional(),
    isDefault: z.boolean().default(false),
  })
  .strict();

/** Registers every Phase 4 hardware, CCTV and power-protection endpoint. */
export function registerHardwareRoutes(app: Express, db: Database, auth: AuthService) {
  const authenticated = requireAuth(auth);
  const guard = (permission: Parameters<typeof requirePermission>[0]) => [
    authenticated,
    requirePermission(permission),
  ];
  const startedAt = Date.now();

  // --- Barcodes ------------------------------------------------------------------
  app.get('/api/hardware/barcodes/:productId', ...guard('hardware.view'), async (req, res) => {
    res.json({
      barcodes: await listBarcodes(db, uuidSchema.parse(req.params.productId)),
    });
  });
  app.get(
    '/api/hardware/barcodes/:productId/label',
    ...guard('hardware.view'),
    async (req, res) => {
      res.json(await labelPayload(db, uuidSchema.parse(req.params.productId)));
    },
  );
  app.post('/api/hardware/barcodes', ...guard('hardware.manage'), async (req, res) => {
    const input = barcodeAssignSchema.parse(req.body);
    const { auth: context, requestId } = meta(req);
    res
      .status(201)
      .json(await assignBarcode(db, context, requestId, input.productId, input.barcode, 'manual'));
  });
  app.post(
    '/api/hardware/barcodes/:productId/generate',
    ...guard('hardware.manage'),
    async (req, res) => {
      const { auth: context, requestId } = meta(req);
      res
        .status(201)
        .json(
          await generateBarcode(db, context, requestId, uuidSchema.parse(req.params.productId)),
        );
    },
  );
  app.delete(
    '/api/hardware/barcodes/:productId/:barcodeId',
    ...guard('hardware.manage'),
    async (req, res) => {
      const { auth: context, requestId } = meta(req);
      res.json(
        await removeBarcode(
          db,
          context,
          requestId,
          uuidSchema.parse(req.params.productId),
          uuidSchema.parse(req.params.barcodeId),
        ),
      );
    },
  );
  /**
   * A POS-safe lookup by any assigned code. Requires `pos.access` rather than `hardware.view` so a
   * cashier can scan a shelf label without being able to browse the hardware configuration.
   */
  app.get('/api/pos/barcode-lookup', ...guard('pos.access'), async (req, res) => {
    const { code } = z.strictObject({ code: z.string().trim().min(1).max(64) }).parse(req.query);
    res.json(await lookupBarcode(db, code));
  });

  // --- Printing ------------------------------------------------------------------
  app.get('/api/hardware/printing', ...guard('hardware.view'), async (_req, res) => {
    res.json(await printingBootstrap(db));
  });
  app.put('/api/hardware/printing/preferences', ...guard('hardware.view'), async (req, res) => {
    const input = receiptPreferencesSchema.parse(req.body);
    const { auth: context, requestId } = meta(req);
    res.json(await writeReceiptPreferences(db, context, requestId, input));
  });
  app.get('/api/hardware/printers', ...guard('hardware.view'), async (_req, res) => {
    res.json({ printers: await listPrinterProfiles(db) });
  });
  app.post('/api/hardware/printers', ...guard('hardware.manage'), async (req, res) => {
    const input = printerUpsertSchema.parse(req.body);
    const { auth: context, requestId } = meta(req);
    res.status(201).json({
      printers: await upsertPrinterProfile(db, context, requestId, input),
    });
  });
  app.delete('/api/hardware/printers/:id', ...guard('hardware.manage'), async (req, res) => {
    const { auth: context, requestId } = meta(req);
    res.json({
      printers: await deletePrinterProfile(db, context, requestId, uuidSchema.parse(req.params.id)),
    });
  });
  /** A print job record is evidence of what was sent, so a cashier may write one. */
  app.post('/api/hardware/print-jobs', ...guard('hardware.view'), async (req, res) => {
    const input = printJobSchema.parse(req.body);
    const { auth: context, requestId } = meta(req);
    res.status(201).json(await recordPrintJob(db, context, requestId, input));
  });
  app.get('/api/hardware/print-jobs', ...guard('hardware.view'), async (req, res) => {
    const { limit } = z
      .strictObject({ limit: z.coerce.number().int().min(1).max(200).default(50) })
      .parse(req.query);
    res.json({ jobs: await listPrintJobs(db, limit) });
  });

  // --- Workstations ---------------------------------------------------------------
  app.get('/api/hardware/workstations', ...guard('hardware.view'), async (req, res) => {
    res.json({ workstations: await listWorkstations(db, readScope(req.auth!)) });
  });
  app.post('/api/hardware/workstations', ...guard('hardware.manage'), async (req, res) => {
    const input = workstationSchema.parse(req.body);
    const { auth: context, requestId } = meta(req);
    res.status(201).json(await createWorkstation(db, context, requestId, input));
  });
  app.put('/api/hardware/workstations/:id', ...guard('hardware.manage'), async (req, res) => {
    const input = workstationSchema
      .partial()
      .extend({ isActive: z.boolean().optional() })
      .parse(req.body);
    const { auth: context, requestId } = meta(req);
    res.json(
      await updateWorkstation(
        db,
        context,
        requestId,
        uuidSchema.parse(req.params.id),
        input as Parameters<typeof updateWorkstation>[4],
      ),
    );
  });
  app.delete('/api/hardware/workstations/:id', ...guard('hardware.manage'), async (req, res) => {
    const { auth: context, requestId } = meta(req);
    res.json(await deleteWorkstation(db, context, requestId, uuidSchema.parse(req.params.id)));
  });
  /**
   * A second-screen tab announces itself. Any signed-in user may do this — it is how the pairing
   * screen learns which screens are alive — and it never grants a write capability of its own.
   */
  app.post('/api/hardware/workstations/heartbeat', authenticated, async (req, res) => {
    const input = workstationReportSchema.parse(req.body);
    const { auth: context, requestId } = meta(req);
    res.json(await reportWorkstation(db, context, requestId, input));
  });

  // --- CCTV -----------------------------------------------------------------------
  app.get('/api/cctv/systems', ...guard('cctv.view'), async (req, res) => {
    res.json({ systems: await listCctvSystems(db, readScope(req.auth!)) });
  });
  app.post('/api/cctv/systems', ...guard('cctv.manage'), async (req, res) => {
    const input = cctvSystemSchema.parse(req.body);
    const { auth: context, requestId } = meta(req);
    res.status(201).json({ systems: await saveCctvSystem(db, context, requestId, input) });
  });
  app.put('/api/cctv/systems/:id', ...guard('cctv.manage'), async (req, res) => {
    const input = cctvSystemSchema.parse(req.body);
    const { auth: context, requestId } = meta(req);
    res.json({
      systems: await saveCctvSystem(db, context, requestId, input, uuidSchema.parse(req.params.id)),
    });
  });
  app.delete('/api/cctv/systems/:id', ...guard('cctv.manage'), async (req, res) => {
    const { auth: context, requestId } = meta(req);
    res.json(await deleteCctvSystem(db, context, requestId, uuidSchema.parse(req.params.id)));
  });
  app.post('/api/cctv/sales/:saleId/footage', ...guard('cctv.view'), async (req, res) => {
    const input = cctvAccessSchema.parse(req.body);
    const { auth: context, requestId } = meta(req);
    res.json(
      await footageForSale(db, context, requestId, uuidSchema.parse(req.params.saleId), input),
    );
  });
  app.get('/api/cctv/access-log', ...guard('cctv.audit'), async (req, res) => {
    res.json(await recentCctvAccess(db, cctvAccessLogQuerySchema.parse(req.query)));
  });
  app.get('/api/cctv/timeline', ...guard('cctv.view'), async (req, res) => {
    const { date } = z.strictObject({ date: dateOnly }).parse(req.query);
    res.json(await cctvTimeline(db, req.auth!, date));
  });

  // --- Power protection -----------------------------------------------------------
  app.get('/api/power', ...guard('power.view'), async (_req, res) => {
    const [protection, events, safety] = await Promise.all([
      readPowerProtection(db),
      listPowerEvents(db, 25),
      databaseSafetyStatus(db, {
        uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
        integrity: 'unchecked',
        lastIntegrityCheckAt: null,
      }),
    ]);
    res.json({ protection, events, safety });
  });
  app.put('/api/power', ...guard('power.manage'), async (req, res) => {
    const input = powerProtectionSchema.parse(req.body);
    const { auth: context, requestId } = meta(req);
    res.json({ protection: await writePowerProtection(db, context, requestId, input) });
  });
  app.post('/api/power/events', ...guard('power.view'), async (req, res) => {
    const input = powerEventSchema.parse(req.body);
    const { auth: context, requestId } = meta(req);
    res.status(201).json({ events: await recordPowerEvent(db, context, requestId, input) });
  });
  app.post('/api/power/integrity-check', ...guard('power.manage'), async (req, res) => {
    const { auth: context, requestId } = meta(req);
    res.json(await runIntegrityCheck(db, context, requestId));
  });
  app.get('/api/power/events', ...guard('power.view'), async (_req, res) => {
    res.json({ events: await listPowerEvents(db, 100) });
  });
  // Reading the receipt preferences is part of printing bootstrap; exposed again here so the POS
  // can refresh a single small object after the settings screen changes it.
  app.get('/api/hardware/printing/preferences', ...guard('hardware.view'), async (_req, res) => {
    res.json(await readReceiptPreferences(db));
  });
}
