import crypto from "crypto";
import type { InviteCode, User } from "@prisma/client";
import { prisma } from "./prisma";
import { computeQuotaPercentage } from "./settings";
import { getTodayDateStringUTC8 } from "./time";

export const ATLAS_SESSION_COOKIE = "atlas_session";
export const ATLAS_ADMIN_COOKIE = "atlas_admin";

const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const ADMIN_TTL_MS = 12 * 60 * 60 * 1000;

export interface SessionPayload {
  uid: string;
  sid: string;
  email: string;
  exp: number;
}

export interface AdminPayload {
  role: "admin";
  exp: number;
}

export type AuthenticatedUser = User & { inviteCode: InviteCode | null };

function getSigningSecret(): string {
  const envSecret = process.env.SESSION_SIGNING_SECRET;
  if (envSecret && !envSecret.startsWith("REPLACE_WITH_")) {
    return envSecret;
  }
  return "atlas-dev-signing-secret-change-in-production";
}

function hmacSign(data: string): string {
  return crypto
    .createHmac("sha256", getSigningSecret())
    .update(data)
    .digest("base64url");
}

function safeEqualStrings(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Hashes a user password with scrypt + 16-byte random salt.
 */
export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString("hex");
  const derived = crypto.scryptSync(password, salt, 64).toString("hex");
  return `scrypt$${salt}$${derived}`;
}

/**
 * Verifies a plaintext password against a stored scrypt digest.
 */
