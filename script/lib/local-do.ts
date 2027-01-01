import { Database } from "bun:sqlite"
import type { SQLQueryBindings } from "bun:sqlite"
import path from "node:path"
import type { MemberGate } from "../../packages/core/src/gateway/member-gate.ts"
import type { SocialEngine } from "../../packages/core/src/social/engine.ts"
import { TenantSocialDO } from "../../services/chat/src/index.ts"
import type { SocialSocket } from "../../services/chat/src/protocol.ts"
import { UserHubDO } from "../../services/users/src/index.ts"
import type { HubSocket } from "../../services/users/src/protocol.ts"

const MAX_TIMEOUT_MS = 2_147_483_647

export interface ManagedDO<T> {
  readonly instance: T
  readonly db: Database
  readonly sockets: Set<HubSocket | SocialSocket>
  clearAlarm: () => void
}

export interface LocalDOEnv {
  readonly TRIAGE_API_BASE_URL?: string
  readonly TRIAGE_API_KEY?: string
  readonly TRIAGE_MODEL?: string
}

export function ensureWebSocketPairGlobals(): void {
  if (!("WebSocketRequestResponsePair" in globalThis)) {
    Object.defineProperty(globalThis, "WebSocketRequestResponsePair", {
      value: class WebSocketRequestResponsePair {
        constructor(
          public readonly request: string,
          public readonly response: string,
        ) {}
      },
      writable: true,
      configurable: true,
    })
  }
}

function isUint8Array(value: unknown): value is Uint8Array {
  return ArrayBuffer.isView(value) && value.constructor === Uint8Array
}

function toSqlBinding(value: unknown): SQLQueryBindings {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "bigint" ||
    typeof value === "boolean" ||
    isUint8Array(value)
  ) {
    return value
  }
  return value === undefined ? null : String(value)
}

export function createBunSqlStorage(db: Database): SocialEngine.SqlStorageAdapter {
  return {
    exec<Row extends object>(
      query: string,
      ...bindings: ReadonlyArray<unknown>
    ): { readonly toArray: () => Array<Row> } {
      const trimmed = query.trim()
      if (bindings.length === 0 && !/^(SELECT|PRAGMA|WITH|EXPLAIN)\b/iu.test(trimmed)) {
        db.exec(query)
        return { toArray: () => [] }
      }
      const rows = db.query<Row, SQLQueryBindings[]>(query).all(...bindings.map(toSqlBinding))
      return { toArray: () => rows }
    },
  }
}

/**
 * Shared local SQLite-backed Durable Object registry for UserHubDO and TenantSocialDO.
 * Used by both `script/chaos/stack.ts` and `script/e2e/attention/lib/bootstrap.ts`.
 */
