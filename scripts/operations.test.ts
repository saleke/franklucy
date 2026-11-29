import "./test-database.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { initializeRoles } from "../prisma/roles.js";
import { db } from "../src/lib/db";
import { calculateShiftDuration, getBusinessDayBounds } from "../src/lib/attendance";
import { resolveBranchId } from "../src/lib/permissions";
import { requestAttendanceCorrection, reviewAttendanceCorrection } from "../src/modules/attendance/correction.service";
import { recordCustomerPayment } from "../src/modules/customers/payment.service";
import { receiveStock, recordDamagedStock } from "../src/modules/inventory/inventory.service";
import {
  closeCashSession, getCashSessionSummary, getExpectedOpenDrawerCash, listCashSessions, openCashSession, recordCashSessionPayout,
} from "../src/modules/reconciliation/cash-session.service";
import { completeSale, type CompleteSaleInput } from "../src/modules/sales/sale.service";
import { createStockTransfer } from "../src/modules/transfers/transfer.service";

before(async () => { await db.$transaction(initializeRoles); });
after(async () => { await db.$disconnect(); });

async function createBranch() {
  const code = randomUUID().slice(0, 8);
  return db.branch.create({ data: { code, name: `Test ${code}`, openingTime: "09:00", gracePeriodMinutes: 0 } });
}

async function createStaff(roleName: string, ...branchIds: string[]) {
  const role = await db.role.findUniqueOrThrow({ where: { name: roleName } });
  const identifier = randomUUID();
  const user = await db.user.create({
    data: {
      email: `${identifier}@example.test`, passwordHash: "fixture-without-a-login",
      roles: { create: { roleId: role.id } },
      employee: { create: {
        employeeNumber: `EMP-${identifier}`, firstName: roleName, lastName: "Fixture",
        branchAssignments: { create: branchIds.map((branchId) => ({ branchId, startDate: new Date(0) })) },
      } },
    },
    include: { employee: true },
  });
  return { userId: user.id, employeeId: user.employee.id, activeBranchId: branchIds[0], branchId: branchIds[0], isOwner: roleName === "OWNER" };
}

async function createProduct(...branchIds: string[]) {
  return db.product.create({ data: {
    sku: randomUUID(), name: "Beverage fixture", piecesPerBulk: 24, pieceUnit: "BOTTLE",
    branchProducts: { create: branchIds.map((branchId) => ({ branchId, sellingPrice: 100, piecePrice: 5, currentStock: 100 })) },
  } });
}

test("mixed-unit checkout retries return one sale and deduct the correct stock", async () => {
  const branch = await createBranch();
  const cashier = await createStaff("CASHIER", branch.id);
  const product = await createProduct(branch.id);
  const drawer = await openCashSession({ openingCash: "20" }, cashier);
  const context = { ...cashier, idempotencyKey: randomUUID() };
  const checkout: CompleteSaleInput = {
    items: [{ productId: product.id, quantity: 1 }, { productId: product.id, quantity: 1, unitType: "PIECE" }],
    payment: { method: "CASH", amount: "105", settlementType: "FULL" },
  };
  const [first, retry] = await Promise.all([completeSale(checkout, context), completeSale(checkout, context)]);
  assert.deepEqual(first, retry);
  assert.equal(await db.sale.count({ where: { branchId: branch.id } }), 1);
  const stock = await db.branchProduct.findUniqueOrThrow({ where: { branchId_productId: { branchId: branch.id, productId: product.id } } });
  assert.equal(stock.currentStock, 75);
  await assert.rejects(completeSale({ ...checkout, payment: { ...checkout.payment, amount: "110" } }, context), /already used/);
  const closed = await closeCashSession({ sessionId: drawer.id, declaredCash: "125", declaredTransfer: "0" }, cashier);
  assert.equal(closed.cashVariance, "0");
  assert.equal(closed.totalSalesCount, 1);
});

