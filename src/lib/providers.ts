/**
 * ATLAS Multi-Provider Streaming AI Gateway
 * Supports:
 * - Google Gemini (Topology B direct API & Topology A Cloudflare Worker relay)
 * - DeepSeek (deepseek-chat, deepseek-reasoner with reasoning_content)
 * - OpenAI (gpt-4o-mini, gpt-4o)
 * - Anthropic Claude (claude-3-5-haiku-latest, claude-sonnet-4-20250514)
 * - Custom OpenAI-compatible endpoints (OpenRouter, Qwen, SiliconFlow, Moonshot, OneAPI, Ollama)
 */

import { prisma } from "./prisma";

export type ProviderId = "gemini" | "deepseek" | "openai" | "anthropic" | "custom";

export interface ModelDefinition {
  id: string;
  label: string;
  provider: ProviderId;
  providerLabel: string;
  tokenMultiplier: number;
  supportsReasoning?: boolean;
  configured: boolean;
  source?: "live" | "preset";
}

export interface ProviderFetchError {
  provider: ProviderId;
  label: string;
  error: string;
}

export interface LiveCatalogResult {
  models: ModelDefinition[];
  errors: ProviderFetchError[];
}

export interface StoredModelCatalog {
  models: ModelDefinition[];
  errors: ProviderFetchError[];
  syncedAt: string | null;
}

export interface AdminModelDefinition extends ModelDefinition {
  enabled: boolean;
}

export interface AdminModelCatalog {
  models: AdminModelDefinition[];
  errors: ProviderFetchError[];
  syncedAt: string | null;
  selectionConfigured: boolean;
  enabledCount: number;
}

export interface ProviderStatus {
  id: ProviderId;
  label: string;
  configured: boolean;
  baseUrlConfigured: boolean;
}

export interface ChatHistoryTurn {
  role: "user" | "assistant";
  content: string;
}

export type StreamChunk =
  | { type: "delta"; text?: string; reasoning?: string }
  | { type: "usage"; totalTokens: number }
  | { type: "done"; finishReason?: string };

const GEMINI_SAFETY_SETTINGS = [
  { category: "HARM_CATEGORY_HATE_SPEECH", threshold: "BLOCK_LOW_AND_ABOVE" },
  { category: "HARM_CATEGORY_SEXUALLY_EXPLICIT", threshold: "BLOCK_LOW_AND_ABOVE" },
  { category: "HARM_CATEGORY_DANGEROUS_CONTENT", threshold: "BLOCK_LOW_AND_ABOVE" },
  { category: "HARM_CATEGORY_HARASSMENT", threshold: "BLOCK_LOW_AND_ABOVE" },
];

interface DbProviderOverride {
  provider: string;
  apiKey: string;
  baseUrl: string;
  extra: Record<string, string>;
}

const MODEL_CATALOG_SETTING_KEY = "model_catalog";
const ENABLED_MODELS_SETTING_KEY = "enabled_models";
const MODEL_MULTIPLIERS_SETTING_KEY = "model_multipliers";
const DB_CONFIG_CACHE_TTL_MS = 30 * 1000;
let dbOverridesCache: { map: Map<string, DbProviderOverride>; loadedAt: number } | null = null;
let rawCatalogCache: { catalog: StoredModelCatalog; loadedAt: number } | null = null;
let enabledModelsCache: { configured: boolean; ids: string[]; loadedAt: number } | null = null;
let modelMultipliersCache: { map: Record<string, number>; loadedAt: number } | null = null;
let inFlightModelSync: Promise<StoredModelCatalog> | null = null;

export function invalidateProviderCache(): void {
  dbOverridesCache = null;
  rawCatalogCache = null;
  enabledModelsCache = null;
  modelMultipliersCache = null;
  inFlightModelSync = null;
}

async function ensureProviderOverridesLoaded(): Promise<Map<string, DbProviderOverride>> {
  if (dbOverridesCache && Date.now() - dbOverridesCache.loadedAt < DB_CONFIG_CACHE_TTL_MS) {
    return dbOverridesCache.map;
  }
  const map = new Map<string, DbProviderOverride>();
  try {
    const rows = await prisma.providerConfig.findMany();
    for (const row of rows) {
      let extra: Record<string, string> = {};
      try {
        const parsed = JSON.parse(row.extraJson || "{}");
        if (parsed && typeof parsed === "object") {
          extra = parsed as Record<string, string>;
        }
      } catch {
        extra = {};
      }
      map.set(row.provider, {
        provider: row.provider,
        apiKey: (row.apiKey || "").trim(),
        baseUrl: (row.baseUrl || "").trim().replace(/\/+$/, ""),
        extra,
      });
    }
  } catch {
    // Graceful fallback to env vars if DB is unavailable (e.g. unit test)
  }
  dbOverridesCache = { map, loadedAt: Date.now() };
  return map;
}

function getOverride(provider: ProviderId): DbProviderOverride | undefined {
  return dbOverridesCache?.map.get(provider);
}

export function maskSecretKey(raw: string): string {
  if (!raw) return "";
  if (raw.length <= 10) return "••••••";
  return `${raw.slice(0, 5)}••••${raw.slice(-4)}`;
}

function cleanEnvSecret(raw: string | undefined): string {
  const val = (raw || "").trim();
  if (!val || val.startsWith("YOUR_") || val.startsWith("REPLACE_WITH_")) {
    return "";
  }
  return val;
}

const METADATA_HOSTS = new Set([
  "169.254.169.254",
  "169.254.170.2",
  "100.100.100.200",
  "metadata.google.internal",
  "metadata.goog",
]);

function isPrivateOrLocalHostname(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "0.0.0.0" ||
    host === "::" ||
    host === "::1"
  ) {
    return true;
  }
  if (
    host.startsWith("127.") ||
    host.startsWith("10.") ||
    host.startsWith("192.168.") ||
    host.startsWith("169.254.") ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(host)
  ) {
    return true;
  }
  if (
    host.startsWith("fc") ||
    host.startsWith("fd") ||
    host.startsWith("fe80:") ||
    host.startsWith("::ffff:")
  ) {
    return true;
  }
  return false;
}

/**
 * Validates provider Base URL against SSRF (blocks metadata endpoints, private IPs, and insecure HTTP in production).
 */
