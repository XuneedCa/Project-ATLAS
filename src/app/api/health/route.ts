import { NextResponse } from "next/server";
import { ensureDatabaseSeeded } from "@/lib/bootstrap";
import { prisma } from "@/lib/prisma";
import { getProviderStatusesAsync } from "@/lib/providers";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    await prisma.$queryRaw`SELECT 1`;
    await ensureDatabaseSeeded();
    return NextResponse.json({
      ok: true,
      db: "connected",
      providers: await getProviderStatusesAsync(),
    });
  } catch (err) {
    return NextResponse.json(
      { ok: false, db: "error", detail: String(err) },
      { status: 500 }
    );
  }
}
