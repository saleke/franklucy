import type { Prisma } from "@prisma/client";
import Decimal from "decimal.js";
import { getBusinessDayBounds } from "@/lib/attendance";
import { db } from "@/lib/db";
import { formatNaira } from "@/lib/format";
import { BranchAccessError, hasPermission, requireBranchAccess, type AppPermission } from "@/lib/permissions";
import { lockCashSession } from "@/lib/transaction-locks";
import {
  closeCashSessionSchema,
  openCashSessionSchema,
  recordCashPayoutSchema,
  type CloseCashSessionInput,
  type OpenCashSessionInput,
  type RecordCashPayoutInput,
} from "./cash-session.validation";
import { CashSessionDomainError } from "./cash-session.errors";

export interface CashSessionAuthContext {
  userId: string;
  employeeId: string;
  activeBranchId: string;
  isOwner?: boolean;
}

export interface CashSessionResult {
  id: string;
  referenceNumber: string;
  branchId: string;
  cashierId: string;
  status: "OPEN";
  openingCash: string;
  openedAt: Date;
}

async function authorizePermission(userId: string, permission: AppPermission, client: Prisma.TransactionClient = db) {
  if (!(await hasPermission(userId, permission, client))) {
    throw new CashSessionDomainError("You do not have permission to perform this cash drawer operation.", "PERMISSION_DENIED");
  }
}

async function authorizeBranch(userId: string, branchId: string, client: Prisma.TransactionClient = db, includeInactive = false) {
  try {
    await requireBranchAccess(userId, branchId, client, includeInactive);
  } catch (error) {
    if (error instanceof BranchAccessError) {
      throw new CashSessionDomainError(error.message, "BRANCH_ACCESS_DENIED");
    }
    throw error;
  }
}

async function authorizeDrawer(
  session: { cashierId: string; branchId: string },
  context: CashSessionAuthContext,
  permission?: AppPermission,
  client: Prisma.TransactionClient = db,
) {
  if (session.cashierId !== context.employeeId && !(await hasPermission(context.userId, "cash.reconcile", client))) {
    throw new CashSessionDomainError("You are not authorized to access another cashier's drawer.", "UNAUTHORIZED_SESSION_ACCESS");
  }
  if (session.cashierId === context.employeeId || permission) {
    await authorizePermission(context.userId, permission ?? "cash.session.close", client);
  }
  await authorizeBranch(context.userId, session.branchId, client, true);
}

export async function openCashSession(input: OpenCashSessionInput, context: CashSessionAuthContext): Promise<CashSessionResult> {
  const parsed = openCashSessionSchema.safeParse(input);
  if (!parsed.success) {
    throw new CashSessionDomainError(parsed.error.issues[0].message, "INVALID_OPENING_CASH");
  }
  const branchId = parsed.data.branchId || context.activeBranchId;
  const openingCash = new Decimal(parsed.data.openingCash);

  try {
    return await db.$transaction(async (tx) => {
      await authorizePermission(context.userId, "cash.session.open", tx);
      // Synchronize branch deactivation with drawer opening.
      await tx.$queryRaw`SELECT "id" FROM "Branch" WHERE "id" = ${branchId} FOR SHARE`;
      await authorizeBranch(context.userId, branchId, tx);
      const branch = await tx.branch.findUniqueOrThrow({ where: { id: branchId }, select: { code: true } });
      const sequence = await tx.branchCashSessionSequence.upsert({
        where: { branchId },
        update: { nextNumber: { increment: 1 } },
        create: { branchId, nextNumber: 1 },
      });
      const referenceNumber = `CS-${branch.code}-${String(sequence.nextNumber).padStart(5, "0")}`;
      const session = await tx.cashSession.create({
        data: { referenceNumber, branchId, cashierId: context.employeeId, openingCash },
      });
      await tx.auditLog.create({ data: {
        action: "CASH_SESSION_OPENED",
        userId: context.userId,
        branchId,
        entityType: "CASH_SESSION",
        entityId: session.id,
        description: `Cash session ${referenceNumber} opened with ${formatNaira(openingCash)}.`,
        newValue: { referenceNumber, openingCash: openingCash.toString(), cashierId: context.employeeId },
      } });
      return toActiveSession(session);
    }, { isolationLevel: "ReadCommitted" });
  } catch (error) {
    if ((error as { code?: string }).code === "P2002") {
      const existing = await getActiveCashSession(context.employeeId);
      const target = (error as { meta?: { target?: string[] | string } }).meta?.target;
      if (existing || target?.includes("cashierId") || target?.includes("one_open_cash_session_per_cashier")) {
        throw new CashSessionDomainError(
          "You already have an open cash session. Close it before starting another.",
          "CASH_SESSION_ALREADY_OPEN",
          existing && { existingSessionId: existing.id, referenceNumber: existing.referenceNumber },
        );
      }
    }
    throw error;
  }
}

