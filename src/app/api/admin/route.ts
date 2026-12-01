import crypto from "crypto";
import { NextResponse } from "next/server";
import { ensureDatabaseSeeded, ensureTodayCircuit, parseAcademicWhitelist } from "@/lib/bootstrap";
import { CATEGORY_LABELS, type ViolationCategory } from "@/lib/moderation";
import { prisma } from "@/lib/prisma";
import {
  getAdminModelCatalog,
  getAdminProviderConfigs,
  invalidateProviderCache,
  saveAdminModelSettings,
  syncLiveModelCatalog,
} from "@/lib/providers";
import {
  computeQuotaPercentage,
  getDefaultDailyTokenBudget,
  getSystemPromptState,
  MAX_DAILY_TOKEN_BUDGET,
  MIN_DAILY_TOKEN_BUDGET,
  resetSystemPrompt,
  saveDefaultDailyTokenBudget,
  saveSystemPrompt,
  SYSTEM_PROMPT_MAX_LENGTH,
} from "@/lib/settings";
import {
  ATLAS_ADMIN_COOKIE,
  buildCookieHeader,
  signAdminToken,
  verifyAdminPasscode,
  verifyAdminRequest,
} from "@/lib/security";
import { getTodayDateStringUTC8 } from "@/lib/time";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  try {
    await ensureDatabaseSeeded();
    if (!verifyAdminRequest(request)) {
      return NextResponse.json({ error: "需要管理员身份验证" }, { status: 401 });
    }

    const today = getTodayDateStringUTC8();
    const [
      totalUsers,
      totalRequests,
      blockedRequests,
      tokenAgg,
      likes,
      dislikes,
      circuit,
      appeals,
      allowedDomains,
      inviteCodes,
      users,
    ] = await Promise.all([
      prisma.user.count(),
      prisma.usageLog.count({ where: { status: { in: ["SUCCESS", "BLOCKED"] } } }),
      prisma.usageLog.count({ where: { status: "BLOCKED" } }),
      prisma.usageLog.aggregate({ _sum: { tokens: true } }),
      prisma.usageLog.count({ where: { feedback: "LIKE" } }),
      prisma.usageLog.count({ where: { feedback: "DISLIKE" } }),
      ensureTodayCircuit(today),
      prisma.appealQueue.findMany({
        orderBy: [{ status: "asc" }, { createdAt: "desc" }],
        take: 50,
        include: { user: { select: { email: true } } },
      }),
      prisma.allowedDomain.findMany({
        orderBy: { createdAt: "asc" },
      }),
      prisma.inviteCode.findMany({
        orderBy: { createdAt: "desc" },
        take: 100,
        include: { boundUser: { select: { email: true } } },
      }),
      prisma.user.findMany({
        orderBy: { createdAt: "desc" },
        take: 100,
        include: { inviteCode: { select: { code: true } } },
      }),
    ]);

    return NextResponse.json({
      stats: {
        totalUsers,
        totalRequests,
        blockedRequests,
        totalTokens: tokenAgg._sum.tokens ?? 0,
        likes,
        dislikes,
      },
      circuit: {
        date: circuit.date,
        totalTokens: circuit.totalTokens,
        totalRequests: circuit.totalRequests,
        isTripped: circuit.isTripped,
        globalLimit: Number(process.env.GLOBAL_DAILY_TOKEN_LIMIT || 2_000_000),
      },
      academicWhitelist: parseAcademicWhitelist(circuit.academicWhitelist),
      appeals: appeals.map((a) => ({
        id: a.id,
        userId: a.userId,
        userEmail: a.user.email,
        usageLogId: a.usageLogId,
        promptSnippet: a.promptSnippet,
        studentNote: a.studentNote || "",
        blockCategory: a.blockCategory,
        category:
          CATEGORY_LABELS[a.blockCategory as ViolationCategory] || a.blockCategory,
        status: a.status,
        adminComment: a.adminComment,
        createdAt: a.createdAt.toISOString(),
        reviewedAt: a.reviewedAt ? a.reviewedAt.toISOString() : null,
      })),
      allowedDomains: allowedDomains.filter((d) => d.isActive).map((d) => d.domain),
      inviteCodes: inviteCodes.map((c) => ({
        id: c.id,
        code: c.code,
        quota: c.initialQuota,
        validDays: c.validDays,
        status: c.status,
        batchNote: c.batchNote,
        boundEmail: c.boundUser?.email ?? null,
        createdAt: c.createdAt.toISOString(),
      })),
      users: users.map((u) => {
        const pct = computeQuotaPercentage(u.usedToday, u.dailyQuota);
        return {
          id: u.id,
          email: u.email,
          inviteCode: u.inviteCode?.code ?? null,
          dailyQuota: u.dailyQuota,
          usedToday: u.usedToday,
          remainingPercent: pct.remainingPercent,
          usedPercent: pct.usedPercent,
          strikeCountToday: u.strikeCountToday,
          status: u.status,
          frozenUntil: u.frozenUntil ? u.frozenUntil.toISOString() : null,
          expiresAt: u.expiresAt.toISOString(),
        };
      }),
      defaultDailyTokenBudget: await getDefaultDailyTokenBudget(),
      providers: await getAdminProviderConfigs(),
      modelCatalog: await getAdminModelCatalog(),
      systemPrompt: await getSystemPromptState(),
    });
  } catch (err) {
    return NextResponse.json(
      { error: "管理员数据加载失败", detail: String(err) },
      { status: 500 }
    );
  }
}

