import { db } from "@/lib/db";
import type { Prisma } from "@prisma/client";
import type { SessionUser } from "@/lib/auth";

export type AppPermission =
  | "sales.create"
  | "sales.view"
  | "inventory.view"
  | "inventory.receive"
  | "inventory.opening_stock"
  | "inventory.damage"
  | "inventory.expiry"
  | "inventory.count"
  | "inventory.adjust"
  | "inventory.adjust.approve"
  | "transfers.create"
  | "transfers.view"
  | "customers.view"
  | "customers.create"
  | "customers.payment"
  | "attendance.view"
  | "attendance.clock"
  | "attendance.correct"
  | "attendance.correct.approve"
  | "cash.reconcile"
  | "cash.handover"
  | "cash.session.open"
  | "cash.session.close"
  | "cash.session.payout"
  | "employees.view"
  | "employees.manage"
  | "branches.manage"
  | "products.manage"
  | "prices.change"
  | "discounts.approve"
  | "returns.create"
  | "refunds.approve"
  | "reports.view"
  | "activity.view"
  | "audit.view";

export class AuthorizationError extends Error {
  code = "FORBIDDEN";
  constructor(message = "You do not have permission to perform this action.") {
    super(message);
    this.name = "AuthorizationError";
  }
}

export class BranchAccessError extends Error {
  code = "BRANCH_ACCESS_DENIED";
  constructor(message = "You do not have access to this branch.") {
    super(message);
    this.name = "BranchAccessError";
  }
}

export async function hasPermission(
  userId: string,
  permissionName: AppPermission,
  client: Prisma.TransactionClient = db,
): Promise<boolean> {
  const user = await client.user.findFirst({
    where: {
      id: userId,
      status: "ACTIVE",
      employee: { status: "ACTIVE" },
      roles: {
        some: { role: { OR: [
          { name: "OWNER" },
          { permissions: { some: { permission: { name: permissionName } } } },
        ] } },
      },
    },
    select: { id: true },
  });
  return user !== null;
}

/**
 * Asserts user has permission or throws AuthorizationError.
 */
export async function requirePermission(
  userId: string,
  permissionName: AppPermission,
  client: Prisma.TransactionClient = db,
): Promise<void> {
  const allowed = await hasPermission(userId, permissionName, client);
  if (!allowed) {
    throw new AuthorizationError(
      `Permission denied: Missing required permission '${permissionName}'.`
    );
  }
}

/**
 * Verifies that a user is authorized to operate within a specific branch.
 */
export async function requireBranchAccess(
  userId: string,
  branchId: string,
  client: Prisma.TransactionClient = db,
  includeInactive = false,
): Promise<void> {
  const branch = await client.branch.findFirst({
    where: {
      id: branchId,
      status: includeInactive ? undefined : "ACTIVE",
    },
    select: {
      employeeAssignments: {
        where: {
          endDate: null,
          startDate: { lte: new Date() },
          employee: { status: "ACTIVE", user: { id: userId, status: "ACTIVE" } },
        },
        select: { id: true },
        take: 1,
      },
    },
  });
  if (!branch) throw new BranchAccessError();
  if (branch.employeeAssignments.length) return;

  const owner = await client.user.findFirst({
    where: {
      id: userId,
      status: "ACTIVE",
      employee: { status: "ACTIVE" },
      roles: { some: { role: { name: "OWNER" } } },
    },
    select: { id: true },
  });
  if (!owner) throw new BranchAccessError();
}

/** Resolve a branch filter against the signed-in user's freshly loaded assignments. */
export function resolveBranchId(
  user: Pick<SessionUser, "activeBranchId" | "allowedBranches" | "isOwner">,
  requestedBranchId?: string | null,
  allowAll = false,
): string {
  if (requestedBranchId == null || requestedBranchId === "") return user.activeBranchId;
  if ((allowAll && user.isOwner && requestedBranchId === "ALL") ||
      user.allowedBranches.some(({ id }) => id === requestedBranchId)) {
    return requestedBranchId;
  }
  throw new BranchAccessError();
}
