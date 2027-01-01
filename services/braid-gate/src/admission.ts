import { entryFiles, readEntry } from "@bwf/core/changes/entry"
import type { CheckReceipt, LandRequest, R2BucketLike } from "./types.js"

export type DomainCheckRule = {
  readonly name: string
  readonly command: string
  readonly pathPrefixes: readonly string[]
}

export const REQUIRED_TIER1_CHECKS: readonly DomainCheckRule[] = [
  {
    name: "ts:lint",
    command: "bun run lint",
    pathPrefixes: [
      "packages/schema/",
      "packages/protocol/",
      "packages/core/",
      "packages/client/",
      "packages/i18n/",
      "services/",
      "script/",
    ],
  },
  {
    name: "ts:typecheck",
    command: "bun run typecheck:tsc",
    pathPrefixes: [
      "packages/schema/",
      "packages/protocol/",
      "packages/core/",
      "packages/client/",
      "packages/i18n/",
      "services/",
      "script/",
    ],
  },
  {
    name: "blood:desktop",
    command: "cd packages/desktop && blood check && blood lint && blood build desktop.main -o app",
    pathPrefixes: ["packages/desktop/", "packages/seven/"],
  },
  {
    name: "blood:cli",
    command: "cd packages/cli && blood check .",
    pathPrefixes: ["packages/cli/"],
  },
  {
    name: "blood:braid",
    command: "packages/braid/tools/check.sh",
    pathPrefixes: ["packages/braid/"],
  },
  {
    name: "blood:voice",
    command: "packages/voice/tools/check.sh",
    pathPrefixes: ["packages/voice/"],
  },
]

const PROOF_REQUIRED_PREFIXES = ["packages/desktop/", "packages/seven/", "services/"]

export type AdmissionResult =
  | { readonly ok: true; readonly requiredChecks: string[]; readonly chatObjectKey?: string }
  | {
      readonly ok: false
      readonly code:
        | "missing_intent"
        | "missing_entry"
        | "bad_entry"
        | "invalid_path"
        | "missing_checks"
        | "receipt_tampered"
        | "unsigned_receipt"
        | "missing_proof"
        | "proof_blob_not_found"
        | "missing_chat_ref"
        | "chat_blob_not_found"
      readonly reason: string
      readonly missingChecks?: { name: string; command: string }[]
      readonly remediation: string
    }

