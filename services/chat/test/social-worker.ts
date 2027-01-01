import { TenantSocialDO } from "../src/index.js"

export { TenantSocialDO }

interface DurableObjectNamespaceLike {
  idFromName(name: string): DurableObjectId
  get(id: DurableObjectId): { fetch(request: Request): Promise<Response> }
}

interface Env {
  readonly SOCIAL_TENANT: DurableObjectNamespaceLike
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url)
    const tenantID = url.searchParams.get("tenant") ?? "ten_founders1"
    const stub = env.SOCIAL_TENANT.get(env.SOCIAL_TENANT.idFromName(tenantID))
    const target = new URL(url.pathname, "https://social/")
    const headers = new Headers(request.headers)
    if (!headers.has("x-bwf-tenant-id")) headers.set("x-bwf-tenant-id", tenantID)
    if (!headers.has("x-bwf-sync")) headers.set("x-bwf-sync", "1")
    if (!headers.has("x-bwf-user-id")) headers.set("x-bwf-user-id", "usr_alice1")
    if (!headers.has("x-bwf-tenant-role")) headers.set("x-bwf-tenant-role", "member")
    return stub.fetch(
      new Request(target, {
        method: request.method,
        headers,
        body: request.method === "GET" || request.method === "HEAD" ? undefined : await request.text(),
      }),
    )
  },
}
