#!/usr/bin/env bun
// Pre-push guard that redirects direct GitHub pushes / PRs back to `bwf land` (Braid + Cloudflare Artifacts).
//
// Invoked by .husky/pre-push with: bun script/braid-push-guard.ts <remote-name> <remote-url>
// Set BRAID_ALLOW_DIRECT_PUSH=1 for an explicit human escape-hatch push.

const remoteName = process.argv[2] ?? ""
const remoteUrl = process.argv[3] ?? ""

const isGitHub = /github\.com/i.test(remoteUrl)
const isArtifacts = /^https:\/\/[^/]+\.artifacts\.cloudflare\.net\//i.test(remoteUrl)

if (!isGitHub || isArtifacts) {
  process.exit(0)
}

if (process.env.BRAID_ALLOW_DIRECT_PUSH === "1" || process.env.BRAID_MIRROR_PUSH === "1") {
  process.exit(0)
}

console.error(
  [
    "",
    "[braid-guard] Direct pushes to GitHub and GitHub PRs are disabled.",
    `  Target remote: ${remoteName || "origin"} (${remoteUrl})`,
    "",
    "Land changes through `bwf land` instead (see docs/braid.md):",
    "  bwf land --template   what the commit's message has to say",
    "  bwf land",
    "",
    "Do not open GitHub PRs or run `gh pr create`.",
    "",
  ].join("\n"),
)
process.exit(1)
