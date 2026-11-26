import { NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth";
import { db } from "@/lib/db";
import { AuthorizationError, BranchAccessError, requirePermission, resolveBranchId } from "@/lib/permissions";
import { createStockTransfer, TransferBusinessError } from "@/modules/transfers/transfer.service";

export async function POST(request: Request) {
  try {
    const user = await getCurrentUser();
    if (!user) {
      return NextResponse.json({ error: "Unauthorized session." }, { status: 401 });
    }

    const body = await request.json();

    const result = await createStockTransfer(body, {
      userId: user.id,
      employeeId: user.employeeId,
      branchId: resolveBranchId(user, body?.sourceBranchId),
    });

    return NextResponse.json(result, { status: 201 });
  } catch (error: any) {
    if (error instanceof TransferBusinessError) {
      return NextResponse.json(
        { error: error.message, code: error.code, details: error.details },
        { status: 400 }
      );
    }

    if (error.name === "AuthorizationError" || error.name === "BranchAccessError") {
      return NextResponse.json({ error: error.message }, { status: 403 });
    }

    if (error.name === "ZodError") {
      return NextResponse.json(
        {
          error: "Invalid transfer payload format.",
          code: "VALIDATION_ERROR",
          issues: error.issues,
        },
        { status: 400 }
      );
    }

    console.error("Stock transfer exception:", error);
    return NextResponse.json(
      {
        error: error.message || "An unexpected error occurred while processing the transfer.",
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

    await requirePermission(user.id, "transfers.view");
    const { searchParams } = new URL(request.url);
    const branchFilter = resolveBranchId(user, searchParams.get("branchId"), true);

    const transfers = await db.stockTransfer.findMany({
      where: branchFilter === "ALL"
        ? undefined
        : {
            OR: [
              { sourceBranchId: branchFilter },
              { destinationBranchId: branchFilter },
            ],
          },
      include: {
        sourceBranch: true,
        destinationBranch: true,
        employee: { select: { id: true, firstName: true, lastName: true } },
        items: {
          include: {
            product: true,
          },
        },
      },
      orderBy: { createdAt: "desc" },
      take: 50,
    });

    return NextResponse.json({ transfers });
  } catch (error: any) {
    if (error instanceof AuthorizationError || error instanceof BranchAccessError) {
      return NextResponse.json({ error: error.message }, { status: 403 });
    }
    console.error("Transfers list exception:", error);
    return NextResponse.json(
      { error: "Failed to retrieve transfers." },
      { status: 500 }
    );
  }
}
