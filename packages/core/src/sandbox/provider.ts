export * as AgentSandbox from "./provider.js"

import type { Tenant } from "@bwf/schema/tenant"

export interface ExecInput {
  readonly argv: ReadonlyArray<string>
  readonly cwd?: string
  readonly env?: Readonly<Record<string, string>>
  readonly timeoutMs?: number
}

export interface ExecResult {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
}

export interface FileEntry {
  readonly name: string
  readonly type: "file" | "directory" | "symlink"
  readonly size: number
}

export interface FileRange {
  readonly offset: number
  readonly length: number
}

export interface FileContent {
  /** The requested range, or the whole file. */
  readonly contentBase64: string
  /** Size of the whole file. */
  readonly size: number
  readonly mtimeMs: number
}

export interface FileInfo {
  readonly type: "file" | "directory" | "symlink" | "other"
  readonly size: number
  readonly mtimeMs: number
}

/** Set to "0" on a panel request that must not start a sleeping sandbox or its panel server. */
export const WAKE_HEADER = "x-bwf-sandbox-wake"
/** On the answer to such a request when there was nothing running to send it to. */
export const ASLEEP_HEADER = "x-bwf-sandbox-asleep"

function shortHash(raw: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < raw.length; i++) {
    hash ^= raw.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(36).padStart(7, "0").slice(0, 7)
}

/** The part of a sandbox that outlives its container; every channel works somewhere below it. */
export const ROOT = "/workspace"

/**
 * The directory a channel's agent works in. OpenCode's API and the apps name a location by directory alone, so each
 * channel of a tenant needs its own.
 */
export function directory(workspaceID: string): string {
  return `${ROOT}/${workspaceID.replace(/^wrk_/u, "")}/workspace`
}

/** The workspace whose `directory` is, or contains, the given path. */
export function workspaceAt(path: string): string | undefined {
  const match = /^\/workspace\/([a-z0-9]{26})\/workspace(?:\/|$)/u.exec(path)
  return match ? `wrk_${match[1]}` : undefined
}

/** Deterministic lowercase sandbox identifier safe for Cloudflare Durable Object names and RFC-1123 DNS labels. */
export function sandboxID(tenantID: Tenant.ID, workspaceID: string): string {
  const trimmed = workspaceID.trim()
  if (trimmed.length === 0) {
    throw new Error("Sandbox workspaceID must be non-empty.")
  }
  const normalizedTenant = tenantID.toLowerCase().replaceAll(/[^a-z0-9-]/gu, "-")
  const maxWorkspaceLen = Math.max(1, 63 - normalizedTenant.length - 1)
  const cleaned = trimmed
    .toLowerCase()
    .replaceAll(/[^a-z0-9-]/gu, "-")
    .replaceAll(/-+/gu, "-")
    .replaceAll(/^-|-$/gu, "")
  // Always append a deterministic hash of the exact workspaceID so hashed and unhashed names
  // never share a namespace and distinct workspace names inside one tenant cannot collide.
  const suffix = shortHash(trimmed)
  const prefixMax = Math.max(1, maxWorkspaceLen - suffix.length - 1)
  const prefix = (cleaned || "wrk").slice(0, prefixMax).replaceAll(/-$/gu, "") || "wrk"
  return `${prefix}-${suffix}-${normalizedTenant}`
}
