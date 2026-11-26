const sales = ["sales.create", "sales.view", "customers.view", "customers.create", "customers.payment"];
const cash = ["cash.session.open", "cash.session.close", "cash.session.payout"];
const attendance = ["attendance.clock", "attendance.correct"];
const inventory = ["inventory.view", "inventory.receive", "inventory.count"];
const transfers = ["transfers.create", "transfers.view"];

const builtInRoles = {
  OWNER: [], // Owners are granted all permissions by the application.
  MANAGER: [
    ...sales, ...cash, ...attendance, ...inventory, ...transfers,
    "attendance.view", "attendance.correct.approve", "inventory.damage", "inventory.expiry",
    "inventory.adjust", "inventory.adjust.approve", "cash.reconcile", "cash.handover",
    "employees.view", "prices.change", "discounts.approve", "returns.create", "refunds.approve",
    "reports.view", "activity.view",
  ],
  CASHIER: [...sales, ...cash, ...attendance],
  STOCKKEEPER: [...inventory, ...transfers, ...attendance, "inventory.damage", "inventory.expiry", "activity.view"],
  SALESPERSON: [...sales, ...cash, ...inventory, ...transfers, ...attendance, "activity.view"],
};

async function initializeRoles(tx) {
  const permissionNames = [...new Set([
    ...Object.values(builtInRoles).flat(),
    "inventory.opening_stock", "employees.manage", "branches.manage", "products.manage", "audit.view",
  ])];
  await tx.permission.createMany({
    data: permissionNames.map((name) => ({ name })),
    skipDuplicates: true,
  });
  const permissions = await tx.permission.findMany({ where: { name: { in: permissionNames } } });
  const permissionIds = new Map(permissions.map(({ name, id }) => [name, id]));
  const roles = {};
  for (const [name, grants] of Object.entries(builtInRoles)) {
    const existing = await tx.role.findUnique({ where: { name } });
    if (existing) {
      roles[name] = existing;
      continue;
    }
    const role = await tx.role.create({ data: { name } });
    roles[name] = role;
    await tx.rolePermission.createMany({
      data: (name === "OWNER" ? permissionNames : grants).map((permission) => ({
        roleId: role.id,
        permissionId: permissionIds.get(permission),
      })),
    });
  }
  return roles;
}

module.exports = { initializeRoles };