export function validateProviderBaseUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error("Base URL 格式无效");
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error("Base URL 仅支持 https:// 或 http:// 协议");
  }

  const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!host) {
    throw new Error("Base URL 缺少主机名");
  }

  if (METADATA_HOSTS.has(host)) {
    throw new Error("禁止配置云元数据地址作为 Base URL");
  }

  const allowPrivate = process.env.ALLOW_PRIVATE_PROVIDER_URLS === "true";
  const isPrivate = isPrivateOrLocalHostname(host);

  if (!allowPrivate) {
    if (process.env.NODE_ENV === "production") {
      if (parsed.protocol !== "https:") {
        throw new Error("生产环境 Base URL 必须使用 https:// 协议");
      }
      if (isPrivate) {
        throw new Error("禁止配置内网或回环地址作为 Base URL");
      }
    } else {
      const isLoopback = host === "localhost" || host === "127.0.0.1" || host === "::1";
      if (isPrivate && !isLoopback) {
        throw new Error("禁止配置内网或链路本地地址作为 Base URL");
      }
      if (!isLoopback && parsed.protocol !== "https:") {
        throw new Error("非本地 Base URL 必须使用 https:// 协议");
      }
    }
  }

  return parsed.toString().replace(/\/+$/, "");
}

function getGeminiConfig() {
  const db = getOverride("gemini");
  const envKey =
    cleanEnvSecret(process.env.GEMINI_API_KEY) ||
    cleanEnvSecret(process.env.GEMINI_API_KEY_ENV);
  const apiKey = db?.apiKey || envKey;
  const baseUrl = (
    db?.baseUrl ||
    process.env.GEMINI_BASE_URL ||
    "https://generativelanguage.googleapis.com"
  )
    .trim()
    .replace(/\/+$/, "");
  const relaySignature =
    cleanEnvSecret(db?.extra?.relaySignature) ||
    cleanEnvSecret(process.env.INTERNAL_RELAY_SIGNATURE);
  const isCustomRelay =
    Boolean(relaySignature) &&
    baseUrl !== "https://generativelanguage.googleapis.com";
  const source: "db" | "env" | "none" = db?.apiKey || db?.extra?.relaySignature
    ? "db"
    : envKey || cleanEnvSecret(process.env.INTERNAL_RELAY_SIGNATURE)
      ? "env"
      : "none";
  return {
    apiKey,
    baseUrl,
    relaySignature,
    isCustomRelay,
    source,
    configured: Boolean(apiKey || isCustomRelay),
  };
}

function getDeepSeekConfig() {
  const db = getOverride("deepseek");
  const envKey = cleanEnvSecret(process.env.DEEPSEEK_API_KEY);
  const apiKey = db?.apiKey || envKey;
  const baseUrl = (db?.baseUrl || process.env.DEEPSEEK_BASE_URL || "https://api.deepseek.com/v1")
    .trim()
    .replace(/\/+$/, "");
  const source: "db" | "env" | "none" = db?.apiKey ? "db" : envKey ? "env" : "none";
  return { apiKey, baseUrl, source, configured: Boolean(apiKey) };
}

function getOpenAIConfig() {
  const db = getOverride("openai");
  const envKey = cleanEnvSecret(process.env.OPENAI_API_KEY);
  const apiKey = db?.apiKey || envKey;
  const baseUrl = (db?.baseUrl || process.env.OPENAI_BASE_URL || "https://api.openai.com/v1")
    .trim()
    .replace(/\/+$/, "");
  const source: "db" | "env" | "none" = db?.apiKey ? "db" : envKey ? "env" : "none";
  return { apiKey, baseUrl, source, configured: Boolean(apiKey) };
}

function getAnthropicConfig() {
  const db = getOverride("anthropic");
  const envKey = cleanEnvSecret(process.env.ANTHROPIC_API_KEY);
  const apiKey = db?.apiKey || envKey;
  const baseUrl = (db?.baseUrl || process.env.ANTHROPIC_BASE_URL || "https://api.anthropic.com")
    .trim()
    .replace(/\/+$/, "");
  const source: "db" | "env" | "none" = db?.apiKey ? "db" : envKey ? "env" : "none";
  return { apiKey, baseUrl, source, configured: Boolean(apiKey) };
}

function getCustomOpenAIConfig() {
  const db = getOverride("custom");
  const envKey = cleanEnvSecret(process.env.CUSTOM_OPENAI_API_KEY);
  const apiKey = db?.apiKey || envKey;
  const baseUrl = (db?.baseUrl || process.env.CUSTOM_OPENAI_BASE_URL || "")
    .trim()
    .replace(/\/+$/, "");
  const label = (db?.extra?.label || process.env.CUSTOM_OPENAI_LABEL || "Custom OpenAI").trim();
  const rawModels = (
    db?.extra?.models ||
    process.env.CUSTOM_OPENAI_MODELS ||
    ""
  ).trim();

  const models = rawModels
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const [idPart, multPart] = entry.split(":");
      const id = idPart.trim();
      const parsedMult = Number(multPart);
      const tokenMultiplier =
        Number.isFinite(parsedMult) && parsedMult >= 0.1
          ? Math.round(Math.min(50, parsedMult) * 100) / 100
          : 1;
      return { id, tokenMultiplier };
    });

  const source: "db" | "env" | "none" = db?.apiKey ? "db" : envKey ? "env" : "none";

  return {
    apiKey,
    baseUrl,
    label,
    rawModels,
    models,
    source,
    configured: Boolean(apiKey && baseUrl),
  };
}

export async function getProviderStatusesAsync(): Promise<ProviderStatus[]> {
  await ensureProviderOverridesLoaded();
  return getProviderStatuses();
}

