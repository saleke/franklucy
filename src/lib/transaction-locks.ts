import type { Prisma } from "@prisma/client";

export async function lockOpenCashSession(
  tx: Prisma.TransactionClient,
  cashierId: string,
  branchId: string,
): Promise<string | null> {
  const [drawer] = await tx.$queryRaw<{ id: string }[]>`
    SELECT "id" FROM "CashSession"
    WHERE "cashierId" = ${cashierId} AND "branchId" = ${branchId} AND "status" = 'OPEN'
    FOR UPDATE
  `;
  return drawer?.id ?? null;
}

export async function lockCashSession(tx: Prisma.TransactionClient, sessionId: string): Promise<void> {
  await tx.$queryRaw`SELECT "id" FROM "CashSession" WHERE "id" = ${sessionId} FOR UPDATE`;
}

export async function lockCustomer(tx: Prisma.TransactionClient, customerId: string): Promise<void> {
  await tx.$queryRaw`SELECT "id" FROM "Customer" WHERE "id" = ${customerId} FOR UPDATE`;
}
