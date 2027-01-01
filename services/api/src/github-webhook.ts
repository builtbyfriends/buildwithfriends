import type { ControlPlaneStore } from "@bwf/db/control-plane/repository"
import { GitHub } from "@bwf/schema/github"
import type { Tenant } from "@bwf/schema/tenant"
import { Effect, Option, Schema } from "effect"

export const GITHUB_WEBHOOK_PATH = "/api/github/webhook"

const PullRequestEventSchema = Schema.Struct({
  action: Schema.String,
  repository: Schema.Struct({
    full_name: GitHub.RepositoryName,
  }),
  pull_request: Schema.Struct({
    html_url: Schema.String.check(Schema.isNonEmpty()),
    state: Schema.String,
    merged: Schema.optional(Schema.Boolean),
    draft: Schema.optional(Schema.Boolean),
    head: Schema.Struct({
      ref: Schema.String.check(Schema.isNonEmpty()),
    }),
  }),
})

const decodePullRequestEvent = Schema.decodeUnknownOption(Schema.fromJsonString(PullRequestEventSchema))

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  })
}

/** Verifies GitHub's `x-hub-signature-256` HMAC-SHA256 webhook signature in constant time. */
export async function verifyWebhookSignature(
  secret: string,
  payload: string,
  signatureHeader: string | null,
): Promise<boolean> {
  if (!signatureHeader || !signatureHeader.startsWith("sha256=")) return false
  const receivedHex = signatureHeader.slice("sha256=".length).toLowerCase()
  if (receivedHex.length !== 64 || !/^[0-9a-f]{64}$/u.test(receivedHex)) return false

  const encoder = new TextEncoder()
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ])
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(payload)))
  const expectedHex = Array.from(mac, (b) => b.toString(16).padStart(2, "0")).join("")

  let diff = 0
  for (let i = 0; i < expectedHex.length; i += 1) {
    diff |= expectedHex.charCodeAt(i) ^ receivedHex.charCodeAt(i)
  }
  return diff === 0
}

/**
 * Handles GitHub App `pull_request` webhooks and syncs PR status (`open`, `draft`,
 * `merged`, `closed`) onto matching Project Board cards inside each tenant's `TenantSocialDO`.
 */
export async function handleGitHubWebhook(input: {
  readonly request: Request
  readonly secret?: string
  readonly store: ControlPlaneStore.Interface
  readonly forwardSocial: (tenantID: Tenant.ID, request: Request) => Promise<Response>
}): Promise<Response> {
  if (input.request.method !== "POST") {
    return json(405, { _tag: "Bwf.InvalidRequestError", message: "Method not allowed." })
  }
  if (!input.secret) {
    return json(503, { _tag: "Bwf.ServiceUnavailableError", message: "GitHub webhook secret is not configured." })
  }

  const rawBody = await input.request.text()
  const valid = await verifyWebhookSignature(input.secret, rawBody, input.request.headers.get("x-hub-signature-256"))
  if (!valid) {
    return json(401, { _tag: "Bwf.UnauthorizedError", message: "Invalid webhook signature." })
  }

  const event = input.request.headers.get("x-github-event")
  if (event !== "pull_request") {
    return json(200, { ok: true, ignored: true })
  }

  const parsed = decodePullRequestEvent(rawBody)
  if (Option.isNone(parsed)) {
    return json(400, { _tag: "Bwf.InvalidRequestError", message: "Invalid pull_request webhook payload." })
  }

  const pr = parsed.value.pull_request
  const prState: "open" | "draft" | "merged" | "closed" = pr.merged
    ? "merged"
    : pr.state === "closed"
      ? "closed"
      : pr.draft
        ? "draft"
        : "open"

  const projects = await Effect.runPromise(input.store.findProjectsByRepo(parsed.value.repository.full_name))
  await Promise.all(
    projects.map((project) =>
      input.forwardSocial(
        project.tenantID,
        new Request("https://social.internal/__bwf_internal__/board/sync-pr", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-bwf-tenant-id": project.tenantID,
          },
          body: JSON.stringify({
            projectID: project.id,
            branch: pr.head.ref,
            prURL: pr.html_url,
            prState,
          }),
        }),
      ),
    ),
  )

  return json(200, { ok: true, matchedProjects: projects.length, prState })
}