export function createLocalDORegistry(tempDir: string, envVars: LocalDOEnv = {}) {
  const hubInstances = new Map<string, ManagedDO<UserHubDO>>()
  const socialInstances = new Map<string, ManagedDO<TenantSocialDO>>()

  const getOrCreateHub = (userID: string): ManagedDO<UserHubDO> => {
    const existing = hubInstances.get(userID)
    if (existing) return existing

    const dbPath = path.join(tempDir, `hub-${userID.replaceAll(/[^a-zA-Z0-9_-]/g, "_")}.sqlite`)
    const db = new Database(dbPath)
    const sql = createBunSqlStorage(db)
    const sockets = new Set<HubSocket>()
    let alarmTimer: ReturnType<typeof setTimeout> | null = null
    let instanceRef: UserHubDO | undefined

    const clearAlarm = () => {
      if (alarmTimer !== null) {
        clearTimeout(alarmTimer)
        alarmTimer = null
      }
    }

    const doCtx = {
      storage: {
        sql,
        setAlarm: async (scheduledTime: number | Date) => {
          clearAlarm()
          const targetMs = typeof scheduledTime === "number" ? scheduledTime : scheduledTime.getTime()
          const scheduleStep = () => {
            const delayMs = Math.max(0, targetMs - Date.now())
            const stepMs = Math.min(delayMs, MAX_TIMEOUT_MS)
            alarmTimer = setTimeout(() => {
              alarmTimer = null
              if (targetMs - Date.now() > 0) {
                scheduleStep()
                return
              }
              void instanceRef?.alarm()
            }, stepMs)
          }
          scheduleStep()
        },
        deleteAlarm: async () => {
          clearAlarm()
        },
      },
      acceptWebSocket: (socket: HubSocket) => {
        sockets.add(socket)
      },
      getWebSockets: () => [...sockets],
      setWebSocketAutoResponse: () => {},
      blockConcurrencyWhile: async <T>(fn: () => Promise<T>) => fn(),
    }

    const instance = new UserHubDO(doCtx, {})
    instanceRef = instance

    const managed: ManagedDO<UserHubDO> = { instance, db, sockets, clearAlarm }
    hubInstances.set(userID, managed)
    return managed
  }

  const userHubBinding = {
    idFromName: (name: string) => name,
    get: (id: unknown) => ({
      fetch: (req: Request) => getOrCreateHub(String(id)).instance.fetch(req),
    }),
  }

  const openCodeBinding = {
    idFromName: (name: string) => name,
    get: (_id: unknown) => ({
      fetch: async () =>
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    }),
  }

  const getOrCreateSocial = (tenantID: string): ManagedDO<TenantSocialDO> => {
    const key = tenantID.toLowerCase()
    const existing = socialInstances.get(key)
    if (existing) return existing

    const dbPath = path.join(tempDir, `social-${key.replaceAll(/[^a-zA-Z0-9_-]/g, "_")}.sqlite`)
    const db = new Database(dbPath)
    const sql = createBunSqlStorage(db)
    const sockets = new Set<SocialSocket>()
    let alarmTimer: ReturnType<typeof setTimeout> | null = null
    let instanceRef: TenantSocialDO | undefined

    const clearAlarm = () => {
      if (alarmTimer !== null) {
        clearTimeout(alarmTimer)
        alarmTimer = null
      }
    }

    const kv = new Map<string, MemberGate.StorageValue>()
    const doCtx = {
      id: { name: key },
      storage: {
        sql,
        get: async (k: string): Promise<MemberGate.StorageValue | undefined> => kv.get(k),
        put: async (k: string, v: MemberGate.StorageValue): Promise<void> => {
          kv.set(k, v)
        },
        delete: async (k: string): Promise<boolean> => kv.delete(k),
        setAlarm: async (scheduledTime: number | Date) => {
          clearAlarm()
          const targetMs = typeof scheduledTime === "number" ? scheduledTime : scheduledTime.getTime()
          const scheduleStep = () => {
            const delayMs = Math.max(0, targetMs - Date.now())
            const stepMs = Math.min(delayMs, MAX_TIMEOUT_MS)
            alarmTimer = setTimeout(() => {
              alarmTimer = null
              if (targetMs - Date.now() > 0) {
                scheduleStep()
                return
              }
              void instanceRef?.alarm()
            }, stepMs)
          }
          scheduleStep()
        },
        deleteAlarm: async () => {
          clearAlarm()
        },
      },
      acceptWebSocket: (socket: SocialSocket) => {
        sockets.add(socket)
      },
      getWebSockets: () => [...sockets],
      blockConcurrencyWhile: async <T>(fn: () => Promise<T>) => fn(),
    }

    const socialBinding = {
      idFromName: (name: string) => name.toLowerCase(),
      get: (id: unknown) => ({
        fetch: (req: Request) => getOrCreateSocial(String(id)).instance.fetch(req),
      }),
    }

    const instance = new TenantSocialDO(doCtx, {
      SOCIAL_TENANT: socialBinding,
      OPENCODE_TENANT: openCodeBinding,
      USER_HUB: userHubBinding,
      TRIAGE_API_BASE_URL: envVars.TRIAGE_API_BASE_URL,
      TRIAGE_API_KEY: envVars.TRIAGE_API_KEY,
      TRIAGE_MODEL: envVars.TRIAGE_MODEL,
    })
    instanceRef = instance

    const managed: ManagedDO<TenantSocialDO> = { instance, db, sockets, clearAlarm }
    socialInstances.set(key, managed)
    return managed
  }

  return {
    getOrCreateHub,
    getOrCreateSocial,
    closeAll() {
      for (const managed of hubInstances.values()) {
        managed.clearAlarm()
        managed.db.close()
      }
      for (const managed of socialInstances.values()) {
        managed.clearAlarm()
        managed.db.close()
      }
    },
  }
}
