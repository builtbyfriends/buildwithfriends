import type { OpenCodeWorkerd } from "@opencode/sdk/workerd/effect"
import { Formatter } from "effect"

type LogOptions = NonNullable<OpenCodeWorkerd.CreateOptions["log"]>

const METHODS = {
  trace: "debug",
  debug: "debug",
  info: "info",
  warn: "warn",
  error: "error",
  fatal: "error",
} as const

/**
 * Sends OpenCode's own logs to the Worker's console, where Workers Logs and the Axiom export pick
 * them up. Without this the embedded SDK discards them.
 */
export function tenantLog(tenantID: string): LogOptions {
  return {
    level: "info",
    emit: (entry) =>
      console[METHODS[entry.level]]({
        message: entry.message,
        tenantID,
        // Formatted rather than passed through: the console turns errors into `{}`, and Effect's
        // formatter keeps redacted values redacted.
        ...(entry.attributes ? { attributes: Formatter.formatJson(entry.attributes) } : null),
        ...(entry.cause === undefined
          ? null
          : { cause: typeof entry.cause === "string" ? entry.cause : Formatter.format(entry.cause) }),
      }),
  }
}
