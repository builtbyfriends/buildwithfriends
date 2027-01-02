import type { Provider } from "@openauthjs/openauth/provider/provider"
import { Option, Schema } from "effect"
import type { Context } from "hono"
import type { emailCodes } from "./email-code-do.js"

const GUESTS_PER_NETWORK = 30
const MAX_NAME = 80

const decodeGuestRequest = Schema.decodeUnknownOption(Schema.Struct({ name: Schema.String }))

export interface GuestProviderInput {
  readonly codes: ReturnType<typeof emailCodes>
}

/**
 * Issues a provisional unclaimed session with only a display name (no email or password).
 *
 * 1. `GET /authorize?provider=guest&…` as with any provider, and keep the cookies.
 * 2. `POST /guest/enter` with `{ name }` redirects to the redirect URI with the OAuth code.
 */
export function GuestProvider(input: GuestProviderInput): Provider<{ name: string }> {
  return {
    type: "guest",
    init(routes, ctx) {
      routes.get("/authorize", (c) => c.json({ next: "/guest/enter" }))

      routes.post("/enter", async (c) => {
        const body = decodeGuestRequest(await c.req.json().catch(() => undefined))
        const name = Option.isSome(body) ? body.value.name.trim().slice(0, MAX_NAME) : ""
        if (!name) {
          return c.json({ error: "invalid_name", error_description: "Enter a display name." }, 400)
        }
        const allowed = await input.codes.take(`guest:${network(c)}`, GUESTS_PER_NETWORK)
        if (!allowed) {
          return c.json(
            {
              error: "too_many_codes",
              error_description: "Too many guest sessions from this network. Try again shortly.",
            },
            429,
          )
        }
        return ctx.success(c, { name })
      })
    },
  }
}

function network(c: Context) {
  return c.req.header("cf-connecting-ip") || c.req.header("x-forwarded-for")?.split(",")[0]?.trim() || "unknown"
}
