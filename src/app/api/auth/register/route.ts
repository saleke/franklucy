import { NextResponse } from "next/server";

export async function POST() {
  return NextResponse.json(
    { error: "Self-service signup is closed. Contact your FrankLucy administrator for an account." },
    { status: 410 },
  );
}
