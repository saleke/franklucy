import { NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth";
import { db } from "@/lib/db";
import { requirePermission } from "@/lib/permissions";

export const dynamic = "force-dynamic";

export async function PUT(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const user = await getCurrentUser();
    if (!user) {
      return NextResponse.json({ error: "Unauthorized session." }, { status: 401 });
    }

    if (!user.isOwner) {
      await requirePermission(user.id, "branches.manage");
    }

    const { id } = await params;
    const branch = await db.branch.findUnique({
      where: { id },
    });

    if (!branch) {
      return NextResponse.json({ error: "Branch not found." }, { status: 404 });
    }

    const body = await request.json();
    const { name, address, phone, status, openingTime, closingTime, gracePeriodMinutes } = body;
    if (status !== undefined && status !== "ACTIVE" && status !== "INACTIVE") {
      return NextResponse.json({ error: "Invalid branch status." }, { status: 400 });
    }

    const updated = await db.$transaction(async (tx) => {
      if (status === "INACTIVE") {
        await tx.$queryRaw`SELECT pg_advisory_xact_lock(91354014)::text`;
        await tx.$queryRaw`SELECT "id" FROM "Branch" WHERE "id" = ${id} FOR UPDATE`;
        if (await tx.cashSession.count({ where: { branchId: id, status: "OPEN" } })) return null;
        if (!(await tx.branch.count({ where: { status: "ACTIVE", id: { not: id } } }))) return null;
      }
      const updatedBranch = await tx.branch.update({
        where: { id: branch.id },
        data: {
          name: name ? name.trim() : branch.name,
          address: address !== undefined ? address?.trim() || null : branch.address,
          phone: phone !== undefined ? phone?.trim() || null : branch.phone,
          status: status ? status : branch.status,
          openingTime: openingTime !== undefined ? openingTime?.trim() || "08:00" : branch.openingTime,
          closingTime: closingTime !== undefined ? closingTime?.trim() || "17:00" : branch.closingTime,
          gracePeriodMinutes: gracePeriodMinutes !== undefined ? Number(gracePeriodMinutes) : branch.gracePeriodMinutes,
        },
      });

      await tx.auditLog.create({
        data: {
          action: "BRANCH_UPDATED",
          userId: user.id,
          branchId: branch.id,
          entityType: "BRANCH",
          entityId: branch.id,
          description: `Branch ${branch.code} updated: Name="${updatedBranch.name}", Schedule="${updatedBranch.openingTime}-${updatedBranch.closingTime} (+${updatedBranch.gracePeriodMinutes}m)".`,
          oldValue: {
            name: branch.name,
            address: branch.address,
            phone: branch.phone,
            status: branch.status,
            openingTime: branch.openingTime,
            closingTime: branch.closingTime,
            gracePeriodMinutes: branch.gracePeriodMinutes,
          },
          newValue: {
            name: updatedBranch.name,
            address: updatedBranch.address,
            phone: updatedBranch.phone,
            status: updatedBranch.status,
            openingTime: updatedBranch.openingTime,
            closingTime: updatedBranch.closingTime,
            gracePeriodMinutes: updatedBranch.gracePeriodMinutes,
          },
        },
      });

      return updatedBranch;
    });

    if (!updated) {
      return NextResponse.json({ error: "Close the branch's drawers and leave at least one active branch before deactivating it." }, { status: 409 });
    }
    return NextResponse.json({ branch: updated });
  } catch (error: any) {
    console.error("Update branch error:", error);
    return NextResponse.json(
      { error: error.message || "Failed to update branch." },
      { status: error.name === "AuthorizationError" ? 403 : 500 }
    );
  }
}