export async function getAdminProviderConfigs() {
  await ensureProviderOverridesLoaded();
  const gemini = getGeminiConfig();
  const deepseek = getDeepSeekConfig();
  const openai = getOpenAIConfig();
  const anthropic = getAnthropicConfig();
  const custom = getCustomOpenAIConfig();

  return [
    {
      id: "gemini" as ProviderId,
      label: "Google Gemini",
      configured: gemini.configured,
      source: gemini.source,
      keyMasked: maskSecretKey(gemini.apiKey),
      baseUrl: gemini.baseUrl,
      extra: {
        relaySignatureMasked: maskSecretKey(gemini.relaySignature),
      },
    },
    {
      id: "deepseek" as ProviderId,
      label: "DeepSeek",
      configured: deepseek.configured,
      source: deepseek.source,
      keyMasked: maskSecretKey(deepseek.apiKey),
      baseUrl: deepseek.baseUrl,
      extra: {},
    },
    {
      id: "openai" as ProviderId,
      label: "OpenAI",
      configured: openai.configured,
      source: openai.source,
      keyMasked: maskSecretKey(openai.apiKey),
      baseUrl: openai.baseUrl,
      extra: {},
    },
    {
      id: "anthropic" as ProviderId,
      label: "Anthropic Claude",
      configured: anthropic.configured,
      source: anthropic.source,
      keyMasked: maskSecretKey(anthropic.apiKey),
      baseUrl: anthropic.baseUrl,
      extra: {},
    },
    {
      id: "custom" as ProviderId,
      label: custom.label,
      configured: custom.configured,
      source: custom.source,
      keyMasked: maskSecretKey(custom.apiKey),
      baseUrl: custom.baseUrl,
      extra: {
        label: custom.label,
        models: custom.rawModels,
      },
    },
  ];
}

export function getProviderStatuses(): ProviderStatus[] {
  const gemini = getGeminiConfig();
  const deepseek = getDeepSeekConfig();
  const openai = getOpenAIConfig();
  const anthropic = getAnthropicConfig();
  const custom = getCustomOpenAIConfig();

  return [
    {
      id: "gemini",
      label: "Google Gemini",
      configured: gemini.configured,
      baseUrlConfigured: Boolean(gemini.baseUrl),
    },
    {
      id: "deepseek",
      label: "DeepSeek",
      configured: deepseek.configured,
      baseUrlConfigured: Boolean(deepseek.baseUrl),
    },
    {
      id: "openai",
      label: "OpenAI",
      configured: openai.configured,
      baseUrlConfigured: Boolean(openai.baseUrl),
    },
    {
      id: "anthropic",
      label: "Anthropic Claude",
      configured: anthropic.configured,
      baseUrlConfigured: Boolean(anthropic.baseUrl),
    },
    {
      id: "custom",
      label: custom.label,
      configured: custom.configured,
      baseUrlConfigured: Boolean(custom.baseUrl),
    },
  ];
}

const MODEL_CACHE_TTL_MS = 5 * 60 * 1000;

function normalizeMultiplier(raw: unknown): number | null {
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) return null;
  const clamped = Math.max(0.1, Math.min(50, num));
  return Math.round(clamped * 100) / 100;
}

function inferTokenMultiplier(modelId: string): number {
  const lower = modelId.toLowerCase();
  if (lower.includes("flash") || lower.includes("mini") || lower.includes("nano") || lower.includes("haiku") || lower.includes("lite")) {
    return 1;
  }
  if (lower.includes("reasoner") || lower.includes("-r1") || lower.includes("thinking")) {
    return 2;
  }
  if (
    lower.includes("-pro") ||
    lower.includes("opus") ||
    lower.includes("sonnet") ||
    lower.includes("gpt-4o") ||
    lower.includes("gpt-4.1") ||
    lower.includes("gpt-5") ||
    lower.includes("-max") ||
    /^o[134](-|$)/.test(lower)
  ) {
    return 5;
  }
  return 1;
}

function inferSupportsReasoning(modelId: string): boolean {
  const lower = modelId.toLowerCase();
  return lower.includes("reasoner") || lower.includes("-r1") || lower.includes("thinking");
}

function formatFetchError(err: unknown): string {
  if (err instanceof Error) {
    if (err.name === "TimeoutError" || err.name === "AbortError") {
      return "连接超时（请检查代理或 Base URL）";
    }
    return err.message;
  }
  return String(err);
}

