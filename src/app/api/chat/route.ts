/**
 * ATLAS 核心对话与三层安全审核流式网关 (/api/chat)
 * 流程：
 * 1. 校验单设备登录 Session、有效期与账号冻结状态（含 UTC+8 零点自动重置）
 * 2. 检查每分钟 RPM 限流、单日剩余额度与全局每日硬熔断
 * 3. 执行第 1 层（本地高危词库+学术白名单豁免）与第 2 层（前置 AI 语义审核）
 * 4. 若拦截：绝不落盘违规原文，仅累加该账号当日违规次数（满 3 次自动冻结 24 小时），返回带申诉引导的提示
 * 5. 若放行：注入 IB 学术诚信护栏与供应商安全锁，按统一 SSE 协议流式转发至多供应商大模型
 */

import { NextResponse } from "next/server";
import { ensureDatabaseSeeded, ensureTodayCircuit, parseAcademicWhitelist } from "@/lib/bootstrap";
import { CATEGORY_LABELS, runLayer2AISemanticModerator } from "@/lib/moderation";
import { prisma } from "@/lib/prisma";
import {
  type ChatHistoryTurn,
  resolveModelAsync,
  streamChatCompletion,
} from "@/lib/providers";
import { authenticateUser } from "@/lib/security";
import { buildSystemInstruction, computeQuotaPercentage } from "@/lib/settings";
import { getTodayDateStringUTC8 } from "@/lib/time";

export const dynamic = "force-dynamic";

const rpmWindowMap = new Map<string, number[]>();
const activeChatUsers = new Set<string>();
const MAX_HISTORY_TOTAL_CHARS = 12_000;

function sanitizeHistory(rawHistory: unknown): ChatHistoryTurn[] {
  if (!Array.isArray(rawHistory)) return [];
  const turns: ChatHistoryTurn[] = [];
  let totalChars = 0;
  for (const item of rawHistory.slice(-10)) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const role = obj.role === "assistant" ? "assistant" : obj.role === "user" ? "user" : null;
    const content = typeof obj.content === "string" ? obj.content.trim() : "";
    if (!role || !content) continue;
    const clipped = content.slice(0, 4000);
    if (totalChars + clipped.length > MAX_HISTORY_TOTAL_CHARS) {
      const remaining = MAX_HISTORY_TOTAL_CHARS - totalChars;
      if (remaining > 50) {
        turns.push({ role, content: clipped.slice(0, remaining) });
      }
      break;
    }
    totalChars += clipped.length;
    turns.push({ role, content: clipped });
  }
  return turns;
}

