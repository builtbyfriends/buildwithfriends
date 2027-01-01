import { Rbac } from "@bwf/core/policy/rbac"
import { SocialEngine } from "@bwf/core/social/engine"
import { TenantBlobStore } from "@bwf/core/storage/r2-blob-store"
import { Channel } from "@bwf/schema/channel"
import type { Tenant } from "@bwf/schema/tenant"
import type { User } from "@bwf/schema/user"
import { Effect, Option, Schema } from "effect"

const MAX_MEDIA_BYTES = 25 * 1024 * 1024
const decodeChannelID = Schema.decodeUnknownOption(Channel.ID)

export interface MediaR2Object {
  readonly key: string
  readonly size: number
  readonly etag?: string
  readonly httpMetadata?: { readonly contentType?: string }
  readonly arrayBuffer: () => Promise<ArrayBuffer>
}

export interface MediaR2BucketBinding {
  readonly put: (
    key: string,
    value: ArrayBuffer | ArrayBufferView | ReadableStream | string,
    options?: { readonly httpMetadata?: { readonly contentType?: string } },
  ) => Promise<{ readonly key: string; readonly size: number; readonly etag?: string }>
  readonly get: (
    key: string,
    options?: { readonly range?: { readonly offset: number; readonly length: number } },
  ) => Promise<MediaR2Object | null>
  readonly head: (key: string) => Promise<{
    readonly key: string
    readonly size: number
    readonly etag?: string
    readonly httpMetadata?: { readonly contentType?: string }
  } | null>
  readonly delete: (key: string) => Promise<void>
}

export function makeMediaObjectBucket(bucket: MediaR2BucketBinding): TenantBlobStore.ObjectBucket {
  return {
    put: async (key, bytes, options) => {
      const stored = await bucket.put(key, bytes, {
        httpMetadata: options?.contentType ? { contentType: options.contentType } : undefined,
      })
      return { key: stored.key, size: stored.size, contentType: options?.contentType, etag: stored.etag }
    },
    get: async (key, range) => {
      const obj = await bucket.get(key, range ? { range } : undefined)
      if (!obj) return null
      return {
        key: obj.key,
        size: obj.size,
        contentType: obj.httpMetadata?.contentType,
        etag: obj.etag,
        bytes: new Uint8Array(await obj.arrayBuffer()),
      }
    },
    head: async (key) => {
      const meta = await bucket.head(key)
      if (!meta) return null
      return { key: meta.key, size: meta.size, contentType: meta.httpMetadata?.contentType, etag: meta.etag }
    },
    delete: async (key) => {
      await bucket.delete(key)
    },
  }
}

export async function handleMediaRoute(input: {
  readonly sql: SocialEngine.SqlStorageAdapter
  readonly tenantID: Tenant.ID
  readonly bucket: TenantBlobStore.ObjectBucket
  readonly request: Request
  readonly url: URL
  readonly actorUserID: Option.Option<User.ID>
  readonly actorRole: Option.Option<Tenant.Role>
}): Promise<Response | undefined> {
  if (input.request.method === "POST" && input.url.pathname === "/media") {
    return handleUpload(input)
  }
  if (input.request.method === "GET" && input.url.pathname.startsWith("/media/")) {
    const mediaID = decodeURIComponent(input.url.pathname.slice("/media/".length))
    if (!mediaID || mediaID.includes("/")) return jsonError(400, "Invalid media ID.")
    return handleDownload(input, mediaID)
  }
  return undefined
}

async function handleUpload(input: {
  readonly sql: SocialEngine.SqlStorageAdapter
  readonly tenantID: Tenant.ID
  readonly bucket: TenantBlobStore.ObjectBucket
  readonly request: Request
  readonly url: URL
  readonly actorUserID: Option.Option<User.ID>
  readonly actorRole: Option.Option<Tenant.Role>
}): Promise<Response> {
  if (Option.isNone(input.actorUserID) || Option.isNone(input.actorRole)) {
    return jsonError(401, "Missing actor headers.")
  }
  if (!Rbac.allows(input.actorRole.value, "channel.write")) {
    return jsonError(403, "You do not have permission to upload media in this space.")
  }

  const extracted = await readUploadBody(input.request, input.url)
  if (!extracted.ok) return jsonError(extracted.status, extracted.message)
  if (extracted.bytes.byteLength === 0) return jsonError(400, "File is empty.")
  if (extracted.bytes.byteLength > MAX_MEDIA_BYTES) {
    return jsonError(413, "File exceeds the 25 MiB limit.")
  }

  const filename = sanitizeFilename(extracted.filename)
  const mimeType = normalizeMimeType(extracted.mimeType, filename)
  const channelHeader = input.request.headers.get("x-channel-id") ?? input.url.searchParams.get("channelID")
  const channelID = channelHeader ? Option.getOrUndefined(decodeChannelID(channelHeader)) : undefined
  const width = parsePositiveInt(input.request.headers.get("x-width") ?? input.url.searchParams.get("width"))
  const height = parsePositiveInt(input.request.headers.get("x-height") ?? input.url.searchParams.get("height"))
  const durationMs = parsePositiveInt(
    input.request.headers.get("x-duration-ms") ?? input.url.searchParams.get("durationMs"),
  )

  const staged = await Effect.runPromise(
    Effect.gen(function* () {
      const blobs = yield* TenantBlobStore.Service
      return yield* blobs.stage(input.tenantID, extracted.bytes, { contentType: mimeType })
    }).pipe(Effect.provide(TenantBlobStore.bucketLayer(input.bucket))),
  ).catch(() => undefined)

  if (!staged) return jsonError(503, "Unable to store uploaded media.")

  const attachment = SocialEngine.recordMedia(input.sql, {
    tenantID: input.tenantID,
    channelID,
    uploaderUserID: input.actorUserID.value,
    filename,
    mimeType,
    sizeBytes: extracted.bytes.byteLength,
    blobHash: staged.hash,
    width,
    height,
    durationMs,
  })

  return Response.json(attachment, {
    status: 201,
    headers: { "cache-control": "private, no-store" },
  })
}