export async function POST(request: Request) {
  try {
    await ensureDatabaseSeeded();
    const body = (await request.json()) as Record<string, unknown>;
    const action = String(body.action || "").trim();

    if (action === "ADMIN_LOGIN") {
      const passcode = String(body.passcode || "");
      if (!verifyAdminPasscode(passcode)) {
        return NextResponse.json({ error: "管理员口令不正确" }, { status: 401 });
      }
      const token = signAdminToken();
      const res = NextResponse.json({ ok: true });
      res.headers.set("Set-Cookie", buildCookieHeader(ATLAS_ADMIN_COOKIE, token, 12 * 60 * 60, request));
      return res;
    }

    if (action === "ADMIN_LOGOUT") {
      const res = NextResponse.json({ ok: true });
      res.headers.set("Set-Cookie", buildCookieHeader(ATLAS_ADMIN_COOKIE, "", 0, request));
      return res;
    }

    if (!verifyAdminRequest(request)) {
      return NextResponse.json({ error: "请先解锁管理员权限" }, { status: 401 });
    }

    if (action === "ADD_DOMAIN") {
      const clean = String(body.domain || "")
        .replace(/^@/, "")
        .trim()
        .toLowerCase();
      if (!clean || !clean.includes(".") || !/^[a-z0-9.-]+$/.test(clean)) {
        return NextResponse.json({ error: "请输入有效的域名后缀，如 ibworld.org" }, { status: 400 });
      }

      await prisma.allowedDomain.upsert({
        where: { domain: clean },
        update: { isActive: true },
        create: {
          domain: clean,
          description: body.description ? String(body.description) : "后台动态添加",
          isActive: true,
        },
      });

      const activeDomains = await prisma.allowedDomain.findMany({
        where: { isActive: true },
        orderBy: { createdAt: "asc" },
      });
      return NextResponse.json({
        ok: true,
        allowedDomains: activeDomains.map((d) => d.domain),
      });
    }

    if (action === "REMOVE_DOMAIN") {
      const clean = String(body.domain || "")
        .replace(/^@/, "")
        .trim()
        .toLowerCase();
      const activeCount = await prisma.allowedDomain.count({ where: { isActive: true } });
      if (activeCount <= 1) {
        return NextResponse.json({ error: "白名单至少需要保留 1 个邮箱后缀" }, { status: 400 });
      }

      await prisma.allowedDomain.updateMany({
        where: { domain: clean },
        data: { isActive: false },
      });

      const activeDomains = await prisma.allowedDomain.findMany({
        where: { isActive: true },
        orderBy: { createdAt: "asc" },
      });
      return NextResponse.json({
        ok: true,
        allowedDomains: activeDomains.map((d) => d.domain),
      });
    }

    if (action === "GENERATE_INVITE") {
      const defaultBudget = await getDefaultDailyTokenBudget();
      const rawQuota = Number(body.initialQuota || defaultBudget);
      const initialQuota = Math.max(
        MIN_DAILY_TOKEN_BUDGET,
        Math.min(MAX_DAILY_TOKEN_BUDGET, Number.isFinite(rawQuota) ? Math.round(rawQuota) : defaultBudget)
      );
      const validDays = Math.max(1, Math.min(3650, Number(body.validDays || 180)));
      const batchNote = body.batchNote ? String(body.batchNote).trim().slice(0, 80) : "后台生成";

      const suffix = crypto.randomBytes(2).toString("hex").toUpperCase();
      const code = `ATLAS-2026-${suffix}`;
      const created = await prisma.inviteCode.create({
        data: {
          code,
          initialQuota,
          validDays,
          batchNote,
          status: "UNUSED",
        },
      });

      return NextResponse.json({
        ok: true,
        inviteCode: {
          id: created.id,
          code: created.code,
          quota: created.initialQuota,
          validDays: created.validDays,
          status: created.status,
          batchNote: created.batchNote,
          boundEmail: null,
        },
      });
    }

    if (action === "REVOKE_INVITE") {
      const code = String(body.code || "").trim().toUpperCase();
      const updated = await prisma.inviteCode.updateMany({
        where: { code, status: "UNUSED" },
        data: { status: "REVOKED" },
      });
      if (updated.count === 0) {
        return NextResponse.json({ error: "仅可作废未使用的邀请码" }, { status: 400 });
      }
      return NextResponse.json({ ok: true, code });
    }

    if (action === "UNFREEZE_USER") {
      const userId = String(body.userId || "").trim();
      const updated = await prisma.user.update({
        where: { id: userId },
        data: { status: "ACTIVE", strikeCountToday: 0, frozenUntil: null },
      });
      return NextResponse.json({ ok: true, userId: updated.id, status: updated.status });
    }

    if (action === "BOOST_QUOTA") {
      const userId = String(body.userId || "").trim();
      const rawAmount = Number(body.amount || 25_000);
      const amount = Math.max(
        1_000,
        Math.min(MAX_DAILY_TOKEN_BUDGET, Number.isFinite(rawAmount) ? Math.round(rawAmount) : 25_000)
      );
      const updated = await prisma.user.update({
        where: { id: userId },
        data: { dailyQuota: { increment: amount } },
      });
      const pct = computeQuotaPercentage(updated.usedToday, updated.dailyQuota);
      return NextResponse.json({
        ok: true,
        userId: updated.id,
        dailyQuota: updated.dailyQuota,
        ...pct,
      });
    }

    if (action === "ADD_WHITELIST_TERM" || action === "REMOVE_WHITELIST_TERM") {
      const term = String(body.term || "").trim().slice(0, 60);
      if (!term) {
        return NextResponse.json({ error: "请输入有效的学科词条" }, { status: 400 });
      }
      const today = getTodayDateStringUTC8();
      const circuit = await ensureTodayCircuit(today);
      let list = parseAcademicWhitelist(circuit.academicWhitelist);
      if (action === "ADD_WHITELIST_TERM") {
        if (!list.includes(term)) list.push(term);
      } else {
        list = list.filter((item) => item !== term);
      }
      await prisma.dailyCircuit.update({
        where: { date: today },
        data: { academicWhitelist: JSON.stringify(list) },
      });
      return NextResponse.json({ ok: true, academicWhitelist: list });
    }

    if (action === "RESET_CIRCUIT") {
      const today = getTodayDateStringUTC8();
      await ensureTodayCircuit(today);
      const updated = await prisma.dailyCircuit.update({
        where: { date: today },
        data: { isTripped: false },
      });
      return NextResponse.json({ ok: true, circuit: updated });
    }

    if (action === "SAVE_PROVIDER_CONFIG") {
      const provider = String(body.provider || "").trim().toLowerCase();
      if (!["gemini", "deepseek", "openai", "anthropic", "custom"].includes(provider)) {
        return NextResponse.json({ error: "不支持的模型供应商" }, { status: 400 });
      }

      const existing = await prisma.providerConfig.findUnique({ where: { provider } });
      const newApiKeyRaw = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
      const apiKey = newApiKeyRaw || existing?.apiKey || "";
      const baseUrl =
        typeof body.baseUrl === "string"
          ? body.baseUrl.trim().replace(/\/+$/, "")
          : existing?.baseUrl || "";

      let prevExtra: Record<string, string> = {};
      try {
        prevExtra = JSON.parse(existing?.extraJson || "{}") as Record<string, string>;
      } catch {
        prevExtra = {};
      }

      const incomingExtra =
        body.extra && typeof body.extra === "object"
          ? (body.extra as Record<string, unknown>)
          : {};
      const nextExtra: Record<string, string> = { ...prevExtra };

      if (provider === "gemini" && typeof incomingExtra.relaySignature === "string") {
        const sig = incomingExtra.relaySignature.trim();
        if (sig) nextExtra.relaySignature = sig;
      }
      if (provider === "custom") {
        if (typeof incomingExtra.label === "string" && incomingExtra.label.trim()) {
          nextExtra.label = incomingExtra.label.trim();
        }
        if (typeof incomingExtra.models === "string" && incomingExtra.models.trim()) {
          nextExtra.models = incomingExtra.models.trim();
        }
      }

      await prisma.providerConfig.upsert({
        where: { provider },
        update: {
          apiKey,
          baseUrl,
          extraJson: JSON.stringify(nextExtra),
        },
        create: {
          provider,
          apiKey,
          baseUrl,
          extraJson: JSON.stringify(nextExtra),
        },
      });

      invalidateProviderCache();
      return NextResponse.json({
        ok: true,
        providers: await getAdminProviderConfigs(),
      });
    }

    if (action === "CLEAR_PROVIDER_CONFIG") {
      const provider = String(body.provider || "").trim().toLowerCase();
      await prisma.providerConfig.deleteMany({ where: { provider } });
      invalidateProviderCache();
      return NextResponse.json({
        ok: true,
        providers: await getAdminProviderConfigs(),
      });
    }

    if (action === "REFRESH_MODELS") {
      await syncLiveModelCatalog();
      const modelCatalog = await getAdminModelCatalog();
      return NextResponse.json({ ok: true, modelCatalog });
    }

    if (action === "SAVE_ENABLED_MODELS" || action === "SAVE_MODEL_SETTINGS") {
      if (body.modelIds !== undefined && !Array.isArray(body.modelIds)) {
        return NextResponse.json({ error: "modelIds 必须为数组" }, { status: 400 });
      }
      if (
        body.multipliers !== undefined &&
        (typeof body.multipliers !== "object" || body.multipliers === null || Array.isArray(body.multipliers))
      ) {
        return NextResponse.json({ error: "multipliers 必须为对象" }, { status: 400 });
      }
      const modelIds = Array.isArray(body.modelIds)
        ? body.modelIds
            .filter((id): id is string => typeof id === "string")
            .map((id) => id.trim())
            .filter(Boolean)
        : undefined;
      const multipliers =
        body.multipliers && typeof body.multipliers === "object" && !Array.isArray(body.multipliers)
          ? (body.multipliers as Record<string, unknown>)
          : undefined;
      const modelCatalog = await saveAdminModelSettings({ modelIds, multipliers });
      return NextResponse.json({ ok: true, modelCatalog });
    }

    if (action === "SAVE_DEFAULT_TOKEN_BUDGET") {
      const parsed = Number(body.budget);
      if (
        !Number.isFinite(parsed) ||
        parsed < MIN_DAILY_TOKEN_BUDGET ||
        parsed > MAX_DAILY_TOKEN_BUDGET
      ) {
        return NextResponse.json(
          {
            error: `默认每日 Token 限额必须在 ${MIN_DAILY_TOKEN_BUDGET.toLocaleString()} 至 ${MAX_DAILY_TOKEN_BUDGET.toLocaleString()} 之间`,
          },
          { status: 400 }
        );
      }
      const defaultDailyTokenBudget = await saveDefaultDailyTokenBudget(parsed);
      return NextResponse.json({ ok: true, defaultDailyTokenBudget });
    }

    if (action === "SAVE_SYSTEM_PROMPT") {
      const value = String(body.value ?? "");
      if (value.length > SYSTEM_PROMPT_MAX_LENGTH) {
        return NextResponse.json(
          { error: `系统提示词不能超过 ${SYSTEM_PROMPT_MAX_LENGTH} 字符` },
          { status: 400 }
        );
      }
      await saveSystemPrompt(value);
      return NextResponse.json({ ok: true, systemPrompt: await getSystemPromptState() });
    }

    if (action === "RESET_SYSTEM_PROMPT") {
      await resetSystemPrompt();
      return NextResponse.json({ ok: true, systemPrompt: await getSystemPromptState() });
    }

    return NextResponse.json({ error: "未知管理操作" }, { status: 400 });
  } catch (err) {
    return NextResponse.json(
      { error: "管理员操作异常", detail: String(err) },
      { status: 500 }
    );
  }
}