test("only one drawer opens, competing payouts protect the float, and close happens once", async () => {
  const branch = await createBranch();
  const cashier = await createStaff("CASHIER", branch.id);
  const openings = await Promise.allSettled([openCashSession({ openingCash: "100" }, cashier), openCashSession({ openingCash: "100" }, cashier)]);
  const opened = openings.find((result) => result.status === "fulfilled")?.value;
  assert.ok(opened);
  assert.equal(openings.find((result) => result.status === "rejected")?.reason.code, "CASH_SESSION_ALREADY_OPEN");

  const colleague = await createStaff("CASHIER", branch.id);
  const manager = await createStaff("MANAGER", branch.id);
  await assert.rejects(listCashSessions({}, colleague), { code: "PERMISSION_DENIED" });
  await assert.rejects(getCashSessionSummary(opened.id, colleague), { code: "UNAUTHORIZED_SESSION_ACCESS" });
  assert.equal((await getCashSessionSummary(opened.id, manager)).id, opened.id);

  const payout = { sessionId: opened.id, amount: "60", reason: "Dispatch expense", category: "LOGISTICS" } as const;
  const payouts = await Promise.allSettled([recordCashSessionPayout(payout, cashier), recordCashSessionPayout(payout, cashier)]);
  assert.equal(payouts.find((result) => result.status === "rejected")?.reason.code, "INSUFFICIENT_DRAWER_CASH");
  assert.equal((await getExpectedOpenDrawerCash({ branchId: branch.id })).toString(), "40");

  const totals = { sessionId: opened.id, declaredCash: "40", declaredTransfer: "0" };
  const closes = await Promise.allSettled([closeCashSession(totals, cashier), closeCashSession(totals, manager)]);
  assert.equal(closes.find((result) => result.status === "fulfilled")?.value.cashVariance, "0");
  assert.equal(closes.find((result) => result.status === "rejected")?.reason.code, "CASH_SESSION_ALREADY_CLOSED");
  assert.equal(await db.auditLog.count({ where: { entityId: opened.id, action: "CASH_SESSION_CLOSED" } }), 1);
});

test("the drawer lock orders cash checkout and closure", async () => {
  const branch = await createBranch();
  const cashier = await createStaff("CASHIER", branch.id);
  const product = await createProduct(branch.id);
  const drawer = await openCashSession({ openingCash: "20" }, cashier);
  const [checkout, close] = await Promise.allSettled([
    completeSale({ items: [{ productId: product.id, quantity: 1 }], payment: { amount: "100", method: "CASH" } }, { ...cashier, idempotencyKey: randomUUID() }),
    closeCashSession({ sessionId: drawer.id, declaredCash: "20", declaredTransfer: "0" }, cashier),
  ]);
  assert.equal(close.status, "fulfilled");
  assert.equal(close.value.expectedCash, checkout.status === "fulfilled" ? "120" : "20");
  if (checkout.status === "rejected") assert.equal(checkout.reason.code, "CASH_SESSION_REQUIRED");
});

test("customer balances are serialized across branches and repayments follow the receiving branch", async () => {
  const a = await createBranch();
  const b = await createBranch();
  const cashiers = await Promise.all([createStaff("CASHIER", a.id), createStaff("CASHIER", b.id)]);
  const product = await createProduct(a.id, b.id);
  const customer = await db.customer.create({ data: { name: "Credit fixture", creditLimit: 150 } });
  const sales = await Promise.allSettled(cashiers.map((cashier) => completeSale({
    customerId: customer.id, items: [{ productId: product.id, quantity: 1 }],
    payment: { method: "CASH", amount: "0", settlementType: "CREDIT" },
  }, { ...cashier, idempotencyKey: randomUUID() })));
  const saleId = sales.find((value) => value.status === "fulfilled")?.value.saleId;
  assert.ok(saleId);
  assert.equal(sales.find((value) => value.status === "rejected")?.reason.code, "CREDIT_LIMIT_EXCEEDED");

  const sale = await db.sale.update({ where: { id: saleId }, data: { createdAt: new Date(Date.now() - 86_400_000) } });
  const receivingCashier = cashiers.find((cashier) => cashier.branchId !== sale.branchId);
  assert.ok(receivingCashier);
  const drawer = await openCashSession({ openingCash: "0" }, receivingCashier);
  const payment = { amount: "70", method: "BANK_TRANSFER" };
  const paymentContext = { ...receivingCashier, idempotencyKey: randomUUID() };
  const payments = await Promise.allSettled([
    recordCustomerPayment(customer.id, payment, paymentContext),
    recordCustomerPayment(customer.id, payment, { ...cashiers.find((cashier) => cashier.branchId === sale.branchId), idempotencyKey: randomUUID() }),
  ]);
  assert.equal(payments.filter((result) => result.status === "fulfilled").length, 1);
  assert.match(payments.find((result) => result.status === "rejected")?.reason.message, /outstanding balance/);

  const ledger = await db.payment.findMany({ where: { saleId } });
  assert.equal(ledger.length, 1);
  const winner = payments.findIndex((result) => result.status === "fulfilled");
  if (winner === 0) {
    assert.equal(ledger[0].branchId, receivingCashier.branchId);
    assert.equal(ledger[0].cashSessionId, drawer.id);
    const retry = await recordCustomerPayment(customer.id, payment, paymentContext);
    assert.equal(retry.customer.newOutstanding, 30);
  } else {
    const paymentAtReceivingBranch = await recordCustomerPayment(customer.id, { ...payment, amount: "30" }, paymentContext);
    assert.equal(paymentAtReceivingBranch.customer.newOutstanding, 0);
    assert.ok(await db.payment.findFirst({ where: { saleId, cashSessionId: drawer.id, branchId: receivingCashier.branchId } }));
  }
});

