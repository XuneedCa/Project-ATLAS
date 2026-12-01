import { NextResponse } from "next/server";
import { ensureDatabaseSeeded } from "@/lib/bootstrap";
import { prisma } from "@/lib/prisma";
import { verifyAdminRequest } from "@/lib/security";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  await ensureDatabaseSeeded();
  if (!verifyAdminRequest(request)) {
    return NextResponse.json({ error: "需要管理员身份验证" }, { status: 401 });
  }

  const [totalUsers, totalRequests, blockedRequests, tokenAgg, likes, dislikes, providerCounts] =
    await Promise.all([
      prisma.user.count(),
      prisma.usageLog.count({ where: { status: { in: ["SUCCESS", "BLOCKED"] } } }),
      prisma.usageLog.count({ where: { status: "BLOCKED" } }),
      prisma.usageLog.aggregate({ _sum: { tokens: true } }),
      prisma.usageLog.count({ where: { feedback: "LIKE" } }),
      prisma.usageLog.count({ where: { feedback: "DISLIKE" } }),
      prisma.usageLog.groupBy({
        by: ["provider"],
        _count: { _all: true },
        _sum: { tokens: true },
      }),
    ]);

  const totalFeedback = likes + dislikes;
  const satPct = totalFeedback > 0 ? ((likes / totalFeedback) * 100).toFixed(1) + "%" : "N/A";

  const rows: Array<Array<string | number>> = [
    ["指标编号", "指标名称", "数值", "合规备注"],
    ["CAS_01", "已绑定校内同学数", totalUsers, "白名单邮箱与邀请码一对一绑定"],
    ["CAS_02", "累计学术问答次数", totalRequests, "零聊天正文留存"],
    ["CAS_03", "安全拦截次数", blockedRequests, "违规原文未落盘"],
    ["CAS_04", "累计处理 Tokens", tokenAgg._sum.tokens ?? 0, "多供应商合计"],
    ["CAS_05", "同学好评率", satPct, `有帮助 ${likes} 次 / 不太行 ${dislikes} 次`],
  ];

  for (const p of providerCounts) {
    rows.push([
      `PROVIDER_${p.provider.toUpperCase()}`,
      `供应商调用次数 (${p.provider})`,
      p._count._all,
      `消耗 Tokens: ${p._sum.tokens ?? 0}`,
    ]);
  }

  const csvString = rows
    .map((r) => r.map((cell) => `"${String(cell).replace(/"/g, '""')}"`).join(","))
    .join("\n");

  return new Response("\uFEFF" + csvString, {
    status: 200,
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": 'attachment; filename="ATLAS_IB_CAS_Report.csv"',
      "Cache-Control": "no-store",
    },
  });
}
