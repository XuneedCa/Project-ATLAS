/**
 * ATLAS 准入控制与身份绑定网关 API (/api/auth)
 * 核心特性：
 * 1. 邮箱域名白名单双重校验（前端下拉选择 + 后端强制比对 AllowedDomain）
 * 2. “先校验邀请码有效性与域名白名单，再发送 6 位邮箱验证码”防刷机制
 * 3. “邮箱 + 验证码 + 密码 + 邀请码”四要素 1:1 永久绑定注册
 * 4. 单设备会话锁（activeSessionId）与自助找回密码
 */

import crypto from "crypto";
import { NextResponse } from "next/server";
import { ensureDatabaseSeeded } from "@/lib/bootstrap";
import { sendOtpEmail, shouldExposePreviewOtp } from "@/lib/mailer";
import { prisma } from "@/lib/prisma";
import {
  checkRateLimit,
  getClientIp,
  isRateLimited,
  recordRateLimitHit,
  resetRateLimit,
} from "@/lib/rate-limit";
import {
  ATLAS_SESSION_COOKIE,
  authenticateUser,
  buildCookieHeader,
  generateSessionId,
  hashPassword,
  safeEqualStrings,
  serializeUser,
  signSessionToken,
  verifyPassword,
} from "@/lib/security";
import { getTodayDateStringUTC8 } from "@/lib/time";

export const dynamic = "force-dynamic";

const AUTH_WINDOW_MS = 15 * 60_000;
const MAX_OTP_ATTEMPTS = 5;

function rateLimitResponse(message: string, retryAfterSeconds: number) {
  return NextResponse.json(
    { error: message },
    {
      status: 429,
      headers: { "Retry-After": String(retryAfterSeconds) },
    }
  );
}

function normalizeEmailParts(emailPrefix: unknown, emailDomain: unknown) {
  const cleanPrefix = String(emailPrefix || "")
    .split("@")[0]
    .trim()
    .toLowerCase();
  const cleanDomain = String(emailDomain || "")
    .replace(/^@/, "")
    .trim()
    .toLowerCase();
  const fullEmail = `${cleanPrefix}@${cleanDomain}`;
  const validFormat =
    cleanPrefix.length > 0 &&
    cleanDomain.includes(".") &&
    /^[a-z0-9._+-]+$/.test(cleanPrefix) &&
    /^[a-z0-9.-]+$/.test(cleanDomain);
  return { cleanPrefix, cleanDomain, fullEmail, validFormat };
}

export async function GET(request: Request) {
  await ensureDatabaseSeeded();
  const [domains, authRes] = await Promise.all([
    prisma.allowedDomain.findMany({
      where: { isActive: true },
      orderBy: { createdAt: "asc" },
      select: { domain: true },
    }),
    authenticateUser(request),
  ]);

  return NextResponse.json({
    authenticated: "user" in authRes,
    user: "user" in authRes ? serializeUser(authRes.user) : null,
    allowedDomains: domains.map((d) => d.domain),
  });
}

