#!/usr/bin/env bun
/**
 * Progressive-disclosure CLI for BWF agent-first workflows.
 * Level 0: `bun run agent` -> domain list
 * Level 1: `bun run agent <domain>` -> subcommands
 * Level 2: `bun run agent <domain> <cmd> --help` -> flags
 */
import { handleCastCommand } from "./cast.ts"
import { AgentError } from "./config.ts"
import { handleRunCommand } from "./run.ts"

const ROOT_HELP = `bwf agent — progressive disclosure CLI (add --copy <name> --env <local|test|live> --json)
  run       start, status, rebuild, stop isolated local copies
  cast      named users, tokens, situations, real sign-in tests
  mock      outside stand-ins, inbox, clock, cron, upload shelf
  drive     desktop screen, actions, search/sql, explain, diff, stuck
  log       recent grouped errors, trace by id/actor/fingerprint
  prove     replay scenarios, recordings, HTML gallery
  explore   permission sweep, race, interrupt, fuzz, conditions
Run: bun run agent <domain>`

function extractGlobalFlags(argv: ReadonlyArray<string>): {
  args: string[]
  copy: string
  env?: string
  json: boolean
} {
  const args: string[] = []
  let copy = process.env.BWF_AGENT_COPY || "default"
  let env: string | undefined
  let json = false
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === undefined) continue
    const next = argv[i + 1]
    if (a === "--copy" && next !== undefined) {
      copy = next
      i += 1
    } else if (a === "--env" && next !== undefined) {
      env = next
      i += 1
    } else if (a === "--json") {
      json = true
    } else {
      args.push(a)
    }
  }
  return { args, copy, env, json }
}

const { args, copy, env, json } = extractGlobalFlags(process.argv.slice(2))
const domain = args[0]
const rest = args.slice(1)

try {
  if (!domain || domain === "--help" || domain === "-h") {
    console.log(ROOT_HELP)
    process.exit(0)
  }

  const opts = { copy, env, json }
  if (domain === "run") {
    await handleRunCommand(rest, opts)
  } else if (domain === "cast") {
    await handleCastCommand(rest, opts)
  } else if (domain === "mock") {
    const { handleMockCommand } = await import("./mock.ts")
    await handleMockCommand(rest, opts)
  } else if (domain === "drive") {
    const { handleDriveCommand } = await import("./drive.ts")
    await handleDriveCommand(rest, opts)
  } else if (domain === "log") {
    const { handleLogCommand } = await import("./log.ts")
    await handleLogCommand(rest, opts)
  } else if (domain === "prove") {
    const { handleProveCommand } = await import("./prove.ts")
    await handleProveCommand(rest, opts)
  } else if (domain === "explore") {
    const { handleExploreCommand } = await import("./explore.ts")
    await handleExploreCommand(rest, opts)
  } else {
    throw new AgentError(`Unknown domain "${domain}"`, "Run: bun run agent")
  }
} catch (err) {
  if (err instanceof AgentError) {
    if (json) console.error(JSON.stringify({ error: err.message, next: err.next }))
    else console.error(`error: ${err.message}\nnext: ${err.next}`)
    process.exit(1)
  }
  const msg = err instanceof Error ? err.message : String(err)
  if (json) console.error(JSON.stringify({ error: msg, next: "Run: bun run agent run status" }))
  else console.error(`error: ${msg}\nnext: Run: bun run agent run status`)
  process.exit(1)
}
