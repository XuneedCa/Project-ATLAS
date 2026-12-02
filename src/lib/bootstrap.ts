import { prisma } from "./prisma";
import { DEFAULT_DAILY_TOKEN_BUDGET, MIN_DAILY_TOKEN_BUDGET } from "./settings";
import { getTodayDateStringUTC8 } from "./time";

const QUOTA_UNIT_VERSION_KEY = "quota_unit_version";
const QUOTA_UNIT_VERSION_VALUE = "weighted_token_v1";

const DEFAULT_ACADEMIC_WHITELIST = [
  "冷战",
  "古巴导弹危机",
  "多巴胺受体",
  "阿片类镇痛机制",
  "极权主义政体比较",
];

const STARTER_INVITE_CODES = [
  { code: "ATLAS-2026-IB01", initialQuota: 50_000, validDays: 180, batchNote: "IB DP 首发测试码" },
  { code: "ATLAS-2026-IB02", initialQuota: 100_000, validDays: 180, batchNote: "IB EE 专项测试码" },
  { code: "ATLAS-2026-IB03", initialQuota: 50_000, validDays: 180, batchNote: "IB 科学组测试码" },
];

let seedPromise: Promise<void> | null = null;

/**
 * Ensures today's DailyCircuit row exists, inheriting the most recent academicWhitelist.
 */
export async function ensureTodayCircuit(dateStr: string = getTodayDateStringUTC8()) {
  const existing = await prisma.dailyCircuit.findUnique({ where: { date: dateStr } });
  if (existing) return existing;

  const latest = await prisma.dailyCircuit.findFirst({
    orderBy: { date: "desc" },
  });

  const inheritedWhitelist = latest?.academicWhitelist || JSON.stringify(DEFAULT_ACADEMIC_WHITELIST);

  return prisma.dailyCircuit.upsert({
    where: { date: dateStr },
    update: {},
    create: {
      date: dateStr,
      totalTokens: 0,
      totalRequests: 0,
      isTripped: false,
      academicWhitelist: inheritedWhitelist,
    },
  });
}

export function parseAcademicWhitelist(rawJson: string | null | undefined): string[] {
  if (!rawJson) return [];
  try {
    const parsed = JSON.parse(rawJson);
    return Array.isArray(parsed) ? parsed.map((v) => String(v)).filter(Boolean) : [];
  } catch {
    return [];
  }
}

async function ensureQuotaUnitUpgraded(): Promise<void> {
  const versionRow = await prisma.appSetting.findUnique({
    where: { key: QUOTA_UNIT_VERSION_KEY },
  });
  if (versionRow?.value === QUOTA_UNIT_VERSION_VALUE) {
    return;
  }

  const [legacyUsers, legacyInvites] = await Promise.all([
    prisma.user.findMany({
      where: { dailyQuota: { lt: 1000 } },
      select: { id: true, dailyQuota: true },
    }),
    prisma.inviteCode.findMany({
      where: { initialQuota: { lt: 1000 } },
      select: { id: true, initialQuota: true },
    }),
  ]);

  for (const u of legacyUsers) {
    const converted = Math.max(
      MIN_DAILY_TOKEN_BUDGET,
      Math.round((u.dailyQuota / 50) * DEFAULT_DAILY_TOKEN_BUDGET)
    );
    await prisma.user.update({
      where: { id: u.id },
      data: { dailyQuota: converted, usedToday: 0 },
    });
  }

  for (const c of legacyInvites) {
    const converted = Math.max(
      MIN_DAILY_TOKEN_BUDGET,
      Math.round((c.initialQuota / 50) * DEFAULT_DAILY_TOKEN_BUDGET)
    );
    await prisma.inviteCode.update({
      where: { id: c.id },
      data: { initialQuota: converted },
    });
  }

  await prisma.appSetting.upsert({
    where: { key: QUOTA_UNIT_VERSION_KEY },
    update: { value: QUOTA_UNIT_VERSION_VALUE },
    create: { key: QUOTA_UNIT_VERSION_KEY, value: QUOTA_UNIT_VERSION_VALUE },
  });
}

async function runInitialSeed(): Promise<void> {
  const domainCount = await prisma.allowedDomain.count();
  if (domainCount === 0) {
    const rawDomains =
      process.env.INITIAL_ALLOWED_DOMAINS || "school.edu.cn,student.ib.org";
    const domains = rawDomains
      .split(",")
      .map((d) => d.replace(/^@/, "").trim().toLowerCase())
      .filter(Boolean);

    for (const domain of domains) {
      await prisma.allowedDomain.upsert({
        where: { domain },
        update: {},
        create: {
          domain,
          description: "初始校园邮箱白名单",
          isActive: true,
        },
      });
    }
  }

  const shouldSeedStarterInvites =
    process.env.NODE_ENV !== "production" || process.env.SEED_STARTER_INVITES === "true";
  const inviteCount = await prisma.inviteCode.count();
  if (inviteCount === 0 && shouldSeedStarterInvites) {
    for (const item of STARTER_INVITE_CODES) {
      await prisma.inviteCode.upsert({
        where: { code: item.code },
        update: {},
        create: {
          code: item.code,
          initialQuota: item.initialQuota,
          validDays: item.validDays,
          batchNote: item.batchNote,
          status: "UNUSED",
        },
      });
    }
  }

  await ensureQuotaUnitUpgraded();
  await ensureTodayCircuit();
}

/**
 * Idempotently seeds initial domains, starter invite codes, and today's DailyCircuit once per process.
 */
export async function ensureDatabaseSeeded(): Promise<void> {
  if (!seedPromise) {
    seedPromise = runInitialSeed().catch((err) => {
      seedPromise = null;
      throw err;
    });
  }
  await seedPromise;
}
