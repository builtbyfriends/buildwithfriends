export * as MemberGate from "./member-gate.js"

import type { User } from "@bwf/schema/user"

/** A membership edit spans the control plane and two independently hibernating
 * owners. Keep new connections out between draining old ones and committing.
 * Only the edit that acquired the gate may release it. */
export type StorageValue =
  | string
  | number
  | boolean
  | null
  | ReadonlyArray<StorageValue>
  | { readonly [key: string]: StorageValue }

export interface Storage {
  readonly get: (key: string) => Promise<StorageValue | undefined>
  readonly put: (key: string, value: StorageValue) => Promise<void>
  readonly delete: (key: string) => Promise<boolean>
}

export type Phase = "prepare" | "commit" | "abort"
export const header = "x-bwf-member-change"
export const phaseHeader = "x-bwf-member-phase"
export const deadlineHeader = "x-bwf-prepare-until"
export const epochHeader = "x-bwf-auth-epoch"
export const lifetime = 60_000
export const prepareTimeout = lifetime / 2

interface Hold {
  readonly id: string
  readonly until: number
}

function isHold(value: unknown): value is Hold {
  return (
    typeof value === "object" &&
    value !== null &&
    "id" in value &&
    typeof value.id === "string" &&
    "until" in value &&
    typeof value.until === "number"
  )
}

const key = (user: User.ID) => `bwf:member-change:${user}`
const epochKey = (user: User.ID) => `bwf:auth-epoch:${user}`

export async function currentEpoch(storage: Storage, user: User.ID): Promise<number> {
  const stored = await storage.get(epochKey(user))
  return typeof stored === "number" && Number.isSafeInteger(stored) && stored >= 0 ? stored : 0
}

export async function advanceEpoch(storage: Storage, user: User.ID, minEpoch?: number): Promise<number> {
  const current = await currentEpoch(storage, user)
  const target = minEpoch !== undefined && Number.isSafeInteger(minEpoch) && minEpoch > current ? minEpoch : current + 1
  await storage.put(epochKey(user), target)
  return target
}

export async function isStaleEpoch(storage: Storage, user: User.ID, requestEpoch: number): Promise<boolean> {
  if (!Number.isSafeInteger(requestEpoch) || requestEpoch < 0) return true
  return requestEpoch < (await currentEpoch(storage, user))
}

export function parseEpochHeader(request: Request): number | undefined {
  const raw = request.headers.get(epochHeader)
  if (!raw) return undefined
  const parsed = Number(raw)
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined
}

export async function fence(storage: Storage, user: User.ID, request: Request): Promise<boolean> {
  const incoming = parseEpochHeader(request)
  if (incoming === undefined) return false
  return isStaleEpoch(storage, user, incoming)
}

export async function blocked(storage: Storage, user: User.ID) {
  const raw = await storage.get(key(user))
  if (!isHold(raw)) return false
  if (raw.until > Date.now()) return true
  await storage.delete(key(user))
  return false
}

// Durable Object input gates serialize the storage operations. Do not wait
// for network I/O between the read and the write, or before registration.
export async function change(
  storage: Storage,
  user: User.ID,
  request: Request,
  apply: (phase: Phase) => void | Promise<void>,
) {
  const id = request.headers.get(header)
  const phase = request.headers.get(phaseHeader)
  if (!id || (phase !== "prepare" && phase !== "commit" && phase !== "abort")) {
    return new Response(null, { status: 400 })
  }
  const incomingEpoch = parseEpochHeader(request)
  const rawCurrent = await storage.get(key(user))
  const current = isHold(rawCurrent) ? rawCurrent : undefined
  let nextEpoch: number | undefined
  if (phase === "prepare") {
    // A timed-out fetch can still reach the object after abort. Never let
    // such a request pause a fresh socket or drain new event listeners.
    const deadline = Number(request.headers.get(deadlineHeader))
    if (!Number.isSafeInteger(deadline) || deadline <= Date.now()) return new Response(null, { status: 408 })
    if (current && current.id !== id && current.until > Date.now()) return new Response(null, { status: 409 })
    await storage.put(key(user), { id, until: Date.now() + lifetime })
    nextEpoch = await advanceEpoch(storage, user, incomingEpoch)
    await apply(phase)
  } else if (current?.id === id) {
    if (phase === "commit") nextEpoch = await advanceEpoch(storage, user, incomingEpoch)
    await apply(phase)
    await storage.delete(key(user))
  } else if (phase === "commit" && (!current || current.until <= Date.now())) {
    nextEpoch = await advanceEpoch(storage, user, incomingEpoch)
    await apply(phase)
    if (current) await storage.delete(key(user))
  }
  const headers = new Headers({ [header]: id })
  if (nextEpoch !== undefined) headers.set(epochHeader, String(nextEpoch))
  return new Response(null, {
    status: 204,
    headers,
  })
}
