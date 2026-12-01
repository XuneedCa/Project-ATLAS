import { DEFAULT_SYSTEM_PROMPT } from "./moderation";
import { prisma } from "./prisma";

const SYSTEM_PROMPT_KEY = "system_prompt";
const DEFAULT_TOKEN_BUDGET_KEY = "default_daily_token_budget";
const CACHE_TTL_MS = 30 * 1000;
export const SYSTEM_PROMPT_MAX_LENGTH = 4000;
export const DEFAULT_DAILY_TOKEN_BUDGET = 50_000;
export const MIN_DAILY_TOKEN_BUDGET = 5_000;
export const MAX_DAILY_TOKEN_BUDGET = 10_000_000;

let promptCache: { value: string | null; loadedAt: number } | null = null;
let defaultBudgetCache: { value: number; loadedAt: number } | null = null;

/**
 * 读取后台保存的自定义系统提示词；未设置（或为空）时返回 null，表示使用默认值。
 */
export async function getCustomSystemPrompt(): Promise<string | null> {
  if (promptCache && Date.now() - promptCache.loadedAt < CACHE_TTL_MS) {
    return promptCache.value;
  }
  let value: string | null = null;
  try {
    const row = await prisma.appSetting.findUnique({ where: { key: SYSTEM_PROMPT_KEY } });
    value = row && row.value.trim() ? row.value : null;
  } catch {
    value = null;
  }
  promptCache = { value, loadedAt: Date.now() };
  return value;
}

export async function getSystemPromptState() {
  const custom = await getCustomSystemPrompt();
  return {
    value: custom ?? DEFAULT_SYSTEM_PROMPT,
    isDefault: custom === null,
    defaultValue: DEFAULT_SYSTEM_PROMPT,
  };
}

export async function saveSystemPrompt(value: string): Promise<void> {
  await prisma.appSetting.upsert({
    where: { key: SYSTEM_PROMPT_KEY },
    update: { value },
    create: { key: SYSTEM_PROMPT_KEY, value },
  });
  promptCache = null;
}

export async function resetSystemPrompt(): Promise<void> {
  await prisma.appSetting.deleteMany({ where: { key: SYSTEM_PROMPT_KEY } });
  promptCache = null;
}

/**
 * 生成本次请求实际发给模型的系统提示词：取后台自定义值或默认值，并把 {{model}} 替换为当前底层模型。
 */
export async function buildSystemInstruction(model: {
  label: string;
  providerLabel: string;
}): Promise<string> {
  const custom = await getCustomSystemPrompt();
  const template = custom ?? DEFAULT_SYSTEM_PROMPT;
  return template.split("{{model}}").join(`${model.label}（${model.providerLabel}）`);
}

function clampDailyTokenBudget(raw: unknown): number {
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return DEFAULT_DAILY_TOKEN_BUDGET;
  return Math.max(
    MIN_DAILY_TOKEN_BUDGET,
    Math.min(MAX_DAILY_TOKEN_BUDGET, Math.round(parsed))
  );
}

export async function getDefaultDailyTokenBudget(): Promise<number> {
  if (defaultBudgetCache && Date.now() - defaultBudgetCache.loadedAt < CACHE_TTL_MS) {
    return defaultBudgetCache.value;
  }
  const envFallback = process.env.DEFAULT_DAILY_TOKEN_BUDGET
    ? clampDailyTokenBudget(process.env.DEFAULT_DAILY_TOKEN_BUDGET)
    : DEFAULT_DAILY_TOKEN_BUDGET;
  let value = envFallback;
  try {
    const row = await prisma.appSetting.findUnique({ where: { key: DEFAULT_TOKEN_BUDGET_KEY } });
    if (row?.value) {
      value = clampDailyTokenBudget(row.value);
    }
  } catch {
    value = envFallback;
  }
  defaultBudgetCache = { value, loadedAt: Date.now() };
  return value;
}

export async function saveDefaultDailyTokenBudget(budget: number): Promise<number> {
  const clean = clampDailyTokenBudget(budget);
  await prisma.appSetting.upsert({
    where: { key: DEFAULT_TOKEN_BUDGET_KEY },
    update: { value: String(clean) },
    create: { key: DEFAULT_TOKEN_BUDGET_KEY, value: String(clean) },
  });
  defaultBudgetCache = { value: clean, loadedAt: Date.now() };
  return clean;
}

export function computeQuotaPercentage(
  usedWeightedTokens: number,
  dailyTokenBudget: number
): {
  remainingPercent: number;
  usedPercent: number;
  remainingTokens: number;
} {
  const safeBudget = Math.max(0, Number(dailyTokenBudget) || 0);
  const safeUsed = Math.max(0, Number(usedWeightedTokens) || 0);
  const rawRemaining =
    safeBudget > 0 ? Math.max(0, Math.min(100, ((safeBudget - safeUsed) / safeBudget) * 100)) : 0;
  const remainingPercent = Math.round(rawRemaining * 10) / 10;
  const usedPercent = Math.round((100 - remainingPercent) * 10) / 10;
  return {
    remainingPercent,
    usedPercent,
    remainingTokens: Math.max(0, safeBudget - safeUsed),
  };
}
