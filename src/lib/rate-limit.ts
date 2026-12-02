/**
 * Bounded in-memory sliding-window rate limiter for single-instance Next.js deployments.
 */

const rateLimitStore = new Map<string, number[]>();
const MAX_PRUNE_THRESHOLD = 2000;
const HARD_MAX_ENTRIES = 10000;

export function getClientIp(request: Request): string {
  const xff = request.headers.get("x-forwarded-for");
  if (xff) {
    const first = xff.split(",")[0]?.trim();
    if (first) return first;
  }
  const realIp = request.headers.get("x-real-ip")?.trim();
  if (realIp) return realIp;
  return "unknown";
}

function pruneStore(now: number, maxAgeMs: number): void {
  if (rateLimitStore.size <= MAX_PRUNE_THRESHOLD) return;
  for (const [key, timestamps] of rateLimitStore.entries()) {
    const recent = timestamps.filter((t) => now - t < maxAgeMs);
    if (recent.length === 0) {
      rateLimitStore.delete(key);
    } else if (recent.length !== timestamps.length) {
      rateLimitStore.set(key, recent);
    }
  }
  while (rateLimitStore.size > HARD_MAX_ENTRIES) {
    const oldestKey = rateLimitStore.keys().next().value;
    if (oldestKey === undefined) break;
    rateLimitStore.delete(oldestKey);
  }
}

export function checkRateLimit(
  key: string,
  limit: number,
  windowMs: number
): { allowed: boolean; remaining: number; retryAfterSeconds: number } {
  const now = Date.now();
  pruneStore(now, windowMs);
  const existing = (rateLimitStore.get(key) || []).filter((t) => now - t < windowMs);

  if (existing.length >= limit) {
    const oldest = existing[0] ?? now;
    const retryAfterSeconds = Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
    rateLimitStore.set(key, existing);
    return { allowed: false, remaining: 0, retryAfterSeconds };
  }

  existing.push(now);
  rateLimitStore.set(key, existing);
  return {
    allowed: true,
    remaining: Math.max(0, limit - existing.length),
    retryAfterSeconds: 0,
  };
}

export function isRateLimited(
  key: string,
  limit: number,
  windowMs: number
): { limited: boolean; retryAfterSeconds: number } {
  const now = Date.now();
  const existing = (rateLimitStore.get(key) || []).filter((t) => now - t < windowMs);
  if (existing.length === 0) {
    rateLimitStore.delete(key);
    return { limited: false, retryAfterSeconds: 0 };
  }
  rateLimitStore.set(key, existing);
  if (existing.length >= limit) {
    const oldest = existing[0] ?? now;
    return {
      limited: true,
      retryAfterSeconds: Math.max(1, Math.ceil((oldest + windowMs - now) / 1000)),
    };
  }
  return { limited: false, retryAfterSeconds: 0 };
}

export function recordRateLimitHit(key: string, windowMs: number): void {
  const now = Date.now();
  pruneStore(now, windowMs);
  const existing = (rateLimitStore.get(key) || []).filter((t) => now - t < windowMs);
  existing.push(now);
  rateLimitStore.set(key, existing);
}

export function resetRateLimit(key: string): void {
  rateLimitStore.delete(key);
}
