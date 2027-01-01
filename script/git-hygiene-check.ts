#!/usr/bin/env bun

const CONVENTIONAL_RE = /^(feat|fix|docs|chore|refactor|test|revert)(\([a-zA-Z0-9-]+\))?: \S/
const PROOF_REQUIRED_PREFIXES = ["packages/desktop/", "packages/seven/", "services/"]
const PROOF_LINE_RE =
  /^(?:Proof|Before|Now|Tried):\s+\S.+\|\s+(?:https:\/\/proof\.buildwithfriends\.dev\/\S+|r2:\/\/bwf-proof\/\S+)/m

export function isValidCommitSubject(subject: string) {
  const trimmed = subject.trim()
  if (!trimmed) return false
  if (
    trimmed.startsWith("fixup! ") ||
    trimmed.startsWith("squash! ") ||
    trimmed.startsWith("amend! ") ||
    trimmed.startsWith('Revert "')
  ) {
    return true
  }
  return CONVENTIONAL_RE.test(trimmed)
}

function runGit(args: string[]) {
  const result = Bun.spawnSync(["git", ...args], { stdout: "pipe", stderr: "pipe" })
  return {
    ok: result.exitCode === 0,
    stdout: result.stdout.toString().trim(),
    stderr: result.stderr.toString().trim(),
  }
}

async function checkCommitMsgFile(filePath: string) {
  const raw = await Bun.file(filePath).text()
  const subject = raw
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line.length > 0 && !line.startsWith("#"))

  if (!subject) {
    console.error("[git-hygiene] Empty commit message.")
    return 1
  }

  if (subject.startsWith("Merge ")) {
    console.error(
      [
        `[git-hygiene] Merge commit rejected: "${subject}"`,
        "This repository uses a rebase-only history. Run `git merge --abort && git rebase origin/main` instead.",
      ].join("\n"),
    )
    return 1
  }

  if (!isValidCommitSubject(subject)) {
    console.error(
      [
        `[git-hygiene] Invalid commit subject: "${subject}"`,
        "Expected conventional format: type(scope): summary",
        "Valid types: feat, fix, docs, chore, refactor, test (optional single [a-zA-Z0-9-]+ scope).",
      ].join("\n"),
    )
    return 1
  }

  return 0
}

function checkRange(baseRef: string, headRef: string) {
  if (!baseRef || baseRef.startsWith("-") || !headRef || headRef.startsWith("-")) {
    console.error(`[git-hygiene] Invalid git ref argument: base="${baseRef}" head="${headRef}"`)
    return 1
  }

  const hasBase = runGit(["rev-parse", "--verify", "--quiet", baseRef])
  if (!hasBase.ok) {
    if (process.env.CI === "true") {
      console.error(`[git-hygiene] Required base ref "${baseRef}" is missing in CI.`)
      return 1
    }
    return 0
  }

  const hasHead = runGit(["rev-parse", "--verify", "--quiet", headRef])
  if (!hasHead.ok) {
    console.error(`[git-hygiene] Invalid or missing head ref "${headRef}".`)
    return 1
  }

  const range = `${baseRef}..${headRef}`

  const merges = runGit(["rev-list", "--merges", "--oneline", range])
  if (!merges.ok) {
    console.error(`[git-hygiene] git rev-list failed for ${range}: ${merges.stderr}`)
    return 1
  }
  if (merges.stdout.length > 0) {
    console.error(
      [
        `[git-hygiene] Merge commit(s) found in ${range}:`,
        ...merges.stdout.split("\n").map((line) => `  ${line}`),
        "",
        "This repository uses a rebase-only history. Run `git rebase origin/main` before landing.",
      ].join("\n"),
    )
    return 1
  }

  const subjects = runGit(["log", "--format=%h\t%s", range])
  if (!subjects.ok) {
    console.error(`[git-hygiene] git log failed for ${range}: ${subjects.stderr}`)
    return 1
  }
  if (subjects.stdout.length > 0) {
    const bad = subjects.stdout
      .split("\n")
      .filter((line) => line.length > 0)
      .filter((line) => {
        const tab = line.indexOf("\t")
        const subject = tab >= 0 ? line.slice(tab + 1) : line
        return !isValidCommitSubject(subject)
      })
    if (bad.length > 0) {
      console.error(
        [
          `[git-hygiene] Non-conventional commit(s) found in ${range}:`,
          ...bad.map((line) => `  ${line.replace("\t", " ")}`),
          "",
          "Expected: type(scope): summary (types: feat, fix, docs, chore, refactor, test).",
        ].join("\n"),
      )
      return 1
    }
  }

  if (process.env.BRAID_SKIP_PROOF_CHECK === "1") return 0

  const diff = runGit(["diff", "--name-only", `${baseRef}...${headRef}`])
  if (!diff.ok) {
    console.error(`[git-hygiene] git diff failed for ${baseRef}...${headRef}: ${diff.stderr}`)
    return 1
  }
  const touched = diff.stdout.split("\n").filter((p) => p.length > 0)
  const needsProof = touched.some((file) => PROOF_REQUIRED_PREFIXES.some((prefix) => file.startsWith(prefix)))
  if (!needsProof) return 0

  const bodies = runGit(["log", "--format=%B", range])
  if (!bodies.ok || !PROOF_LINE_RE.test(bodies.stdout)) {
    console.error(
      [
        `[git-hygiene] Missing Proof: trailer for changes touching desktop, seven, or services in ${range}.`,
        'Upload proof with `bun script/proof.ts <file> --label "<what was verified>"` or `bwf land --proof <file>`.',
      ].join("\n"),
    )
    return 1
  }

  return 0
}

if (import.meta.main) {
  const mode = process.argv[2] ?? ""
  if (mode === "commit-msg") {
    const file = process.argv[3]
    if (!file) {
      console.error("usage: bun script/git-hygiene-check.ts commit-msg <path>")
      process.exit(2)
    }
    process.exit(await checkCommitMsgFile(file))
  }
  if (mode === "range") {
    const baseRef = process.argv[3] ?? "origin/main"
    const headRef = process.argv[4] ?? "HEAD"
    process.exit(checkRange(baseRef, headRef))
  }
  console.error("usage: bun script/git-hygiene-check.ts <commit-msg <path> | range [base] [head]>")
  process.exit(2)
}
