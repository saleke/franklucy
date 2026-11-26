import { z } from "zod";
import Decimal from "decimal.js";
import { db } from "@/lib/db";
import { claimRequest } from "@/lib/idempotency";
import { isMoneyAmount } from "@/lib/money";
import { requireBranchAccess, requirePermission } from "@/lib/permissions";
import { lockCustomer, lockOpenCashSession } from "@/lib/transaction-locks";

const repaymentSchema = z.object({
  amount: z.union([z.string(), z.number()]).transform(String)
    .refine((value) => isMoneyAmount(value) && new Decimal(value.trim()).gt(0), "Enter a positive repayment amount with at most two decimal places."),
  method: z.enum(["CASH", "BANK_TRANSFER", "OTHER"]),
  reference: z.string().trim().optional(),
  notes: z.string().trim().optional(),
  branchId: z.string().min(1).optional(),
});

export class CustomerPaymentError extends Error {
  constructor(message: string, public status = 400, public code?: string) {
    super(message);
  }
}

interface RepaymentContext {
  userId: string;
  employeeId: string;
  branchId: string;
  isOwner: boolean;
  idempotencyKey: string;
}

interface RepaymentResult {
  success: true;
  customer: {
    id: string;
    name: string;
    previousOutstanding: number;
    amountPaid: number;
    newOutstanding: number;
    totalPaid: number;
  };
  allocations: { saleId: string; invoiceNumber: string; allocated: string }[];
}

export async function recordCustomerPayment(customerId: string, input: unknown, context: RepaymentContext): Promise<RepaymentResult> {
  await requirePermission(context.userId, "customers.payment");
  await requireBranchAccess(context.userId, context.branchId);
  const { amount, method, reference, notes, branchId } = repaymentSchema.parse(input);
  if (branchId && branchId !== context.branchId) {
    throw new CustomerPaymentError("Your active branch changed. Return to the payment's branch before submitting.", 409, "BRANCH_CHANGED");
  }
  const repaymentAmount = new Decimal(amount.trim());

  return db.$transaction(async (tx) => {
    const claim = await claimRequest<RepaymentResult>(tx, {
      userId: context.userId, operation: "RECORD_CUSTOMER_PAYMENT", key: context.idempotencyKey,
    }, { customerId, branchId: context.branchId, amount: repaymentAmount.toString(), method, reference, notes });
    if (claim.response) return claim.response;

    const cashSessionId = await lockOpenCashSession(tx, context.employeeId, context.branchId);
    if (method === "CASH" && !cashSessionId && !context.isOwner) {
      throw new CustomerPaymentError("Open a cash drawer before accepting a cash repayment.", 400, "CASH_SESSION_REQUIRED");
    }
    await lockCustomer(tx, customerId);
    const customer = await tx.customer.findUnique({
      where: { id: customerId, status: "ACTIVE" },
      include: { sales: {
        where: { status: "COMPLETED" },
        include: { payments: { where: { status: "COMPLETED" }, select: { amount: true } } },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      } },
    });
    if (!customer) throw new CustomerPaymentError("Active customer account not found.", 404);

    let totalOutstanding = new Decimal(0);
    let totalPaid = new Decimal(0);
    const unpaidSales = [];
    for (const sale of customer.sales) {
      const paid = sale.payments.reduce((sum, payment) => sum.plus(payment.amount.toString()), new Decimal(0));
      totalPaid = totalPaid.plus(paid);
      const unpaid = new Decimal(sale.total.toString()).minus(paid);
      if (unpaid.gt(0)) {
        totalOutstanding = totalOutstanding.plus(unpaid);
        unpaidSales.push({ id: sale.id, invoiceNumber: sale.invoiceNumber, unpaid });
      }
    }
    if (totalOutstanding.isZero()) throw new CustomerPaymentError("This customer has no outstanding debt.");
    if (repaymentAmount.gt(totalOutstanding)) {
      throw new CustomerPaymentError(`Repayment exceeds the outstanding balance of ₦${totalOutstanding.toFixed(2)}.`);
    }

    let remaining = repaymentAmount;
    const allocations: RepaymentResult["allocations"] = [];
    for (const sale of unpaidSales) {
      const allocated = Decimal.min(remaining, sale.unpaid);
      allocations.push({ saleId: sale.id, invoiceNumber: sale.invoiceNumber, allocated: allocated.toString() });
      remaining = remaining.minus(allocated);
      if (remaining.isZero()) break;
    }
    await tx.payment.createMany({ data: allocations.map(({ saleId, invoiceNumber, allocated }) => ({
      saleId,
      branchId: context.branchId,
      amount: allocated,
      method,
      reference: reference || `Debt settlement for ${invoiceNumber}${notes ? ` - ${notes}` : ""}`,
      receivedBy: context.employeeId,
      cashSessionId,
    })) });

    const newOutstanding = totalOutstanding.minus(repaymentAmount);
    const result: RepaymentResult = {
      success: true,
      customer: {
        id: customer.id, name: customer.name, previousOutstanding: totalOutstanding.toNumber(),
        amountPaid: repaymentAmount.toNumber(), newOutstanding: newOutstanding.toNumber(),
        totalPaid: totalPaid.plus(repaymentAmount).toNumber(),
      },
      allocations,
    };
    await tx.auditLog.create({ data: {
      action: "CUSTOMER_DEBT_REPAID",
      userId: context.userId,
      branchId: context.branchId,
      entityType: "CUSTOMER",
      entityId: customer.id,
      description: `Repayment of ₦${repaymentAmount.toFixed(2)} recorded for ${customer.name}; balance ₦${newOutstanding.toFixed(2)}.`,
      newValue: { amount: repaymentAmount.toString(), method, newOutstanding: newOutstanding.toString(), allocations },
    } });
    await tx.idempotencyKey.update({
      where: { id: claim.id }, data: { responseJson: { ...result } },
    });
    return result;
  }, { isolationLevel: "ReadCommitted" });
}