async function fetchGeminiLiveModels(): Promise<{
  models: ModelDefinition[];
  error?: string;
}> {
  const cfg = getGeminiConfig();
  if (!cfg.configured) return { models: [] };

  try {
    const safeBaseUrl = validateProviderBaseUrl(cfg.baseUrl);
    let res: Response;
    if (cfg.isCustomRelay) {
      res = await fetch(`${safeBaseUrl}/models`, {
        headers: { "X-Internal-Auth": cfg.relaySignature },
        signal: AbortSignal.timeout(4500),
      });
    } else {
      res = await fetch(
        `${safeBaseUrl}/v1beta/models?key=${encodeURIComponent(cfg.apiKey)}&pageSize=100`,
        { signal: AbortSignal.timeout(4500) }
      );
    }
    if (!res.ok) {
      return { models: [], error: `HTTP ${res.status}` };
    }
    const data = (await res.json()) as {
      models?: Array<{
        name?: string;
        displayName?: string;
        supportedGenerationMethods?: string[];
      }>;
    };
    if (!Array.isArray(data.models)) {
      return { models: [], error: "响应格式异常" };
    }

    const list: ModelDefinition[] = [];
    for (const m of data.models) {
      const rawName = (m.name || "").replace(/^models\//, "").trim();
      if (!rawName) continue;
      const methods = m.supportedGenerationMethods || [];
      if (methods.length > 0 && !methods.includes("generateContent")) continue;
      const lower = rawName.toLowerCase();
      if (!lower.includes("gemini")) continue;
      if (
        lower.includes("embedding") ||
        lower.includes("imagen") ||
        lower.includes("veo") ||
        lower.includes("tts") ||
        lower.includes("aqa")
      ) {
        continue;
      }
      list.push({
        id: rawName,
        label: m.displayName || rawName,
        provider: "gemini",
        providerLabel: "Google Gemini",
        tokenMultiplier: inferTokenMultiplier(rawName),
        supportsReasoning: inferSupportsReasoning(rawName),
        configured: true,
        source: "live",
      });
    }
    return { models: list };
  } catch (err) {
    return { models: [], error: formatFetchError(err) };
  }
}

async function fetchOpenAICompatibleLiveModels(params: {
  provider: "deepseek" | "openai" | "custom";
  providerLabel: string;
  baseUrl: string;
  apiKey: string;
  costOverrides?: Map<string, number>;
}): Promise<{ models: ModelDefinition[]; error?: string }> {
  try {
    const safeBaseUrl = validateProviderBaseUrl(params.baseUrl);
    const res = await fetch(`${safeBaseUrl}/models`, {
      headers: { Authorization: `Bearer ${params.apiKey}` },
      signal: AbortSignal.timeout(4500),
    });
    if (!res.ok) {
      return { models: [], error: `HTTP ${res.status}` };
    }
    const payload = (await res.json()) as { data?: Array<{ id?: string }> };
    if (!Array.isArray(payload.data)) {
      return { models: [], error: "响应格式异常" };
    }

    const list: ModelDefinition[] = [];
    for (const item of payload.data) {
      const id = (item.id || "").trim();
      if (!id) continue;
      const lower = id.toLowerCase();
      if (params.provider === "openai") {
        const isChatFamily =
          lower.startsWith("gpt-") ||
          lower.startsWith("chatgpt-") ||
          /^o[134](-|$)/.test(lower);
        const isNonChat =
          lower.includes("audio") ||
          lower.includes("realtime") ||
          lower.includes("transcribe") ||
          lower.includes("tts") ||
          lower.includes("search") ||
          lower.includes("image");
        if (!isChatFamily || isNonChat) continue;
      }
      list.push({
        id,
        label: id,
        provider: params.provider,
        providerLabel: params.providerLabel,
        tokenMultiplier: params.costOverrides?.get(id) ?? inferTokenMultiplier(id),
        supportsReasoning: inferSupportsReasoning(id),
        configured: true,
        source: "live",
      });
    }
    return { models: list.sort((a, b) => a.id.localeCompare(b.id)) };
  } catch (err) {
    return { models: [], error: formatFetchError(err) };
  }
}

async function fetchAnthropicLiveModels(): Promise<{
  models: ModelDefinition[];
  error?: string;
}> {
  const cfg = getAnthropicConfig();
  if (!cfg.configured) return { models: [] };

  try {
    const safeBaseUrl = validateProviderBaseUrl(cfg.baseUrl);
    const res = await fetch(`${safeBaseUrl}/v1/models`, {
      headers: {
        "x-api-key": cfg.apiKey,
        "anthropic-version": "2023-06-01",
      },
      signal: AbortSignal.timeout(4500),
    });
    if (!res.ok) {
      return { models: [], error: `HTTP ${res.status}` };
    }
    const payload = (await res.json()) as {
      data?: Array<{ id?: string; display_name?: string }>;
    };
    if (!Array.isArray(payload.data)) {
      return { models: [], error: "响应格式异常" };
    }

    const list: ModelDefinition[] = [];
    for (const item of payload.data) {
      const id = (item.id || "").trim();
      if (!id) continue;
      list.push({
        id,
        label: item.display_name || id,
        provider: "anthropic",
        providerLabel: "Anthropic Claude",
        tokenMultiplier: inferTokenMultiplier(id),
        supportsReasoning: inferSupportsReasoning(id),
        configured: true,
        source: "live",
      });
    }
    return { models: list };
  } catch (err) {
    return { models: [], error: formatFetchError(err) };
  }
}

/**
 * Reads the full raw admin-synced model catalog from SQLite (`AppSetting` key = "model_catalog").
 */
async function readRawModelCatalog(): Promise<StoredModelCatalog> {
  if (rawCatalogCache && Date.now() - rawCatalogCache.loadedAt < DB_CONFIG_CACHE_TTL_MS) {
    return rawCatalogCache.catalog;
  }

  let catalog: StoredModelCatalog = { models: [], errors: [], syncedAt: null };
  try {
    const row = await prisma.appSetting.findUnique({
      where: { key: MODEL_CATALOG_SETTING_KEY },
    });
    if (row?.value) {
      const parsed = JSON.parse(row.value) as Partial<StoredModelCatalog>;
      catalog = {
        models: Array.isArray(parsed.models) ? parsed.models : [],
        errors: Array.isArray(parsed.errors) ? parsed.errors : [],
        syncedAt: typeof parsed.syncedAt === "string" ? parsed.syncedAt : null,
      };
    }
  } catch {
    catalog = { models: [], errors: [], syncedAt: null };
  }

  rawCatalogCache = { catalog, loadedAt: Date.now() };
  return catalog;
}

/**
 * Reads the persisted admin model selection from SQLite (`AppSetting` key = "enabled_models").
 */
async function readEnabledModelsSetting(): Promise<{ configured: boolean; ids: string[] }> {
  if (
    enabledModelsCache &&
    Date.now() - enabledModelsCache.loadedAt < DB_CONFIG_CACHE_TTL_MS
  ) {
    return { configured: enabledModelsCache.configured, ids: enabledModelsCache.ids };
  }

  let result: { configured: boolean; ids: string[] } = { configured: false, ids: [] };
  try {
    const row = await prisma.appSetting.findUnique({
      where: { key: ENABLED_MODELS_SETTING_KEY },
    });
    if (row?.value) {
      const parsed = JSON.parse(row.value);
      if (Array.isArray(parsed)) {
        const ids = Array.from(
          new Set(
            parsed
              .filter((v): v is string => typeof v === "string")
              .map((v) => v.trim())
              .filter(Boolean)
          )
        );
        result = { configured: true, ids };
      }
    }
  } catch {
    result = { configured: false, ids: [] };
  }

  enabledModelsCache = { ...result, loadedAt: Date.now() };
  return result;
}

/**
 * Reads persisted admin model multipliers from SQLite (`AppSetting` key = "model_multipliers").
 */
async function readModelMultipliersSetting(): Promise<Record<string, number>> {
  if (
    modelMultipliersCache &&
    Date.now() - modelMultipliersCache.loadedAt < DB_CONFIG_CACHE_TTL_MS
  ) {
    return modelMultipliersCache.map;
  }

  let map: Record<string, number> = {};
  try {
    const row = await prisma.appSetting.findUnique({
      where: { key: MODEL_MULTIPLIERS_SETTING_KEY },
    });
    if (row?.value) {
      const parsed = JSON.parse(row.value);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const clean: Record<string, number> = {};
        for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
          const norm = normalizeMultiplier(v);
          if (k.trim() && norm !== null) {
            clean[k.trim()] = norm;
          }
        }
        map = clean;
      }
    }
  } catch {
    map = {};
  }

  modelMultipliersCache = { map, loadedAt: Date.now() };
  return map;
}

/**
 * Returns all synced models annotated with each model's admin-enabled flag and effective multiplier.
 */
