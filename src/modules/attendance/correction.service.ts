import { z } from "zod";
import { db } from "@/lib/db";
import { evaluateShiftStatus, getNormalizedWorkDate, parseWorkDate } from "@/lib/attendance";
import { requireBranchAccess, requirePermission } from "@/lib/permissions";

const requestSchema = z.object({
  attendanceId: z.string().min(1).optional(),
  workDate: z.iso.date().optional(),
  correctedClockIn: z.iso.datetime({ offset: true }).optional(),
  reason: z.string().trim().min(3).max(500),
});

const reviewSchema = z.object({
  correctionId: z.string().min(1),
  action: z.enum(["APPROVED", "REJECTED"]),
});

interface AttendanceContext {
  userId: string;
  employeeId: string;
  activeBranchId: string;
}

export class AttendanceCorrectionError extends Error {
  constructor(message: string, public status = 400) {
    super(message);
  }
}

export async function requestAttendanceCorrection(input: unknown, context: AttendanceContext) {
  await requirePermission(context.userId, "attendance.correct");
  const { attendanceId, workDate, correctedClockIn, reason } = requestSchema.parse(input);
  const now = new Date();
  const today = getNormalizedWorkDate(now);
  const corrected = correctedClockIn ? new Date(correctedClockIn) : null;

  return db.$transaction(async (tx) => {
    let attendance = attendanceId ? await tx.attendance.findFirst({
      where: { id: attendanceId, employeeId: context.employeeId },
    }) : null;
    if (attendanceId && !attendance) throw new AttendanceCorrectionError("Attendance record not found.", 404);

    const date = workDate ? parseWorkDate(workDate) : attendance?.workDate ?? today;
    if (attendance && attendance.workDate.getTime() !== date.getTime()) {
      throw new AttendanceCorrectionError("The selected date does not match the attendance record.");
    }
    if (date > today || (corrected && (corrected > now || getNormalizedWorkDate(corrected).getTime() !== date.getTime()))) {
      throw new AttendanceCorrectionError("Enter a clock-in time on the selected work date that is not in the future.");
    }

    if (!attendance) attendance = await tx.attendance.findUnique({
      where: { employeeId_workDate: { employeeId: context.employeeId, workDate: date } },
    });
    const branchId = attendance?.branchId ?? context.activeBranchId;
    await requireBranchAccess(context.userId, branchId, tx, attendance !== null);

    if (!attendance) {
      if (!corrected) throw new AttendanceCorrectionError("Enter the actual clock-in time for a missed shift.");
      attendance = await tx.attendance.create({ data: {
        branchId, employeeId: context.employeeId, workDate: date, clockIn: corrected,
        status: "INCOMPLETE", source: "MANUAL_REQUEST",
      } });
    }

    await tx.$queryRaw`SELECT "id" FROM "Attendance" WHERE "id" = ${attendance.id} FOR UPDATE`;
    attendance = await tx.attendance.findUniqueOrThrow({ where: { id: attendance.id } });
    if (attendance.source === "MANUAL_REQUEST" && !corrected) {
      throw new AttendanceCorrectionError("Enter the actual clock-in time for a missed shift.");
    }
    if (corrected && attendance.clockOut && corrected > attendance.clockOut) {
      throw new AttendanceCorrectionError("Corrected clock-in must be before clock-out.");
    }
    if (await tx.attendanceCorrection.count({ where: { attendanceId: attendance.id, status: "PENDING" } })) {
      throw new AttendanceCorrectionError("This shift already has an attendance correction awaiting review.", 409);
    }
    const correction = await tx.attendanceCorrection.create({ data: {
      attendanceId: attendance.id, reason, requestedBy: context.employeeId,
      originalClockIn: attendance.source === "MANUAL_REQUEST" ? null : attendance.clockIn,
      correctedClockIn: corrected,
    } });
    await tx.auditLog.create({ data: {
      action: "ATTENDANCE_CORRECTION_REQUESTED", userId: context.userId, branchId,
      entityType: "ATTENDANCE_CORRECTION", entityId: correction.id,
      description: `Attendance correction requested for ${date.toISOString().slice(0, 10)}: ${reason}`,
    } });
    return correction;
  }, { isolationLevel: "ReadCommitted" });
}

export async function reviewAttendanceCorrection(input: unknown, context: AttendanceContext) {
  await requirePermission(context.userId, "attendance.correct.approve");
  const { correctionId, action } = reviewSchema.parse(input);

  return db.$transaction(async (tx) => {
    const correction = await tx.attendanceCorrection.findUnique({ where: { id: correctionId } });
    if (!correction) throw new AttendanceCorrectionError("Correction record not found.", 404);

    await tx.$queryRaw`SELECT "id" FROM "Attendance" WHERE "id" = ${correction.attendanceId} FOR UPDATE`;
    const attendance = await tx.attendance.findUniqueOrThrow({
      where: { id: correction.attendanceId }, include: { branch: true },
    });
    await requireBranchAccess(context.userId, attendance.branchId, tx, true);
    const updated = await tx.attendanceCorrection.updateMany({
      where: { id: correctionId, status: "PENDING" }, data: { status: action, approvedBy: context.employeeId },
    });
    if (!updated.count) throw new AttendanceCorrectionError("This correction has already been reviewed.", 409);

    const corrected = correction.correctedClockIn;
    if (action === "APPROVED" && corrected) {
      if (correction.originalClockIn && +correction.originalClockIn !== +attendance.clockIn && attendance.source !== "MANUAL_REQUEST") {
        throw new AttendanceCorrectionError("The original clock-in has changed. Reject this request and request a new correction.", 409);
      }
      if (attendance.clockOut && corrected > attendance.clockOut) {
        throw new AttendanceCorrectionError("Corrected clock-in must be before clock-out.");
      }
      await tx.attendance.update({ where: { id: attendance.id }, data: {
        clockIn: corrected, status: evaluateShiftStatus(corrected, attendance.branch), source: "CORRECTION_APPROVED",
      } });
    }
    await tx.auditLog.create({ data: {
      action: `ATTENDANCE_CORRECTION_${action}`, userId: context.userId, branchId: attendance.branchId,
      entityType: "ATTENDANCE_CORRECTION", entityId: correctionId,
      description: `Attendance adjustment ${action.toLowerCase()}: ${correction.reason}`,
      oldValue: { originalClockIn: correction.originalClockIn?.toISOString() ?? null, status: attendance.status },
      newValue: { action, correctedClockIn: corrected?.toISOString() ?? null, approvedBy: context.employeeId },
    } });
    return tx.attendanceCorrection.findUniqueOrThrow({ where: { id: correctionId } });
  }, { isolationLevel: "ReadCommitted" });
}
