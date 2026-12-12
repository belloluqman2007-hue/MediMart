import type { Express, Request } from 'express';
import { z } from 'zod';
import type { Database } from '@medimart/database';
import {
  assignBranchStaffSchema,
  assistBranchSchema,
  createBranchSchema,
  createTransferSchema,
  transferListQuerySchema,
  updateBranchSchema,
  uuidSchema,
} from '@medimart/shared';
import { requireAuth, requirePermission } from '../middleware/security';
import type { AuthService, AuthContext } from '../services/auth';
import {
  assignBranchStaff,
  assistBranchSetup,
  createBranch,
  getBranch,
  listBranchStaff,
  listBranchStock,
  listBranches,
  unassignBranchStaff,
  updateBranch,
} from '../services/branches';
import {
  cancelTransfer,
  createTransfer,
  dispatchTransfer,
  getTransfer,
  listTransfers,
  receiveTransfer,
} from '../services/transfers';

const meta = (req: Request) => ({
  auth: req.auth! as AuthContext,
  requestId: req.requestId,
});

const stockQuerySchema = z.strictObject({
  search: z.string().trim().max(120).optional(),
  page: z.coerce.number().int().min(1).max(100_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
});

export function registerBranchRoutes(app: Express, db: Database, auth: AuthService) {
  const authenticated = requireAuth(auth);
  const guard = (permission: Parameters<typeof requirePermission>[0]) => [
    authenticated,
    requirePermission(permission),
  ];

  // --- Branches -------------------------------------------------------------------------

  app.get('/api/branches', ...guard('branches.view'), async (req, res) => {
    res.json({ items: await listBranches(db, meta(req).auth) });
  });

  /** Assisted setup derives the code, assigns staff and prepares an opening-stock transfer. */
  app.post('/api/branches/assist', ...guard('branches.manage'), async (req, res) => {
    const input = assistBranchSchema.parse(req.body);
    const { auth: who, requestId } = meta(req);
    res.status(201).json(await assistBranchSetup(db, who, requestId, input));
  });

  app.post('/api/branches', ...guard('branches.manage'), async (req, res) => {
    const input = createBranchSchema.parse(req.body);
    const { auth: who, requestId } = meta(req);
    res.status(201).json(await createBranch(db, who, requestId, input));
  });

  app.get('/api/branches/:id', ...guard('branches.view'), async (req, res) => {
    res.json(await getBranch(db, meta(req).auth, uuidSchema.parse(req.params.id)));
  });

  app.put('/api/branches/:id', ...guard('branches.manage'), async (req, res) => {
    const input = updateBranchSchema.parse(req.body);
    const { auth: who, requestId } = meta(req);
    res.json(await updateBranch(db, who, requestId, uuidSchema.parse(req.params.id), input));
  });

  app.get('/api/branches/:id/staff', ...guard('branches.view'), async (req, res) => {
    res.json({
      items: await listBranchStaff(db, meta(req).auth, uuidSchema.parse(req.params.id)),
    });
  });

  app.post('/api/branches/:id/staff', ...guard('branches.manage'), async (req, res) => {
    const input = assignBranchStaffSchema.parse(req.body);
    const { auth: who, requestId } = meta(req);
    res
      .status(201)
      .json(await assignBranchStaff(db, who, requestId, uuidSchema.parse(req.params.id), input));
  });

  app.delete('/api/branches/:id/staff/:userId', ...guard('branches.manage'), async (req, res) => {
    const { auth: who, requestId } = meta(req);
    await unassignBranchStaff(
      db,
      who,
      requestId,
      uuidSchema.parse(req.params.id),
      uuidSchema.parse(req.params.userId),
    );
    res.status(204).end();
  });

  app.get('/api/branches/:id/stock', ...guard('branches.view'), async (req, res) => {
    const query = stockQuerySchema.parse(req.query);
    res.json(await listBranchStock(db, meta(req).auth, uuidSchema.parse(req.params.id), query));
  });

  // --- Stock transfers ------------------------------------------------------------------

  app.get('/api/transfers', ...guard('stock.transfer.view'), async (req, res) => {
    const query = transferListQuerySchema.parse(req.query);
    res.json(await listTransfers(db, meta(req).auth, query));
  });

  app.post('/api/transfers', ...guard('stock.transfer.create'), async (req, res) => {
    const input = createTransferSchema.parse(req.body);
    const { auth: who, requestId } = meta(req);
    res.status(201).json(await createTransfer(db, who, requestId, input));
  });

  app.get('/api/transfers/:id', ...guard('stock.transfer.view'), async (req, res) => {
    res.json(await getTransfer(db, meta(req).auth, uuidSchema.parse(req.params.id)));
  });

  app.post('/api/transfers/:id/dispatch', ...guard('stock.transfer.create'), async (req, res) => {
    const { auth: who, requestId } = meta(req);
    res.json(await dispatchTransfer(db, who, requestId, uuidSchema.parse(req.params.id)));
  });

  app.post('/api/transfers/:id/receive', ...guard('stock.transfer.receive'), async (req, res) => {
    const { auth: who, requestId } = meta(req);
    res.json(await receiveTransfer(db, who, requestId, uuidSchema.parse(req.params.id)));
  });

  app.post('/api/transfers/:id/cancel', ...guard('stock.transfer.create'), async (req, res) => {
    const { auth: who, requestId } = meta(req);
    res.json(await cancelTransfer(db, who, requestId, uuidSchema.parse(req.params.id)));
  });
}
