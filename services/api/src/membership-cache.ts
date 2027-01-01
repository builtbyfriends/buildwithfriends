import type { Tenant } from "@bwf/schema/tenant"
import type { User } from "@bwf/schema/user"

const MEMBERSHIP_CACHE_TTL_MS = 60_000
const MAX_CACHE_ENTRIES = 1024

/** Someone's role in a tenant, and the name and email they use there. */
export interface CachedMember {
  readonly role: Tenant.Role
  readonly name: string
  readonly email: string
}

interface CachedEntry {
  readonly member: CachedMember
  readonly cachedAt: number
}

const cache = new Map<string, CachedEntry>()
const epochs = new Map<string, number>()

function cacheKey(userID: User.ID, tenantID: Tenant.ID): string {
  return `${userID}::${tenantID}`
}

export function getMembershipEpoch(userID: User.ID, tenantID: Tenant.ID): number {
  return epochs.get(cacheKey(userID, tenantID)) ?? 0
}

export function bumpMembershipEpoch(userID: User.ID, tenantID: Tenant.ID, minEpoch?: number): number {
  const key = cacheKey(userID, tenantID)
  const current = epochs.get(key) ?? 0
  const next = minEpoch !== undefined && Number.isSafeInteger(minEpoch) && minEpoch > current ? minEpoch : current + 1
  epochs.set(key, next)
  return next
}

export function getCachedMembership(userID: User.ID, tenantID: Tenant.ID, now: number): CachedMember | undefined {
  const key = cacheKey(userID, tenantID)
  const entry = cache.get(key)
  if (!entry) return undefined
  if (now - entry.cachedAt >= MEMBERSHIP_CACHE_TTL_MS) {
    cache.delete(key)
    return undefined
  }
  return entry.member
}

export function setCachedMembership(userID: User.ID, tenantID: Tenant.ID, member: CachedMember, now: number): void {
  if (cache.size >= MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  cache.set(cacheKey(userID, tenantID), { member, cachedAt: now })
}

export function invalidateMembership(tenantID: Tenant.ID, userID?: User.ID): void {
  if (userID) {
    cache.delete(cacheKey(userID, tenantID))
    bumpMembershipEpoch(userID, tenantID)
    return
  }
  const suffix = `::${tenantID}`
  for (const key of cache.keys()) {
    if (key.endsWith(suffix)) {
      cache.delete(key)
    }
  }
  for (const [key, current] of epochs.entries()) {
    if (key.endsWith(suffix)) {
      epochs.set(key, current + 1)
    }
  }
}

/** After a profile change. The access stays the same, so the epoch does too. */
export function forgetProfile(userID: User.ID): void {
  for (const key of cache.keys()) {
    if (key.startsWith(`${userID}::`)) cache.delete(key)
  }
}

export function clearMembershipCache(): void {
  cache.clear()
  epochs.clear()
}