function toActiveSession(session: {
  id: string;
  referenceNumber: string;
  branchId: string;
  cashierId: string;
  openedAt: Date;
  openingCash: Prisma.Decimal;
}): CashSessionResult {
  return {
    id: session.id,
    referenceNumber: session.referenceNumber,
    branchId: session.branchId,
    cashierId: session.cashierId,
    openedAt: session.openedAt,
    openingCash: session.openingCash.toString(),
    status: "OPEN",
  };
}

export async function getActiveCashSession(cashierId: string, branchId?: string): Promise<CashSessionResult | null> {
  const session = await db.cashSession.findFirst({ where: { cashierId, branchId, status: "OPEN" } });
  return session ? toActiveSession(session) : null;
}

const ledgerInclude = {
  payments: { select: { amount: true, method: true, status: true, saleId: true } },
  payouts: { orderBy: { createdAt: "desc" } },
} satisfies Prisma.CashSessionInclude;

const sessionInclude = {
  ...ledgerInclude,
  branch: { select: { name: true, code: true } },
  cashier: { select: { firstName: true, lastName: true, employeeNumber: true } },
} satisfies Prisma.CashSessionInclude;

type LedgerSession = Prisma.CashSessionGetPayload<{ include: typeof ledgerInclude }>;
type SessionWithLedger = Prisma.CashSessionGetPayload<{ include: typeof sessionInclude }>;

function summarizeLedger(session: LedgerSession) {
  let cashSales = new Decimal(0);
  let transferSales = new Decimal(0);
  let otherSales = new Decimal(0);
  let cashRefunds = new Decimal(0);
  let transferRefunds = new Decimal(0);
  const saleIds = new Set<string>();

  for (const payment of session.payments) {
    const amount = payment.amount.toString();
    if (payment.status === "COMPLETED") {
      saleIds.add(payment.saleId);
      if (payment.method === "CASH") cashSales = cashSales.plus(amount);
      else if (payment.method === "BANK_TRANSFER") transferSales = transferSales.plus(amount);
      else otherSales = otherSales.plus(amount);
    } else if (payment.status === "REFUNDED") {
      if (payment.method === "CASH") cashRefunds = cashRefunds.plus(amount);
      else if (payment.method === "BANK_TRANSFER") transferRefunds = transferRefunds.plus(amount);
    }
  }
  const cashPayouts = session.payouts.reduce((sum, payout) => sum.plus(payout.amount.toString()), new Decimal(0));
  return {
    cashSales, transferSales, otherSales, cashRefunds, transferRefunds, cashPayouts,
    expectedCash: new Decimal(session.openingCash.toString()).plus(cashSales).minus(cashRefunds).minus(cashPayouts),
    expectedTransfer: transferSales.minus(transferRefunds),
    totalSalesCount: saleIds.size,
    totalRevenue: cashSales.plus(transferSales).plus(otherSales),
  };
}

