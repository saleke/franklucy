import { NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { AuthConfigurationError, validateSessionConfiguration, verifyPassword, setSessionCookie } from "@/lib/auth";

const DATABASE_UNAVAILABLE_CODES = new Set(["P1017", "P2021", "P2022", "P2024", "P2037"]);
const SIGN_IN_UNAVAILABLE = "Sign-in is temporarily unavailable. Contact your FrankLucy administrator.";

export async function POST(request: Request) {
  try {
    const body = await request.json().catch(() => null);
    const { email, password } = body ?? {};

    if (typeof email !== "string" || !email.trim() || email.length > 320 ||
        typeof password !== "string" || !password || Buffer.byteLength(password) > 72) {
      return NextResponse.json(
        { error: "Email and password are required." },
        { status: 400 }
      );
    }

    validateSessionConfiguration();
    const lookup = email.toLowerCase().trim();
    const user = await db.user.findFirst({
      where: {
        OR: [
          { email: lookup },
          { username: lookup }
        ]
      },
      include: {
        employee: {
          include: {
            branchAssignments: {
              where: { endDate: null, startDate: { lte: new Date() }, branch: { status: "ACTIVE" } },
              orderBy: { startDate: "desc" },
            },
          },
        },
        roles: {
          include: { role: true },
        },
      },
    });

    if (!user || user.status !== "ACTIVE" || user.employee?.status !== "ACTIVE" || user.roles.length === 0) {
      return NextResponse.json(
        { error: "Invalid email or password." },
        { status: 401 }
      );
    }

    const passwordValid = await verifyPassword(password, user.passwordHash);
    if (!passwordValid) {
      return NextResponse.json(
        { error: "Invalid email or password." },
        { status: 401 }
      );
    }

    // Determine initial branch
    let initialBranchId: string | undefined = user.employee?.branchAssignments?.[0]?.branchId;

    if (!initialBranchId) {
      const isOwner = user.roles.some((r) => r.role.name === "OWNER");
      if (isOwner) {
        const firstBranch = await db.branch.findFirst({
          where: { status: "ACTIVE" },
          orderBy: { createdAt: "asc" },
        });
        initialBranchId = firstBranch?.id;
      }
    }

    if (!initialBranchId) {
      return NextResponse.json({ error: "Your account has no active branch. Contact your administrator." }, { status: 403 });
    }

    // Record login audit
    await db.auditLog.create({
      data: {
        action: "USER_LOGGED_IN",
        userId: user.id,
        branchId: initialBranchId,
        entityType: "USER",
        entityId: user.id,
        description: `User ${user.email} authenticated successfully`,
      },
    });

    await setSessionCookie(user.id, initialBranchId);

    return NextResponse.json({
      success: true,
      user: {
        id: user.id,
        email: user.email,
        name: user.employee
          ? `${user.employee.firstName} ${user.employee.lastName}`
          : user.email,
        role: user.roles[0]?.role.name || "CASHIER",
      },
    });
  } catch (error) {
    console.error("Login API error:", error);
    const isUnavailable = error instanceof AuthConfigurationError ||
      error instanceof Prisma.PrismaClientInitializationError ||
      (error instanceof Prisma.PrismaClientKnownRequestError && DATABASE_UNAVAILABLE_CODES.has(error.code));
    return NextResponse.json({ error: SIGN_IN_UNAVAILABLE }, { status: isUnavailable ? 503 : 500 });
  }
}
