import { realpathSync } from "node:fs"
import path from "node:path"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import { z } from "zod"
import {
  isAllowedWorktreePath,
  isSafeLinkUrl,
  Landing,
  landingText,
  parseProofs,
  readLanding,
  Status,
  statusWords,
  validateLandArg,
} from "./answer.js"

const APP_URI = "ui://bwf/land-card.html"
const PLUGIN_ROOT = path.resolve(import.meta.dir, "..")
const HTML_PATH = process.env.BWF_BRAID_APP_HTML ?? path.join(PLUGIN_ROOT, "dist/land-card.html")

async function runCmd(cmd: string[], cwd: string): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  try {
    const proc = Bun.spawn(cmd, { cwd, stdout: "pipe", stderr: "pipe" })
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    return { ok: code === 0, stdout: stdout.trim(), stderr: stderr.trim() }
  } catch (error) {
    return { ok: false, stdout: "", stderr: String(error) }
  }
}

function safeRealpath(dir: string): string | undefined {
  try {
    return realpathSync(path.resolve(dir))
  } catch {
    return undefined
  }
}

async function resolveWorkspaceRoot(): Promise<string> {
  const candidates = [process.cwd(), path.resolve(PLUGIN_ROOT, "../..")].filter((x): x is string => Boolean(x))

  for (const dir of candidates) {
    const top = await runCmd(["git", "-c", "core.fsmonitor=false", "rev-parse", "--show-toplevel"], dir)
    if (top.ok && top.stdout) return safeRealpath(top.stdout) ?? top.stdout
  }

  return safeRealpath(process.cwd()) ?? process.cwd()
}

async function listAllowedWorktrees(workspaceRoot: string): Promise<string[]> {
  const roots = new Set<string>([workspaceRoot])
  const wt = await runCmd(["git", "-c", "core.fsmonitor=false", "worktree", "list", "--porcelain"], workspaceRoot)
  if (!wt.ok) return [...roots]
  for (const line of wt.stdout.split("\n")) {
    if (!line.startsWith("worktree ")) continue
    const real = safeRealpath(line.slice("worktree ".length).trim())
    if (real) roots.add(real)
  }
  return [...roots]
}

async function resolveRepo(inputCwd?: string): Promise<string> {
  const workspaceRoot = await resolveWorkspaceRoot()
  if (!inputCwd) return workspaceRoot

  const resolvedInput = safeRealpath(inputCwd)
  if (!resolvedInput) throw new Error(`Invalid cwd: ${inputCwd}`)

  const allowedRoots = await listAllowedWorktrees(workspaceRoot)
  if (!isAllowedWorktreePath(resolvedInput, allowedRoots)) {
    throw new Error("cwd must be inside the workspace repository or one of its git worktrees")
  }

  const top = await runCmd(["git", "-c", "core.fsmonitor=false", "rev-parse", "--show-toplevel"], resolvedInput)
  if (top.ok && top.stdout) {
    const realTop = safeRealpath(top.stdout) ?? top.stdout
    if (isAllowedWorktreePath(realTop, allowedRoots)) return realTop
  }
  return resolvedInput
}

function commitUrl(sha: string): string | undefined {
  if (!sha) return undefined
  const base = (process.env.BRAID_HUB_URL ?? "https://braid.buildwithfriends.dev").trim().replace(/\/+$/u, "")
  const candidate = base ? `${base}/changes/${sha}` : undefined
  if (!candidate || !isSafeLinkUrl(candidate)) return undefined
  return candidate
}

async function readStatus(repo: string): Promise<Status> {
  await runCmd(["git", "-c", "core.fsmonitor=false", "fetch", "--quiet", "origin", "main"], repo)
  const [branch, apart, files, log] = await Promise.all([
    runCmd(["git", "-c", "core.fsmonitor=false", "rev-parse", "--abbrev-ref", "HEAD"], repo),
    runCmd(["git", "-c", "core.fsmonitor=false", "rev-list", "--left-right", "--count", "origin/main...HEAD"], repo),
    runCmd(["git", "-c", "core.fsmonitor=false", "status", "--porcelain"], repo),
    runCmd(
      ["git", "-c", "core.fsmonitor=false", "log", "-n", "3", "--format=%H%x1f%s%x1f%cr%x1f%b%x1e", "origin/main"],
      repo,
    ),
  ])
  const [behind = 0, toLand = 0] = apart.stdout.split(/\s+/).map(Number)
  return {
    repo,
    branch: branch.stdout || "unknown",
    toLand,
    behind,
    dirty: files.stdout.split("\n").filter(Boolean).length,
    landed: log.stdout
      .split("\u001e")
      .map((entry) => entry.trim())
      .filter(Boolean)
      .map((entry) => {
        const [sha = "", subject = "", when = "", body = ""] = entry.split("\u001f")
        return { sha, subject, when, url: commitUrl(sha), proofs: parseProofs(body) }
      }),
  }
}

