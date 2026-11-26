import { NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth";
import { AuthorizationError, BranchAccessError, requirePermission, resolveBranchId } from "@/lib/permissions";
import {
  openCashSession,
  getActiveCashSession,
} from "@/modules/reconciliation/cash-session.service";
import { CashSessionDomainError } from "@/modules/reconciliation/cash-session.errors";

export async function POST(request: Request) {
  try {
    const user = await getCurrentUser();
    if (!user) {
      return NextResponse.json({ error: "Unauthorized session." }, { status: 401 });
    }

    const body = await request.json();

    const session = await openCashSession(body, {
      userId: user.id,
      employeeId: user.employeeId,
      activeBranchId: user.activeBranchId,
      isOwner: user.isOwner,
    });

    return NextResponse.json({ session }, { status: 201 });
  } catch (error: any) {
    if (error instanceof CashSessionDomainError) {
      return NextResponse.json(
        { error: error.message, code: error.code, details: error.details },
        { status: error.code === "PERMISSION_DENIED" || error.code === "BRANCH_ACCESS_DENIED" ? 403 : 400 }
      );
    }

    console.error("Open cash session exception:", error);
    return NextResponse.json(
      {
        error: "An unexpected error occurred while opening cash session.",
        code: "SERVER_ERROR",
      },
      { status: 500 }
    );
  }
}

export async function GET(request: Request) {
  try {
    const user = await getCurrentUser();
    if (!user) {
      return NextResponse.json({ error: "Unauthorized session." }, { status: 401 });
    }

    await requirePermission(user.id, "cash.session.open");
    const { searchParams } = new URL(request.url);
    const branchId = resolveBranchId(user, searchParams.get("branchId"));

    const session = await getActiveCashSession(user.employeeId, branchId);

    return NextResponse.json({ session });
  } catch (error: any) {
    if (error instanceof AuthorizationError || error instanceof BranchAccessError) {
      return NextResponse.json({ error: error.message }, { status: 403 });
    }
    console.error("Get active cash session exception:", error);
    return NextResponse.json(
      { error: "Failed to retrieve active cash session." },
      { status: 500 }
    );
  }
}
