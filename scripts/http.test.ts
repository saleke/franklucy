import "./test-database.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { createServer } from "node:net";
import { test } from "node:test";
import bcrypt from "bcryptjs";
import { initializeRoles } from "../prisma/roles.js";
import { db } from "../src/lib/db";

async function startTestServer(envOverrides: Partial<Pick<NodeJS.ProcessEnv, "AUTH_SECRET" | "DATABASE_URL" | "DIRECT_URL">> = {}) {
  assert.ok(existsSync(".next/BUILD_ID"), "Run npm run build before the HTTP tests.");
  const listener = createServer();
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const address = listener.address();
  assert.ok(address && typeof address !== "string");
  const { port } = address;
  await new Promise<void>((resolve, reject) => listener.close((error) => error ? reject(error) : resolve()));

  const child = spawn(process.execPath, ["node_modules/next/dist/bin/next", "start", "-H", "127.0.0.1", "-p", String(port)], {
    env: {
      ...process.env, NODE_ENV: "production", AUTH_SECRET: randomBytes(32).toString("hex"),
      NEXT_TELEMETRY_DISABLED: "1", ...envOverrides,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const stop = async () => {
    if (child.exitCode !== null || child.signalCode !== null || !child.pid) return;
    const closed = once(child, "close");
    child.kill();
    await closed;
  };
  let messages = "";
  child.stderr.on("data", (data) => { messages += String(data); });
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Next.js did not start: ${messages}`)), 15_000);
      const complete = (error?: Error) => {
        clearTimeout(timer);
        if (error) reject(error);
        else resolve();
      };
      child.once("error", complete);
      child.once("exit", (code) => complete(new Error(`Next.js exited with ${code}: ${messages}`)));
      child.stdout.on("data", (data) => {
        messages += String(data);
        if (messages.includes("Ready in")) complete();
      });
    });
    return { origin: `http://127.0.0.1:${port}`, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

function testClient(origin: string) {
  let cookie: string | undefined;
  let expires: string | undefined;
  let attributes: string[] = [];

  async function request(path: string, body?: object, idempotencyKey?: string) {
    const headers = new Headers();
    if (cookie) headers.set("Cookie", cookie);
    if (body) headers.set("Content-Type", "application/json");
    if (idempotencyKey) headers.set("Idempotency-Key", idempotencyKey);
    const response = await fetch(origin + path, {
      method: body ? "POST" : "GET", headers, body: body ? JSON.stringify(body) : undefined,
      redirect: "manual", signal: AbortSignal.timeout(10_000),
    });
    const sessionCookie = response.headers.getSetCookie().find((value) => value.startsWith("franklucy_session="));
    if (sessionCookie) {
      [cookie, ...attributes] = sessionCookie.split(";").map((part) => part.trim());
      expires = attributes.find((attribute) => attribute.startsWith("Expires="))?.slice("Expires=".length);
    }
    return response;
  }

  async function json(path: string, body?: object, idempotencyKey?: string) {
    const response = await request(path, body, idempotencyKey);
    const text = await response.text();
    assert.ok(response.ok, `${path}: ${response.status} ${text.slice(0, 250)}`);
    return JSON.parse(text);
  }

  async function signIn(email: string, password: string) {
    await json("/api/auth/login", { email, password });
    assert.ok(cookie, "Sign-in should establish a session");
    assert.ok(attributes.includes("HttpOnly"));
    assert.ok(attributes.includes("Secure"));
    assert.ok(attributes.includes("SameSite=lax") || attributes.includes("SameSite=Lax"));
    assert.ok(Date.parse(expires ?? "") > Date.now(), "Session cookie must have a future expiry");
  }

  return { request, json, signIn, expires: () => expires };
}

test("production sign-in, branch operations and drawer reporting through HTTP", { timeout: 45_000 }, async (t) => {
  t.after(() => db.$disconnect());
  const { OWNER: ownerRole } = await db.$transaction(initializeRoles);
  const suffix = randomUUID().slice(0, 8);
  const home = await db.branch.create({ data: { name: "HTTP Test Home", code: `H${suffix}` } });
  const ownerEmail = `http-owner-${suffix}@example.test`;
  const password = randomBytes(24).toString("hex");
  await db.user.create({ data: {
    email: ownerEmail, passwordHash: await bcrypt.hash(password, 4), roles: { create: { roleId: ownerRole.id } },
    employee: { create: {
      employeeNumber: `HTTP-${suffix}`, firstName: "Test", lastName: "Owner",
      branchAssignments: { create: { branchId: home.id, startDate: new Date(0) } },
    } },
  } });

  const server = await startTestServer();
  t.after(server.stop);
  const owner = testClient(server.origin);
  assert.equal((await owner.request("/api/customers")).status, 401);
  const signup = await owner.request("/signup");
  assert.equal(signup.status, 200);
  assert.match(await signup.text(), /Staff accounts are created by a FrankLucy administrator/);
  const registration = await owner.request("/api/auth/register", {});
  assert.equal(registration.status, 410);
  assert.match((await registration.json()).error, /Self-service signup is closed/);

  const invalidLogin = await fetch(`${server.origin}/api/auth/login`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: "null",
  });
  assert.equal(invalidLogin.status, 400);
  const unknownAccount = await owner.request("/api/auth/login", { email: `unknown-${suffix}@example.test`, password });
  assert.equal(unknownAccount.status, 401);
  await owner.signIn(ownerEmail, password);

  const { branch } = await owner.json("/api/settings/branches", { name: "HTTP Test Counter", code: `C${suffix}` });
  const { product } = await owner.json("/api/settings/products", {
    sku: `HTTP-${suffix}`, name: "Test Beverage", piecesPerBulk: 24, defaultPrice: "100", defaultPiecePrice: "5",
  });
  const productId: string = product.id;
  const branchId: string = branch.id;
  await owner.json("/api/inventory/receive", { branchId, items: [{ productId, quantity: 3 }] });
  await owner.json("/api/inventory/damage", { branchId, productId, quantity: 1, unitType: "PIECE", reason: "Damaged bottle" });
  const stock = await db.branchProduct.findMany({ where: { productId } });
  assert.equal(stock.find((row) => row.branchId === home.id)?.currentStock, 0);
  assert.equal(stock.find((row) => row.branchId === branchId)?.currentStock, 71);

  const staffPassword = randomBytes(24).toString("hex");
  const cashierEmail = `http-cashier-${suffix}@example.test`;
  const stockkeeperEmail = `http-stock-${suffix}@example.test`;
  await owner.json("/api/settings/employees", {
    firstName: "Test", lastName: "Cashier", email: cashierEmail, password: staffPassword, roleName: "CASHIER", branchId,
  });
  await owner.json("/api/settings/employees", {
    firstName: "Test", lastName: "Stockkeeper", email: stockkeeperEmail, password: staffPassword, roleName: "STOCKKEEPER", branchId,
  });
  const stockkeeper = testClient(server.origin);
  await stockkeeper.signIn(stockkeeperEmail, staffPassword);
  assert.equal((await stockkeeper.request("/api/customers")).status, 403);
  assert.equal((await stockkeeper.request(`/api/transfers?branchId=${home.id}`)).status, 403);

  const ownerExpiry = owner.expires();
  await owner.json("/api/auth/switch-branch", { branchId });
  assert.equal(owner.expires(), ownerExpiry, "Switching branches must not extend the session");

  const cashier = testClient(server.origin);
  await cashier.signIn(cashierEmail, staffPassword);
  assert.equal((await cashier.request("/api/reconciliation")).status, 403);
  const { session: drawer } = await cashier.json("/api/cash-session", { openingCash: "100" });
  const order = {
    branchId, items: [{ productId, quantity: 1 }, { productId, quantity: 1, unitType: "PIECE" }],
    payment: { method: "CASH", amount: "105", settlementType: "FULL" },
  };
  const orderKey = randomUUID();
  const sale = await cashier.json("/api/sales/complete", order, orderKey);
  assert.deepEqual(await cashier.json("/api/sales/complete", order, orderKey), sale);
  assert.equal((await cashier.request(`/sales/${sale.saleId}/invoice`)).status, 200);

  const customer = await cashier.json("/api/customers", { name: "Test Receivables", creditLimit: 500 });
  const creditSale = await cashier.json("/api/sales/complete", {
    branchId, customerId: customer.id, items: [{ productId, quantity: 1 }],
    payment: { method: "CASH", amount: "0", settlementType: "CREDIT" },
  }, randomUUID());
  await db.sale.update({ where: { id: creditSale.saleId }, data: { createdAt: new Date(Date.now() - 86_400_000) } });
  const payment = { branchId, amount: "30", method: "CASH" };
  const paymentPath = `/api/customers/${customer.id}/payments`;
  const paymentKey = randomUUID();
  const repayment = await cashier.json(paymentPath, payment, paymentKey);
  assert.equal(repayment.customer.newOutstanding, 70);
  assert.deepEqual(await cashier.json(paymentPath, payment, paymentKey), repayment);
  await cashier.json("/api/cash-session/payout", {
    sessionId: drawer.id, amount: "10", category: "SUPPLIES", reason: "Verification expense",
  });

  const { sessions } = await owner.json("/api/reconciliation?window=all");
  assert.equal(sessions.find((session) => session.id === drawer.id)?.expectedCash, "225");
  const today = await owner.request(`/today?branchId=${branchId}`);
  assert.equal(today.status, 200);
  const dashboard = await today.text();
  assert.match(dashboard, /Expected Cash in Open Drawers/);
  assert.match(dashboard, /₦225/);
  assert.match(dashboard, /₦135/, "Today's collections include the repayment on yesterday's invoice");
  const { session: closed } = await cashier.json("/api/cash-session/close", {
    sessionId: drawer.id, declaredCash: "225", declaredTransfer: "0",
  });
  assert.equal(closed.cashVariance, "0");
  await cashier.json("/api/auth/logout", {});
  assert.equal((await cashier.request("/api/customers")).status, 401);
});

test("sign-in returns 503 when runtime setup is incomplete", { timeout: 30_000 }, async (t) => {
  const unmigrated = new URL(process.env.DATABASE_URL);
  unmigrated.searchParams.set("schema", `unmigrated_${randomUUID().replaceAll("-", "")}`);
  const cases = [
    { name: "missing signing secret", env: { AUTH_SECRET: "" } },
    { name: "missing database URL", env: { DATABASE_URL: "", DIRECT_URL: "" } },
    { name: "unmigrated database schema", env: { DATABASE_URL: unmigrated.href, DIRECT_URL: unmigrated.href } },
  ];

  for (const { name, env } of cases) {
    await t.test(name, async (caseContext) => {
      const server = await startTestServer(env);
      caseContext.after(server.stop);
      const response = await testClient(server.origin).request("/api/auth/login", {
        email: "setup-check@example.test", password: "fixture-password",
      });
      assert.equal(response.status, 503);
      assert.match((await response.json()).error, /Sign-in is temporarily unavailable/);
      assert.equal(response.headers.has("set-cookie"), false);
    });
  }
});