function hasAsciiControlChar(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

export function normalizeTouchedPath(raw: string): string | null {
  if (!raw || raw !== raw.trim() || hasAsciiControlChar(raw) || raw.includes("\\")) return null
  if (raw.startsWith("/")) return null
  const collapsed = raw.replaceAll(/\/+/g, "/")
  const stripped = collapsed.replace(/^(?:\.\/)+/, "")
  if (!stripped) return null
  const segments = stripped.split("/")
  if (segments.some((seg) => seg === ".." || seg === ".")) return null
  return stripped
}

function matchesAnyPrefix(paths: readonly string[], prefixes: readonly string[]) {
  return paths.some((file) => prefixes.some((prefix) => file.startsWith(prefix)))
}

export function requiredChecksForPaths(touchedPaths: readonly string[]) {
  const normalized = touchedPaths.flatMap((path) => {
    const clean = normalizeTouchedPath(path)
    return clean ? [clean] : []
  })
  return REQUIRED_TIER1_CHECKS.filter((rule) => matchesAnyPrefix(normalized, rule.pathPrefixes))
}

export function parseChatRefKey(chatRef: string) {
  const trimmed = chatRef.trim()
  if (trimmed.startsWith("r2://bwf-context/")) return trimmed.slice("r2://bwf-context/".length)
  return ""
}

const DEFAULT_PROOF_ORIGIN = "https://proof.buildwithfriends.dev/"

function normalizeProofOrigin(proofOrigin?: string): string {
  const trimmed = proofOrigin?.trim()
  if (!trimmed) return DEFAULT_PROOF_ORIGIN
  return trimmed.endsWith("/") ? trimmed : `${trimmed}/`
}

export function parseProofRefKey(url: string, proofOrigin?: string) {
  const trimmed = url.trim()
  const origin = normalizeProofOrigin(proofOrigin)
  if (trimmed.startsWith(origin)) {
    return trimmed.slice(origin.length)
  }
  if (trimmed.startsWith("r2://bwf-proof/")) return trimmed.slice("r2://bwf-proof/".length)
  return ""
}

export function canonicalReceiptPayload(receipt: CheckReceipt): string {
  return JSON.stringify([
    receipt.id,
    receipt.checkName,
    receipt.command,
    receipt.treeSha,
    receipt.baseTestSuiteSha,
    receipt.exitCode,
    receipt.logDigest,
    receipt.runnerId,
    receipt.trustTier,
    receipt.bundleId ?? "",
  ])
}

function decodeKeyOrSigBytes(raw: string): Uint8Array<ArrayBuffer> | null {
  const trimmed = raw.trim().replace(/^(?:ssh-ed25519|ed25519):/i, "")
  if (!trimmed) return null
  if (/^[0-9a-f]+$/i.test(trimmed) && trimmed.length % 2 === 0) {
    const out = new Uint8Array(new ArrayBuffer(trimmed.length / 2))
    for (let i = 0; i < out.length; i++) {
      out[i] = Number.parseInt(trimmed.slice(i * 2, i * 2 + 2), 16)
    }
    return out
  }
  const b64 = trimmed.replaceAll("-", "+").replaceAll("_", "/")
  const padded = b64.padEnd(Math.ceil(b64.length / 4) * 4, "=")
  try {
    const bin = atob(padded)
    const out = new Uint8Array(new ArrayBuffer(bin.length))
    for (let i = 0; i < bin.length; i++) {
      out[i] = bin.charCodeAt(i)
    }
    return out
  } catch {
    return null
  }
}

export async function verifyReceiptSignature(receipt: CheckReceipt, pubkeysRaw: string): Promise<boolean> {
  const sigBytes = decodeKeyOrSigBytes(receipt.signature)
  if (!sigBytes || sigBytes.length !== 64) return false
  const payload = new TextEncoder().encode(canonicalReceiptPayload(receipt))
  const entries = pubkeysRaw
    .split(/[,\n]+/)
    .map((item) => item.trim())
    .filter((item) => item.length > 0)

  for (const entry of entries) {
    const keyBytes = decodeKeyOrSigBytes(entry)
    if (!keyBytes || (keyBytes.length !== 32 && keyBytes.length !== 44)) continue
    try {
      const format = keyBytes.length === 32 ? "raw" : "spki"
      const key = await crypto.subtle.importKey(format, keyBytes, { name: "Ed25519" }, false, ["verify"])
      const ok = await crypto.subtle.verify("Ed25519", key, sigBytes, payload)
      if (ok) return true
    } catch {
      continue
    }
  }
  return false
}

export async function evaluateAdmission(opts: {
  request: LandRequest
  expectedBaseTestSuiteSha?: string
  harnessPubkeys?: string
  proofOrigin?: string
  proofBucket?: R2BucketLike
  contextBucket?: R2BucketLike
}): Promise<AdmissionResult> {
  const req = opts.request

  if (!req.intent.trim()) {
    return {
      ok: false,
      code: "missing_intent",
      reason: "Every landing must carry a non-empty intent description.",
      remediation: "`bwf land` takes it from the Why line of the changelog entry; see `bwf land --template`",
    }
  }

  if (!req.entry?.trim()) {
    return {
      ok: false,
      code: "missing_entry",
      reason: "Every landing needs a changelog entry, and this `bwf` doesn't send one.",
      remediation: "update bwf with `sh packages/cli/tools/install.sh --from-source`, then see `bwf land --template`",
    }
  }
  const proofOrigin = normalizeProofOrigin(opts.proofOrigin)
  const entry = readEntry(req.entry, (media) =>
    parseProofRefKey(media, proofOrigin) ? undefined : `isn't uploaded to ${proofOrigin}`,
  )
  if (!entry.ok) {
    return {
      ok: false,
      code: "bad_entry",
      reason: `The changelog entry isn't complete. ${entry.problems.join(" ")}`,
      remediation: "fix these lines in the commit's message; `bwf land --template` shows how they look",
    }
  }

  const normalizedPaths: string[] = []
  for (const rawPath of req.touchedPaths) {
    const clean = normalizeTouchedPath(rawPath)
    if (!clean) {
      return {
        ok: false,
        code: "invalid_path",
        reason: `Invalid touched path "${rawPath}" (must be a relative repository path without '..').`,
        remediation: "Submit canonical repository-relative paths in touchedPaths.",
      }
    }
    normalizedPaths.push(clean)
  }

  if (opts.expectedBaseTestSuiteSha && req.baseTestSuiteSha !== opts.expectedBaseTestSuiteSha) {
    return {
      ok: false,
      code: "receipt_tampered",
      reason: `baseTestSuiteSha mismatch (expected ${opts.expectedBaseTestSuiteSha}, got ${req.baseTestSuiteSha}).`,
      remediation: "Re-run local Tier-1 CI against unmodified base-branch test/policy files.",
    }
  }

  const required = requiredChecksForPaths(normalizedPaths)
  const missing: { name: string; command: string }[] = []
  const pubkeys = opts.harnessPubkeys?.trim()

  for (const rule of required) {
    const receipt = req.receipts.find((item) => item.checkName === rule.name)
    if (!receipt || receipt.exitCode !== 0) {
      missing.push({ name: rule.name, command: rule.command })
      continue
    }
    if (receipt.treeSha !== req.treeSha || receipt.baseTestSuiteSha !== req.baseTestSuiteSha) {
      return {
        ok: false,
        code: "receipt_tampered",
        reason: `Receipt "${rule.name}" treeSha or baseTestSuiteSha does not match submitted bundle.`,
        remediation: `Re-run "${rule.command}" on the exact commit tree ${req.treeSha} and resubmit.`,
      }
    }
    if (receipt.bundleId !== undefined && receipt.bundleId !== req.id) {
      return {
        ok: false,
        code: "receipt_tampered",
        reason: `Receipt "${rule.name}" bundleId "${receipt.bundleId}" does not match bundle "${req.id}".`,
        remediation: `Re-run "${rule.command}" for bundle ${req.id} and resubmit.`,
      }
    }
    if (!receipt.signature.trim()) {
      return {
        ok: false,
        code: "unsigned_receipt",
        reason: `Receipt "${rule.name}" is missing an Ed25519 SSHSIG/DSSE signature.`,
        remediation: "Sign Tier-1 receipts with your outer harness/host key before calling bwf land.",
      }
    }
    if (pubkeys) {
      const verified = await verifyReceiptSignature(receipt, pubkeys)
      if (!verified) {
        return {
          ok: false,
          code: "unsigned_receipt",
          reason: `Receipt "${rule.name}" failed Ed25519 signature verification.`,
          remediation: "Sign Tier-1 receipts with an authorized harness Ed25519 key.",
        }
      }
    }
  }

  if (missing.length > 0) {
    return {
      ok: false,
      code: "missing_checks",
      reason: `Missing passing local Tier-1 CI receipt(s): ${missing.map((m) => m.name).join(", ")}.`,
      missingChecks: missing,
      remediation: missing.map((m) => m.command).join(" && "),
    }
  }

  const needsProof = matchesAnyPrefix(normalizedPaths, PROOF_REQUIRED_PREFIXES)
  if (needsProof && req.proofs.length === 0) {
    return {
      ok: false,
      code: "missing_proof",
      reason: "Changes touching desktop, seven, or services require uploaded visual/runtime Proof.",
      remediation: 'bun script/proof.ts <screenshot-or-log> --label "<what was verified>"',
    }
  }

  const allProofUrls = new Set([...entryFiles(entry.entry), ...req.proofs.map((proof) => proof.url)])
  for (const url of allProofUrls) {
    const proofKey = parseProofRefKey(url, proofOrigin)
    if (!proofKey) {
      return {
        ok: false,
        code: "proof_blob_not_found",
        reason: `Proof URL "${url}" is not a valid bwf-proof R2 URL.`,
        remediation: 'Upload proof via `bun script/proof.ts <file> --label "<what was verified>"` before landing.',
      }
    }
    if (opts.proofBucket) {
      const head = await opts.proofBucket.head(proofKey)
      if (!head) {
        return {
          ok: false,
          code: "proof_blob_not_found",
          reason: `Proof blob "${proofKey}" not found in bwf-proof R2 bucket.`,
          remediation: 'Upload proof via `bun script/proof.ts <file> --label "<what was verified>"` before landing.',
        }
      }
    }
  }

  if (!req.chatRef || !req.chatRef.trim()) {
    return {
      ok: false,
      code: "missing_chat_ref",
      reason: "Commit must include a Chat-Ref pointer.",
      remediation: "Upload scrubbed Turn-DAG to bwf-context R2 and attach Chat-Ref: r2://bwf-context/<sha256>.",
    }
  }
  const key = parseChatRefKey(req.chatRef)
  if (!key) {
    return {
      ok: false,
      code: "missing_chat_ref",
      reason: `Invalid Chat-Ref format: "${req.chatRef}". Expected r2://bwf-context/<sha256>.`,
      remediation: "Use Chat-Ref: r2://bwf-context/<sha256>.",
    }
  }
  if (opts.contextBucket) {
    const head = await opts.contextBucket.head(key)
    if (!head) {
      return {
        ok: false,
        code: "chat_blob_not_found",
        reason: `Chat-Ref blob "${key}" not found in bwf-context R2 bucket.`,
        remediation: "Ensure the scrubbed chat Turn-DAG upload finishes before calling bwf land.",
      }
    }
  }
  return { ok: true, requiredChecks: required.map((r) => r.name), chatObjectKey: key }
}
