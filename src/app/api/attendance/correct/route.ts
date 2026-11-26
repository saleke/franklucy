import { NextResponse } from "next/server";
import { ZodError } from "zod";
import { getCurrentUser } from "@/lib/auth";
import { AuthorizationError, BranchAccessError } from "@/lib/permissions";
import { AttendanceCorrectionError, requestAttendanceCorrection, reviewAttendanceCorrection } from "@/modules/attendance/correction.service";

export async function POST(request: Request) {
  try {
    const user = await getCurrentUser();
    if (!user) return NextResponse.json({ error: "Unauthorized session." }, { status: 401 });
    const body = await request.json();
    const context = { userId: user.id, employeeId: user.employeeId, activeBranchId: user.activeBranchId };
    const isReview = body && typeof body === "object" && "correctionId" in body;
    const correction = isReview ? await reviewAttendanceCorrection(body, context) : await requestAttendanceCorrection(body, context);
    return NextResponse.json({ success: true, correction }, { status: isReview ? 200 : 201 });
  } catch (error) {
    if (error instanceof AttendanceCorrectionError) return NextResponse.json({ error: error.message }, { status: error.status });
    if (error instanceof AuthorizationError || error instanceof BranchAccessError) {
      return NextResponse.json({ error: error.message }, { status: 403 });
    }
    if (error instanceof ZodError || error instanceof SyntaxError) {
      return NextResponse.json({ error: "Invalid correction details." }, { status: 400 });
    }
    if ((error as { code?: string }).code === "P2002") {
      return NextResponse.json({ error: "Attendance just changed. Reload and try again." }, { status: 409 });
    }
    console.error("Attendance correction exception:", error);
    return NextResponse.json({ error: "Failed to process attendance correction." }, { status: 500 });
  }
}