function toSummary(session: SessionWithLedger, ledger = summarizeLedger(session)) {
  return {
    id: session.id,
    referenceNumber: session.referenceNumber,
    branchId: session.branchId,
    branchName: session.branch.name,
    branchCode: session.branch.code,
    cashierId: session.cashierId,
    cashierName: `${session.cashier.firstName} ${session.cashier.lastName}`,
    cashierCode: session.cashier.employeeNumber,
    status: session.status,
    openingCash: session.openingCash.toString(),
    openedAt: session.openedAt,
    closedAt: session.closedAt,
    closedBy: session.closedBy,
    notes: session.notes,
    expectedCash: (session.expectedCash ?? ledger.expectedCash).toString(),
    declaredCash: session.declaredCash?.toString() ?? null,
    cashVariance: session.cashVariance?.toString() ?? null,
    expectedTransfer: (session.expectedTransfer ?? ledger.expectedTransfer).toString(),
    declaredTransfer: session.declaredTransfer?.toString() ?? null,
    transferVariance: session.transferVariance?.toString() ?? null,
    cashSales: ledger.cashSales.toString(),
    transferSales: ledger.transferSales.toString(),
    otherSales: ledger.otherSales.toString(),
    cashRefunds: ledger.cashRefunds.toString(),
    transferRefunds: ledger.transferRefunds.toString(),
    cashPayouts: ledger.cashPayouts.toString(),
    payouts: session.payouts.map(({ cashSessionId: _cashSessionId, ...payout }) => ({
      ...payout,
      amount: payout.amount.toString(),
    })),
    totalSalesCount: ledger.totalSalesCount,
    totalRevenue: ledger.totalRevenue.toString(),
  };
}

export type CashSessionSummary = ReturnType<typeof toSummary>;

async function loadDrawer(sessionId: string, context: CashSessionAuthContext) {
  const session = await db.cashSession.findUnique({
    where: { id: sessionId },
    select: { cashierId: true, branchId: true },
  });
  if (!session) throw new CashSessionDomainError("Cash session not found.", "CASH_SESSION_NOT_FOUND");
  await authorizeDrawer(session, context);
  return session;
}

export async function getCashSessionSummary(sessionId: string, context: CashSessionAuthContext): Promise<CashSessionSummary> {
  await loadDrawer(sessionId, context);
  const session = await db.cashSession.findUniqueOrThrow({ where: { id: sessionId }, include: sessionInclude });
  return toSummary(session);
}

export async function getCashSessionDetails(sessionId: string, context: CashSessionAuthContext) {
  await loadDrawer(sessionId, context);
  const session = await db.cashSession.findUniqueOrThrow({
    where: { id: sessionId },
    include: {
      ...sessionInclude,
      payments: {
        orderBy: { createdAt: "desc" },
        include: { sale: { select: {
          id: true, invoiceNumber: true, total: true, createdAt: true,
          customer: { select: { name: true } },
        } } },
      },
    },
  });
  return {
    ...toSummary(session),
    payments: session.payments.map((payment) => ({
      id: payment.id,
      amount: payment.amount.toString(),
      method: payment.method,
      status: payment.status,
      reference: payment.reference,
      cashReceived: payment.cashReceived?.toString() ?? null,
      changeGiven: payment.changeGiven?.toString() ?? null,
      createdAt: payment.createdAt,
      sale: {
        id: payment.sale.id,
        invoiceNumber: payment.sale.invoiceNumber,
        total: payment.sale.total.toString(),
        customerName: payment.sale.customer?.name || "Walk-in Customer",
        createdAt: payment.sale.createdAt,
      },
    })),
  };
}

