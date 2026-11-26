import { createHash, randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";

interface RequestScope {
  userId: string;
  operation: string;
  key: string;
}

export class IdempotencyConflictError extends Error {
  constructor() {
    super("This request key was already used for another transaction. Check the previous transaction before retrying.");
  }
}

export function isRequestKey(value: string | null): value is string {
  return value !== null && /^[A-Za-z0-9._:-]{1,128}$/.test(value);
}

export async function claimRequest<Result>(
  tx: Prisma.TransactionClient,
  scope: RequestScope,
  request: unknown,
  checkLegacy?: (response: Result) => Promise<boolean>,
): Promise<{ id: string; response?: Result }> {
  const requestHash = createHash("sha256").update(JSON.stringify(request)).digest("hex");
  const id = randomUUID();
  // A conflicting insert waits for the first transaction to commit or roll back.
  const claim = await tx.idempotencyKey.createMany({ data: { ...scope, id, requestHash }, skipDuplicates: true });
  if (claim.count === 1) return { id };

  const previous = await tx.idempotencyKey.findUniqueOrThrow({ where: { userId_operation_key: scope } });
  if (!previous.responseJson) throw new IdempotencyConflictError();
  const response = previous.responseJson as Result;
  const matches = previous.requestHash === null
    ? await checkLegacy?.(response)
    : previous.requestHash === requestHash;
  if (!matches) throw new IdempotencyConflictError();
  return { id: previous.id, response };
}
