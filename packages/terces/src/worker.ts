import { makeSecretServer, makeTokenAndAccessAuthenticator } from "./server.js"
import { makeDurableObjectSecretStore } from "./store-do.js"
import type { DoSqlStorage } from "./store-do.js"
import { makeSecretVaultService } from "./vault.js"

export interface SecretWorkerEnv {
  readonly SECRET_VAULT: DurableObjectNamespace
  readonly VAULT_MASTER_KEY?: string
  readonly SECRET_MASTER_KEY?: string
  /** Optional JSON object mapping kekID -> secret string for zero-downtime key rotation, e.g. {"cf-v1":"...","cf-v2":"..."} */
  readonly VAULT_MASTER_KEYS_JSON?: string
  readonly SECRET_MASTER_KEYS_JSON?: string
  readonly VAULT_KEK_ID?: string
  /** Optional bearer admin token for headless CLI/CI access alongside Cloudflare Access. */
  readonly VAULT_ADMIN_TOKEN?: string
  readonly VAULT_ADMIN_EMAIL?: string
  /** Optional JSON object mapping bearer token (>= 16 chars) -> coworker email, e.g. {"tok_...":"alice@company.com"} */
  readonly VAULT_API_TOKENS_JSON?: string
  readonly VAULT_PUBLIC_URL?: string
  /** Cloudflare Access team domain (e.g. "myteam.cloudflareaccess.com") for JWT verification. */
  readonly CF_ACCESS_TEAM_DOMAIN?: string
  /** Cloudflare Access application Audience (AUD) tag for JWT verification. */
  readonly CF_ACCESS_AUD?: string
}

function parseJsonRecord(raw?: string, minKeyLength = 1): Record<string, string> | undefined {
  if (!raw?.trim()) return undefined
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined
    const out: Record<string, string> = {}
    for (const [rawKey, rawVal] of Object.entries(parsed)) {
      if (typeof rawVal !== "string") continue
      const k = rawKey.trim()
      const v = rawVal.trim()
      if (k.length < minKeyLength || v.length === 0) continue
      out[k] = v
    }
    return Object.keys(out).length > 0 ? out : undefined
  } catch {
    return undefined
  }
}

export class SecretVaultDO {
  private readonly handler: (request: Request) => Promise<Response>

  constructor(ctx: { readonly storage: { readonly sql: DoSqlStorage } }, env: SecretWorkerEnv) {
    const store = makeDurableObjectSecretStore(ctx.storage.sql)
    const masterKeys = parseJsonRecord(env.VAULT_MASTER_KEYS_JSON ?? env.SECRET_MASTER_KEYS_JSON)
    const masterKey = (env.VAULT_MASTER_KEY ?? env.SECRET_MASTER_KEY)?.trim()
    if (!masterKey && (!masterKeys || Object.keys(masterKeys).length === 0)) {
      throw new Error("Missing required environment variable: VAULT_MASTER_KEY (or VAULT_MASTER_KEYS_JSON)")
    }
    const vault = makeSecretVaultService({
      store,
      kek: {
        ...(masterKey ? { masterKey } : null),
        ...(masterKeys ? { masterKeys } : null),
        kekID: env.VAULT_KEK_ID ?? "cf-v1",
      },
    })
    const tokens = parseJsonRecord(env.VAULT_API_TOKENS_JSON, 16)
    const cfTeamDomain = env.CF_ACCESS_TEAM_DOMAIN?.trim()
    const cfAud = env.CF_ACCESS_AUD?.trim()
    const cfAccess = cfTeamDomain && cfAud ? { teamDomain: cfTeamDomain, aud: cfAud } : undefined
    const authenticate = makeTokenAndAccessAuthenticator({
      ...(tokens ? { tokens } : null),
      ...(env.VAULT_ADMIN_TOKEN ? { adminToken: env.VAULT_ADMIN_TOKEN } : null),
      ...(env.VAULT_ADMIN_EMAIL ? { adminEmail: env.VAULT_ADMIN_EMAIL } : null),
      ...(cfAccess ? { cfAccess } : null),
    })
    this.handler = makeSecretServer({
      vault,
      authenticate,
      ...(env.VAULT_PUBLIC_URL ? { publicBaseURL: env.VAULT_PUBLIC_URL } : null),
    })
  }

  async fetch(request: Request): Promise<Response> {
    return this.handler(request)
  }
}

export default {
  async fetch(request: Request, env: SecretWorkerEnv): Promise<Response> {
    const id = env.SECRET_VAULT.idFromName("default")
    const stub = env.SECRET_VAULT.get(id)
    return stub.fetch(request)
  },
}
