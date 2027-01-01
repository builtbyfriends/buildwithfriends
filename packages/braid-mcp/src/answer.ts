import { z } from "zod"

// What the tools answer. The card draws it, and agents get the same facts as a few lines of text.

export const Proof = z.object({ label: z.string(), url: z.string() })
export const Check = z.object({ name: z.string(), ok: z.boolean(), ms: z.number() })

/** The one object that `bwf land --json` prints. */
export const Landing = z.object({
  ok: z.boolean(),
  status: z.enum(["landed", "ready", "not_landed"]).describe("landed: main has the commit. ready: a dry run passed."),
  reason: z.string().optional().describe("Why it didn't land, as one word such as main_moved or check_failed"),
  error: z.string().optional().describe("The same for people"),
  next: z.string().optional().describe("What to do about it"),
  sha: z.string().optional(),
  subject: z.string().optional(),
  url: z.string().optional().describe("The commit in Braid"),
  checks: z.array(Check).default([]),
  proofs: z.array(Proof).default([]),
  log: z.string().optional().describe("The end of the failed check's output"),
})
export type Landing = z.infer<typeof Landing>

export const Landed = z.object({
  sha: z.string(),
  subject: z.string(),
  when: z.string(),
  url: z.string().optional(),
  proofs: z.array(Proof),
})

export const Status = z.object({
  repo: z.string(),
  branch: z.string(),
  toLand: z.number().describe("Commits that main doesn't have"),
  behind: z.number().describe("Commits on main that this branch doesn't have"),
  dirty: z.number().describe("Files with changes that aren't committed"),
  landed: z.array(Landed).describe("The newest commits on main"),
})
export type Status = z.infer<typeof Status>

/** `bwf land` has to say so itself. Anything else, such as the output of an older `bwf`, doesn't count as landed. */
export function readLanding(stdout: string, stderr: string): Landing {
  try {
    const read = Landing.safeParse(JSON.parse(stdout.trim().split("\n").at(-1) ?? ""))
    if (read.success) return read.data
  } catch {
    // Not JSON, so it's told as it is below.
  }
  return {
    ok: false,
    status: "not_landed",
    reason: "no_answer",
    error: "bwf land gave no answer that says whether it landed",
    next: "check origin/main, and update bwf with `sh packages/cli/tools/install.sh --from-source`",
    checks: [],
    proofs: [],
    log: [stdout, stderr].join("\n").trim().split("\n").slice(-20).join("\n"),
  }
}

export function landingText(landing: Landing): string {
  if (landing.status === "ready") return "Ready to land. Nothing was sent."
  if (landing.ok) return [`Landed ${landing.sha?.slice(0, 9)} on main`, landing.url].filter(Boolean).join("\n")
  return [`Not landed: ${landing.error}`, landing.next && `Next: ${landing.next}`, landing.log && `\n${landing.log}`]
    .filter(Boolean)
    .join("\n")
}

function count(n: number, one: string, other: string): string {
  return n === 0 ? "" : `${n} ${n === 1 ? one : other}`
}

export function statusWords(status: Status): string {
  return (
    [
      count(status.toLand, "commit to land", "commits to land"),
      count(status.behind, "behind main", "behind main"),
      count(status.dirty, "uncommitted file", "uncommitted files"),
    ]
      .filter(Boolean)
      .join(", ") || "Nothing to land"
  )
}

const TRUSTED_LINK_HOSTS = new Set([
  "proof.buildwithfriends.dev",
  "braid.buildwithfriends.dev",
  "braid.buildwithfriends.dev",
])

export function isSafeLinkUrl(raw: string): boolean {
  const parsed = URL.parse(raw)
  if (!parsed) return false
  if (parsed.protocol !== "https:") return false
  if (parsed.username !== "" || parsed.password !== "") return false
  const host = parsed.hostname.toLowerCase()
  if (host === "github.com") return parsed.pathname.startsWith("/builtbyfriends/")
  if (TRUSTED_LINK_HOSTS.has(host)) return true
  return host.endsWith(".buildwithfriends.dev") || host.endsWith(".bwf.chat")
}

export function isSafeProofUrl(raw: string): boolean {
  const parsed = URL.parse(raw)
  if (!parsed) return false
  if (parsed.protocol !== "https:") return false
  if (parsed.username !== "" || parsed.password !== "") return false
  if (parsed.hostname.toLowerCase() !== "proof.buildwithfriends.dev") return false
  return parsed.pathname.length > 1
}

export function parseProofs(body: string): z.infer<typeof Proof>[] {
  const proofs: z.infer<typeof Proof>[] = []
  for (const line of body.split("\n")) {
    const match = line.match(/^(?:Proof|Before|Now|Tried):\s*(.+?)\s*\|\s*(https:\/\/\S+)\s*$/)
    if (match?.[1] && match[2] && isSafeProofUrl(match[2])) {
      proofs.push({ label: match[1], url: match[2] })
    }
  }
  return proofs
}

export function validateLandArg(value: string, field: "proof" | "label"): string | undefined {
  if (value.includes("\0") || value.includes("\r") || value.includes("\n")) {
    return `${field} must not contain null bytes or newlines`
  }
  if (value.trimStart().startsWith("-")) {
    return `${field} must not start with '-'`
  }
  return undefined
}

export function isAllowedWorktreePath(targetPath: string, allowedRoots: readonly string[]): boolean {
  const normalizedTarget = targetPath.replace(/\/+$/u, "")
  if (!normalizedTarget) return false
  return allowedRoots.some((root) => {
    const normalizedRoot = root.replace(/\/+$/u, "")
    if (!normalizedRoot) return false
    if (normalizedTarget === normalizedRoot) return true
    return normalizedTarget.startsWith(`${normalizedRoot}/`)
  })
}
