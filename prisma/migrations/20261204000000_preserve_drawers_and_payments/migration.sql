BEGIN;

-- Duplicate open drawers need to be reconciled before this index can be installed.
CREATE UNIQUE INDEX "one_open_cash_session_per_cashier"
    ON "CashSession" ("cashierId") WHERE "status" = 'OPEN';

ALTER TABLE "IdempotencyKey" ADD COLUMN "requestHash" TEXT;
CREATE UNIQUE INDEX "IdempotencyKey_userId_operation_key_key"
    ON "IdempotencyKey" ("userId", "operation", "key");
DROP INDEX "IdempotencyKey_key_key";
DROP INDEX "IdempotencyKey_userId_operation_idx";

ALTER TABLE "Payment" ADD COLUMN "branchId" TEXT;
UPDATE "Payment" AS payment
SET "branchId" = COALESCE(drawer."branchId", sale."branchId")
FROM "Sale" AS sale, "Payment" AS original
LEFT JOIN "CashSession" AS drawer ON drawer."id" = original."cashSessionId"
WHERE payment."id" = original."id" AND sale."id" = original."saleId";

ALTER TABLE "Payment" ALTER COLUMN "branchId" SET NOT NULL;
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_branchId_fkey"
    FOREIGN KEY ("branchId") REFERENCES "Branch"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE INDEX "Payment_branchId_createdAt_idx" ON "Payment" ("branchId", "createdAt");

INSERT INTO "Permission" ("id", "name", "description")
VALUES ('cash-session-payout-permission', 'cash.session.payout', 'Record cash drawer payouts')
ON CONFLICT ("name") DO NOTHING;

-- Carry forward the built-in cash-handling roles without resetting custom grants.
INSERT INTO "RolePermission" ("roleId", "permissionId")
SELECT existing."roleId", payout."id"
FROM "RolePermission" AS existing
JOIN "Role" AS role ON role."id" = existing."roleId"
JOIN "Permission" AS close ON close."id" = existing."permissionId"
JOIN "Permission" AS payout ON payout."name" = 'cash.session.payout'
WHERE close."name" = 'cash.session.close' AND role."name" IN ('MANAGER', 'CASHIER', 'SALESPERSON')
ON CONFLICT DO NOTHING;

INSERT INTO "Permission" ("id", "name", "description")
VALUES ('attendance-correct-permission', 'attendance.correct', 'Request attendance corrections')
ON CONFLICT ("name") DO NOTHING;

INSERT INTO "RolePermission" ("roleId", "permissionId")
SELECT existing."roleId", request."id"
FROM "RolePermission" AS existing
JOIN "Role" AS role ON role."id" = existing."roleId"
JOIN "Permission" AS clock ON clock."id" = existing."permissionId"
JOIN "Permission" AS request ON request."name" = 'attendance.correct'
WHERE clock."name" = 'attendance.clock' AND role."name" IN ('CASHIER', 'STOCKKEEPER', 'SALESPERSON')
ON CONFLICT DO NOTHING;

COMMIT;
