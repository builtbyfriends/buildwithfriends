import type { TenantBlobStore } from "@bwf/core/storage/r2-blob-store"

export interface FetchableBinding {
  fetch(request: Request): Promise<Response>
}

export interface DurableObjectBinding {
  idFromName(name: string): DurableObjectId
  get(id: DurableObjectId): FetchableBinding
}

export interface R2ObjectHead {
  readonly key: string
  readonly size: number
  readonly etag?: string
  readonly httpMetadata?: { readonly contentType?: string }
}

export interface R2ObjectBody extends R2ObjectHead {
  arrayBuffer(): Promise<ArrayBuffer>
}

export interface R2BucketBinding {
  put(
    key: string,
    value: ArrayBuffer | ArrayBufferView,
    options?: { readonly httpMetadata?: { readonly contentType?: string } },
  ): Promise<R2ObjectHead>
  get(
    key: string,
    options?: { readonly range?: { readonly offset: number; readonly length: number } },
  ): Promise<R2ObjectBody | null>
  head(key: string): Promise<R2ObjectHead | null>
  delete(key: string): Promise<void>
}

export function makeR2ObjectBucket(bucket: R2BucketBinding): TenantBlobStore.ObjectBucket {
  return {
    put: async (key, bytes, options) => {
      const stored = await bucket.put(
        key,
        bytes,
        options?.contentType ? { httpMetadata: { contentType: options.contentType } } : undefined,
      )
      return {
        key: stored.key,
        size: stored.size,
        contentType: stored.httpMetadata?.contentType,
        etag: stored.etag,
      }
    },
    get: async (key, range) => {
      const object = await bucket.get(key, range ? { range } : undefined)
      if (!object) return null
      const buffer = await object.arrayBuffer()
      return {
        key: object.key,
        size: object.size,
        contentType: object.httpMetadata?.contentType,
        etag: object.etag,
        bytes: new Uint8Array(buffer),
      }
    },
    head: async (key) => {
      const head = await bucket.head(key)
      if (!head) return null
      return {
        key: head.key,
        size: head.size,
        contentType: head.httpMetadata?.contentType,
        etag: head.etag,
      }
    },
    delete: (key) => bucket.delete(key),
  }
}