async function loadOpenDrawerForWrite(
  tx: Prisma.TransactionClient,
  sessionId: string,
  context: CashSessionAuthContext,
  permission: AppPermission,
) {
  await lockCashSession(tx, sessionId);
  const session = await tx.cashSession.findUnique({ where: { id: sessionId }, include: sessionInclude });
  if (!session) throw new CashSessionDomainError("Cash session not found.", "CASH_SESSION_NOT_FOUND");
  await authorizeDrawer(session, context, permission, tx);
  if (session.status !== "OPEN") {
    throw new CashSessionDomainError("This cash session is already closed.", "CASH_SESSION_ALREADY_CLOSED");
  }
  return session;
}

export async function closeCashSession(input: CloseCashSessionInput, context: CashSessionAuthContext): Promise<CashSessionSummary> {
  const parsed = closeCashSessionSchema.safeParse(input);
  if (!parsed.success) {
    throw new CashSessionDomainError(parsed.error.issues[0].message, "INVALID_DECLARED_AMOUNTS");
  }
  const { sessionId, notes } = parsed.data;
  const declaredCash = new Decimal(parsed.data.declaredCash);
  const declaredTransfer = new Decimal(parsed.data.declaredTransfer);

  return db.$transaction(async (tx) => {
    const session = await loadOpenDrawerForWrite(tx, sessionId, context, "cash.session.close");
    const ledger = summarizeLedger(session);
    const { expectedCash, expectedTransfer } = ledger;
    const cashVariance = declaredCash.minus(expectedCash);
    const transferVariance = declaredTransfer.minus(expectedTransfer);
    const closed = await tx.cashSession.update({
      where: { id: session.id },
      data: {
        status: "CLOSED", closedAt: new Date(), closedBy: context.userId,
        expectedCash, declaredCash, cashVariance, expectedTransfer, declaredTransfer, transferVariance,
        closingCash: declaredCash, notes: notes?.trim() || null,
      },
    });
    await tx.auditLog.create({ data: {
      action: "CASH_SESSION_CLOSED",
      userId: context.userId,
      branchId: session.branchId,
      entityType: "CASH_SESSION",
      entityId: session.id,
      description: `Cash session ${session.referenceNumber} closed. Cash variance ${formatNaira(cashVariance)}; transfer variance ${formatNaira(transferVariance)}.`,
      newValue: {
        referenceNumber: session.referenceNumber,
        expectedCash: expectedCash.toString(),
        declaredCash: declaredCash.toString(),
        cashVariance: cashVariance.toString(),
        expectedTransfer: expectedTransfer.toString(),
        declaredTransfer: declaredTransfer.toString(),
        transferVariance: transferVariance.toString(),
        notes: closed.notes,
      },
    } });
    return toSummary({ ...session, ...closed }, ledger);
  }, { isolationLevel: "ReadCommitted" });
}

export interface ListCashSessionsResult {
  sessions: CashSessionSummary[];
  kpis: {
    totalSessions: number;
    openSessions: number;
    closedSessions: number;
    sessionsWithDiscrepancy: number;
    totalCashVariance: number;
    totalTransferVariance: number;
  };
}