function formatSseEvent(event: string, data: unknown): Uint8Array {
  return new TextEncoder().encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

export async function POST(request: Request) {
  try {
    await ensureDatabaseSeeded();
    const body = (await request.json()) as Record<string, unknown>;
    const modelId = String(body.model || "").trim();
    const promptText = String(body.promptText || "").trim();
    const history = sanitizeHistory(body.history);
    const wantStream = body.stream !== false;

    if (!modelId) {
      return NextResponse.json({ error: "请先选择可用模型" }, { status: 400 });
    }
    if (!promptText) {
      return NextResponse.json({ error: "请输入课业问题后再发送" }, { status: 400 });
    }
    if (promptText.length > 8000) {
      return NextResponse.json({ error: "单次提问长度不能超过 8000 字符" }, { status: 400 });
    }

    const authRes = await authenticateUser(request);
    if ("error" in authRes) {
      return NextResponse.json({ error: authRes.error }, { status: authRes.status });
    }
    const user = authRes.user;

    if (user.status === "BANNED") {
      return NextResponse.json({ error: "该账号已被管理员停用" }, { status: 403 });
    }
    if (user.expiresAt < new Date()) {
      return NextResponse.json({ error: "账号有效期已到期，请联系管理员续期" }, { status: 403 });
    }
    if (user.status === "FROZEN") {
      return NextResponse.json(
        { error: "账号因单日累计触发内容安全拦截，已自动进入 24 小时冻结状态" },
        { status: 403 }
      );
    }

    if (activeChatUsers.has(user.id)) {
      return NextResponse.json(
        { error: "您当前有一条回答正在生成中，请等待完成后再发送新问题" },
        { status: 429 }
      );
    }
    activeChatUsers.add(user.id);
    let streamOwnsLock = false;
    const releaseUserLock = () => {
      activeChatUsers.delete(user.id);
    };

    try {
      // 1. 单用户 RPM 速率限制
      const rpmLimit = Math.max(1, Number(process.env.USER_RPM_LIMIT || 10));
      const now = Date.now();
      if (rpmWindowMap.size > 1000) {
        for (const [uid, timestamps] of rpmWindowMap.entries()) {
          const active = timestamps.filter((t) => now - t < 60_000);
          if (active.length === 0) {
            rpmWindowMap.delete(uid);
          } else {
            rpmWindowMap.set(uid, active);
          }
        }
      }
      const recentTimestamps = (rpmWindowMap.get(user.id) || []).filter((t) => now - t < 60_000);
      if (recentTimestamps.length >= rpmLimit) {
        return NextResponse.json(
          { error: `提问频率过快（上限 ${rpmLimit} 次/分钟），请稍作思考后再试` },
          { status: 429 }
        );
      }
      recentTimestamps.push(now);
      rpmWindowMap.set(user.id, recentTimestamps);

      // 2. 模型目录与配额校验
      const modelDef = await resolveModelAsync(modelId);
      if (!modelDef) {
        return NextResponse.json({ error: `不支持的模型：${modelId}` }, { status: 400 });
      }

      if (user.usedToday >= user.dailyQuota) {
        return NextResponse.json(
          {
            error: "今日额度已用尽（剩余 0%），将于明日 00:00 自动重置",
          },
          { status: 403 }
        );
      }

      // 3. 全站每日硬熔断检查
      const today = getTodayDateStringUTC8();
      const circuit = await ensureTodayCircuit(today);
      const globalLimit = Math.max(1000, Number(process.env.GLOBAL_DAILY_TOKEN_LIMIT || 2_000_000));
      if (circuit.isTripped || circuit.totalTokens >= globalLimit) {
        if (!circuit.isTripped) {
          await prisma.dailyCircuit.update({
            where: { date: today },
            data: { isTripped: true },
          });
        }
        return NextResponse.json(
          { error: "今日 ATLAS 校园公益总池额度已达安全上限，系统已开启账单熔断保护，明日 00:00 恢复" },
          { status: 503 }
        );
      }

      // 4. 三层内容安全审核（第 1 层本地敏感词 + 第 2 层前置 AI 语义分类，含上下文历史检查）
      const academicWhitelist = parseAcademicWhitelist(circuit.academicWhitelist);
      const verdict = await runLayer2AISemanticModerator(promptText, academicWhitelist, {
        preferredProvider: modelDef.provider,
        preferredModelId: modelDef.id,
        history,
      });

      if (!verdict.safe) {
        // 严守零隐私与合规红线（Red Line #1）：绝不落盘违规原文，仅累加违规次数并记录脱敏分类
        const strikeLimit = Math.max(1, Number(process.env.USER_DAILY_STRIKE_LIMIT || 3));
        const blockResult = await prisma.$transaction(async (tx) => {
          const freshUser = await tx.user.findUniqueOrThrow({ where: { id: user.id } });
          const nextStrikes = freshUser.strikeCountToday + 1;
          const willFreeze = nextStrikes >= strikeLimit;

          await tx.user.update({
            where: { id: user.id },
            data: {
              strikeCountToday: nextStrikes,
              ...(willFreeze
                ? {
                    status: "FROZEN",
                    frozenUntil: new Date(Date.now() + 24 * 60 * 60 * 1000),
                  }
                : {}),
            },
          });

          const log = await tx.usageLog.create({
            data: {
              userId: user.id,
              provider: modelDef.provider,
              model: modelDef.id,
              tokens: 0,
              quotaCost: 0,
              status: "BLOCKED",
              blockCategory: verdict.category,
              feedback: "NONE",
            },
          });

          return { logId: log.id, nextStrikes, willFreeze };
        });

        return NextResponse.json({
          blocked: true,
          logId: blockResult.logId,
          category: verdict.category,
          categoryLabel: CATEGORY_LABELS[verdict.category],
          strikeCountToday: blockResult.nextStrikes,
          accountFrozen: blockResult.willFreeze,
          message: verdict.publicMessage,
          appealHint: "若属于正常学科讨论，可点击下方「申诉误判」提交给管理员核实。",
        });
      }

      // 5. 校验目标模型供应商密钥是否已配置（未配置时不扣用户额度，不暴露服务端 env 变量名）
      if (!modelDef.configured) {
        return NextResponse.json(
          {
            error: "当前所选模型暂不可用，请联系管理员检查后台配置或切换其他模型。",
          },
          { status: 503 }
        );
      }

      // 6. 创建脱敏调用流水占位记录（先验仍有余额，流式完成后按真实 Token × 模型倍率结算）
      const activeCheck = await prisma.user.findUnique({ where: { id: user.id } });
      if (!activeCheck || activeCheck.status !== "ACTIVE" || activeCheck.usedToday >= activeCheck.dailyQuota) {
        return NextResponse.json(
          { error: "今日剩余额度不足或账号状态已变更" },
          { status: 403 }
        );
      }

      const logRecord = await prisma.usageLog.create({
        data: {
          userId: user.id,
          provider: modelDef.provider,
          model: modelDef.id,
          tokens: 0,
          quotaCost: 0,
          status: "SUCCESS",
          blockCategory: "NONE",
          feedback: "NONE",
        },
      });

      const initialQuotaState = computeQuotaPercentage(activeCheck.usedToday, activeCheck.dailyQuota);
      const historyCharCount = history.reduce((sum, turn) => sum + turn.content.length, 0);

      const settleWeightedUsage = async (finalTokens: number, status: "SUCCESS" | "ERROR") => {
        const weightedTokens = Math.max(1, Math.round(finalTokens * modelDef.tokenMultiplier));
        return prisma.$transaction(async (tx) => {
          const freshUser = await tx.user.update({
            where: { id: user.id },
            data: { usedToday: { increment: weightedTokens } },
          });
          await tx.usageLog.update({
            where: { id: logRecord.id },
            data: {
              tokens: finalTokens,
              quotaCost: weightedTokens,
              status,
            },
          });
          const updatedCircuit = await tx.dailyCircuit.update({
            where: { date: today },
            data: {
              totalTokens: { increment: finalTokens },
              totalRequests: { increment: 1 },
            },
          });
          if (updatedCircuit.totalTokens >= globalLimit && !updatedCircuit.isTripped) {
            await tx.dailyCircuit.update({
              where: { date: today },
              data: { isTripped: true },
            });
          }
          return {
            weightedTokens,
            usedToday: freshUser.usedToday,
            dailyQuota: freshUser.dailyQuota,
            ...computeQuotaPercentage(freshUser.usedToday, freshUser.dailyQuota),
          };
        });
      };

      // 生成最终系统提示词（后台自定义值或默认值，并注入当前底层模型）
      const systemInstruction = await buildSystemInstruction(modelDef);

      if (!wantStream) {
        let fullText = "";
        let fullReasoning = "";
        let reportedTokens = 0;

        try {
          for await (const chunk of streamChatCompletion({
            model: modelDef,
            promptText,
            history,
            systemInstruction,
            signal: request.signal,
          })) {
            if (chunk.type === "delta") {
              if (chunk.text) fullText += chunk.text;
              if (chunk.reasoning) fullReasoning += chunk.reasoning;
            } else if (chunk.type === "usage") {
              reportedTokens = chunk.totalTokens;
            }
          }
        } catch (err) {
          console.error("[ATLAS Chat Upstream Error]", err);
          if (!fullText && !fullReasoning) {
            await prisma.usageLog.update({
              where: { id: logRecord.id },
              data: { status: "ERROR", tokens: 0, quotaCost: 0 },
            });
          } else {
            const partialTokens =
              reportedTokens > 0
                ? reportedTokens
                : Math.max(
                    60,
                    Math.ceil(
                      (promptText.length + historyCharCount + fullText.length + fullReasoning.length) *
                        1.4
                    )
                  );
            await settleWeightedUsage(partialTokens, "ERROR");
          }
          return NextResponse.json(
            { error: "上游模型服务暂时不可用，请稍后重试或切换其他模型" },
            { status: 502 }
          );
        }

        const finalTokens =
          reportedTokens > 0
            ? reportedTokens
            : Math.max(
                60,
                Math.ceil(
                  (promptText.length + historyCharCount + fullText.length + fullReasoning.length) *
                    1.4
                )
              );
        const settled = await settleWeightedUsage(finalTokens, "SUCCESS");

        return NextResponse.json({
          blocked: false,
          logId: logRecord.id,
          provider: modelDef.provider,
          model: modelDef.id,
          tokenMultiplier: modelDef.tokenMultiplier,
          totalTokens: finalTokens,
          weightedTokens: settled.weightedTokens,
          usedToday: settled.usedToday,
          dailyQuota: settled.dailyQuota,
          remainingPercent: settled.remainingPercent,
          usedPercent: settled.usedPercent,
          content: fullText,
          ...(fullReasoning ? { reasoning: fullReasoning } : {}),
        });
      }

      // 7. SSE 流式响应
      let lockReleased = false;
      const releaseOnce = () => {
        if (!lockReleased) {
          lockReleased = true;
          releaseUserLock();
        }
      };

      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          let emittedAnyDelta = false;
          let outputCharCount = 0;
          let reportedTokens = 0;

          try {
            controller.enqueue(
              formatSseEvent("meta", {
                logId: logRecord.id,
                model: modelDef.id,
                provider: modelDef.provider,
                providerLabel: modelDef.providerLabel,
                tokenMultiplier: modelDef.tokenMultiplier,
                usedToday: activeCheck.usedToday,
                dailyQuota: activeCheck.dailyQuota,
                remainingPercent: initialQuotaState.remainingPercent,
                usedPercent: initialQuotaState.usedPercent,
              })
            );

            for await (const chunk of streamChatCompletion({
              model: modelDef,
              promptText,
              history,
              systemInstruction,
              signal: request.signal,
            })) {
              if (chunk.type === "delta") {
                if (chunk.text || chunk.reasoning) {
                  emittedAnyDelta = true;
                  outputCharCount += (chunk.text?.length || 0) + (chunk.reasoning?.length || 0);
                  controller.enqueue(
                    formatSseEvent("delta", {
                      ...(chunk.text ? { text: chunk.text } : {}),
                      ...(chunk.reasoning ? { reasoning: chunk.reasoning } : {}),
                    })
                  );
                }
              } else if (chunk.type === "usage") {
                reportedTokens = chunk.totalTokens;
              }
            }

            const finalTokens =
              reportedTokens > 0
                ? reportedTokens
                : Math.max(
                    60,
                    Math.ceil((promptText.length + historyCharCount + outputCharCount) * 1.4)
                  );
            const settled = await settleWeightedUsage(finalTokens, "SUCCESS");

            controller.enqueue(
              formatSseEvent("done", {
                logId: logRecord.id,
                totalTokens: finalTokens,
                weightedTokens: settled.weightedTokens,
                tokenMultiplier: modelDef.tokenMultiplier,
                usedToday: settled.usedToday,
                dailyQuota: settled.dailyQuota,
                remainingPercent: settled.remainingPercent,
                usedPercent: settled.usedPercent,
              })
            );
            controller.close();
          } catch (err) {
            console.error("[ATLAS Chat Stream Error]", err);
            if (!emittedAnyDelta) {
              await prisma.usageLog.update({
                where: { id: logRecord.id },
                data: { status: "ERROR", tokens: 0, quotaCost: 0 },
              });
              controller.enqueue(
                formatSseEvent("error", {
                  error: "流式输出中断，请稍后重试或切换其他模型",
                  refunded: true,
                })
              );
            } else {
              const partialTokens =
                reportedTokens > 0
                  ? reportedTokens
                  : Math.max(
                      60,
                      Math.ceil((promptText.length + historyCharCount + outputCharCount) * 1.4)
                    );
              const settled = await settleWeightedUsage(partialTokens, "ERROR");
              controller.enqueue(
                formatSseEvent("error", {
                  error: "流式输出中断，请稍后重试",
                  refunded: false,
                  totalTokens: partialTokens,
                  weightedTokens: settled.weightedTokens,
                  usedToday: settled.usedToday,
                  dailyQuota: settled.dailyQuota,
                  remainingPercent: settled.remainingPercent,
                  usedPercent: settled.usedPercent,
                })
              );
            }
            controller.close();
          } finally {
            releaseOnce();
          }
        },
        cancel() {
          releaseOnce();
        },
      });

      streamOwnsLock = true;
      return new Response(stream, {
        status: 200,
        headers: {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
        },
      });
    } finally {
      if (!streamOwnsLock) {
        releaseUserLock();
      }
    }
  } catch (err) {
    console.error("[ATLAS Chat Error]", err);
    return NextResponse.json({ error: "对话网关异常" }, { status: 500 });
  }
}