export async function getAdminModelCatalog(): Promise<AdminModelCatalog> {
  const [raw, enabledSetting, multiplierOverrides] = await Promise.all([
    readRawModelCatalog(),
    readEnabledModelsSetting(),
    readModelMultipliersSetting(),
  ]);
  const enabledSet = new Set(enabledSetting.ids);
  const models: AdminModelDefinition[] = raw.models.map((rawModel) => {
    const legacyRecord = rawModel as ModelDefinition & { quotaCost?: number };
    const { quotaCost: legacyCost, ...rest } = legacyRecord;
    const baseMultiplier =
      normalizeMultiplier(rest.tokenMultiplier) ??
      normalizeMultiplier(legacyCost) ??
      inferTokenMultiplier(rest.id);
    const effectiveMultiplier = multiplierOverrides[rest.id] ?? baseMultiplier;
    return {
      ...rest,
      tokenMultiplier: effectiveMultiplier,
      enabled: enabledSetting.configured ? enabledSet.has(rest.id) : true,
    };
  });
  return {
    models,
    errors: raw.errors,
    syncedAt: raw.syncedAt,
    selectionConfigured: enabledSetting.configured,
    enabledCount: models.filter((m) => m.enabled).length,
  };
}

/**
 * Persists the admin-approved model IDs so only selected models are exposed to students.
 */
export async function saveEnabledModels(modelIds: string[]): Promise<AdminModelCatalog> {
  return saveAdminModelSettings({ modelIds });
}

/**
 * Persists per-model token billing multipliers (`[0.1, 50]`).
 */
export async function saveModelMultipliers(
  multipliers: Record<string, unknown>
): Promise<AdminModelCatalog> {
  return saveAdminModelSettings({ multipliers });
}

/**
 * Atomically saves admin model visibility selections and/or custom token multipliers.
 */
export async function saveAdminModelSettings(input: {
  modelIds?: string[];
  multipliers?: Record<string, unknown>;
}): Promise<AdminModelCatalog> {
  if (Array.isArray(input.modelIds)) {
    const cleaned = Array.from(
      new Set(
        input.modelIds
          .filter((id): id is string => typeof id === "string")
          .map((id) => id.trim())
          .filter(Boolean)
      )
    );
    await prisma.appSetting.upsert({
      where: { key: ENABLED_MODELS_SETTING_KEY },
      update: { value: JSON.stringify(cleaned) },
      create: { key: ENABLED_MODELS_SETTING_KEY, value: JSON.stringify(cleaned) },
    });
    enabledModelsCache = { configured: true, ids: cleaned, loadedAt: Date.now() };
  }

  if (input.multipliers && typeof input.multipliers === "object" && !Array.isArray(input.multipliers)) {
    const existing = await readModelMultipliersSetting();
    const merged: Record<string, number> = { ...existing };
    for (const [rawKey, rawVal] of Object.entries(input.multipliers)) {
      const key = rawKey.trim();
      if (!key) continue;
      const norm = normalizeMultiplier(rawVal);
      if (norm !== null) {
        merged[key] = norm;
      }
    }
    await prisma.appSetting.upsert({
      where: { key: MODEL_MULTIPLIERS_SETTING_KEY },
      update: { value: JSON.stringify(merged) },
      create: { key: MODEL_MULTIPLIERS_SETTING_KEY, value: JSON.stringify(merged) },
    });
    modelMultipliersCache = { map: merged, loadedAt: Date.now() };
  }

  return getAdminModelCatalog();
}

/**
 * Reads the admin-approved published model catalog from SQLite.
 * Never calls upstream provider APIs during student page loads or chat requests.
 */
export async function getPublishedModelCatalog(): Promise<StoredModelCatalog> {
  const adminCatalog = await getAdminModelCatalog();
  const models: ModelDefinition[] = adminCatalog.models
    .filter((m) => m.enabled)
    .map(({ enabled: _enabled, ...model }) => model);
  return {
    models,
    errors: adminCatalog.errors,
    syncedAt: adminCatalog.syncedAt,
  };
}

/**
 * Admin-only action: fetches live models strictly from configured providers' `/models`
 * endpoints (single-flight deduplicated, zero hardcoded preset fallbacks) and persists
 * the resulting catalog to SQLite for student consumption.
 */
export async function syncLiveModelCatalog(): Promise<StoredModelCatalog> {
  await ensureProviderOverridesLoaded();
  if (inFlightModelSync) {
    return inFlightModelSync;
  }

  inFlightModelSync = (async () => {
    const deepseek = getDeepSeekConfig();
    const openai = getOpenAIConfig();
    const custom = getCustomOpenAIConfig();
    const customOverrides = new Map(custom.models.map((m) => [m.id, m.tokenMultiplier]));

    const tasks: Array<{
      provider: ProviderId;
      label: string;
      promise: Promise<{ models: ModelDefinition[]; error?: string }>;
    }> = [
      { provider: "gemini", label: "Google Gemini", promise: fetchGeminiLiveModels() },
      {
        provider: "deepseek",
        label: "DeepSeek",
        promise: deepseek.configured
          ? fetchOpenAICompatibleLiveModels({
              provider: "deepseek",
              providerLabel: "DeepSeek",
              baseUrl: deepseek.baseUrl,
              apiKey: deepseek.apiKey,
            })
          : Promise.resolve({ models: [] }),
      },
      {
        provider: "openai",
        label: "OpenAI",
        promise: openai.configured
          ? fetchOpenAICompatibleLiveModels({
              provider: "openai",
              providerLabel: "OpenAI",
              baseUrl: openai.baseUrl,
              apiKey: openai.apiKey,
            })
          : Promise.resolve({ models: [] }),
      },
      { provider: "anthropic", label: "Anthropic Claude", promise: fetchAnthropicLiveModels() },
      {
        provider: "custom",
        label: custom.label,
        promise: custom.configured
          ? fetchOpenAICompatibleLiveModels({
              provider: "custom",
              providerLabel: custom.label,
              baseUrl: custom.baseUrl,
              apiKey: custom.apiKey,
              costOverrides: customOverrides,
            })
          : Promise.resolve({ models: [] }),
      },
    ];

    const settled = await Promise.all(tasks.map((t) => t.promise));
    const models: ModelDefinition[] = [];
    const errors: ProviderFetchError[] = [];

    settled.forEach((res, idx) => {
      const task = tasks[idx];
      if (res.models.length > 0) {
        models.push(...res.models);
      }
      if (res.error) {
        errors.push({ provider: task.provider, label: task.label, error: res.error });
      }
    });

    const catalog: StoredModelCatalog = {
      models,
      errors,
      syncedAt: new Date().toISOString(),
    };

    try {
      await prisma.appSetting.upsert({
        where: { key: MODEL_CATALOG_SETTING_KEY },
        update: { value: JSON.stringify(catalog) },
        create: { key: MODEL_CATALOG_SETTING_KEY, value: JSON.stringify(catalog) },
      });
    } catch {
      // ignore if DB unavailable
    }

    rawCatalogCache = { catalog, loadedAt: Date.now() };
    return catalog;
  })().finally(() => {
    inFlightModelSync = null;
  });

  return inFlightModelSync;
}

