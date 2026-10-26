const { PrismaClient } = require("@prisma/client");
const bcrypt = require("bcryptjs");
const { initializeRoles } = require("./roles");

const db = new PrismaClient();

async function seed(prisma, password) {
  await prisma.$queryRaw`SELECT pg_advisory_xact_lock(91354012)::text`;
  const counts = await Promise.all([
    prisma.user.count(), prisma.branch.count(), prisma.product.count(), prisma.customer.count(),
  ]);
  if (counts.some(Boolean)) throw new Error("Demo seed requires an empty business database.");
  console.log("🌱 Starting FrankLucy database seed...");

  const { OWNER: ownerRole, MANAGER: managerRole, CASHIER: cashierRole, STOCKKEEPER: stockRole } =
    await initializeRoles(prisma);

  // 3. Branches
  const mainBranch = await prisma.branch.upsert({
    where: { code: "MAIN" },
    update: {},
    create: {
      name: "Main Branch",
      code: "MAIN",
      address: "12 Commercial Avenue, Yaba, Lagos",
      phone: "+234 802 111 0001",
    },
  });

  const ikejaBranch = await prisma.branch.upsert({
    where: { code: "IKE" },
    update: {},
    create: {
      name: "Ikeja Branch",
      code: "IKE",
      address: "44 Allen Avenue, Ikeja, Lagos",
      phone: "+234 802 111 0002",
    },
  });

  const surulereBranch = await prisma.branch.upsert({
    where: { code: "SUR" },
    update: {},
    create: {
      name: "Surulere Branch",
      code: "SUR",
      address: "18 Adeniran Ogunsanya, Surulere, Lagos",
      phone: "+234 802 111 0003",
    },
  });

  // Ensure sequences
  for (const b of [mainBranch, ikejaBranch, surulereBranch]) {
    await prisma.branchInvoiceSequence.upsert({
      where: { branchId: b.id },
      update: {},
      create: { branchId: b.id, nextNumber: 1001 },
    });
    await prisma.branchTransferSequence.upsert({
      where: { branchId: b.id },
      update: {},
      create: { branchId: b.id, nextNumber: 101 },
    });
  }
  console.log("✓ Branches and sequence generators ready");

  // 4. Staff Users & Employees
  const commonPassword = await bcrypt.hash(password, 12);

  const staff = [
    {
      email: "admin@franklucy.com",
      firstName: "System",
      lastName: "Administrator",
      employeeNumber: "EMP-ADMIN",
      role: ownerRole,
      branches: [mainBranch, ikejaBranch, surulereBranch],
    },
    {
      email: "owner@franklucy.com",
      firstName: "Adeyemi",
      lastName: "Adeleke",
      employeeNumber: "EMP-001",
      role: ownerRole,
      branches: [mainBranch, ikejaBranch, surulereBranch],
    },
    {
      email: "manager@franklucy.com",
      firstName: "Sarah",
      lastName: "Okonjo",
      employeeNumber: "EMP-002",
      role: managerRole,
      branches: [mainBranch, ikejaBranch],
    },
    {
      email: "cashier@franklucy.com",
      firstName: "John",
      lastName: "Mensah",
      employeeNumber: "EMP-003",
      role: cashierRole,
      branches: [mainBranch],
    },
    {
      email: "stock@franklucy.com",
      firstName: "David",
      lastName: "Cole",
      employeeNumber: "EMP-004",
      role: stockRole,
      branches: [mainBranch],
    },
  ];

  for (const s of staff) {
    const user = await prisma.user.upsert({
      where: { email: s.email },
      update: {},
      create: {
        email: s.email,
        username: s.email.split("@")[0],
        passwordHash: commonPassword,
      },
    });

    await prisma.userRole.upsert({
      where: { userId_roleId: { userId: user.id, roleId: s.role.id } },
      update: {},
      create: { userId: user.id, roleId: s.role.id },
    });

    const emp = await prisma.employee.upsert({
      where: { employeeNumber: s.employeeNumber },
      update: { userId: user.id },
      create: {
        userId: user.id,
        employeeNumber: s.employeeNumber,
        firstName: s.firstName,
        lastName: s.lastName,
        phone: "+234 803 000 0000",
      },
    });

    // Assignments
    for (const b of s.branches) {
      const existing = await prisma.employeeBranchAssignment.findFirst({
        where: { employeeId: emp.id, branchId: b.id, endDate: null },
      });
      if (!existing) {
        await prisma.employeeBranchAssignment.create({
          data: {
            employeeId: emp.id,
            branchId: b.id,
            startDate: new Date(),
            reason: "Initial baseline appointment",
          },
        });
      }
    }
  }
  console.log("✓ Employees and user accounts seeded");

  // 5. Products catalog with bulk and piece units
  const products = [
    { sku: "HEIN-CRATE", name: "Heineken Premium Lager", category: "Beer", inventoryUnit: "CRATE", bulkUnit: "CRATE", pieceUnit: "BOTTLE", piecesPerBulk: 24 },
    { sku: "GUIN-CRATE", name: "Guinness Foreign Extra Stout", category: "Stout", inventoryUnit: "CRATE", bulkUnit: "CRATE", pieceUnit: "BOTTLE", piecesPerBulk: 24 },
    { sku: "MALT-PACK", name: "Maltina Classic (Pack)", category: "Malt", inventoryUnit: "PACK", bulkUnit: "PACK", pieceUnit: "CAN", piecesPerBulk: 12 },
    { sku: "NUTRI-CRATE", name: "Nutri Milk Crate", category: "Dairy", inventoryUnit: "CRATE", bulkUnit: "CRATE", pieceUnit: "BOTTLE", piecesPerBulk: 24 },
    { sku: "COKE-CRATE", name: "Coca-Cola 50cl", category: "Soft Drinks", inventoryUnit: "CRATE", bulkUnit: "CRATE", pieceUnit: "BOTTLE", piecesPerBulk: 24 },
    { sku: "EVA-PACK", name: "Eva Table Water 75cl", category: "Water", inventoryUnit: "PACK", bulkUnit: "PACK", pieceUnit: "BOTTLE", piecesPerBulk: 12 },
  ];

  const seededProducts = [];
  for (const p of products) {
    const prod = await prisma.product.upsert({
      where: { sku: p.sku },
      update: {
        name: p.name,
        category: p.category,
        inventoryUnit: p.inventoryUnit,
        bulkUnit: p.bulkUnit,
        pieceUnit: p.pieceUnit,
        piecesPerBulk: p.piecesPerBulk,
      },
      create: p,
    });
    seededProducts.push(prod);
  }
  console.log("✓ Product catalog seeded with bulk and unit specifications");

  // 6. Branch Product pricing and initial stock
  const ownerEmp = await prisma.employee.findUnique({ where: { employeeNumber: "EMP-001" } });

  const mainPrices = {
    "HEIN-CRATE": { price: 38000, piecePrice: 1700, stock: 120, reorder: 20 },
    "GUIN-CRATE": { price: 34000, piecePrice: 1500, stock: 80, reorder: 15 },
    "MALT-PACK": { price: 8500, piecePrice: 750, stock: 95, reorder: 25 },
    "NUTRI-CRATE": { price: 12000, piecePrice: 550, stock: 45, reorder: 15 },
    "COKE-CRATE": { price: 9000, piecePrice: 400, stock: 110, reorder: 20 },
    "EVA-PACK": { price: 3500, piecePrice: 300, stock: 150, reorder: 30 },
  };

  const ikejaPrices = {
    "HEIN-CRATE": { price: 38500, piecePrice: 1700, stock: 40, reorder: 15 },
    "GUIN-CRATE": { price: 34500, piecePrice: 1550, stock: 35, reorder: 10 },
    "MALT-PACK": { price: 8500, piecePrice: 750, stock: 50, reorder: 20 },
    "NUTRI-CRATE": { price: 12500, piecePrice: 550, stock: 30, reorder: 10 },
    "COKE-CRATE": { price: 9200, piecePrice: 400, stock: 60, reorder: 15 },
    "EVA-PACK": { price: 3500, piecePrice: 300, stock: 80, reorder: 20 },
  };

  for (const prod of seededProducts) {
    const piecesPerBulk = prod.piecesPerBulk || 1;

    // Main Branch
    const mConfig = mainPrices[prod.sku];
    const mStockPieces = mConfig.stock * piecesPerBulk;
    const mReorderPieces = mConfig.reorder * piecesPerBulk;

    await prisma.branchProduct.upsert({
      where: { branchId_productId: { branchId: mainBranch.id, productId: prod.id } },
      update: {},
      create: {
        branchId: mainBranch.id,
        productId: prod.id,
        sellingPrice: mConfig.price,
        piecePrice: mConfig.piecePrice,
        currentStock: mStockPieces,
        reorderLevel: mReorderPieces,
      },
    });

    // Check if initial opening stock movement exists
    const existingMovementMain = await prisma.inventoryMovement.findFirst({
      where: { branchId: mainBranch.id, productId: prod.id, type: "OPENING_STOCK" },
    });
    if (!existingMovementMain) {
      await prisma.inventoryMovement.create({
        data: {
          branchId: mainBranch.id,
          productId: prod.id,
          type: "OPENING_STOCK",
          quantity: mStockPieces,
          reason: "Initial physical inventory audit baseline",
          createdBy: ownerEmp.id,
        },
      });
    }

    // Ikeja Branch
    const iConfig = ikejaPrices[prod.sku];
    const iStockPieces = iConfig.stock * piecesPerBulk;
    const iReorderPieces = iConfig.reorder * piecesPerBulk;

    await prisma.branchProduct.upsert({
      where: { branchId_productId: { branchId: ikejaBranch.id, productId: prod.id } },
      update: {},
      create: {
        branchId: ikejaBranch.id,
        productId: prod.id,
        sellingPrice: iConfig.price,
        piecePrice: iConfig.piecePrice,
        currentStock: iStockPieces,
        reorderLevel: iReorderPieces,
      },
    });

    const existingMovementIkeja = await prisma.inventoryMovement.findFirst({
      where: { branchId: ikejaBranch.id, productId: prod.id, type: "OPENING_STOCK" },
    });
    if (!existingMovementIkeja) {
      await prisma.inventoryMovement.create({
        data: {
          branchId: ikejaBranch.id,
          productId: prod.id,
          type: "OPENING_STOCK",
          quantity: iStockPieces,
          reason: "Initial physical inventory audit baseline",
          createdBy: ownerEmp.id,
        },
      });
    }
  }
  console.log("✓ Branch products and opening inventory movements created");

  // 7. Customers
  const customers = [
    { name: "ABC Lounge & Bar", phone: "08034567890", address: "14 Isaac John St, GRA Ikeja", creditLimit: 500000 },
    { name: "De Palms Restaurant", phone: "08023456781", address: "22 Commercial Ave, Yaba", creditLimit: 300000 },
    { name: "Apex Chillout Club", phone: "08098765432", address: "55 Ogunlana Drive, Surulere", creditLimit: 400000 },
  ];

  for (const c of customers) {
    const existing = await prisma.customer.findFirst({ where: { name: c.name } });
    if (!existing) {
      await prisma.customer.create({ data: c });
    }
  }
  console.log("✓ Baseline regular customers seeded");

  console.log("\n🚀 Database seed completed successfully!");
}

async function main() {
  const password = process.env.DEMO_PASSWORD;
  const isDemoDatabase = (value) => value && /_(demo|test)$/.test(new URL(value).pathname);
  if (process.env.NODE_ENV === "production" || process.env.ALLOW_DEMO_SEED !== "1" ||
      !isDemoDatabase(process.env.DATABASE_URL) || !isDemoDatabase(process.env.DIRECT_URL)) {
    throw new Error("Demo seed requires ALLOW_DEMO_SEED=1 and a disposable database ending in _demo or _test.");
  }
  if (!password || password.length < 14 || Buffer.byteLength(password) > 72) {
    throw new Error("Set a DEMO_PASSWORD (14 characters minimum, 72 bytes maximum).");
  }
  await db.$transaction((tx) => seed(tx, password), { timeout: 60_000 });
}

main()
  .catch((e) => {
    console.error("❌ Seed failed:", e);
    process.exitCode = 1;
  })
  .finally(async () => {
    await db.$disconnect();
  });
