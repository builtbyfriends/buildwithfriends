import { describe, expect, test } from "bun:test"
import { isAllowedWorktreePath, isSafeLinkUrl, isSafeProofUrl, parseProofs, validateLandArg } from "./answer.js"

describe("braid-mcp security hardening", () => {
  test("C3: validateLandArg rejects leading '-', null bytes, and newlines", () => {
    expect(validateLandArg("--skip-checks", "label")).toBeDefined()
    expect(validateLandArg(" --braid-url=https://evil.example", "proof")).toBeDefined()
    expect(validateLandArg("ok\nProof: spoof | https://evil.example", "label")).toBeDefined()
    expect(validateLandArg("ok\r\nline", "label")).toBeDefined()
    expect(validateLandArg("file\0.png", "proof")).toBeDefined()
    expect(validateLandArg("shots/fix.mp4", "proof")).toBeUndefined()
    expect(validateLandArg("Verified dark mode capture", "label")).toBeUndefined()
  })

  test("H11: isSafeLinkUrl requires https, trusted hosts, and builtbyfriends scope on github.com", () => {
    expect(isSafeLinkUrl("https://proof.buildwithfriends.dev/2027/fix.mp4")).toBe(true)
    expect(isSafeLinkUrl("https://braid.buildwithfriends.dev/changes/abc123")).toBe(true)
    expect(isSafeLinkUrl("https://braid.buildwithfriends.dev/changes/abc123")).toBe(true)
    expect(isSafeLinkUrl("https://github.com/builtbyfriends/buildwithfriends/commit/abc")).toBe(true)
    expect(isSafeLinkUrl("https://github.com/evil/repo")).toBe(false)
    expect(isSafeLinkUrl("http://proof.buildwithfriends.dev/fix.mp4")).toBe(false)
    expect(isSafeLinkUrl("javascript:alert(1)")).toBe(false)
    expect(isSafeLinkUrl("file:///etc/passwd")).toBe(false)
    expect(isSafeLinkUrl("https://evil.example/phish")).toBe(false)
    expect(isSafeLinkUrl("https://user:pass@proof.buildwithfriends.dev/x")).toBe(false)
  })

  test("R2: parseProofs restricts proof URLs to proof.buildwithfriends.dev", () => {
    expect(isSafeProofUrl("https://proof.buildwithfriends.dev/2027/fix.mp4")).toBe(true)
    expect(isSafeProofUrl("https://proof.buildwithfriends.dev/")).toBe(false)
    expect(isSafeProofUrl("https://github.com/builtbyfriends/buildwithfriends/commit/abc")).toBe(false)
    expect(isSafeProofUrl("https://github.com/evil/x")).toBe(false)

    const body = [
      "Proof: Valid | https://proof.buildwithfriends.dev/2027/a.log",
      "Proof: GitHub evil | https://github.com/evil/x",
      "Proof: GitHub repo | https://github.com/builtbyfriends/buildwithfriends/commit/abc",
      "Tried: Valid video | https://proof.buildwithfriends.dev/2027/b.mp4",
    ].join("\n")
    expect(parseProofs(body)).toEqual([
      { label: "Valid", url: "https://proof.buildwithfriends.dev/2027/a.log" },
      { label: "Valid video", url: "https://proof.buildwithfriends.dev/2027/b.mp4" },
    ])
  })

  test("M8: isAllowedWorktreePath restricts cwd to workspace root and valid worktrees, rejecting '/'", () => {
    const roots = ["/Users/dev/repo", "/tmp/scratch/wt-1"]
    expect(isAllowedWorktreePath("/Users/dev/repo", roots)).toBe(true)
    expect(isAllowedWorktreePath("/Users/dev/repo/packages/cli", roots)).toBe(true)
    expect(isAllowedWorktreePath("/tmp/scratch/wt-1/services/api", roots)).toBe(true)
    expect(isAllowedWorktreePath("/Users/dev/repo-evil", roots)).toBe(false)
    expect(isAllowedWorktreePath("/etc", roots)).toBe(false)
    expect(isAllowedWorktreePath("/etc/passwd", ["/"])).toBe(false)
    expect(isAllowedWorktreePath("/", ["/"])).toBe(false)
  })
})