export async function listCashSessions(
  params: { branchId?: string; status?: "ALL" | "OPEN" | "CLOSED"; cashierId?: string; date?: string; window?: string },
  context: CashSessionAuthContext,
): Promise<ListCashSessionsResult> {
  await authorizePermission(context.userId, "cash.reconcile");
  const branchId = params.branchId || context.activeBranchId;
  const isAllBranches = context.isOwner && branchId === "ALL";
  if (!isAllBranches) await authorizeBranch(context.userId, branchId, db, true);

  let openedAt: Prisma.DateTimeFilter | undefined;
  if (params.date) {
    const { start, end } = getBusinessDayBounds(new Date(`${params.date}T12:00:00Z`));
    openedAt = { gte: start, lt: end };
  } else {
    const hours = { "24h": 24, "7d": 168, "30d": 720 }[params.window];
    if (hours) openedAt = { gte: new Date(Date.now() - hours * 60 * 60 * 1000) };
  }
  const where: Prisma.CashSessionWhereInput = {
    branchId: isAllBranches ? undefined : branchId,
    status: params.status === "ALL" ? undefined : params.status,
    cashierId: params.cashierId,
    openedAt,
  };
  const closedWhere: Prisma.CashSessionWhereInput = { AND: [where, { status: "CLOSED" }] };
  const [sessions, openSessions, closed, sessionsWithDiscrepancy] = await db.$transaction([
    db.cashSession.findMany({ where, include: sessionInclude, orderBy: { openedAt: "desc" }, take: 100 }),
    db.cashSession.count({ where: { AND: [where, { status: "OPEN" }] } }),
    db.cashSession.aggregate({ where: closedWhere, _count: { _all: true }, _sum: { cashVariance: true, transferVariance: true } }),
    db.cashSession.count({ where: { AND: [closedWhere, { OR: [
      { cashVariance: { not: 0 } }, { transferVariance: { not: 0 } },
    ] }] } }),
  ], { isolationLevel: "RepeatableRead" });
  const closedSessions = closed._count._all;
  return {
    sessions: sessions.map((session) => toSummary(session)),
    kpis: {
      totalSessions: openSessions + closedSessions,
      openSessions, closedSessions, sessionsWithDiscrepancy,
      totalCashVariance: closed._sum.cashVariance?.toNumber() ?? 0,
      totalTransferVariance: closed._sum.transferVariance?.toNumber() ?? 0,
    },
  };
}

export async function getExpectedOpenDrawerCash(filters: { branchId?: string; cashierId?: string }): Promise<Decimal> {
  const sessions = await db.cashSession.findMany({ where: { ...filters, status: "OPEN" }, include: ledgerInclude });
  return sessions.reduce((total, session) => total.plus(summarizeLedger(session).expectedCash), new Decimal(0));
}

export async function recordCashSessionPayout(input: RecordCashPayoutInput, context: CashSessionAuthContext) {
  const parsed = recordCashPayoutSchema.safeParse(input);
  if (!parsed.success) {
    throw new CashSessionDomainError(parsed.error.issues[0].message, "INVALID_PAYOUT_AMOUNT");
  }
  const { sessionId, category, reason, recipient, reference } = parsed.data;
  const amount = new Decimal(parsed.data.amount);
  if (category === "OWNER_WITHDRAWAL" && !context.isOwner) {
    throw new CashSessionDomainError("Only an owner can record an owner withdrawal.", "PERMISSION_DENIED");
  }

  return db.$transaction(async (tx) => {
    const session = await loadOpenDrawerForWrite(tx, sessionId, context, "cash.session.payout");
    const { expectedCash } = summarizeLedger(session);
    if (amount.greaterThan(expectedCash)) {
      throw new CashSessionDomainError(`Insufficient drawer cash. Available: ${formatNaira(expectedCash)}.`, "INSUFFICIENT_DRAWER_CASH");
    }
    const payout = await tx.cashSessionPayout.create({ data: {
      cashSessionId: sessionId, amount, category, reason, recipient: recipient?.trim() || null,
      reference: reference?.trim() || null, authorizedBy: context.userId,
    } });
    const remainingExpectedCash = expectedCash.minus(amount).toString();
    await tx.auditLog.create({ data: {
      action: "CASH_SESSION_PAYOUT",
      userId: context.userId,
      branchId: session.branchId,
      entityType: "CASH_SESSION",
      entityId: sessionId,
      description: `Cash payout of ${formatNaira(amount)} recorded for ${category}: ${reason}.`,
      newValue: { payoutId: payout.id, amount: amount.toString(), category, reason, remainingExpectedCash },
    } });
    return { id: payout.id, amount: payout.amount.toString(), category, reason, recipient: payout.recipient,
      reference: payout.reference, remainingExpectedCash };
  }, { isolationLevel: "ReadCommitted" });
}