export function verifyPassword(password: string, digest: string): boolean {
  const parts = digest.split("$");
  if (parts.length !== 3 || parts[0] !== "scrypt") {
    return false;
  }
  const [, salt, expectedHex] = parts;
  const derived = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(expectedHex, "hex");
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

export function generateSessionId(): string {
  return crypto.randomBytes(18).toString("base64url");
}

export function signSessionToken(input: {
  uid: string;
  sid: string;
  email: string;
}): string {
  const payload: SessionPayload = {
    uid: input.uid,
    sid: input.sid,
    email: input.email,
    exp: Date.now() + SESSION_TTL_MS,
  };
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = hmacSign(encoded);
  return `${encoded}.${sig}`;
}

export function verifySessionToken(token: string | null | undefined): SessionPayload | null {
  if (!token || typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [encoded, sig] = parts;
  const expectedSig = hmacSign(encoded);
  if (!safeEqualStrings(sig, expectedSig)) return null;

  try {
    const parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as SessionPayload;
    if (!parsed.uid || !parsed.sid || !parsed.email || typeof parsed.exp !== "number") {
      return null;
    }
    if (Date.now() > parsed.exp) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function signAdminToken(): string {
  const payload: AdminPayload = {
    role: "admin",
    exp: Date.now() + ADMIN_TTL_MS,
  };
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  return `${encoded}.${hmacSign(encoded)}`;
}

export function verifyAdminToken(token: string | null | undefined): boolean {
  if (!token || typeof token !== "string") return false;
  const parts = token.split(".");
  if (parts.length !== 2) return false;
  const [encoded, sig] = parts;
  if (!safeEqualStrings(sig, hmacSign(encoded))) return false;
  try {
    const parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as AdminPayload;
    return parsed.role === "admin" && typeof parsed.exp === "number" && Date.now() <= parsed.exp;
  } catch {
    return false;
  }
}

/**
 * Parses Cookie header into a key/value map without external dependencies.
 */
export function getCookieValue(request: Request, name: string): string | null {
  const cookieHeader = request.headers.get("cookie");
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(";")) {
    const eqIdx = part.indexOf("=");
    if (eqIdx === -1) continue;
    const key = part.slice(0, eqIdx).trim();
    if (key === name) {
      return decodeURIComponent(part.slice(eqIdx + 1).trim());
    }
  }
  return null;
}

export function isHttpsRequest(request?: Request): boolean {
  if (!request) return false;
  const forwardedProto = request.headers.get("x-forwarded-proto");
  if (forwardedProto) {
    return forwardedProto.split(",")[0].trim().toLowerCase() === "https";
  }
  try {
    return new URL(request.url).protocol === "https:";
  } catch {
    return false;
  }
}

export function buildCookieHeader(
  name: string,
  value: string,
  maxAgeSeconds: number,
  request?: Request
): string {
  const parts = [
    `${name}=${encodeURIComponent(value)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${maxAgeSeconds}`,
  ];
  if (isHttpsRequest(request)) {
    parts.push("Secure");
  }
  return parts.join("; ");
}

export function extractSessionToken(request: Request, fallbackToken?: string): string | null {
  const cookieToken = getCookieValue(request, ATLAS_SESSION_COOKIE);
  if (cookieToken) return cookieToken;

  const authHeader = request.headers.get("authorization");
  if (authHeader && authHeader.toLowerCase().startsWith("bearer ")) {
    return authHeader.slice(7).trim();
  }

  if (fallbackToken && typeof fallbackToken === "string") {
    return fallbackToken.trim();
  }

  return null;
}

/**
 * Authenticates the student session, verifies single-device lock (activeSessionId),
 * and executes deterministic UTC+8 daily quota/strike resets and 24h freeze expiration.
 */
export async function authenticateUser(
  request: Request,
  fallbackToken?: string
): Promise<{ user: AuthenticatedUser } | { error: string; status: number }> {
  const rawToken = extractSessionToken(request, fallbackToken);
  const payload = verifySessionToken(rawToken);
  if (!payload) {
    return { error: "请先使用校园邮箱完成登录或激活绑定", status: 401 };
  }

  let user = await prisma.user.findUnique({
    where: { id: payload.uid },
    include: { inviteCode: true },
  });

  if (!user) {
    return { error: "账号不存在，请重新登录", status: 401 };
  }

  if (!user.activeSessionId || user.activeSessionId !== payload.sid) {
    return {
      error: "会话已过期或您的账号已在其他设备登录（单设备保护）",
      status: 401,
    };
  }

  // Deterministic UTC+8 daily reset and 24h auto-unfreeze without requiring an external cron job
  const today = getTodayDateStringUTC8();
  const now = new Date();
  const needsDailyReset = user.lastResetDate !== today;
  const freezeExpired =
    user.status === "FROZEN" && user.frozenUntil !== null && user.frozenUntil <= now;

  if (needsDailyReset || freezeExpired) {
    user = await prisma.user.update({
      where: { id: user.id },
      data: {
        ...(needsDailyReset
          ? { usedToday: 0, strikeCountToday: 0, lastResetDate: today }
          : {}),
        ...(freezeExpired ? { status: "ACTIVE", frozenUntil: null } : {}),
      },
      include: { inviteCode: true },
    });
  }

  return { user };
}

export function getConfiguredAdminCode(): string {
  const code = process.env.ADMIN_DASHBOARD_CODE;
  if (code && !code.startsWith("REPLACE_WITH_")) {
    return code;
  }
  return "atlas-admin-2026";
}

export function verifyAdminPasscode(passcode: string | null | undefined): boolean {
  if (!passcode) return false;
  return safeEqualStrings(String(passcode).trim(), getConfiguredAdminCode());
}

/**
 * Verifies admin authorization via signed HttpOnly cookie or X-Admin-Code header.
 */
export function verifyAdminRequest(request: Request): boolean {
  const adminCookie = getCookieValue(request, ATLAS_ADMIN_COOKIE);
  if (verifyAdminToken(adminCookie)) return true;

  const headerCode = request.headers.get("x-admin-code");
  if (headerCode && verifyAdminPasscode(headerCode)) return true;

  return false;
}

export function serializeUser(user: AuthenticatedUser) {
  const { remainingPercent, usedPercent } = computeQuotaPercentage(
    user.usedToday,
    user.dailyQuota
  );
  return {
    id: user.id,
    email: user.email,
    inviteCode: user.inviteCode?.code ?? null,
    dailyQuota: user.dailyQuota,
    usedToday: user.usedToday,
    remainingPercent,
    usedPercent,
    strikeCountToday: user.strikeCountToday,
    status: user.status,
    frozenUntil: user.frozenUntil ? user.frozenUntil.toISOString() : null,
    expiresAt: user.expiresAt.toISOString(),
  };
}
