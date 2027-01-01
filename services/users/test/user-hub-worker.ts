import { UserHubDO } from "../src/index.js"

export { UserHubDO }

interface DurableObjectIdLike {
  toString(): string
}

interface DurableObjectNamespaceLike {
  idFromName(name: string): DurableObjectIdLike
  get(id: DurableObjectIdLike): { fetch(request: Request): Promise<Response> }
}

interface Env {
  readonly USER_HUB: DurableObjectNamespaceLike
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url)
    const userID = url.searchParams.get("user") ?? "user:u1"
    const stub = env.USER_HUB.get(env.USER_HUB.idFromName(userID))
    const target = new URL(url.pathname, "https://user-hub/")
    return stub.fetch(
      new Request(target, {
        method: request.method,
        headers: request.headers,
        body: request.method === "GET" || request.method === "HEAD" ? undefined : await request.text(),
      }),
    )
  },
}
