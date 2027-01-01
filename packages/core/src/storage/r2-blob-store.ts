export * as TenantBlobStore from "./r2-blob-store.js"

import { BwfError } from "@bwf/schema/error"
import type { Tenant } from "@bwf/schema/tenant"
import { Context, Effect, Layer } from "effect"

export interface ObjectRange {
  readonly offset: number
  readonly length: number
}

export interface StoredObjectMeta {
  readonly key: string
  readonly size: number
  readonly contentType?: string
  readonly etag?: string
}

export interface StoredObject extends StoredObjectMeta {
  readonly bytes: Uint8Array
}

/** Minimal object-storage bucket contract matching Cloudflare R2 operations. */
export interface ObjectBucket {
  readonly put: (
    key: string,
    bytes: Uint8Array,
    options?: { readonly contentType?: string },
  ) => Promise<StoredObjectMeta>
  readonly get: (key: string, range?: ObjectRange) => Promise<StoredObject | null>
  readonly head: (key: string) => Promise<StoredObjectMeta | null>
  readonly delete: (key: string) => Promise<void>
}

export interface Interface {
  readonly keyFor: (tenantID: Tenant.ID, hash: string) => string
  readonly stage: (
    tenantID: Tenant.ID,
    bytes: Uint8Array,
    options?: { readonly contentType?: string },
  ) => Effect.Effect<
    { readonly hash: string; readonly key: string; readonly size: number },
    BwfError.ServiceUnavailableError
  >
  readonly read: (
    tenantID: Tenant.ID,
    hash: string,
    range?: ObjectRange,
  ) => Effect.Effect<StoredObject, BwfError.NotFoundError | BwfError.ServiceUnavailableError>
  readonly head: (
    tenantID: Tenant.ID,
    hash: string,
  ) => Effect.Effect<StoredObjectMeta | undefined, BwfError.ServiceUnavailableError>
  readonly remove: (tenantID: Tenant.ID, hash: string) => Effect.Effect<void, BwfError.ServiceUnavailableError>
}

export class Service extends Context.Service<Service, Interface>()("@bwf/TenantBlobStore") {}

export function tenantBlobKey(tenantID: Tenant.ID, hash: string): string {
  return `${tenantID.toLowerCase()}/blobs/${hash.toLowerCase()}`
}

export function sha256Hex(bytes: Uint8Array) {
  return Effect.promise(async () => {
    const copy = new Uint8Array(bytes.byteLength)
    copy.set(bytes)
    const digest = await crypto.subtle.digest("SHA-256", copy)
    return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("")
  })
}

export const bucketLayer = (bucket: ObjectBucket) =>
  Layer.succeed(
    Service,
    Service.of({
      keyFor: tenantBlobKey,

      stage: Effect.fn("TenantBlobStore.stage")(function* (tenantID, bytes, options) {
        const hash = yield* sha256Hex(bytes)
        const key = tenantBlobKey(tenantID, hash)
        const existing = yield* Effect.tryPromise({
          try: () => bucket.head(key),
          catch: () => new BwfError.ServiceUnavailableError({ message: "Unable to check blob existence." }),
        })
        if (existing) return { hash, key, size: existing.size }
        const stored = yield* Effect.tryPromise({
          try: () => bucket.put(key, bytes, options),
          catch: () => new BwfError.ServiceUnavailableError({ message: "Unable to persist blob to object storage." }),
        })
        return { hash, key, size: stored.size }
      }),

      read: Effect.fn("TenantBlobStore.read")(function* (tenantID, hash, range) {
        const key = tenantBlobKey(tenantID, hash)
        const found = yield* Effect.tryPromise({
          try: () => bucket.get(key, range),
          catch: () => new BwfError.ServiceUnavailableError({ message: "Unable to read blob from object storage." }),
        })
        if (!found) {
          return yield* new BwfError.NotFoundError({ resource: "blob", id: hash, message: "Blob not found." })
        }
        return found
      }),

      head: Effect.fn("TenantBlobStore.head")(function* (tenantID, hash) {
        const key = tenantBlobKey(tenantID, hash)
        const found = yield* Effect.tryPromise({
          try: () => bucket.head(key),
          catch: () => new BwfError.ServiceUnavailableError({ message: "Unable to inspect blob metadata." }),
        })
        return found ?? undefined
      }),

      remove: Effect.fn("TenantBlobStore.remove")(function* (tenantID, hash) {
        const key = tenantBlobKey(tenantID, hash)
        yield* Effect.tryPromise({
          try: () => bucket.delete(key),
          catch: () => new BwfError.ServiceUnavailableError({ message: "Unable to delete blob from object storage." }),
        })
      }),
    }),
  )

/** In-memory object bucket for fast unit tests and local development. */
export function memoryObjectBucket(): ObjectBucket {
  const store = new Map<string, { readonly bytes: Uint8Array; readonly contentType?: string }>()
  return {
    put: async (key, bytes, options) => {
      const copy = new Uint8Array(bytes.byteLength)
      copy.set(bytes)
      store.set(key, { bytes: copy, contentType: options?.contentType })
      return { key, size: copy.byteLength, contentType: options?.contentType }
    },
    get: async (key, range) => {
      const entry = store.get(key)
      if (!entry) return null
      const slice = range
        ? entry.bytes.subarray(range.offset, Math.min(entry.bytes.byteLength, range.offset + range.length))
        : entry.bytes
      return { key, size: entry.bytes.byteLength, contentType: entry.contentType, bytes: slice }
    },
    head: async (key) => {
      const entry = store.get(key)
      if (!entry) return null
      return { key, size: entry.bytes.byteLength, contentType: entry.contentType }
    },
    delete: async (key) => {
      store.delete(key)
    },
  }
}
