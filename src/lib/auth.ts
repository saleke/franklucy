import bcrypt from "bcryptjs";
import { cookies } from "next/headers";
import { db } from "@/lib/db";
import crypto from "crypto";

const SESSION_COOKIE_NAME = "franklucy_session";
const SESSION_LIFETIME_SECONDS = 7 * 24 * 60 * 60;
// Reject both public defaults from the previous application and its example env file.
const DISABLED_SECRET_HASHES = new Set([
  "acd366911f1fabca9ee5119bc5a116e6907ee2eeec0378c0250849b38f8886fb",
  "d07c38b0c3b478eda5c7caea2cba7824227be84f2f092b9bb06f6925950b7e78",
]);
// Deny the old public demo password even on databases seeded before this release.
const DISABLED_PASSWORD_HASH = "a109e36947ad56de1dca1cc49f0ef8ac9ad9a7b1aa0df41fb3c4cb73c1ff01ea";

interface SessionPayload {
  userId: string;
  branchId?: string;
  expiresAt: number;
}

export class AuthConfigurationError extends Error {}

function getAuthSecret(): string {
  const secret = process.env.AUTH_SECRET?.trim();
  if (!secret || Buffer.byteLength(secret) < 32 ||
      DISABLED_SECRET_HASHES.has(crypto.createHash("sha256").update(secret).digest("hex"))) {
    throw new AuthConfigurationError("Set AUTH_SECRET to a random secret of at least 32 bytes.");
  }
  return secret;
}

export function validateSessionConfiguration(): void {
  getAuthSecret();
}

function sessionSignature(encoded: string): string {
  return crypto.createHmac("sha256", getAuthSecret()).update(encoded).digest("base64url");
}

function verifyAndDecodeToken(token: string): SessionPayload | null {
  const [encoded, signature, ...extra] = token.split(".");
  if (!encoded || !signature || extra.length) return null;

  try {
    const actual = Buffer.from(signature);
    const expected = Buffer.from(sessionSignature(encoded));
    if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) return null;

    const payload = JSON.parse(Buffer.from(encoded, "base64url").toString("utf-8"));
    if (typeof payload?.userId !== "string" || !payload.userId ||
        (payload.branchId !== undefined && typeof payload.branchId !== "string") ||
        !Number.isSafeInteger(payload.expiresAt) || payload.expiresAt <= Date.now()) {
      return null;
    }
    return payload;
  } catch {
    return null;
  }
}

export interface SessionUser {
  id: string;
  email: string;
  role: string;
  employeeId: string;
  employeeName: string;
  employeeNumber: string;
  activeBranchId: string;
  activeBranchName: string;
  activeBranchCode: string;
  isOwner: boolean;
  sessionExpiresAt: number;
  allowedBranches: { id: string; name: string; code: string }[];
}

export async function hashPassword(plain: string): Promise<string> {
  const salt = await bcrypt.genSalt(10);
  return bcrypt.hash(plain, salt);
}

function isDisabledPassword(plain: string): boolean {
  return crypto.createHash("sha256").update(plain).digest("hex") === DISABLED_PASSWORD_HASH;
}

export function isValidNewPassword(plain: unknown): plain is string {
  return typeof plain === "string" && plain.length >= 12 &&
    Buffer.byteLength(plain) <= 72 && !isDisabledPassword(plain);
}

export async function verifyPassword(
  plain: string,
  hash: string
): Promise<boolean> {
  return Buffer.byteLength(plain) <= 72 && !isDisabledPassword(plain) && bcrypt.compare(plain, hash);
}

/**
 * Creates a cryptographically signed session for an authenticated user.
 */
export async function setSessionCookie(
  userId: string,
  preferredBranchId?: string,
  expiresAt = Date.now() + SESSION_LIFETIME_SECONDS * 1000,
) {
  const cookieStore = await cookies();
  const sessionPayload: SessionPayload = {
    userId,
    branchId: preferredBranchId,
    expiresAt,
  };

  const encoded = Buffer.from(JSON.stringify(sessionPayload)).toString("base64url");
  const token = `${encoded}.${sessionSignature(encoded)}`;

  cookieStore.set(SESSION_COOKIE_NAME, token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    expires: new Date(expiresAt),
  });
}

/**
 * Clears session cookie on logout.
 */
export async function clearSessionCookie() {
  const cookieStore = await cookies();
  cookieStore.delete(SESSION_COOKIE_NAME);
}

/**
 * Resolves current authenticated session with fresh database data.
 */
export async function getCurrentUser(): Promise<SessionUser | null> {
  const cookieStore = await cookies();
  const sessionCookie = cookieStore.get(SESSION_COOKIE_NAME);

  if (!sessionCookie?.value) {
    return null;
  }

  const payload = verifyAndDecodeToken(sessionCookie.value);
  if (!payload) return null;

  const user = await db.user.findUnique({
    where: { id: payload.userId, status: "ACTIVE" },
    include: {
      roles: { include: { role: true } },
      employee: {
        include: {
          branchAssignments: {
            where: { endDate: null, startDate: { lte: new Date() }, branch: { status: "ACTIVE" } },
            include: { branch: true },
            orderBy: { startDate: "desc" },
          },
        },
      },
    },
  });

  if (!user?.employee || user.employee.status !== "ACTIVE" || user.roles.length === 0) return null;

  const isOwner = user.roles.some((r) => r.role.name === "OWNER");
  const primaryRole = isOwner ? "OWNER" : user.roles[0].role.name;

  const allowedBranches = isOwner
    ? await db.branch.findMany({
        where: { status: "ACTIVE" },
        select: { id: true, name: true, code: true },
        orderBy: { name: "asc" },
      })
    : Array.from(new Map(user.employee.branchAssignments.map(({ branch }) => [
        branch.id, { id: branch.id, name: branch.name, code: branch.code },
      ])).values());

  if (allowedBranches.length === 0) return null;

  const primaryBranchId = user.employee.branchAssignments[0]?.branchId;
  const activeBranch = allowedBranches.find((branch) => branch.id === payload.branchId)
    ?? allowedBranches.find((branch) => branch.id === primaryBranchId)
    ?? allowedBranches[0];

  return {
    id: user.id,
    email: user.email,
    role: primaryRole,
    isOwner,
    sessionExpiresAt: payload.expiresAt,
    employeeId: user.employee.id,
    employeeName: `${user.employee.firstName} ${user.employee.lastName}`,
    employeeNumber: user.employee.employeeNumber,
    activeBranchId: activeBranch.id,
    activeBranchName: activeBranch.name,
    activeBranchCode: activeBranch.code,
    allowedBranches,
  };
}
