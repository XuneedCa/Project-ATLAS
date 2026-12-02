/**
 * ATLAS 回答好坏评价与误报申诉人工审核队列 API (/api/appeal)
 * 核心规则：
 * 1. 正常回答评价：更新 UsageLog.feedback，用于计算 IB CAS 结项报告中的“同学满意度”
 * 2. 拦截提示提交误报审核：仅在同学主动点击确认时，将单条问题写入 AppealQueue
 * 3. 管理员裁决（平反 / 驳回）：
 *    - 平反 (APPROVE / APPROVED)：恢复该同学违规计数，可选将学科词汇加入【学术免审白名单】
 *    - 阅后即焚（Red Line #3）：无论平反或驳回，裁决完成后立即将 promptSnippet 置为 null
 */

import { NextResponse } from "next/server";
import { ensureDatabaseSeeded, ensureTodayCircuit, parseAcademicWhitelist } from "@/lib/bootstrap";
import { prisma } from "@/lib/prisma";
import { checkRateLimit } from "@/lib/rate-limit";
import { authenticateUser, verifyAdminRequest } from "@/lib/security";
import { getTodayDateStringUTC8 } from "@/lib/time";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  try {
    await ensureDatabaseSeeded();
    const body = (await request.json()) as Record<string, unknown>;
    const action = String(body.action || "").trim();

    // 动作 1：正常回答的评价（需校验会话与记录归属）
    if (action === "RATE_RESPONSE") {
      const authRes = await authenticateUser(request);
      if ("error" in authRes) {
        return NextResponse.json({ error: authRes.error }, { status: authRes.status });
      }
      const rateLimit = checkRateLimit(`appeal:rate:${authRes.user.id}`, 20, 60_000);
      if (!rateLimit.allowed) {
        return NextResponse.json(
          { error: "操作过于频繁，请稍后再试" },
          { status: 429, headers: { "Retry-After": String(rateLimit.retryAfterSeconds) } }
        );
      }

      const logId = String(body.logId || "").trim();
      const rating = String(body.rating || "").toUpperCase() === "LIKE" ? "LIKE" : "DISLIKE";

      const targetLog = await prisma.usageLog.findFirst({
        where: { id: logId, userId: authRes.user.id },
      });
      if (!targetLog) {
        return NextResponse.json({ error: "未找到对应的调用记录" }, { status: 404 });
      }

      const updated = await prisma.usageLog.update({
        where: { id: targetLog.id },
        data: { feedback: rating },
      });

      return NextResponse.json({ ok: true, logId: updated.id, feedback: updated.feedback });
    }

    // 动作 2：同学主动点击申诉误判（唯一进入人工审核队列的入口）
    if (action === "SUBMIT_APPEAL") {
      const authRes = await authenticateUser(request);
      if ("error" in authRes) {
        return NextResponse.json({ error: authRes.error }, { status: authRes.status });
      }
      const rateLimit = checkRateLimit(`appeal:submit:${authRes.user.id}`, 20, 60_000);
      if (!rateLimit.allowed) {
        return NextResponse.json(
          { error: "申诉提交过于频繁，请稍后再试" },
          { status: 429, headers: { "Retry-After": String(rateLimit.retryAfterSeconds) } }
        );
      }

      const logId = String(body.logId || "").trim();
      const promptSnippet = String(body.promptSnippet || "").trim().slice(0, 500);
      const studentNote =
        String(body.studentNote || "").trim().slice(0, 300) || "正常 IB 课业探讨误报申诉";

      if (!logId || !promptSnippet) {
        return NextResponse.json({ error: "缺少申诉记录标识或提问片段" }, { status: 400 });
      }

      const targetLog = await prisma.usageLog.findFirst({
        where: { id: logId, userId: authRes.user.id, status: "BLOCKED" },
      });
      if (!targetLog) {
        return NextResponse.json({ error: "未找到对应的拦截记录" }, { status: 404 });
      }

      const existingAppeal = await prisma.appealQueue.findUnique({
        where: { usageLogId: targetLog.id },
      });
      if (existingAppeal) {
        return NextResponse.json({ error: "该条记录已提交过申诉，请勿重复提交" }, { status: 409 });
      }

      const newAppeal = await prisma.appealQueue.create({
        data: {
          userId: authRes.user.id,
          usageLogId: targetLog.id,
          promptSnippet,
          studentNote,
          blockCategory: targetLog.blockCategory || "POLITICS",
          status: "PENDING",
        },
      });

      return NextResponse.json({
        ok: true,
        appealId: newAppeal.id,
        message: "已提交至管理员人工审核队列，核实误报后将自动为您消除违规记录。",
      });
    }

    // 动作 3：管理员后台人工裁决（误报平反 / 维持原判 + 审完即焚清空原文）
    if (action === "ADMIN_RESOLVE") {
      if (!verifyAdminRequest(request)) {
        return NextResponse.json({ error: "请先使用管理员口令解锁后台" }, { status: 401 });
      }

      const appealId = String(body.appealId || "").trim();
      const rawDecision = String(body.decision || "").toUpperCase();
      const decision =
        rawDecision === "APPROVE" || rawDecision === "APPROVED" ? "APPROVED" : "REJECTED";
      const whitelistTerm = String(body.whitelistTerm || "").trim().slice(0, 60);
      const adminComment = body.adminComment ? String(body.adminComment).trim().slice(0, 300) : null;

      const appeal = await prisma.appealQueue.findUnique({ where: { id: appealId } });
      if (!appeal) {
        return NextResponse.json({ error: "未找到该申诉单" }, { status: 404 });
      }
      if (appeal.status !== "PENDING") {
        return NextResponse.json({ error: "该申诉单已处理完毕" }, { status: 400 });
      }

      const today = getTodayDateStringUTC8();
      await ensureTodayCircuit(today);
      const strikeLimit = Math.max(1, Number(process.env.USER_DAILY_STRIKE_LIMIT || 3));

      const result = await prisma.$transaction(async (tx) => {
        // 阅后即焚（Red Line #3）：无论通过或驳回，立即将 promptSnippet 置为 null
        const resolved = await tx.appealQueue.update({
          where: { id: appeal.id },
          data: {
            status: decision,
            promptSnippet: null,
            adminComment,
            reviewedAt: new Date(),
          },
        });

        if (decision === "APPROVED") {
          const user = await tx.user.findUnique({ where: { id: appeal.userId } });
          if (user) {
            const nextStrikes = Math.max(0, user.strikeCountToday - 1);
            await tx.user.update({
              where: { id: user.id },
              data: {
                strikeCountToday: nextStrikes,
                ...(user.status === "FROZEN" && nextStrikes < strikeLimit
                  ? { status: "ACTIVE", frozenUntil: null }
                  : {}),
              },
            });
          }

          if (whitelistTerm) {
            const circuit = await tx.dailyCircuit.findUniqueOrThrow({ where: { date: today } });
            const list = parseAcademicWhitelist(circuit.academicWhitelist);
            if (!list.includes(whitelistTerm)) {
              list.push(whitelistTerm);
              await tx.dailyCircuit.update({
                where: { date: today },
                data: { academicWhitelist: JSON.stringify(list) },
              });
            }
          }
        }

        const latestCircuit = await tx.dailyCircuit.findUniqueOrThrow({ where: { date: today } });
        return {
          appeal: resolved,
          academicWhitelist: parseAcademicWhitelist(latestCircuit.academicWhitelist),
        };
      });

      return NextResponse.json({
        ok: true,
        appealId: result.appeal.id,
        status: result.appeal.status,
        purgedSnippet: result.appeal.promptSnippet === null,
        academicWhitelist: result.academicWhitelist,
      });
    }

    return NextResponse.json({ error: "未知评价或申诉操作" }, { status: 400 });
  } catch (err) {
    console.error("[ATLAS Appeal Error]", err);
    return NextResponse.json({ error: "评价与申诉接口异常" }, { status: 500 });
  }
}