async function handleDownload(
  input: {
    readonly sql: SocialEngine.SqlStorageAdapter
    readonly tenantID: Tenant.ID
    readonly bucket: TenantBlobStore.ObjectBucket
    readonly actorRole: Option.Option<Tenant.Role>
  },
  mediaID: string,
): Promise<Response> {
  if (Option.isNone(input.actorRole) || !Rbac.allows(input.actorRole.value, "channel.read")) {
    return jsonError(403, "You do not have permission to view media in this space.")
  }
  const record = SocialEngine.getMedia(input.sql, input.tenantID, mediaID)
  if (!record) return jsonError(404, "Media not found.")

  const stored = await Effect.runPromise(
    Effect.gen(function* () {
      const blobs = yield* TenantBlobStore.Service
      return yield* blobs.read(input.tenantID, record.blob_hash)
    }).pipe(Effect.provide(TenantBlobStore.bucketLayer(input.bucket))),
  ).catch(() => undefined)

  if (!stored) return jsonError(404, "Media content not found.")

  const safeName = record.filename.replaceAll(/["\\\r\n]/gu, "_")
  const disposition = record.kind === "file" ? "attachment" : "inline"
  return new Response(new Uint8Array(stored.bytes), {
    status: 200,
    headers: {
      "content-type": record.mime_type,
      "content-length": String(stored.bytes.byteLength),
      "content-disposition": `${disposition}; filename="${safeName}"`,
      "cache-control": "private, max-age=31536000, immutable",
      "x-content-type-options": "nosniff",
    },
  })
}

async function readUploadBody(
  request: Request,
  url: URL,
): Promise<
  | { readonly ok: true; readonly bytes: Uint8Array; readonly filename: string; readonly mimeType: string }
  | { readonly ok: false; readonly status: number; readonly message: string }
> {
  const contentType = request.headers.get("content-type") ?? ""
  if (contentType.toLowerCase().startsWith("multipart/form-data")) {
    const form = await request.formData().catch(() => undefined)
    if (!form) return { ok: false, status: 400, message: "Malformed multipart upload." }
    const entry = form.get("file")
    if (entry === null || typeof entry === "string")
      return { ok: false, status: 400, message: "Missing 'file' field in multipart upload." }
    const bytes = new Uint8Array(await entry.arrayBuffer())
    return {
      ok: true,
      bytes,
      filename: entry.name || "attachment",
      mimeType: entry.type || "application/octet-stream",
    }
  }

  const buffer = await request.arrayBuffer().catch(() => undefined)
  if (!buffer) return { ok: false, status: 400, message: "Unable to read request body." }
  const rawFilename = request.headers.get("x-filename") ?? url.searchParams.get("filename") ?? "attachment"
  let filename: string
  try {
    filename = decodeURIComponent(rawFilename)
  } catch {
    filename = rawFilename
  }
  return {
    ok: true,
    bytes: new Uint8Array(buffer),
    filename,
    mimeType: contentType.split(";")[0]?.trim() || "application/octet-stream",
  }
}

function sanitizeFilename(raw: string): string {
  const base = raw.split(/[\\/]/u).pop() ?? ""
  let clean = ""
  for (let i = 0; i < base.length; i++) {
    const code = base.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) continue
    clean += base[i]
  }
  return clean.trim().slice(0, 200) || "attachment"
}

function normalizeMimeType(raw: string, filename: string): string {
  const clean = raw.toLowerCase().split(";")[0]?.trim() ?? ""
  if (clean && clean !== "application/octet-stream") return clean
  const ext = filename.toLowerCase().split(".").pop() ?? ""
  const byExt: Record<string, string> = {
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    webp: "image/webp",
    gif: "image/gif",
    bmp: "image/bmp",
    svg: "image/svg+xml",
    mp4: "video/mp4",
    webm: "video/webm",
    mov: "video/quicktime",
    mp3: "audio/mpeg",
    wav: "audio/wav",
    ogg: "audio/ogg",
    m4a: "audio/mp4",
    flac: "audio/flac",
    aac: "audio/aac",
    pdf: "application/pdf",
    txt: "text/plain",
    md: "text/markdown",
    json: "application/json",
    csv: "text/csv",
    zip: "application/zip",
  }
  return byExt[ext] ?? "application/octet-stream"
}

function parsePositiveInt(raw: string | null): number | undefined {
  if (!raw) return undefined
  const value = Number.parseInt(raw, 10)
  return Number.isSafeInteger(value) && value > 0 ? value : undefined
}

function jsonError(status: number, message: string): Response {
  return Response.json({ _tag: "Bwf.MediaError", message }, { status })
}
