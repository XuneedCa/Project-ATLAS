import { NextResponse } from "next/server";
import { ensureDatabaseSeeded, ensureTodayCircuit, parseAcademicWhitelist } from "@/lib/bootstrap";
import { prisma } from "@/lib/prisma";
import { getProviderStatusesAsync, getPublishedModelCatalog } from "@/lib/providers";
import { authenticateUser, serializeUser, verifyAdminRequest } from "@/lib/security";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  try {
    await ensureDatabaseSeeded();

    const [
      domains,
      catalog,
      providers,
      totalUsers,
      totalRequests,
      tokenAgg,
      likes,
      dislikes,
      circuit,
      authRes,
    ] = await Promise.all([
      prisma.allowedDomain.findMany({
        where: { isActive: true },
        orderBy: { createdAt: "asc" },
        select: { domain: true },
      }),
      getPublishedModelCatalog(),
      getProviderStatusesAsync(),
      prisma.user.count(),
      prisma.usageLog.count({ where: { status: { in: ["SUCCESS", "BLOCKED"] } } }),
      prisma.usageLog.aggregate({ _sum: { tokens: true } }),
      prisma.usageLog.count({ where: { feedback: "LIKE" } }),
      prisma.usageLog.count({ where: { feedback: "DISLIKE" } }),
      ensureTodayCircuit(),
      authenticateUser(request),
    ]);

    const academicWhitelist = parseAcademicWhitelist(circuit.academicWhitelist);

    return NextResponse.json({
      allowedDomains: domains.map((d) => d.domain),
      models: catalog.models,
      modelErrors: catalog.errors,
      syncedAt: catalog.syncedAt,
      providers,
      publicStats: {
        totalUsers,
        totalRequests,
        totalTokens: tokenAgg._sum.tokens ?? 0,
        likes,
        dislikes,
      },
      currentUser: "user" in authRes ? serializeUser(authRes.user) : null,
      isAdmin: verifyAdminRequest(request),
      academicWhitelistCount: academicWhitelist.length,
    });
  } catch (err) {
    console.error("[ATLAS Bootstrap Error]", err);
    return NextResponse.json({ error: "初始化数据加载失败" }, { status: 500 });
  }
}
