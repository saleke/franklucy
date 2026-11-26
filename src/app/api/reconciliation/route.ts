import { NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth";
import { listCashSessions } from "@/modules/reconciliation/cash-session.service";
import { CashSessionDomainError } from "@/modules/reconciliation/cash-session.errors";
import { BranchAccessError, resolveBranchId } from "@/lib/permissions";
import { z } from "zod";

const filterSchema = z.object({
  status: z.enum(["ALL", "OPEN", "CLOSED"]).default("ALL"),
  cashierId: z.string().optional(),
  date: z.iso.date().optional(),
  window: z.enum(["24h", "7d", "30d", "all"]).optional(),
});

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  try {
    const user = await getCurrentUser();
    if (!user) {
      return NextResponse.json({ error: "Unauthorized session." }, { status: 401 });
    }

    const { searchParams } = new URL(request.url);
    const branchId = resolveBranchId(user, searchParams.get("branchId"), true);
    const filters = filterSchema.parse(Object.fromEntries(searchParams));

    const data = await listCashSessions(
      {
        ...filters,
        branchId,
        window: filters.window || (filters.date ? undefined : "24h"),
      },
      {
        userId: user.id,
        employeeId: user.employeeId,
        activeBranchId: user.activeBranchId,
        isOwner: user.isOwner,
      }
    );

    return NextResponse.json(data);
  } catch (error: any) {
    if (error instanceof BranchAccessError) {
      return NextResponse.json({ error: error.message }, { status: 403 });
    }
    if (error instanceof z.ZodError) {
      return NextResponse.json({ error: "Invalid reconciliation filter." }, { status: 400 });
    }
    if (error instanceof CashSessionDomainError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: error.code === "PERMISSION_DENIED" || error.code === "BRANCH_ACCESS_DENIED" ? 403 : 400 }
      );
    }

    console.error("List cash sessions reconciliation exception:", error);
    return NextResponse.json(
      { error: "Failed to retrieve cash reconciliation sessions." },
      { status: 500 }
    );
  }
}
