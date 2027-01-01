import { joinKey, splitKey } from "@openauthjs/openauth/storage/storage"
import type { StorageAdapter } from "@openauthjs/openauth/storage/storage"

export type KVJsonValue =
  | string
  | number
  | boolean
  | null
  | ReadonlyArray<KVJsonValue>
  | { readonly [key: string]: KVJsonValue }

export type KVJsonObject = { readonly [key: string]: KVJsonValue }

export interface AuthKVNamespace {
  get(key: string, type: "json"): Promise<KVJsonObject | null>
  get(keys: Array<string>, type: "json"): Promise<Map<string, KVJsonObject | null>>
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>
  delete(key: string): Promise<void>
  list(options?: { prefix?: string; cursor?: string; limit?: number }): Promise<{
    keys: Array<{ name: string }>
    list_complete: boolean
    cursor?: string
  }>
}

function kvStorage(namespace: AuthKVNamespace): StorageAdapter {
  return {
    async get(key) {
      const value = await namespace.get(joinKey(key), "json")
      if (!value) return
      return { ...value }
    },
    async set(key, value, expiry) {
      await namespace.put(joinKey(key), JSON.stringify(value), {
        expirationTtl: expiry ? Math.floor((expiry.getTime() - Date.now()) / 1000) : undefined,
      })
    },
    async remove(key) {
      await namespace.delete(joinKey(key))
    },
    async *scan(prefix) {
      let cursor: string | undefined
      while (true) {
        const result = await namespace.list({
          prefix: joinKey([...prefix, ""]),
          cursor,
        })
        for (const key of result.keys) {
          const value = await namespace.get(key.name, "json")
          if (value !== null) {
            yield [splitKey(key.name), { ...value }]
          }
        }
        if (result.list_complete) break
        cursor = result.cursor
      }
    },
  }
}

export function issuerStorage(namespace: AuthKVNamespace): StorageAdapter {
  const storage = withKVExpiry(kvStorage(namespace))
  return {
    ...storage,
    async *scan(prefix) {
      // OpenAuth reads every issuer key sequentially on a cold verifier request.
      // KV supports one bulk JSON read per 100 keys. Preserve list order and
      // leave grant scans and key selection to OpenAuth.
      if (prefix.length !== 1 || !["signing:key", "oauth:key", "encryption:key"].includes(prefix[0])) {
        yield* storage.scan(prefix)
        return
      }
      let cursor: string | undefined
      while (true) {
        const page = await namespace.list({ prefix: joinKey([...prefix, ""]), cursor, limit: 100 })
        if (page.keys.length) {
          const names = page.keys.map((key) => key.name)
          const values = await namespace.get(names, "json")
          for (const name of names) {
            const value = values.get(name)
            if (value !== null && value !== undefined) yield [splitKey(name), { ...value }]
          }
        }
        if (page.list_complete) return
        cursor = page.cursor
      }
    },
  }
}

// OpenAuth floors the remaining TTL before sending it to KV. Even one
// millisecond can turn a 60-second code or refresh reuse record into a
// rejected 59-second write. Keep the original deadline for authorization.
export function withKVExpiry(storage: StorageAdapter, now = Date.now): StorageAdapter {
  return {
    ...storage,
    async get(key) {
      const record = await storage.get(key)
      if (typeof record?.bwfExpiresAt !== "number") return record
      if (now() >= record.bwfExpiresAt) return
      // OpenAuth copies the grant into the next, longer-lived refresh record.
      const { bwfExpiresAt: _bwfExpiresAt, ...grant } = record
      return grant
    },
    set(key, value, expiry) {
      if (!expiry) return storage.set(key, value)
      const minimum = now() + 61_000
      if (expiry.getTime() >= minimum) return storage.set(key, value, expiry)
      return storage.set(key, { ...value, bwfExpiresAt: expiry.getTime() }, new Date(minimum))
    },
  }
}