test("authorized inventory writes use the selected branch and deactivated products cannot sell", async () => {
  const a = await createBranch();
  const b = await createBranch();
  const manager = await createStaff("MANAGER", a.id, b.id);
  const product = await createProduct(a.id, b.id);
  const selected = resolveBranchId({ activeBranchId: a.id, allowedBranches: [a, b], isOwner: false }, b.id);
  const context = { ...manager, branchId: selected };
  await receiveStock({ items: [{ productId: product.id, quantity: 1 }] }, context);
  await recordDamagedStock({ productId: product.id, quantity: 1, unitType: "PIECE", reason: "Damaged seal" }, context);
  await createStockTransfer({ destinationBranchId: a.id, items: [{ productId: product.id, quantity: 2, unitType: "PIECE" }] }, context);
  const stocks = await db.branchProduct.findMany({ where: { productId: product.id } });
  assert.equal(stocks.find((stock) => stock.branchId === a.id)?.currentStock, 102);
  assert.equal(stocks.find((stock) => stock.branchId === b.id)?.currentStock, 121);

  await db.product.update({ where: { id: product.id }, data: { status: "INACTIVE" } });
  await assert.rejects(completeSale({ items: [{ productId: product.id, quantity: 1 }], payment: { method: "BANK_TRANSFER", amount: "100" } }, { ...context, idempotencyKey: randomUUID() }), { code: "PRODUCT_NOT_AVAILABLE" });
});

test("attendance approval applies the corrected WAT time and branch shift policy", async () => {
  const branch = await createBranch();
  const cashier = await createStaff("CASHIER", branch.id);
  const manager = await createStaff("MANAGER", branch.id);
  const { workDate, start } = getBusinessDayBounds(new Date("2026-10-05T12:00:00Z"));
  assert.equal(start.toISOString(), "2026-10-04T23:00:00.000Z");
  const record = await db.attendance.create({ data: {
    employeeId: cashier.employeeId, branchId: branch.id, workDate, status: "LATE",
    clockIn: new Date("2026-10-05T09:30:00+01:00"), clockOut: new Date("2026-10-05T17:00:00+01:00"),
  } });
  const correction = await requestAttendanceCorrection({
    workDate: "2026-10-05", correctedClockIn: "2026-10-05T08:55:00+01:00", reason: "Terminal was unavailable",
  }, cashier);
  await reviewAttendanceCorrection({ correctionId: correction.id, action: "APPROVED" }, manager);
  const updated = await db.attendance.findUniqueOrThrow({ where: { id: record.id } });
  assert.equal(updated.status, "PRESENT");
  assert.equal(updated.clockIn.toISOString(), "2026-10-05T07:55:00.000Z");
  assert.equal(calculateShiftDuration(updated.clockIn, updated.clockOut), 485);
  assert.deepEqual(correction.originalClockIn, record.clockIn);
});
