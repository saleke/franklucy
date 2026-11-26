import { NextResponse } from "next/server";
import { ZodError } from "zod";
import { getCurrentUser } from "@/lib/auth";
import { IdempotencyConflictError, isRequestKey } from "@/lib/idempotency";
import { AuthorizationError, BranchAccessError } from "@/lib/permissions";
import { CustomerPaymentError, recordCustomerPayment } from "@/modules/customers/payment.service";

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await getCurrentUser();
    if (!user) return NextResponse.json({ error: "Unauthorized session." }, { status: 401 });

    const idempotencyKey = request.headers.get("Idempotency-Key");
    if (!isRequestKey(idempotencyKey)) {
      return NextResponse.json({ error: "A valid Idempotency-Key header is required." }, { status: 400 });
    }
    const { id } = await params;
    const result = await recordCustomerPayment(id, await request.json(), {
      userId: user.id,
      employeeId: user.employeeId,
      branchId: user.activeBranchId,
      isOwner: user.isOwner,
      idempotencyKey,
    });
    return NextResponse.json(result);
  } catch (error) {
    if (error instanceof CustomerPaymentError) {
      return NextResponse.json({ error: error.message, code: error.code }, { status: error.status });
    }
    if (error instanceof IdempotencyConflictError) {
      return NextResponse.json({ error: error.message }, { status: 409 });
    }
    if (error instanceof AuthorizationError || error instanceof BranchAccessError) {
      return NextResponse.json({ error: error.message }, { status: 403 });
    }
    if (error instanceof ZodError || error instanceof SyntaxError) {
      return NextResponse.json({ error: "Invalid payment payload." }, { status: 400 });
    }
    console.error("Debt repayment exception:", error);
    return NextResponse.json({ error: "Failed to record debt repayment." }, { status: 500 });
  }
}