export async function getLiveModelCatalogWithMeta(): Promise<LiveCatalogResult> {
  const { models, errors } = await getPublishedModelCatalog();
  return { models, errors };
}

export async function getLiveModelCatalog(): Promise<ModelDefinition[]> {
  const { models } = await getPublishedModelCatalog();
  return models;
}

export async function resolveModelAsync(modelId: string): Promise<ModelDefinition | undefined> {
  const { models } = await getPublishedModelCatalog();
  return models.find((m) => m.id === modelId);
}

export function getProviderEnvHint(provider: ProviderId): string {
  switch (provider) {
    case "gemini":
      return "GEMINI_API_KEY（或 Cloudflare Worker 中继配置）";
    case "deepseek":
      return "DEEPSEEK_API_KEY";
    case "openai":
      return "OPENAI_API_KEY";
    case "anthropic":
      return "ANTHROPIC_API_KEY";
    case "custom":
      return "CUSTOM_OPENAI_API_KEY 与 CUSTOM_OPENAI_BASE_URL";
  }
}

/**
 * Splits a ReadableStream<Uint8Array> into SSE event frames ({ event, data }),
 * safely handling multi-byte UTF-8 and chunk-boundary line breaks.
 */
export async function* iterSseEvents(
  body: ReadableStream<Uint8Array>
): AsyncGenerator<{ event: string; data: string }> {
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  let currentEvent = "message";
  let dataLines: string[] = [];

  const flushEvent = () => {
    if (dataLines.length === 0) {
      currentEvent = "message";
      return null;
    }
    const payload = { event: currentEvent, data: dataLines.join("\n") };
    currentEvent = "message";
    dataLines = [];
    return payload;
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");

      let newlineIdx = buffer.indexOf("\n");
      while (newlineIdx !== -1) {
        const line = buffer.slice(0, newlineIdx);
        buffer = buffer.slice(newlineIdx + 1);

        if (line === "") {
          const evt = flushEvent();
          if (evt) yield evt;
        } else if (line.startsWith(":")) {
          // SSE comment / keep-alive
        } else if (line.startsWith("event:")) {
          currentEvent = line.slice(6).trim() || "message";
        } else if (line.startsWith("data:")) {
          dataLines.push(line.slice(5).trimStart());
        }

        newlineIdx = buffer.indexOf("\n");
      }
    }

    buffer += decoder.decode().replace(/\r\n/g, "\n");
    if (buffer.length > 0) {
      for (const line of buffer.split("\n")) {
        if (line.startsWith("event:")) {
          currentEvent = line.slice(6).trim() || "message";
        } else if (line.startsWith("data:")) {
          dataLines.push(line.slice(5).trimStart());
        } else if (line === "") {
          const evt = flushEvent();
          if (evt) yield evt;
        }
      }
    }
    const trailing = flushEvent();
    if (trailing) yield trailing;
  } finally {
    reader.releaseLock();
  }
}

export async function* parseGeminiSse(
  body: ReadableStream<Uint8Array>
): AsyncGenerator<StreamChunk> {
  let latestUsageTokens = 0;
  let lastFinishReason: string | undefined;

  for await (const evt of iterSseEvents(body)) {
    if (!evt.data || evt.data === "[DONE]") continue;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(evt.data) as Record<string, unknown>;
    } catch {
      continue;
    }

    const candidates = parsed.candidates as Array<Record<string, unknown>> | undefined;
    if (candidates && candidates[0]) {
      const cand = candidates[0];
      const content = cand.content as Record<string, unknown> | undefined;
      const parts = (content?.parts as Array<Record<string, unknown>> | undefined) || [];
      let text = "";
      for (const p of parts) {
        if (typeof p.text === "string") {
          text += p.text;
        }
      }
      if (text) {
        yield { type: "delta", text };
      }
      if (typeof cand.finishReason === "string") {
        lastFinishReason = cand.finishReason;
      }
    }

    const usage = parsed.usageMetadata as Record<string, unknown> | undefined;
    if (usage && typeof usage.totalTokenCount === "number") {
      latestUsageTokens = usage.totalTokenCount;
    }
  }

  if (latestUsageTokens > 0) {
    yield { type: "usage", totalTokens: latestUsageTokens };
  }
  yield { type: "done", finishReason: lastFinishReason };
}

export async function* parseOpenAICompatibleSse(
  body: ReadableStream<Uint8Array>
): AsyncGenerator<StreamChunk> {
  let totalTokens = 0;
  let lastFinishReason: string | undefined;

  for await (const evt of iterSseEvents(body)) {
    if (!evt.data) continue;
    if (evt.data === "[DONE]") {
      break;
    }
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(evt.data) as Record<string, unknown>;
    } catch {
      continue;
    }

    const choices = parsed.choices as Array<Record<string, unknown>> | undefined;
    if (choices && choices[0]) {
      const choice = choices[0];
      const delta = choice.delta as Record<string, unknown> | undefined;
      if (delta) {
        const reasoning =
          typeof delta.reasoning_content === "string" ? delta.reasoning_content : undefined;
        const text = typeof delta.content === "string" ? delta.content : undefined;
        if (text || reasoning) {
          yield { type: "delta", text, reasoning };
        }
      }
      if (typeof choice.finish_reason === "string") {
        lastFinishReason = choice.finish_reason;
      }
    }

    const usage = parsed.usage as Record<string, unknown> | undefined;
    if (usage) {
      if (typeof usage.total_tokens === "number") {
        totalTokens = usage.total_tokens;
      } else {
        const promptTok = typeof usage.prompt_tokens === "number" ? usage.prompt_tokens : 0;
        const compTok =
          typeof usage.completion_tokens === "number" ? usage.completion_tokens : 0;
        if (promptTok + compTok > 0) {
          totalTokens = promptTok + compTok;
        }
      }
    }
  }

  if (totalTokens > 0) {
    yield { type: "usage", totalTokens };
  }
  yield { type: "done", finishReason: lastFinishReason };
}

