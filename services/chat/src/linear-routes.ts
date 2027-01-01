import { LinearClient } from "./linear/client.js"
import { LinearStore } from "./linear/store.js"
import { LinearSync } from "./linear/sync.js"
import { Rbac } from "@bwf/core/policy/rbac"
import { SocialEngine } from "@bwf/core/social/engine"
import { Linear } from "@bwf/schema/linear"
import type { Tenant } from "@bwf/schema/tenant"
import { User } from "@bwf/schema/user"
import { Option, Schema } from "effect"

const CALLBACK_PATH = "/__bwf_internal__/linear/callback"
const SIGN_IN_TIME = 10 * 60_000

const decodeKey = Schema.decodeUnknownOption(Schema.fromJsonString(Linear.KeyInput))
const decodeTeam = Schema.decodeUnknownOption(Schema.fromJsonString(Linear.TeamInput))
const decodeSettings = Schema.decodeUnknownOption(Schema.fromJsonString(Linear.SettingsInput))
const decodeCallback = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ nonce: Schema.String, code: Schema.String })),
)

interface LinearRouteInput {
  readonly sql: SocialEngine.SqlStorageAdapter
  readonly host: LinearSync.Host | undefined
  readonly tenantID: Tenant.ID
  readonly actor: User.ID | undefined
  readonly role: Tenant.Role | undefined
  readonly armAlarm: () => Promise<void>
}

function json(status: number, body: unknown): Response {
  return Response.json(body, { status, headers: { "cache-control": "private, no-store" } })
}

export async function handleLinearRoute(
  input: LinearRouteInput,
  request: Request,
  url: URL,
): Promise<Response | undefined> {
  const { pathname } = url
  if (pathname !== "/linear" && !pathname.startsWith("/linear/") && pathname !== CALLBACK_PATH) return undefined
  const { host, sql } = input
  if (!host) return json(503, { message: "Linear isn't set up on this server." })
  try {
    if (pathname === CALLBACK_PATH) return await finishSignIn(input, host, request)
    const status = () => json(200, LinearStore.status(sql, host.clientID !== undefined))
    if (request.method === "GET" && pathname === "/linear") return status()

    if (!input.actor || !input.role || !Rbac.allows(input.role, "tenant.manage")) {
      return json(403, {
        _tag: "Bwf.ForbiddenError",
        message: "Only an admin or the owner of the space can change its connection to Linear.",
      })
    }
    const route = `${request.method} ${pathname}`
    if (route === "POST /linear/connect") {
      if (!host.clientID) return json(400, { message: "Signing in with Linear isn't set up. Use an API key." })
      const attempt = {
        nonce: LinearClient.randomToken(),
        verifier: LinearClient.randomToken(),
        redirectURI: `${url.origin}/api/linear/callback`,
        userID: input.actor,
        expiresAt: Date.now() + SIGN_IN_TIME,
      }
      LinearStore.saveAttempt(sql, attempt)
      return json(200, {
        url: await LinearClient.authorizeURL({
          clientID: host.clientID,
          redirectURI: attempt.redirectURI,
          state: `${input.tenantID}.${attempt.nonce}`,
          verifier: attempt.verifier,
        }),
      })
    }
    if (route === "POST /linear/key") {
      const body = decodeKey(await request.text())
      const key = Option.isSome(body) ? body.value.key.trim() : ""
      if (!/^lin_api_[A-Za-z0-9]+$/u.test(key)) {
        return json(400, { message: "That isn't a Linear API key. It starts with lin_api_." })
      }
      await LinearSync.signIn(host, { authorization: key }, input.actor, Date.now())
      await input.armAlarm()
      return status()
    }
    const connection = LinearStore.connection(sql)
    if (!connection) return json(409, { message: "Linear isn't connected." })
    if (route === "GET /linear/teams") return json(200, { teams: await LinearSync.teams(host) })
    if (route === "POST /linear/team") {
      const body = decodeTeam(await request.text())
      if (Option.isNone(body)) return json(400, { message: "Choose a team." })
      if (!(await LinearSync.chooseTeam(host, body.value.teamID, Date.now()))) {
        return json(404, { message: "That team is no longer in Linear." })
      }
      await input.armAlarm()
      return status()
    }
    if (route === "PATCH /linear") {
      const body = decodeSettings(await request.text())
      if (Option.isNone(body)) return json(400, { message: "Invalid Linear settings." })
      const { sendExisting } = body.value
      // Everything is compared again, which finds the issues that were left out.
      LinearStore.patch(sql, { sendExisting, ...(sendExisting ? { pushedSeq: 0, projectsChanged: true } : null) })
      LinearSync.wake(sql, Date.now())
      host.statusChanged()
      await input.armAlarm()
      return status()
    }
    if (route === "POST /linear/sync") {
      host.memory.catalog = undefined
      host.memory.documentsReadAt = undefined
      LinearStore.patch(sql, { failures: 0, membersReadAt: 0, nextAt: Date.now() })
      await LinearSync.run(host)
      await input.armAlarm()
      return status()
    }
    if (route === "DELETE /linear") {
      LinearStore.disconnect(sql)
      host.memory.catalog = undefined
      LinearSync.forgetDocuments(host)
      await LinearClient.revoke(host.endpoint, connection).catch(() => undefined)
      host.statusChanged()
      await input.armAlarm()
      return status()
    }
    return json(404, { message: "Linear route not found." })
  } catch (error) {
    if (!LinearClient.isLinearError(error)) throw error
    if (error.problem === "signed_out" && pathname !== "/linear/key" && LinearStore.connection(sql)) {
      LinearStore.patch(sql, { state: "signed_out", problem: error.message, nextAt: undefined })
      host.statusChanged()
    }
    const message =
      pathname === "/linear/key" && error.problem === "signed_out" ? "Linear doesn't know this API key." : error.message
    return json(error.problem === "unreachable" ? 502 : 400, { message })
  }
}

async function finishSignIn(input: LinearRouteInput, host: LinearSync.Host, request: Request): Promise<Response> {
  const body = decodeCallback(await request.text())
  const attempt = Option.isSome(body) ? LinearStore.takeAttempt(input.sql, body.value.nonce, Date.now()) : undefined
  if (
    Option.isNone(body) ||
    !attempt ||
    !host.clientID ||
    !SocialEngine.isMember(input.sql, User.ID.make(attempt.userID))
  ) {
    return json(400, { message: "This sign-in is no longer valid. Start again from the app." })
  }
  const credentials = await LinearClient.requestTokens(host.endpoint, {
    grant_type: "authorization_code",
    code: body.value.code,
    redirect_uri: attempt.redirectURI,
    client_id: host.clientID,
    ...(host.clientSecret ? { client_secret: host.clientSecret } : null),
    code_verifier: attempt.verifier,
  })
  await LinearSync.signIn(host, credentials, attempt.userID, Date.now())
  await input.armAlarm()
  return json(200, { workspace: LinearStore.connection(input.sql)?.workspace })
}
