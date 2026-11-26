import { notFound, redirect } from "next/navigation";
import type { SessionUser } from "@/lib/auth";
import { BranchAccessError, hasPermission, resolveBranchId, type AppPermission } from "@/lib/permissions";

export async function requirePagePermission(user: SessionUser, permission: AppPermission): Promise<void> {
  if (!(await hasPermission(user.id, permission))) redirect("/today");
}

export function resolvePageBranchId(user: SessionUser, requested?: string, allowAll = false): string {
  try {
    return resolveBranchId(user, requested, allowAll);
  } catch (error) {
    if (error instanceof BranchAccessError) notFound();
    throw error;
  }
}
