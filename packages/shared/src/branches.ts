import { z } from 'zod';
import { dateOnlySchema, quantitySchema } from './inventory';
import { nameSchema, uuidSchema } from './contracts';

/**
 * Phase 3 branch management contracts.
 *
 * A branch is a physical location with its own stock, sales and assigned staff. Every schema is
 * strict so a typo in a request body fails validation instead of being silently ignored.
 */

export const branchCodeSchema = z
  .string()
  .trim()
  .toUpperCase()
  .min(2, 'Use at least 2 characters.')
  .max(20, 'Use no more than 20 characters.')
  .regex(/^[A-Z0-9][A-Z0-9-]*$/, 'Use letters, numbers and hyphens only.');

export const branchStatuses = ['active', 'inactive'] as const;
export type BranchStatus = (typeof branchStatuses)[number];

export const branchStatusLabels: Record<BranchStatus, string> = {
  active: 'Active',
  inactive: 'Inactive',
};

/** Manual entry fills every field; assisted creation derives a code and applies safe defaults. */
export const createBranchSchema = z.strictObject({
  mode: z.enum(['manual', 'assisted']).default('manual'),
  code: branchCodeSchema.optional(),
  name: nameSchema,
  location: z.string().trim().max(200).optional(),
  phone: z
    .string()
    .trim()
    .max(40)
    .refine((value) => !value || /^[0-9+()\-.\s]{4,40}$/.test(value), 'Enter a valid phone number.')
    .optional(),
  email: z
    .union([z.string().trim().toLowerCase().max(254).pipe(z.email()), z.literal('')])
    .optional(),
  notes: z.string().trim().max(500).optional(),
});
export type CreateBranchInput = z.infer<typeof createBranchSchema>;

export const updateBranchSchema = z.strictObject({
  name: nameSchema.optional(),
  location: z.string().trim().max(200).nullable().optional(),
  phone: z
    .string()
    .trim()
    .max(40)
    .refine((value) => !value || /^[0-9+()\-.\s]{4,40}$/.test(value), 'Enter a valid phone number.')
    .nullable()
    .optional(),
  email: z
    .union([z.string().trim().toLowerCase().max(254).pipe(z.email()), z.literal('')])
    .nullable()
    .optional(),
  notes: z.string().trim().max(500).nullable().optional(),
  status: z.enum(branchStatuses).optional(),
});
export type UpdateBranchInput = z.infer<typeof updateBranchSchema>;

export const assignBranchStaffSchema = z.strictObject({
  userId: uuidSchema,
});
export type AssignBranchStaffInput = z.infer<typeof assignBranchStaffSchema>;

/** An assisted setup creates the branch, assigns staff and prepares an opening-stock transfer. */
export const assistBranchSchema = z.strictObject({
  name: nameSchema,
  location: z.string().trim().max(200).optional(),
  phone: z
    .string()
    .trim()
    .max(40)
    .refine((value) => !value || /^[0-9+()\-.\s]{4,40}$/.test(value), 'Enter a valid phone number.')
    .optional(),
  notes: z.string().trim().max(500).optional(),
  assignUserIds: z.array(uuidSchema).max(50).default([]),
  openingStock: z
    .array(
      z.strictObject({
        productId: uuidSchema,
        batchId: uuidSchema.optional(),
        quantity: quantitySchema,
      }),
    )
    .max(100)
    .default([]),
});
export type AssistBranchInput = z.infer<typeof assistBranchSchema>;

export const transferStatuses = ['pending', 'in_transit', 'received', 'cancelled'] as const;
export type TransferStatus = (typeof transferStatuses)[number];

export const transferStatusLabels: Record<TransferStatus, string> = {
  pending: 'Pending',
  in_transit: 'In transit',
  received: 'Received',
  cancelled: 'Cancelled',
};

export const createTransferSchema = z.strictObject({
  fromBranchId: uuidSchema,
  toBranchId: uuidSchema,
  note: z.string().trim().max(500).optional(),
  items: z
    .array(
      z.strictObject({
        productId: uuidSchema,
        batchId: uuidSchema.optional(),
        quantity: quantitySchema,
      }),
    )
    .min(1, 'Add at least one product.')
    .max(100),
});
export type CreateTransferInput = z.infer<typeof createTransferSchema>;

export const transferListQuerySchema = z
  .strictObject({
    status: z.enum(transferStatuses).optional(),
    branchId: uuidSchema.optional(),
    from: dateOnlySchema.optional(),
    to: dateOnlySchema.optional(),
    page: z.coerce.number().int().min(1).max(100_000).default(1),
    pageSize: z.coerce.number().int().min(1).max(100).default(25),
  })
  .transform((value) => ({ ...value, from: value.from || undefined, to: value.to || undefined }));
export type TransferListQuery = z.output<typeof transferListQuerySchema>;

export type BranchSummary = {
  id: string;
  code: string;
  name: string;
  location: string | null;
  phone: string | null;
  email: string | null;
  notes: string | null;
  isDefault: boolean;
  status: BranchStatus;
  staffCount: number;
  stockQuantity: number;
  createdAt: string;
  updatedAt: string;
};

export type BranchStaffMember = {
  userId: string;
  fullName: string;
  email: string;
  roles: string[];
  assignedAt: string;
  assignedByName: string | null;
};

export type BranchStockRow = {
  productId: string;
  productName: string;
  sku: string | null;
  baseUnitSymbol: string;
  quantity: number;
  reorderLevel: number;
};

export type StockTransferItemSummary = {
  id: string;
  productId: string;
  productName: string;
  batchId: string | null;
  batchNumber: string | null;
  quantity: number;
};

export type StockTransferSummary = {
  id: string;
  reference: string;
  fromBranchId: string;
  fromBranchName: string;
  toBranchId: string;
  toBranchName: string;
  status: TransferStatus;
  note: string | null;
  itemCount: number;
  totalQuantity: number;
  createdByName: string | null;
  createdAt: string;
  dispatchedAt: string | null;
  receivedAt: string | null;
  receivedByName: string | null;
  cancelledAt: string | null;
};

export type StockTransferDetail = StockTransferSummary & {
  items: StockTransferItemSummary[];
};
