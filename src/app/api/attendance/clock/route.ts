import { NextResponse } from "next/server";
import { z } from "zod";
import { getCurrentUser } from "@/lib/auth";
import { db } from "@/lib/db";
import { AuthorizationError, BranchAccessError, requireBranchAccess, requirePermission } from "@/lib/permissions";
import { evaluateShiftStatus, calculateShiftDuration, getNormalizedWorkDate } from "@/lib/attendance";
import { formatTimeOnly } from "@/lib/format";

const clockActionSchema = z.object({ action: z.enum(["CLOCK_IN", "CLOCK_OUT"]) });

class ClockError extends Error {}

export async function POST(request: Request) {
  try {
    const user = await getCurrentUser();
    if (!user) return NextResponse.json({ error: "Unauthorized session." }, { status: 401 });
    await requirePermission(user.id, "attendance.clock");
    const { action } = clockActionSchema.parse(await request.json());
    const now = new Date();
    const workDate = getNormalizedWorkDate(now);

    const record = await db.$transaction(async (tx) => {
      let existing = await tx.attendance.findUnique({
        where: { employeeId_workDate: { employeeId: user.employeeId, workDate } },
      });
      if (existing) {
        await tx.$queryRaw`SELECT "id" FROM "Attendance" WHERE "id" = ${existing.id} FOR UPDATE`;
        existing = await tx.attendance.findUniqueOrThrow({ where: { id: existing.id } });
      }

      const isClockIn = action === "CLOCK_IN";
      const hasClockIn = existing && existing.source !== "MANUAL_REQUEST";
      if (isClockIn && hasClockIn) throw new ClockError(`Already clocked in today at ${formatTimeOnly(existing.clockIn)}.`);
      if (!isClockIn && !hasClockIn) throw new ClockError("No clock-in record found for today. Clock in first.");
      if (!isClockIn && existing?.clockOut) throw new ClockError(`Already clocked out at ${formatTimeOnly(existing.clockOut)}.`);

      let updated;
      if (isClockIn) {
        // A provisional correction belongs to its original branch until reviewed.
        const branchId = existing?.branchId ?? user.activeBranchId;
        await requireBranchAccess(user.id, branchId, tx);
        const policy = await tx.branch.findUniqueOrThrow({ where: { id: branchId } });
        const data = { clockIn: now, status: evaluateShiftStatus(now, policy), source: "WEB" };
        updated = existing
          ? await tx.attendance.update({ where: { id: existing.id }, data })
          : await tx.attendance.create({ data: { ...data, employeeId: user.employeeId, branchId, workDate } });
      } else {
        updated = await tx.attendance.update({ where: { id: existing.id }, data: { clockOut: now } });
      }

      await tx.auditLog.create({ data: {
        action: isClockIn ? "ATTENDANCE_CLOCK_IN" : "ATTENDANCE_CLOCK_OUT",
        userId: user.id,
        branchId: updated.branchId,
        entityType: "ATTENDANCE",
        entityId: updated.id,
        description: `${user.employeeName} clocked ${isClockIn ? "in" : "out"} at ${formatTimeOnly(now)}.`,
      } });
      return updated;
    }, { isolationLevel: "ReadCommitted" });

    return NextResponse.json({ success: true, action, record: {
      id: record.id, clockIn: record.clockIn, clockOut: record.clockOut, status: record.status,
      durationMinutes: calculateShiftDuration(record.clockIn, record.clockOut),
    } });
  } catch (error) {
    if (error instanceof AuthorizationError || error instanceof BranchAccessError) {
      return NextResponse.json({ error: error.message }, { status: 403 });
    }
    if (error instanceof ClockError) return NextResponse.json({ error: error.message }, { status: 400 });
    if (error instanceof z.ZodError || error instanceof SyntaxError) {
      return NextResponse.json({ error: "Invalid clock action." }, { status: 400 });
    }
    if ((error as { code?: string }).code === "P2002") {
      return NextResponse.json({ error: "Attendance just changed. Reload and try again." }, { status: 409 });
    }
    console.error("Attendance clock exception:", error);
    return NextResponse.json({ error: "Failed to process attendance clock action." }, { status: 500 });
  }
}
