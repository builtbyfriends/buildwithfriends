export * as Rbac from "./rbac.js"

import { BwfError } from "@bwf/schema/error"
import type { Tenant } from "@bwf/schema/tenant"
import { Effect } from "effect"

export type Action =
  | "tenant.read"
  | "tenant.manage"
  | "member.manage"
  | "invite.link"
  | "channel.read"
  | "channel.write"
  | "channel.manage"
  | "voice.join"
  | "agent.read"
  | "agent.prompt"
  | "agent.approve_permission"
  | "preview.view"

const permissions: Readonly<Record<Tenant.Role, ReadonlySet<Action>>> = {
  viewer: new Set<Action>(["tenant.read", "invite.link", "channel.read", "voice.join", "agent.read", "preview.view"]),
  member: new Set<Action>([
    "tenant.read",
    "invite.link",
    "channel.read",
    "channel.write",
    "voice.join",
    "agent.read",
    "agent.prompt",
    "agent.approve_permission",
    "preview.view",
  ]),
  admin: new Set<Action>([
    "tenant.read",
    "tenant.manage",
    "member.manage",
    "invite.link",
    "channel.read",
    "channel.write",
    "channel.manage",
    "voice.join",
    "agent.read",
    "agent.prompt",
    "agent.approve_permission",
    "preview.view",
  ]),
  owner: new Set<Action>([
    "tenant.read",
    "tenant.manage",
    "member.manage",
    "invite.link",
    "channel.read",
    "channel.write",
    "channel.manage",
    "voice.join",
    "agent.read",
    "agent.prompt",
    "agent.approve_permission",
    "preview.view",
  ]),
}

export function allows(role: Tenant.Role, action: Action): boolean {
  return permissions[role].has(action)
}

export function requirePermission(role: Tenant.Role | undefined, action: Action) {
  if (!role) return Effect.fail(new BwfError.ForbiddenError({ message: "Not a member of this tenant." }))
  if (!allows(role, action)) {
    return Effect.fail(new BwfError.ForbiddenError({ message: `Role ${role} is not permitted to perform ${action}.` }))
  }
  return Effect.succeed(role)
}
