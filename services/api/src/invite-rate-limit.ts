export type InviteRateLimitBucket = "page" | "join" | "create"

export interface InviteRateLimitConfig {
  readonly windowMs?: number
  readonly maxPage?: number
  readonly maxJoin?: number
  readonly maxCreate?: number
}

interface Counter {
  count: number
  resetAt: number
}

const DEFAULT_WINDOW_MS = 60_000
const DEFAULT_LIMITS: Readonly<Record<InviteRateLimitBucket, number>> = {
  page: 60,
  join: 20,
  create: 30,
}
const MAX_KEYS = 4096

export function clientIP(request: Request): string {
  const cf = request.headers.get("cf-connecting-ip")?.trim()
  if (cf) return cf
  const forwarded = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim()
  if (forwarded) return forwarded
  return "local"
}

export function createInviteRateLimiter(config?: InviteRateLimitConfig) {
  const windowMs = config?.windowMs ?? DEFAULT_WINDOW_MS
  const limits: Readonly<Record<InviteRateLimitBucket, number>> = {
    page: config?.maxPage ?? DEFAULT_LIMITS.page,
    join: config?.maxJoin ?? DEFAULT_LIMITS.join,
    create: config?.maxCreate ?? DEFAULT_LIMITS.create,
  }
  const counters = new Map<string, Counter>()

  return {
    take(
      bucket: InviteRateLimitBucket,
      ip: string,
      now: number,
    ): { readonly allowed: boolean; readonly retryAfterSeconds: number } {
      const limit = limits[bucket]
      if (limit <= 0) return { allowed: true, retryAfterSeconds: 0 }
      const key = `${bucket}:${ip}`
      const existing = counters.get(key)
      if (!existing || existing.resetAt <= now) {
        if (counters.size >= MAX_KEYS) {
          counters.forEach((entry, entryKey) => {
            if (entry.resetAt <= now) counters.delete(entryKey)
          })
          if (counters.size >= MAX_KEYS) {
            const oldest = counters.keys().next().value
            if (oldest !== undefined) counters.delete(oldest)
          }
        }
        counters.set(key, { count: 1, resetAt: now + windowMs })
        return { allowed: true, retryAfterSeconds: 0 }
      }
      if (existing.count >= limit) {
        return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((existing.resetAt - now) / 1000)) }
      }
      existing.count += 1
      return { allowed: true, retryAfterSeconds: 0 }
    },
  }
}
