export * as SecretImporter from "./importer.js"

import { SecretCrypto } from "./crypto.js"
import { matchProviderByEnvName } from "./providers/index.js"
import type { Secret } from "./schema.js"
import type { SecretActor, SecretVaultService } from "./vault.js"

export interface InferredProviderSpec {
  readonly provider: string
  readonly kind: Secret.Kind
  readonly allowedHosts: ReadonlyArray<string>
  readonly managementURL: string
  readonly strategy: Secret.RotationStrategy
  readonly injection: Secret.Injection
}

export function inferProviderSpec(
  envName: string,
  defaults?: { readonly defaultHost?: string; readonly defaultManagementURL?: string },
): InferredProviderSpec {
  const matched = matchProviderByEnvName(envName)
  if (matched) {
    return {
      provider: matched.id,
      kind: matched.kind,
      allowedHosts: matched.allowedHosts,
      managementURL: matched.urls.management,
      strategy: matched.strategy,
      injection: matched.injection,
    }
  }
  return {
    provider: "custom",
    kind: "symmetric_key",
    allowedHosts: [defaults?.defaultHost ?? "internal.terces.local"],
    managementURL: defaults?.defaultManagementURL ?? "https://terces.local/secrets",
    strategy: "manual_guided",
    injection: { mode: "header", name: "Authorization", prefix: "Bearer " },
  }
}

export interface ParsedEnvEntry {
  readonly name: string
  readonly rawValue: string
  readonly isOpReference: boolean
}

/** Parses `.env`, `.env.tpl`, or 1Password Environments FIFO streams into key/value pairs without logging values. */
export function parseEnvEntries(content: string): ReadonlyArray<ParsedEnvEntry> {
  const entries: Array<ParsedEnvEntry> = []
  for (const rawLine of content.split(/\r?\n/u)) {
    const line = rawLine.trim()
    if (!line || line.startsWith("#")) continue
    const normalized = line.startsWith("export ") ? line.slice(7).trim() : line
    const eq = normalized.indexOf("=")
    if (eq <= 0) continue
    const name = normalized.slice(0, eq).trim()
    let rawValue = normalized.slice(eq + 1).trim()
    if ((rawValue.startsWith('"') && rawValue.endsWith('"')) || (rawValue.startsWith("'") && rawValue.endsWith("'"))) {
      rawValue = rawValue.slice(1, -1)
    }
    if (!name || !rawValue) continue
    entries.push({
      name,
      rawValue,
      isOpReference: rawValue.startsWith("op://"),
    })
  }
  return entries
}

export interface ImportReport {
  readonly imported: ReadonlyArray<{
    readonly name: string
    readonly id?: Secret.ID
    readonly ref?: string
    readonly provider: string
    readonly allowedHosts: ReadonlyArray<string>
    readonly managementURL: string
    readonly dryRun: boolean
  }>
  readonly skipped: ReadonlyArray<{ readonly name: string; readonly reason: string }>
}

/**
 * Migrates entries from a 1Password Environment (FIFO `.env` stream, `.env.tpl` resolved via `op`,
 * or piped stdin) directly into Terces vault without ever printing raw values.
 */
export async function importEnvEntries(input: {
  readonly vault: SecretVaultService
  readonly actor: SecretActor
  readonly scope: Secret.Scope
  readonly entries: ReadonlyArray<ParsedEnvEntry>
  readonly resolveOpReference?: (ref: string) => Promise<string>
  readonly shareWithEmails?: ReadonlyArray<string>
  readonly defaultHost?: string
  readonly defaultManagementURL?: string
  readonly cadenceDays?: number
  readonly envPrefix?: string
  readonly dryRun?: boolean
}): Promise<ImportReport> {
  const imported: Array<ImportReport["imported"][number]> = []
  const skipped: Array<ImportReport["skipped"][number]> = []

  for (const entry of input.entries) {
    const inferred = inferProviderSpec(entry.name, {
      defaultHost: input.defaultHost,
      defaultManagementURL: input.defaultManagementURL,
    })
    const secretName = input.envPrefix ? `${input.envPrefix}/${entry.name}` : entry.name

    if (input.dryRun) {
      imported.push({
        name: secretName,
        provider: inferred.provider,
        allowedHosts: inferred.allowedHosts,
        managementURL: inferred.managementURL,
        dryRun: true,
      })
      continue
    }

    let resolvedValue = entry.rawValue
    if (entry.isOpReference) {
      if (!input.resolveOpReference) {
        skipped.push({
          name: secretName,
          reason: "Unresolved op:// reference (pass op CLI resolver or pipe through `op inject`).",
        })
        continue
      }
      try {
        resolvedValue = await input.resolveOpReference(entry.rawValue)
      } catch (error) {
        const rawReason = `1Password op read failed: ${error instanceof Error ? error.message : String(error)}`
        const scrubList = resolvedValue ? [entry.rawValue, resolvedValue] : [entry.rawValue]
        skipped.push({
          name: secretName,
          reason: SecretCrypto.scrubSecrets(rawReason, scrubList),
        })
        continue
      }
    }

    try {
      const created = await input.vault.create({
        actor: input.actor,
        scope: input.scope,
        name: secretName,
        kind: inferred.kind,
        value: resolvedValue,
        allowedHosts: inferred.allowedHosts,
        injection: inferred.injection,
        rotation: {
          provider: inferred.provider,
          ...(entry.isOpReference ? { externalID: entry.rawValue } : null),
          managementURL: inferred.managementURL,
          strategy: inferred.strategy,
          cadenceDays: input.cadenceDays ?? 90,
        },
        ...(input.envPrefix ? { notes: `Imported from 1Password Environment: ${input.envPrefix}` } : null),
        ...(input.shareWithEmails ? { shareWithEmails: input.shareWithEmails } : null),
      })
      imported.push({
        name: secretName,
        id: created.metadata.id,
        ref: created.metadata.ref,
        provider: inferred.provider,
        allowedHosts: created.metadata.allowedHosts,
        managementURL: created.metadata.rotation.managementURL,
        dryRun: false,
      })
    } catch (error) {
      const rawReason = error instanceof Error ? error.message : String(error)
      const scrubList = resolvedValue ? [entry.rawValue, resolvedValue] : [entry.rawValue]
      skipped.push({
        name: secretName,
        reason: SecretCrypto.scrubSecrets(rawReason, scrubList),
      })
    }
  }

  return { imported, skipped }
}