export async function* parseAnthropicSse(
  body: ReadableStream<Uint8Array>
): AsyncGenerator<StreamChunk> {
  let inputTokens = 0;
  let outputTokens = 0;
  let stopReason: string | undefined;

  for await (const evt of iterSseEvents(body)) {
    if (!evt.data || evt.data === "[DONE]") continue;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(evt.data) as Record<string, unknown>;
    } catch {
      continue;
    }

    const msgType = typeof parsed.type === "string" ? parsed.type : evt.event;

    if (msgType === "message_start") {
      const msg = parsed.message as Record<string, unknown> | undefined;
      const usage = msg?.usage as Record<string, unknown> | undefined;
      if (usage && typeof usage.input_tokens === "number") {
        inputTokens = usage.input_tokens;
      }
    } else if (msgType === "content_block_delta") {
      const delta = parsed.delta as Record<string, unknown> | undefined;
      if (delta?.type === "text_delta" && typeof delta.text === "string") {
        yield { type: "delta", text: delta.text };
      } else if (delta?.type === "thinking_delta" && typeof delta.thinking === "string") {
        yield { type: "delta", reasoning: delta.thinking };
      }
    } else if (msgType === "message_delta") {
      const delta = parsed.delta as Record<string, unknown> | undefined;
      if (typeof delta?.stop_reason === "string") {
        stopReason = delta.stop_reason;
      }
      const usage = parsed.usage as Record<string, unknown> | undefined;
      if (usage && typeof usage.output_tokens === "number") {
        outputTokens = usage.output_tokens;
      }
    }
  }

  const totalTokens = inputTokens + outputTokens;
  if (totalTokens > 0) {
    yield { type: "usage", totalTokens };
  }
  yield { type: "done", finishReason: stopReason };
}

async function readUpstreamErrorDetail(res: Response): Promise<string> {
  try {
    const text = await res.text();
    return text.slice(0, 300);
  } catch {
    return res.statusText;
  }
}

