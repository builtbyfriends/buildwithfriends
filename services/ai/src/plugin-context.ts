import type { Plugin } from "@opencode/plugin/effect"
import type { Session } from "@opencode/schema/session"
import type { Tool } from "@opencode/schema/tool"
import type { Effect, Scope } from "effect"

export interface ToolAdder {
  readonly add: (tool: Tool.Info) => void
}

export interface SessionInfoLike {
  readonly id: string
  readonly title?: string | null
  readonly model?: Session.Info["model"]
  readonly metadata?: Session.Info["metadata"] | null
}

export interface CoordinatorHook {
  (
    name: "prompt",
    fn: (input: { readonly sessionID: Session.ID }) => Effect.Effect<void>,
  ): Effect.Effect<void, never, Scope.Scope>
  (
    name: "context" | "compaction",
    fn: (input: {
      readonly sessionID: Session.ID
      readonly agent: string
      readonly system: Array<{ text: string }>
    }) => Effect.Effect<void>,
  ): Effect.Effect<void, never, Scope.Scope>
  (
    name: "experimental.idle",
    fn: (event: { readonly sessionID: Session.ID }) => Effect.Effect<void>,
  ): Effect.Effect<void, never, Scope.Scope>
}

export interface CoordinatorSession {
  readonly get: (input: { readonly sessionID: Session.ID }) => Effect.Effect<SessionInfoLike, unknown>
  readonly list: Plugin.Context["session"]["list"]
  readonly context?: Plugin.Context["session"]["context"]
  readonly create: Plugin.Context["session"]["create"]
  readonly prompt: Plugin.Context["session"]["prompt"]
  readonly interrupt: Plugin.Context["session"]["interrupt"]
  readonly update: Plugin.Context["session"]["update"]
  readonly switchAgent: Plugin.Context["session"]["switchAgent"]
  readonly generate: Plugin.Context["session"]["generate"]
  readonly synthetic: (input: { readonly sessionID: Session.ID; readonly text: string }) => Effect.Effect<void, unknown>
  readonly hook?: CoordinatorHook
}

export interface CoordinatorContext {
  readonly session: CoordinatorSession
  readonly event?: {
    readonly subscribe?: Plugin.Context["event"]["subscribe"]
  }
  readonly tool: {
    readonly transform: (fn: (editor: ToolAdder) => void) => Effect.Effect<void, never, Scope.Scope>
  }
}
