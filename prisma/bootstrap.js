const bcrypt = require("bcryptjs");
const { PrismaClient } = require("@prisma/client");
const { initializeRoles } = require("./roles");

const db = new PrismaClient();

async function main() {
  const resetPassword = process.argv[2] === "--reset-password";
  const email = process.env.ACCOUNT_EMAIL?.trim().toLowerCase();
  const password = process.env.ACCOUNT_PASSWORD;
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
      !password || password.length < 14 || Buffer.byteLength(password) > 72) {
    throw new Error("Set ACCOUNT_EMAIL and ACCOUNT_PASSWORD (14 characters minimum, 72 bytes maximum).");
  }
  const passwordHash = await bcrypt.hash(password, 12);

  if (resetPassword) {
    await db.$transaction(async (tx) => {
      const user = await tx.user.update({ where: { email }, data: { passwordHash }, select: { id: true } });
      await tx.auditLog.create({ data: {
        action: "PASSWORD_RESET_BY_OPERATOR",
        entityType: "USER",
        entityId: user.id,
        description: `Password reset from the database operator console for ${email}.`,
      } });
    });
    console.log(`Password updated for ${email}.`);
    return;
  }

  await db.$transaction(async (tx) => {
    // Serialize setup so two operators cannot both create the first owner.
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(91354012)::text`;
    const ownerCount = await tx.userRole.count({ where: { role: { name: "OWNER" } } });
    if (ownerCount > 0) throw new Error("An owner already exists. Use db:reset-password to recover a verified account.");
    const { OWNER: ownerRole } = await initializeRoles(tx);
    const branch = await tx.branch.findFirst({ where: { status: "ACTIVE" }, orderBy: { createdAt: "asc" } })
      ?? await tx.branch.create({ data: { code: "MAIN", name: "Main Branch" } });
    const user = await tx.user.create({ data: {
      email,
      passwordHash,
      roles: { create: { roleId: ownerRole.id } },
      employee: { create: {
        employeeNumber: `EMP-OWNER-${crypto.randomUUID().slice(0, 8)}`,
        firstName: process.env.OWNER_FIRST_NAME?.trim() || "Business",
        lastName: process.env.OWNER_LAST_NAME?.trim() || "Owner",
        branchAssignments: { create: { branchId: branch.id, startDate: new Date() } },
      } },
    } });
    await tx.auditLog.create({ data: {
      action: "OWNER_BOOTSTRAPPED",
      branchId: branch.id,
      entityType: "USER",
      entityId: user.id,
      description: `Initial owner ${email} provisioned from the database operator console.`,
    } });
  }, { timeout: 20_000 });
  console.log(`Initial owner created for ${email}.`);
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
}).finally(() => db.$disconnect());
