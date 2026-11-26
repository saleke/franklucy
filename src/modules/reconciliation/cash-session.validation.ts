import { z } from "zod";
import Decimal from "decimal.js";
import { isMoneyAmount } from "@/lib/money";

const cashAmount = z.string().trim().refine(isMoneyAmount, "Enter a valid amount with at most two decimal places.");

export const openCashSessionSchema = z.object({
  openingCash: cashAmount,
  branchId: z.string().min(1).optional(),
});

export type OpenCashSessionInput = z.infer<typeof openCashSessionSchema>;

export const closeCashSessionSchema = z.object({
  sessionId: z.string().min(1, "Session ID is required"),
  declaredCash: cashAmount,
  declaredTransfer: cashAmount,
  notes: z.string().max(500).optional(),
});

export type CloseCashSessionInput = z.infer<typeof closeCashSessionSchema>;

export const recordCashPayoutSchema = z.object({
  sessionId: z.string().min(1, "Session ID is required"),
  amount: cashAmount.refine((value) => isMoneyAmount(value) && new Decimal(value).gt(0), "Payout amount must be greater than zero."),
  category: z.enum([
    "FUEL",
    "LOGISTICS",
    "SUPPLIES",
    "CASH_DROP",
    "OWNER_WITHDRAWAL",
    "OTHER",
  ]),
  recipient: z.string().max(120).optional(),
  reason: z.string().trim().min(3, "Reason must be at least 3 characters").max(300),
  reference: z.string().max(100).optional(),
});

export type RecordCashPayoutInput = z.infer<typeof recordCashPayoutSchema>;