export async function* streamChatCompletion(params: {
  model: ModelDefinition;
  promptText: string;
  history?: ChatHistoryTurn[];
  systemInstruction: string;
  signal?: AbortSignal;
}): AsyncGenerator<StreamChunk> {
  await ensureProviderOverridesLoaded();
  const { model, promptText, history = [], systemInstruction, signal } = params;

  if (model.provider === "gemini") {
    const cfg = getGeminiConfig();
    if (!cfg.configured) {
      throw new Error(`未配置 ${getProviderEnvHint("gemini")}`);
    }
    const safeBaseUrl = validateProviderBaseUrl(cfg.baseUrl);

    const contents = [
      ...history.map((turn) => ({
        role: turn.role === "assistant" ? "model" : "user",
        parts: [{ text: turn.content }],
      })),
      { role: "user", parts: [{ text: promptText }] },
    ];

    const headers: Record<string, string> = { "Content-Type": "application/json" };
    let endpoint: string;
    let bodyObj: Record<string, unknown>;

    if (cfg.isCustomRelay) {
      headers["X-Internal-Auth"] = cfg.relaySignature;
      endpoint = safeBaseUrl;
      bodyObj = {
        model: model.id,
        stream: true,
        contents,
        systemInstruction: { parts: [{ text: systemInstruction }] },
        generationConfig: { temperature: 0.4, maxOutputTokens: 2048 },
      };
    } else {
      endpoint = `${safeBaseUrl}/v1beta/models/${encodeURIComponent(
        model.id
      )}:streamGenerateContent?alt=sse&key=${encodeURIComponent(cfg.apiKey)}`;
      bodyObj = {
        contents,
        systemInstruction: { parts: [{ text: systemInstruction }] },
        generationConfig: { temperature: 0.4, maxOutputTokens: 2048 },
        safetySettings: GEMINI_SAFETY_SETTINGS,
      };
    }

    const res = await fetch(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(bodyObj),
      signal,
    });

    if (!res.ok || !res.body) {
      const detail = await readUpstreamErrorDetail(res);
      throw new Error(`Gemini 上游请求失败 (${res.status}): ${detail}`);
    }

    yield* parseGeminiSse(res.body);
    return;
  }

  if (model.provider === "anthropic") {
    const cfg = getAnthropicConfig();
    if (!cfg.configured) {
      throw new Error(`未配置 ${getProviderEnvHint("anthropic")}`);
    }
    const safeBaseUrl = validateProviderBaseUrl(cfg.baseUrl);

    const messages = [
      ...history.map((turn) => ({ role: turn.role, content: turn.content })),
      { role: "user" as const, content: promptText },
    ];

    const res = await fetch(`${safeBaseUrl}/v1/messages`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": cfg.apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: model.id,
        max_tokens: 2048,
        temperature: 0.4,
        system: systemInstruction,
        messages,
        stream: true,
      }),
      signal,
    });

    if (!res.ok || !res.body) {
      const detail = await readUpstreamErrorDetail(res);
      throw new Error(`Anthropic 上游请求失败 (${res.status}): ${detail}`);
    }

    yield* parseAnthropicSse(res.body);
    return;
  }

  // OpenAI, DeepSeek, Custom OpenAI-compatible
  let apiKey = "";
  let baseUrl = "";
  if (model.provider === "deepseek") {
    const cfg = getDeepSeekConfig();
    apiKey = cfg.apiKey;
    baseUrl = cfg.baseUrl;
  } else if (model.provider === "openai") {
    const cfg = getOpenAIConfig();
    apiKey = cfg.apiKey;
    baseUrl = cfg.baseUrl;
  } else {
    const cfg = getCustomOpenAIConfig();
    apiKey = cfg.apiKey;
    baseUrl = cfg.baseUrl;
  }

  if (!apiKey || !baseUrl) {
    throw new Error(`未配置 ${getProviderEnvHint(model.provider)}`);
  }
  const safeBaseUrl = validateProviderBaseUrl(baseUrl);

  const messages = [
    { role: "system", content: systemInstruction },
    ...history.map((turn) => ({ role: turn.role, content: turn.content })),
    { role: "user", content: promptText },
  ];

  const payload: Record<string, unknown> = {
    model: model.id,
    messages,
    stream: true,
    max_tokens: model.supportsReasoning ? 4096 : 2048,
    stream_options: { include_usage: true },
  };
  if (model.id !== "deepseek-reasoner") {
    payload.temperature = 0.4;
  }

  const res = await fetch(`${safeBaseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(payload),
    signal,
  });

  if (!res.ok || !res.body) {
    const detail = await readUpstreamErrorDetail(res);
    throw new Error(`${model.providerLabel} 上游请求失败 (${res.status}): ${detail}`);
  }

  yield* parseOpenAICompatibleSse(res.body);
}

/**
 * Picks a configured provider (preferring the active chat provider first) to execute
 * Layer-2 semantic safety JSON classification, with isolated per-provider timeouts so
 * one unreachable endpoint (e.g. direct Gemini without relay) never stalls other providers.
 */
export async function runFastClassification(
  promptText: string,
  classifierInstruction: string,
  options?: { preferredProvider?: ProviderId; preferredModelId?: string }
): Promise<string | null> {
  await ensureProviderOverridesLoaded();
  const truncatedPrompt = promptText.slice(0, 1200);
  const perProviderTimeoutMs = 2500;

  const order: ProviderId[] = ["gemini", "deepseek", "openai", "custom", "anthropic"];
  if (options?.preferredProvider) {
    const idx = order.indexOf(options.preferredProvider);
    if (idx > 0) {
      order.splice(idx, 1);
      order.unshift(options.preferredProvider);
    }
  }

  const pickLiveModel = (pid: ProviderId, fallback: string) => {
    if (options?.preferredProvider === pid && options.preferredModelId) {
      return options.preferredModelId;
    }
    const candidates = rawCatalogCache?.catalog.models.filter((m) => m.provider === pid) || [];
    if (enabledModelsCache?.configured) {
      const enabledSet = new Set(enabledModelsCache.ids);
      const preferred = candidates.find((m) => enabledSet.has(m.id));
      if (preferred) return preferred.id;
    }
    return candidates[0]?.id || fallback;
  };

  for (const pid of order) {
    try {
      if (pid === "gemini") {
        const gemini = getGeminiConfig();
        if (!gemini.configured) continue;
        const safeBaseUrl = validateProviderBaseUrl(gemini.baseUrl);
        const headers: Record<string, string> = { "Content-Type": "application/json" };
        const modelId = pickLiveModel("gemini", "gemini-2.5-flash");
        let endpoint: string;
        let bodyObj: Record<string, unknown>;

        if (gemini.isCustomRelay) {
          headers["X-Internal-Auth"] = gemini.relaySignature;
          endpoint = safeBaseUrl;
          bodyObj = {
            model: modelId,
            stream: false,
            contents: [{ role: "user", parts: [{ text: truncatedPrompt }] }],
            systemInstruction: { parts: [{ text: classifierInstruction }] },
            generationConfig: {
              temperature: 0,
              maxOutputTokens: 60,
              responseMimeType: "application/json",
            },
          };
        } else {
          endpoint = `${safeBaseUrl}/v1beta/models/${encodeURIComponent(
            modelId
          )}:generateContent?key=${encodeURIComponent(gemini.apiKey)}`;
          bodyObj = {
            contents: [{ role: "user", parts: [{ text: truncatedPrompt }] }],
            systemInstruction: { parts: [{ text: classifierInstruction }] },
            generationConfig: {
              temperature: 0,
              maxOutputTokens: 60,
              responseMimeType: "application/json",
            },
          };
        }

        const res = await fetch(endpoint, {
          method: "POST",
          headers,
          body: JSON.stringify(bodyObj),
          signal: AbortSignal.timeout(perProviderTimeoutMs),
        });
        if (res.ok) {
          const data = (await res.json()) as {
            candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
          };
          const out = data?.candidates?.[0]?.content?.parts?.[0]?.text;
          if (out) return out;
        }
        continue;
      }

      if (pid === "deepseek" || pid === "openai" || pid === "custom") {
        const cfg =
          pid === "deepseek"
            ? getDeepSeekConfig()
            : pid === "openai"
              ? getOpenAIConfig()
              : getCustomOpenAIConfig();
        if (!cfg.configured) continue;

        const defaultModel =
          pid === "deepseek"
            ? pickLiveModel("deepseek", "deepseek-chat")
            : pid === "openai"
              ? pickLiveModel("openai", "gpt-4o-mini")
              : pickLiveModel("custom", getCustomOpenAIConfig().models[0]?.id || "");
        const modelId =
          options?.preferredProvider === pid && options.preferredModelId
            ? options.preferredModelId
            : defaultModel;
        if (!modelId) continue;
        const safeBaseUrl = validateProviderBaseUrl(cfg.baseUrl);

        const res = await fetch(`${safeBaseUrl}/chat/completions`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${cfg.apiKey}`,
          },
          body: JSON.stringify({
            model: modelId,
            temperature: 0,
            max_tokens: 60,
            messages: [
              { role: "system", content: classifierInstruction },
              { role: "user", content: truncatedPrompt },
            ],
          }),
          signal: AbortSignal.timeout(perProviderTimeoutMs),
        });
        if (res.ok) {
          const data = (await res.json()) as {
            choices?: Array<{ message?: { content?: string } }>;
          };
          const out = data?.choices?.[0]?.message?.content;
          if (out) return out;
        }
        continue;
      }

      if (pid === "anthropic") {
        const anthropic = getAnthropicConfig();
        if (!anthropic.configured) continue;
        const safeBaseUrl = validateProviderBaseUrl(anthropic.baseUrl);
        const modelId = pickLiveModel("anthropic", "claude-3-5-haiku-latest");

        const res = await fetch(`${safeBaseUrl}/v1/messages`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-api-key": anthropic.apiKey,
            "anthropic-version": "2023-06-01",
          },
          body: JSON.stringify({
            model: modelId,
            max_tokens: 60,
            temperature: 0,
            system: classifierInstruction,
            messages: [{ role: "user", content: truncatedPrompt }],
          }),
          signal: AbortSignal.timeout(perProviderTimeoutMs),
        });
        if (res.ok) {
          const data = (await res.json()) as {
            content?: Array<{ text?: string }>;
          };
          const out = data?.content?.[0]?.text;
          if (out) return out;
        }
      }
    } catch {
      // Try next configured provider
    }
  }

  return null;
}
