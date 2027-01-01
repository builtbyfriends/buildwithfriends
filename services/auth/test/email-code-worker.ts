import { EmailCodeDO } from "../src/email-code-do.js"
import type { EmailCodeNamespace } from "../src/email-code-do.js"

export { EmailCodeDO }

interface Env {
  readonly EMAIL_CODE: EmailCodeNamespace
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url)
    const name = url.searchParams.get("name") ?? "email:user@example.com"
    const stub = env.EMAIL_CODE.get(env.EMAIL_CODE.idFromName(name))
    return stub.fetch(
      new Request("https://email-code/", {
        method: "POST",
        body: await request.text(),
      }),
    )
  },
}
