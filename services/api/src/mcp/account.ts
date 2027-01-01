import { Effect } from "effect"
import { normalizeEmail, requestEmailLinkCode, verifyEmailLinkCode } from "../account-routes.js"
import { mcpErr, mcpOk } from "./context.js"
import type { McpArgs, McpContext } from "./context.js"

export async function handleAccountTool(
  ctx: McpContext,
  toolName: string,
  args: McpArgs,
): Promise<Response | undefined> {
  if (
    toolName !== "list_linked_emails" &&
    toolName !== "request_email_link_code" &&
    toolName !== "verify_email_link" &&
    toolName !== "update_linked_email" &&
    toolName !== "unlink_email"
  ) {
    return undefined
  }

  if (toolName === "list_linked_emails") {
    const emails = await Effect.runPromise(ctx.store.listUserEmails(ctx.tokenRecord.userID))
    return mcpOk(ctx.rpcID, { count: emails.length, emails })
  }

  if (toolName === "request_email_link_code") {
    const email = normalizeEmail(args.email)
    if (!email) {
      return mcpErr(ctx.rpcID, -32602, "request_email_link_code requires a valid `email` address.")
    }
    const result = await requestEmailLinkCode({
      store: ctx.store,
      userID: ctx.tokenRecord.userID,
      requesterName: "Your BWF account",
      email,
      now: ctx.now,
      sendLinkCodeEmail: ctx.sendLinkCodeEmail,
    })
    return mcpOk(ctx.rpcID, result)
  }

  if (toolName === "verify_email_link") {
    const email = normalizeEmail(args.email)
    const code = typeof args.code === "string" ? args.code.trim() : ""
    if (!email || code.length !== 6) {
      return mcpErr(ctx.rpcID, -32602, "verify_email_link requires valid `email` and 6-digit `code`.")
    }
    const displayName =
      typeof args.display_name === "string"
        ? args.display_name.trim()
        : typeof args.displayName === "string"
          ? args.displayName.trim()
          : undefined
    const result = await verifyEmailLinkCode({
      store: ctx.store,
      userID: ctx.tokenRecord.userID,
      email,
      code,
      displayName: displayName || undefined,
      now: ctx.now,
    })
    if (!result.ok) {
      return mcpErr(ctx.rpcID, -32602, result.message)
    }
    return mcpOk(ctx.rpcID, { linked: result.linked, mergedUserID: result.mergedUserID ?? null })
  }

  if (toolName === "update_linked_email") {
    const email = normalizeEmail(args.email)
    if (!email) {
      return mcpErr(ctx.rpcID, -32602, "update_linked_email requires a valid `email`.")
    }
    const rawDisplayName = args.display_name !== undefined ? args.display_name : args.displayName
    const displayName = rawDisplayName === null ? null : typeof rawDisplayName === "string" ? rawDisplayName : undefined
    const rawPrimary = args.is_primary !== undefined ? args.is_primary : args.isPrimary
    const isPrimary = typeof rawPrimary === "boolean" ? rawPrimary : undefined
    const result = await Effect.runPromise(
      ctx.store
        .updateUserEmail({
          userID: ctx.tokenRecord.userID,
          email,
          displayName,
          isPrimary,
          now: ctx.now,
        })
        .pipe(
          Effect.match({
            onFailure: (error) => ({ ok: false as const, tag: error._tag, message: error.message }),
            onSuccess: (updated) => ({ ok: true as const, email: updated }),
          }),
        ),
    )
    if (!result.ok) {
      return mcpErr(ctx.rpcID, result.tag === "Bwf.NotFoundError" ? -32004 : -32602, result.message)
    }
    return mcpOk(ctx.rpcID, { email: result.email })
  }

  // unlink_email
  const email = normalizeEmail(args.email)
  if (!email) {
    return mcpErr(ctx.rpcID, -32602, "unlink_email requires a valid `email`.")
  }
  const result = await Effect.runPromise(
    ctx.store.unlinkUserEmail(ctx.tokenRecord.userID, email).pipe(
      Effect.match({
        onFailure: (error) => ({ ok: false as const, message: error.message }),
        onSuccess: (removed) => ({ ok: true as const, removed }),
      }),
    ),
  )
  if (!result.ok) {
    return mcpErr(ctx.rpcID, -32602, result.message)
  }
  return mcpOk(ctx.rpcID, { removed: result.removed, email })
}
