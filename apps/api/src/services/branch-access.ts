import type { SqlExecutor } from '@medimart/database';
import { ApiError } from '../errors';
import type { AuthContext } from './auth';

/**
 * Phase 3 branch access rules, shared by every service that reads or writes branch-scoped data.
 *
 * - An account with **no** branch assignments is unrestricted: it reads every branch and writes
 *   to the default branch unless it selects one.
 * - An account **with** assignments only ever reads or writes its own branches. The selection
 *   comes from the `X-MediMart-Branch` header (validated in `requireAuth`) or the request body;
 *   a body that names another branch is refused — never silently redirected.
 * - `readScope()` returns the branch list a query must be confined to, or null for unrestricted.
 */

export type BranchScope = string[] | null;

/** The branch list a read must be confined to; null means no confinement. */
export function readScope(auth: AuthContext): BranchScope {
  if (auth.activeBranchId) return [auth.activeBranchId];
  if (auth.user.branchIds.length > 0) return [...auth.user.branchIds];
  return null;
}

/** Refuse any attempt by a confined account to touch a branch it is not assigned to. */
export function assertBranchAccess(auth: AuthContext, branchId: string) {
  if (auth.user.branchIds.length > 0 && !auth.user.branchIds.includes(branchId))
    throw new ApiError(
      403,
      'BRANCH_ACCESS_DENIED',
      'Your account is not assigned to that branch.',
    );
}

/**
 * Resolve the branch a write belongs to. Order: explicit request body, then the request's
 * selected branch, then the account's first assignment, then the default branch. The result is
 * always an existing, active branch id, or the call fails.
 */
export async function resolveWriteBranch(
  tx: SqlExecutor,
  auth: AuthContext,
  requested?: string | null,
): Promise<string> {
  const candidate = requested ?? auth.activeBranchId ?? auth.user.branchIds[0] ?? null;
  if (!candidate) {
    const fallback = (
      await tx.all<{ id: string }>(`SELECT id FROM branches WHERE is_default = 1 LIMIT 1`)
    )[0];
    if (!fallback)
      throw new ApiError(503, 'BRANCH_UNAVAILABLE', 'No default branch is configured.');
    return fallback.id;
  }
  assertBranchAccess(auth, candidate);
  const row = (
    await tx.all<{ id: string; status: string }>(
      'SELECT id, status FROM branches WHERE id = ?',
      [candidate],
    )
  )[0];
  if (!row) throw new ApiError(404, 'BRANCH_NOT_FOUND', 'That branch does not exist.');
  if (row.status !== 'active')
    throw new ApiError(409, 'BRANCH_INACTIVE', 'That branch is not active.');
  return row.id;
}

/** SQL fragment confining a column to the caller's scope, or null when unrestricted. */
export function branchFilter(
  column: string,
  scope: BranchScope,
): { sql: string; values: string[] } | null {
  if (!scope) return null;
  if (scope.length === 1) return { sql: `${column} = ?`, values: scope };
  return { sql: `${column} IN (${scope.map(() => '?').join(',')})`, values: scope };
}