export async function POST(request: Request) {
  try {
    await ensureDatabaseSeeded();
    const body = (await request.json()) as Record<string, unknown>;
    const action = String(body.action || "").trim();
    const clientIp = getClientIp(request);

    if (action === "LOGOUT") {
      const authRes = await authenticateUser(request);
      if ("user" in authRes) {
        await prisma.user.update({
          where: { id: authRes.user.id },
          data: { activeSessionId: null },
        });
      }
      const res = NextResponse.json({ ok: true });
      res.headers.set("Set-Cookie", buildCookieHeader(ATLAS_SESSION_COOKIE, "", 0, request));
      return res;
    }

    const { cleanDomain, fullEmail, validFormat } = normalizeEmailParts(
      body.emailPrefix,
      body.emailDomain
    );

    if (!validFormat) {
      return NextResponse.json(
        { error: "请填写有效的校园邮箱前缀并选择域名后缀" },
        { status: 400 }
      );
    }

    const allowedDomainRecord = await prisma.allowedDomain.findFirst({
      where: { domain: cleanDomain, isActive: true },
    });

    // 动作 1：前置校验邀请码与白名单域名，再发送 6 位邮箱验证码（Red Line #2）
    if (action === "SEND_OTP") {
      const ipLimit = checkRateLimit(`auth:send_otp:${clientIp}`, 5, AUTH_WINDOW_MS);
      if (!ipLimit.allowed) {
        return rateLimitResponse(
          `发送验证码过于频繁，请 ${ipLimit.retryAfterSeconds} 秒后再试`,
          ipLimit.retryAfterSeconds
        );
      }

      if (!allowedDomainRecord) {
        return NextResponse.json(
          { error: `邮箱后缀 @${cleanDomain} 不在校园白名单内` },
          { status: 400 }
        );
      }

      const purposeRaw = String(body.purpose || "REGISTER").toUpperCase();
      const purpose = purposeRaw === "RESET" || purposeRaw === "RESET_PASSWORD"
        ? "RESET_PASSWORD"
        : "REGISTER";

      if (purpose === "REGISTER") {
        const existingUser = await prisma.user.findUnique({ where: { email: fullEmail } });
        if (existingUser) {
          return NextResponse.json(
            { error: "该校园邮箱已绑定过账号，请直接切换至账号登录" },
            { status: 400 }
          );
        }

        const normalizedInvite = String(body.inviteCode || "").trim().toUpperCase();
        const inviteRecord = normalizedInvite
          ? await prisma.inviteCode.findUnique({ where: { code: normalizedInvite } })
          : null;

        if (!inviteRecord || inviteRecord.status !== "UNUSED") {
          return NextResponse.json(
            { error: "邀请码无效或已被其他同学绑定，系统已拦截发信请求" },
            { status: 403 }
          );
        }
      } else {
        const existingUser = await prisma.user.findUnique({ where: { email: fullEmail } });
        if (!existingUser) {
          return NextResponse.json(
            { error: "未找到该校园邮箱对应的账号，请先使用邀请码首次绑定" },
            { status: 404 }
          );
        }
      }

      const latestOtp = await prisma.emailVerification.findFirst({
        where: { email: fullEmail, purpose },
        orderBy: { createdAt: "desc" },
      });

      if (latestOtp && Date.now() - latestOtp.createdAt.getTime() < 60_000) {
        return NextResponse.json(
          { error: "验证码发送过于频繁，请 60 秒后再试" },
          { status: 429 }
        );
      }

      const generatedOtp = String(crypto.randomInt(100000, 1000000));
      const expiresAt = new Date(Date.now() + 5 * 60_000);

      await prisma.emailVerification.create({
        data: {
          email: fullEmail,
          code: generatedOtp,
          purpose,
          expiresAt,
        },
      });

      const sendRes = await sendOtpEmail({ to: fullEmail, code: generatedOtp, purpose });

      return NextResponse.json({
        ok: true,
        delivered: sendRes.delivered,
        message: sendRes.delivered
          ? `验证码已发送至 ${fullEmail}（5 分钟内有效）`
          : `已生成 ${fullEmail} 的 6 位验证码（未配置 SMTP，本地预览模式）`,
        ...(shouldExposePreviewOtp() ? { devPreviewOtp: generatedOtp } : {}),
      });
    }

    // 动作 2：完成“邮箱 + 验证码 + 密码 + 邀请码”四要素 1:1 绑定注册
    if (action === "REGISTER_BIND") {
      const ipLimit = checkRateLimit(`auth:register:${clientIp}`, 10, AUTH_WINDOW_MS);
      if (!ipLimit.allowed) {
        return rateLimitResponse(
          `注册请求过于频繁，请 ${ipLimit.retryAfterSeconds} 秒后再试`,
          ipLimit.retryAfterSeconds
        );
      }

      if (!allowedDomainRecord) {
        return NextResponse.json({ error: "非白名单邮箱域名，禁止注册" }, { status: 400 });
      }

      const passcode = String(body.userPasscode || "");
      if (passcode.length < 6) {
        return NextResponse.json({ error: "登录密码至少需要 6 位字符" }, { status: 400 });
      }

      const existingUser = await prisma.user.findUnique({ where: { email: fullEmail } });
      if (existingUser) {
        return NextResponse.json({ error: "该邮箱已绑定过账号，请直接登录" }, { status: 400 });
      }

      const otpInput = String(body.otpCode || "").trim();
      const otpRecord = await prisma.emailVerification.findFirst({
        where: { email: fullEmail, purpose: "REGISTER" },
        orderBy: { createdAt: "desc" },
      });

      if (!otpRecord || otpRecord.expiresAt < new Date()) {
        return NextResponse.json({ error: "邮箱验证码错误或已过期" }, { status: 400 });
      }
      if (otpRecord.attempts >= MAX_OTP_ATTEMPTS) {
        await prisma.emailVerification.delete({ where: { id: otpRecord.id } }).catch(() => {});
        return NextResponse.json({ error: "验证码错误次数过多，请重新获取" }, { status: 429 });
      }
      if (!safeEqualStrings(otpRecord.code, otpInput)) {
        await prisma.emailVerification.update({
          where: { id: otpRecord.id },
          data: { attempts: { increment: 1 } },
        });
        return NextResponse.json({ error: "邮箱验证码错误或已过期" }, { status: 400 });
      }

      const normalizedInvite = String(body.inviteCode || "").trim().toUpperCase();
      const inviteRecord = normalizedInvite
        ? await prisma.inviteCode.findUnique({ where: { code: normalizedInvite } })
        : null;

      if (!inviteRecord || inviteRecord.status !== "UNUSED") {
        return NextResponse.json({ error: "邀请码无效或已被他人绑定" }, { status: 403 });
      }

      const sessionId = generateSessionId();
      const today = getTodayDateStringUTC8();
      const expiresAt = new Date(Date.now() + inviteRecord.validDays * 24 * 60 * 60 * 1000);
      const passwordDigest = hashPassword(passcode);

      const createdUser = await prisma.$transaction(async (tx) => {
        const user = await tx.user.create({
          data: {
            email: fullEmail,
            passwordDigest,
            dailyQuota: inviteRecord.initialQuota,
            usedToday: 0,
            strikeCountToday: 0,
            status: "ACTIVE",
            lastResetDate: today,
            activeSessionId: sessionId,
            expiresAt,
          },
        });

        const bound = await tx.inviteCode.updateMany({
          where: { id: inviteRecord.id, status: "UNUSED" },
          data: {
            status: "BOUND",
            boundUserId: user.id,
            boundAt: new Date(),
          },
        });

        if (bound.count !== 1) {
          throw new Error("INVITE_ALREADY_BOUND");
        }

        await tx.emailVerification.deleteMany({
          where: { email: fullEmail, purpose: "REGISTER" },
        });

        return tx.user.findUniqueOrThrow({
          where: { id: user.id },
          include: { inviteCode: true },
        });
      });

      const sessionToken = signSessionToken({
        uid: createdUser.id,
        sid: sessionId,
        email: createdUser.email,
      });

      const res = NextResponse.json({
        ok: true,
        user: serializeUser(createdUser),
      });
      res.headers.set(
        "Set-Cookie",
        buildCookieHeader(ATLAS_SESSION_COOKIE, sessionToken, 30 * 24 * 60 * 60, request)
      );
      return res;
    }

    // 动作 3：日常账号密码登录（更新单设备会话锁）
    if (action === "LOGIN") {
      const ipLimit = checkRateLimit(`auth:login:ip:${clientIp}`, 15, AUTH_WINDOW_MS);
      if (!ipLimit.allowed) {
        return rateLimitResponse(
          `登录尝试过于频繁，请 ${ipLimit.retryAfterSeconds} 秒后再试`,
          ipLimit.retryAfterSeconds
        );
      }

      const failKey = `auth:login:fail:${fullEmail}`;
      const accountLock = isRateLimited(failKey, 5, AUTH_WINDOW_MS);
      if (accountLock.limited) {
        return rateLimitResponse(
          `密码连续错误次数过多，请 ${accountLock.retryAfterSeconds} 秒后再试或通过邮箱找回密码`,
          accountLock.retryAfterSeconds
        );
      }

      const passcode = String(body.userPasscode || "");
      const user = await prisma.user.findUnique({
        where: { email: fullEmail },
        include: { inviteCode: true },
      });

      if (!user || !verifyPassword(passcode, user.passwordDigest)) {
        recordRateLimitHit(failKey, AUTH_WINDOW_MS);
        return NextResponse.json({ error: "邮箱或密码不正确" }, { status: 401 });
      }
      resetRateLimit(failKey);

      if (user.status === "BANNED") {
        return NextResponse.json({ error: "该账号已被停用" }, { status: 403 });
      }

      if (user.expiresAt < new Date()) {
        return NextResponse.json(
          { error: "该邀请码对应的使用有效期已到期，请联系管理员续期" },
          { status: 403 }
        );
      }

      const now = new Date();
      const freezeExpired =
        user.status === "FROZEN" && user.frozenUntil !== null && user.frozenUntil <= now;

      if (user.status === "FROZEN" && !freezeExpired) {
        return NextResponse.json(
          { error: "该账号因今日多次触发内容安全拦截已被临时冻结 24 小时" },
          { status: 403 }
        );
      }

      const today = getTodayDateStringUTC8();
      const needsDailyReset = user.lastResetDate !== today;
      const newSessionId = generateSessionId();

      const updatedUser = await prisma.user.update({
        where: { id: user.id },
        data: {
          activeSessionId: newSessionId,
          ...(needsDailyReset
            ? { usedToday: 0, strikeCountToday: 0, lastResetDate: today }
            : {}),
          ...(freezeExpired ? { status: "ACTIVE", frozenUntil: null } : {}),
        },
        include: { inviteCode: true },
      });

      const sessionToken = signSessionToken({
        uid: updatedUser.id,
        sid: newSessionId,
        email: updatedUser.email,
      });

      const res = NextResponse.json({
        ok: true,
        user: serializeUser(updatedUser),
      });
      res.headers.set(
        "Set-Cookie",
        buildCookieHeader(ATLAS_SESSION_COOKIE, sessionToken, 30 * 24 * 60 * 60, request)
      );
      return res;
    }

    // 动作 4：通过邮箱验证码自助找回密码并刷新单设备会话锁
    if (action === "RESET_PASSWORD") {
      const ipLimit = checkRateLimit(`auth:reset:${clientIp}`, 10, AUTH_WINDOW_MS);
      if (!ipLimit.allowed) {
        return rateLimitResponse(
          `重置密码请求过于频繁，请 ${ipLimit.retryAfterSeconds} 秒后再试`,
          ipLimit.retryAfterSeconds
        );
      }

      if (!allowedDomainRecord) {
        return NextResponse.json({ error: "非白名单邮箱域名" }, { status: 400 });
      }

      const passcode = String(body.userPasscode || "");
      if (passcode.length < 6) {
        return NextResponse.json({ error: "新密码至少需要 6 位字符" }, { status: 400 });
      }

      const user = await prisma.user.findUnique({
        where: { email: fullEmail },
        include: { inviteCode: true },
      });
      if (!user) {
        return NextResponse.json({ error: "账号不存在，请先注册绑定" }, { status: 404 });
      }
      if (user.status === "BANNED") {
        return NextResponse.json({ error: "该账号已被停用" }, { status: 403 });
      }
      if (user.expiresAt < new Date()) {
        return NextResponse.json(
          { error: "该邀请码对应的使用有效期已到期，请联系管理员续期" },
          { status: 403 }
        );
      }

      const otpInput = String(body.otpCode || "").trim();
      const otpRecord = await prisma.emailVerification.findFirst({
        where: { email: fullEmail, purpose: "RESET_PASSWORD" },
        orderBy: { createdAt: "desc" },
      });

      if (!otpRecord || otpRecord.expiresAt < new Date()) {
        return NextResponse.json({ error: "邮箱验证码错误或已过期" }, { status: 400 });
      }
      if (otpRecord.attempts >= MAX_OTP_ATTEMPTS) {
        await prisma.emailVerification.delete({ where: { id: otpRecord.id } }).catch(() => {});
        return NextResponse.json({ error: "验证码错误次数过多，请重新获取" }, { status: 429 });
      }
      if (!safeEqualStrings(otpRecord.code, otpInput)) {
        await prisma.emailVerification.update({
          where: { id: otpRecord.id },
          data: { attempts: { increment: 1 } },
        });
        return NextResponse.json({ error: "邮箱验证码错误或已过期" }, { status: 400 });
      }

      const newSessionId = generateSessionId();
      const passwordDigest = hashPassword(passcode);

      const updatedUser = await prisma.$transaction(async (tx) => {
        const u = await tx.user.update({
          where: { id: user.id },
          data: {
            passwordDigest,
            activeSessionId: newSessionId,
          },
          include: { inviteCode: true },
        });
        await tx.emailVerification.deleteMany({
          where: { email: fullEmail, purpose: "RESET_PASSWORD" },
        });
        return u;
      });

      const sessionToken = signSessionToken({
        uid: updatedUser.id,
        sid: newSessionId,
        email: updatedUser.email,
      });

      const res = NextResponse.json({
        ok: true,
        user: serializeUser(updatedUser),
      });
      res.headers.set(
        "Set-Cookie",
        buildCookieHeader(ATLAS_SESSION_COOKIE, sessionToken, 30 * 24 * 60 * 60, request)
      );
      return res;
    }

    return NextResponse.json({ error: "未知认证操作" }, { status: 400 });
  } catch (err) {
    if (String(err).includes("INVITE_ALREADY_BOUND")) {
      return NextResponse.json({ error: "邀请码已被其他同学抢先绑定" }, { status: 403 });
    }
    console.error("[ATLAS Auth Error]", err);
    return NextResponse.json({ error: "认证服务处理异常" }, { status: 500 });
  }
}