const server = new McpServer({
  name: "bwf-braid",
  version: "0.1.0",
})

server.registerResource(
  "bwf-land-card",
  APP_URI,
  {
    title: "BWF landing",
    description: "What landed, or why it didn't, and what is waiting to land.",
    mimeType: "text/html;profile=mcp-app",
    _meta: {
      ui: { prefersBorder: false },
      "com.google.antigravity/ui": { scrollable: false },
    },
  },
  async () => ({
    contents: [
      {
        uri: APP_URI,
        mimeType: "text/html;profile=mcp-app",
        text: await Bun.file(HTML_PATH).text(),
      },
    ],
  }),
)

// People see the card, so an agent has nothing to repeat.
const REPLY = "The person sees the result on a card, so don't repeat it. Reply with one short sentence at most"

server.registerTool(
  "bwf_land_status",
  {
    title: "BWF Braid",
    description: `Read what this branch still has to land and the newest commits on main. ${REPLY}.`,
    inputSchema: {
      cwd: z.string().optional().describe("Optional path inside a BWF git worktree"),
    },
    outputSchema: Status.shape,
    annotations: { readOnlyHint: true },
    _meta: {
      ui: { resourceUri: APP_URI },
      "com.google.antigravity/ui": {
        entrypoints: [{ type: "aux_pane", title: "BWF Braid" }],
      },
    },
  },
  async (args) => {
    const status = await readStatus(await resolveRepo(args.cwd))
    const newest = status.landed[0]
    return {
      structuredContent: status,
      content: [
        {
          type: "text",
          text: [
            `${status.branch}: ${statusWords(status)}`,
            newest && `Newest on main: ${newest.sha.slice(0, 9)} ${newest.subject}`,
          ]
            .filter(Boolean)
            .join("\n"),
        },
      ],
    }
  },
)

server.registerTool(
  "bwf_land",
  {
    title: "Land via BWF Braid",
    description: `Check this branch and land it on main with \`bwf land\`. It counts as landed only when main has the commit. HEAD's message has to hold a changelog entry: \`bwf land --template\` prints it. When it didn't land, do what \`next\` says. ${REPLY}: what landed, or why it didn't and what you do next.`,
    inputSchema: {
      cwd: z.string().optional().describe("Repository or worktree directory"),
      proof: z.string().optional().describe("Optional path to a screenshot/video/log proof artifact"),
      label: z.string().optional().describe("Optional proof label"),
      dryRun: z.boolean().optional().describe("Run validation and checks without uploading or pushing"),
    },
    outputSchema: Landing.shape,
    _meta: {
      ui: { resourceUri: APP_URI },
    },
  },
  async (input) => {
    const proofErr = input.proof !== undefined ? validateLandArg(input.proof, "proof") : undefined
    const labelErr = input.label !== undefined ? validateLandArg(input.label, "label") : undefined
    const validationErr = proofErr ?? labelErr
    if (validationErr) {
      const rejected: Landing = {
        ok: false,
        status: "not_landed",
        reason: "invalid_argument",
        error: validationErr,
        checks: [],
        proofs: [],
      }
      return {
        isError: true,
        structuredContent: rejected,
        content: [{ type: "text", text: landingText(rejected) }],
      }
    }

    const args = ["bwf", "land", "--json"]
    if (input.proof) args.push(`--proof=${input.proof}`)
    if (input.label) args.push(`--label=${input.label}`)
    if (input.dryRun) args.push("--dry-run")

    const res = await runCmd(args, await resolveRepo(input.cwd))
    const landing = readLanding(res.stdout, res.stderr)
    return {
      isError: !landing.ok,
      structuredContent: landing,
      content: [{ type: "text", text: landingText(landing) }],
    }
  },
)

const transport = new StdioServerTransport()
await server.connect(transport)
