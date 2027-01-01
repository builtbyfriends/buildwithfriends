export * as SecretCrypto from "./crypto.js"

import type { Secret } from "./schema.js"
import type { PostQuantumKeyUsage } from "./webcrypto-mlkem.js"

const IV_BYTES = 12
const GCM_TAG_BYTES = 16
const DEK_BYTES = 32
const encoder = new TextEncoder()
const decoder = new TextDecoder()
const HKDF_SALT = encoder.encode("terces.hkdf.v2")
// compat: expires: 2027-01-31 — read-only fallback for rows encrypted before the bwf-secret -> terces rename
const LEGACY_HKDF_SALT = encoder.encode("bwf.secret.hkdf.v2")

export interface AwsKmsConfig {
  readonly region: string
  readonly keyID: string
  readonly accessKeyID: string
  readonly secretAccessKey: string
  readonly sessionToken?: string
  readonly endpoint?: string
}

export interface KekConfig {
  /** Active symmetric KEK (derived via SHA-256). Works natively with Cloudflare Worker secrets. */
  readonly masterKey?: string
  /** Optional map of historical KEKs keyed by kekID (e.g. { "cf-v1": "...", "cf-v2": "..." }) for zero-downtime key rotation. */
  readonly masterKeys?: Readonly<Record<string, string>>
  /** Optional AWS KMS root KEK over SigV4 (zero extra npm deps). */
  readonly kms?: AwsKmsConfig
  /** Active key version identifier persisted alongside wrapped DEKs for rotation. */
  readonly kekID?: string
  /** Optional dedicated persistent key for keyed value hashing. */
  readonly compareKey?: string
}

export interface AssociatedData {
  readonly scope: string
  readonly tenantID: string
  readonly secretID: string
  readonly version: number
  readonly field: string
}

export interface EnvelopeCiphertext {
  readonly encryptedDEK: string
  readonly encryptedPayload: string
  readonly encryptedMetadata: string
  readonly kekID: string
}

export interface GeneratedPqSecret {
  readonly algorithm: string
  readonly value: string
  readonly publicKey?: string
  readonly postQuantumNative: boolean
}

function toBase64(bytes: Uint8Array): string {
  let binary = ""
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

function fromBase64(input: string): Uint8Array {
  const binary = atob(input)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i)
  return out
}

function toBase64Url(bytes: Uint8Array): string {
  return toBase64(bytes).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "")
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  return copy.buffer
}

function assertNoPipe(ad: AssociatedData): void {
  if (ad.scope.includes("|") || ad.tenantID.includes("|") || ad.secretID.includes("|") || ad.field.includes("|")) {
    throw new Error("AssociatedData fields must not contain '|'.")
  }
}

function encodeAD(ad: AssociatedData): ArrayBuffer {
  assertNoPipe(ad)
  return toArrayBuffer(encoder.encode(`terces.v1|${ad.scope}|${ad.tenantID}|${ad.secretID}|${ad.version}|${ad.field}`))
}

function encodeLegacyAD(ad: AssociatedData): ArrayBuffer {
  assertNoPipe(ad)
  return toArrayBuffer(
    encoder.encode(`bwf.secret.v1|${ad.scope}|${ad.tenantID}|${ad.secretID}|${ad.version}|${ad.field}`),
  )
}

export function constantTimeEqual(a: string, b: string): boolean {
  let diff = a.length ^ b.length
  const maxLen = Math.max(a.length, b.length)
  for (let i = 0; i < maxLen; i += 1) {
    const ca = i < a.length ? a.charCodeAt(i) : 0
    const cb = i < b.length ? b.charCodeAt(i) : 0
    diff |= ca ^ cb
  }
  return diff === 0
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", toArrayBuffer(encoder.encode(value)))
  return toHex(new Uint8Array(digest))
}

export function createPlaceholderToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(18))
  return `terces_sec_${toBase64Url(bytes)}`
}

export function createSessionToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(24))
  return `terces_sess_${toBase64Url(bytes)}`
}

async function importAesKey(raw: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", toArrayBuffer(raw), { name: "AES-GCM" }, false, ["encrypt", "decrypt"])
}

async function importHkdfBaseKey(masterKey: string): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", toArrayBuffer(encoder.encode(masterKey)), "HKDF", false, [
    "deriveKey",
    "deriveBits",
  ])
}

async function deriveLocalKekV1(masterKey: string): Promise<CryptoKey> {
  const digest = await crypto.subtle.digest("SHA-256", toArrayBuffer(encoder.encode(`terces-kek-v1:${masterKey}`)))
  return importAesKey(new Uint8Array(digest))
}

async function deriveLegacyLocalKekV1(masterKey: string): Promise<CryptoKey> {
  const digest = await crypto.subtle.digest("SHA-256", toArrayBuffer(encoder.encode(`bwf-kek-v1:${masterKey}`)))
  return importAesKey(new Uint8Array(digest))
}

async function deriveLocalKekV2(masterKey: string, kekID: string): Promise<CryptoKey> {
  const baseKey = await importHkdfBaseKey(masterKey)
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: toArrayBuffer(HKDF_SALT),
      info: toArrayBuffer(encoder.encode(`terces-dek-wrap-v2:${kekID}`)),
    },
    baseKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  )
}

async function deriveLegacyLocalKekV2(masterKey: string, kekID: string): Promise<CryptoKey> {
  const baseKey = await importHkdfBaseKey(masterKey)
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: toArrayBuffer(LEGACY_HKDF_SALT),
      info: toArrayBuffer(encoder.encode(`bwf-dek-wrap-v2:${kekID}`)),
    },
    baseKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  )
}

async function deriveConfigKeyV2(masterKey: string): Promise<CryptoKey> {
  const baseKey = await importHkdfBaseKey(masterKey)
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: toArrayBuffer(HKDF_SALT),
      info: toArrayBuffer(encoder.encode("terces-config-v2")),
    },
    baseKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  )
}

async function deriveCompareKeyBytes(masterKey: string): Promise<Uint8Array> {
  const baseKey = await importHkdfBaseKey(masterKey)
  const bits = await crypto.subtle.deriveBits(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: toArrayBuffer(HKDF_SALT),
      info: toArrayBuffer(encoder.encode("terces-value-hash-v2")),
    },
    baseKey,
    256,
  )
  return new Uint8Array(bits)
}

function lookupMasterKey(masterKeys: Readonly<Record<string, string>>, id: string): string | undefined {
  return Object.hasOwn(masterKeys, id) ? masterKeys[id] : undefined
}

function resolveMasterKeyForWrap(config: KekConfig): { readonly key: string; readonly kekID: string } | undefined {
  const kekID = config.kekID ?? "local-v1"
  if (config.masterKeys) {
    if (config.kekID) {
      const matched = lookupMasterKey(config.masterKeys, config.kekID)
      if (!matched) throw new Error(`Unknown active kekID "${config.kekID}" in masterKeys.`)
      return { key: matched, kekID: config.kekID }
    }
    if (config.masterKey) return { key: config.masterKey, kekID }
    const matched = lookupMasterKey(config.masterKeys, kekID)
    if (!matched) throw new Error(`Active kekID "${kekID}" not found in masterKeys.`)
    return { key: matched, kekID }
  }
  if (config.masterKey) return { key: config.masterKey, kekID }
  return undefined
}

function resolveMasterKeyForUnwrap(
  config: KekConfig,
  kekID?: string,
): { readonly key: string; readonly kekID: string } | undefined {
  if (config.masterKeys) {
    const targetID = kekID ?? config.kekID
    if (!targetID) {
      if (config.masterKey) return { key: config.masterKey, kekID: "local-v1" }
      throw new Error("kekID is required to unwrap secret when masterKeys is configured.")
    }
    const matched = lookupMasterKey(config.masterKeys, targetID)
    if (matched) return { key: matched, kekID: targetID }
    if (config.masterKey && (!kekID || kekID === (config.kekID ?? "local-v1"))) {
      return { key: config.masterKey, kekID: targetID }
    }
    throw new Error(`Unknown kekID "${targetID}": no matching key in masterKeys.`)
  }
  if (config.masterKey) return { key: config.masterKey, kekID: kekID ?? config.kekID ?? "local-v1" }
  return undefined
}

function resolveCompareKeyMaterial(kek: KekConfig, kekID?: string): string | undefined {
  if (kek.compareKey) return kek.compareKey
  if (kekID && kek.masterKeys && Object.hasOwn(kek.masterKeys, kekID)) {
    return kek.masterKeys[kekID]
  }
  if (kek.kms) {
    return `${kek.kms.keyID}:${kek.kms.secretAccessKey}`
  }
  if (kek.masterKeys || kek.masterKey) {
    if (kekID) {
      return (kek.masterKeys ? lookupMasterKey(kek.masterKeys, kekID) : undefined) ?? kek.masterKey
    }
    return resolveMasterKeyForWrap(kek)?.key
  }
  return undefined
}

/** Computes a keyed HMAC-SHA-256 hash over `${secretID}\0${value}` using an HKDF-derived compare subkey. */
export async function computeValueHash(
  value: string,
  secretID: string,
  kek: KekConfig,
  kekID?: string,
): Promise<string> {
  const keyMaterial = resolveCompareKeyMaterial(kek, kekID)
  if (!keyMaterial) {
    throw new Error("Secret KEK is not configured for keyed value hashing.")
  }
  const compareKey = await deriveCompareKeyBytes(keyMaterial)
  try {
    const mac = await hmacSha256(compareKey, `${secretID}\0${value}`)
    return `hmac2:${toHex(mac)}`
  } finally {
    compareKey.fill(0)
  }
}

export async function encryptAesGcm(plaintext: Uint8Array, key: CryptoKey, ad: AssociatedData): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES))
  const encrypted = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: toArrayBuffer(iv), additionalData: encodeAD(ad) },
      key,
      toArrayBuffer(plaintext),
    ),
  )
  const combined = new Uint8Array(IV_BYTES + encrypted.byteLength)
  combined.set(iv, 0)
  combined.set(encrypted, IV_BYTES)
  return toBase64(combined)
}

async function decryptAesGcmRawAD(encoded: string, key: CryptoKey, additionalData: ArrayBuffer): Promise<Uint8Array> {
  const combined = fromBase64(encoded)
  if (combined.byteLength < IV_BYTES + GCM_TAG_BYTES) throw new Error("Encrypted payload is truncated.")
  const iv = combined.subarray(0, IV_BYTES)
  const ciphertext = combined.subarray(IV_BYTES)
  const decrypted = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: toArrayBuffer(iv), additionalData },
    key,
    toArrayBuffer(ciphertext),
  )
  return new Uint8Array(decrypted)
}

export async function decryptAesGcm(encoded: string, key: CryptoKey, ad: AssociatedData): Promise<Uint8Array> {
  return decryptAesGcmRawAD(encoded, key, encodeAD(ad))
}

async function decryptAesGcmWithLegacyFallback(
  encoded: string,
  key: CryptoKey,
  ad: AssociatedData,
): Promise<Uint8Array> {
  try {
    return await decryptAesGcmRawAD(encoded, key, encodeAD(ad))
  } catch {
    return decryptAesGcmRawAD(encoded, key, encodeLegacyAD(ad))
  }
}

async function hmacSha256(keyBytes: Uint8Array, data: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", toArrayBuffer(keyBytes), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ])
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, toArrayBuffer(encoder.encode(data))))
}

type AwsKmsBody =
  | {
      readonly KeyId: string
      readonly Plaintext: string
      readonly EncryptionContext: Record<string, string>
    }
  | {
      readonly KeyId: string
      readonly CiphertextBlob: string
      readonly EncryptionContext: Record<string, string>
    }

async function signedKmsRequest(kms: AwsKmsConfig, target: string, body: AwsKmsBody): Promise<Response> {
  const payload = JSON.stringify(body)
  const url = new URL(kms.endpoint ?? `https://kms.${kms.region}.amazonaws.com/`)
  const now = new Date()
  const amzDate = now.toISOString().replaceAll(/[:-]|\.\d{3}/gu, "")
  const dateStamp = amzDate.slice(0, 8)
  const payloadHash = await sha256Hex(payload)
  const headers: Record<string, string> = {
    "content-type": "application/x-amz-json-1.1",
    host: url.host,
    "x-amz-date": amzDate,
    "x-amz-target": `TrentService.${target}`,
    ...(kms.sessionToken ? { "x-amz-security-token": kms.sessionToken } : null),
  }
  const sortedNames = Object.keys(headers).sort()
  const canonicalHeaders = sortedNames.map((name) => `${name}:${headers[name]}\n`).join("")
  const signedHeaders = sortedNames.join(";")
  const canonicalRequest = ["POST", url.pathname, "", canonicalHeaders, signedHeaders, payloadHash].join("\n")
  const scope = `${dateStamp}/${kms.region}/kms/aws4_request`
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, await sha256Hex(canonicalRequest)].join("\n")
  const kDate = await hmacSha256(encoder.encode(`AWS4${kms.secretAccessKey}`), dateStamp)
  const kRegion = await hmacSha256(kDate, kms.region)
  const kService = await hmacSha256(kRegion, "kms")
  const kSigning = await hmacSha256(kService, "aws4_request")
  const signature = toHex(await hmacSha256(kSigning, stringToSign))
  headers.authorization = `AWS4-HMAC-SHA256 Credential=${kms.accessKeyID}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`
  return fetch(url.toString(), { method: "POST", headers, body: payload })
}

async function wrapDek(
  dek: Uint8Array,
  config: KekConfig,
  ad: AssociatedData,
): Promise<{ wrapped: string; kekID: string }> {
  if (config.kms) {
    const res = await signedKmsRequest(config.kms, "Encrypt", {
      KeyId: config.kms.keyID,
      Plaintext: toBase64(dek),
      EncryptionContext: {
        scope: ad.scope,
        tenant_id: ad.tenantID,
        secret_id: ad.secretID,
        version: String(ad.version),
        field: "dek",
      },
    })
    if (!res.ok) throw new Error(`AWS KMS Encrypt failed with HTTP ${res.status}.`)
    const data = await res.json<{ readonly CiphertextBlob?: string; readonly KeyId?: string }>()
    if (!data.CiphertextBlob) throw new Error("AWS KMS Encrypt returned no CiphertextBlob.")
    return { wrapped: `kms:${data.CiphertextBlob}`, kekID: data.KeyId ?? config.kms.keyID }
  }
  const resolved = resolveMasterKeyForWrap(config)
  if (!resolved) {
    throw new Error(
      "Secret KEK is not configured: provide VAULT_MASTER_KEY / SECRET_MASTER_KEY or AWS KMS credentials.",
    )
  }
  const kek = await deriveLocalKekV2(resolved.key, resolved.kekID)
  const wrapped = await encryptAesGcm(dek, kek, { ...ad, field: "dek" })
  return { wrapped: `local2:${wrapped}`, kekID: resolved.kekID }
}

async function unwrapDek(wrapped: string, config: KekConfig, ad: AssociatedData, kekID?: string): Promise<Uint8Array> {
  if (wrapped.startsWith("kms:")) {
    if (!config.kms) throw new Error("AWS KMS configuration required to unwrap KMS-encrypted secret.")
    const res = await signedKmsRequest(config.kms, "Decrypt", {
      KeyId: kekID ?? config.kms.keyID,
      CiphertextBlob: wrapped.slice(4),
      EncryptionContext: {
        scope: ad.scope,
        tenant_id: ad.tenantID,
        secret_id: ad.secretID,
        version: String(ad.version),
        field: "dek",
      },
    })
    if (!res.ok) throw new Error(`AWS KMS Decrypt failed with HTTP ${res.status}.`)
    const data = await res.json<{ readonly Plaintext?: string }>()
    if (!data.Plaintext) throw new Error("AWS KMS Decrypt returned no Plaintext.")
    return fromBase64(data.Plaintext)
  }
  if (wrapped.startsWith("local2:")) {
    const resolved = resolveMasterKeyForUnwrap(config, kekID)
    if (!resolved) throw new Error("VAULT_MASTER_KEY / SECRET_MASTER_KEY is required to unwrap local-encrypted secret.")
    const kek = await deriveLocalKekV2(resolved.key, resolved.kekID)
    try {
      return await decryptAesGcm(wrapped.slice(7), kek, { ...ad, field: "dek" })
    } catch {
      const legacyKek = await deriveLegacyLocalKekV2(resolved.key, resolved.kekID)
      return decryptAesGcmRawAD(wrapped.slice(7), legacyKek, encodeLegacyAD({ ...ad, field: "dek" }))
    }
  }
  if (wrapped.startsWith("local:")) {
    const resolved = resolveMasterKeyForUnwrap(config, kekID)
    if (!resolved) throw new Error("VAULT_MASTER_KEY / SECRET_MASTER_KEY is required to unwrap local-encrypted secret.")
    const kek = await deriveLocalKekV1(resolved.key)
    try {
      return await decryptAesGcm(wrapped.slice(6), kek, { ...ad, field: "dek" })
    } catch {
      const legacyKek = await deriveLegacyLocalKekV1(resolved.key)
      return decryptAesGcmRawAD(wrapped.slice(6), legacyKek, encodeLegacyAD({ ...ad, field: "dek" }))
    }
  }
  throw new Error("Unsupported wrapped DEK format.")
}

/** Envelope-encrypts both the secret value and its metadata under a fresh 256-bit DEK with AEAD AD binding. */
export async function sealSecret(input: {
  readonly value: string
  readonly metadata: object
  readonly ad: Omit<AssociatedData, "field">
  readonly kek: KekConfig
}): Promise<EnvelopeCiphertext> {
  const dekBytes = crypto.getRandomValues(new Uint8Array(DEK_BYTES))
  try {
    const dekKey = await importAesKey(dekBytes)
    const encryptedPayload = await encryptAesGcm(encoder.encode(input.value), dekKey, {
      ...input.ad,
      field: "payload",
    })
    const encryptedMetadata = await encryptAesGcm(encoder.encode(JSON.stringify(input.metadata)), dekKey, {
      ...input.ad,
      field: "metadata",
    })
    const wrapped = await wrapDek(dekBytes, input.kek, { ...input.ad, field: "dek" })
    return {
      encryptedDEK: wrapped.wrapped,
      encryptedPayload,
      encryptedMetadata,
      kekID: wrapped.kekID,
    }
  } finally {
    dekBytes.fill(0)
  }
}

export async function unsealSecretValue(input: {
  readonly encryptedDEK: string
  readonly encryptedPayload: string
  readonly ad: Omit<AssociatedData, "field">
  readonly kek: KekConfig
  readonly kekID?: string
}): Promise<string> {
  const dekBytes = await unwrapDek(input.encryptedDEK, input.kek, { ...input.ad, field: "dek" }, input.kekID)
  let dekKey: CryptoKey
  try {
    dekKey = await importAesKey(dekBytes)
  } finally {
    dekBytes.fill(0)
  }
  const plaintext = await decryptAesGcmWithLegacyFallback(input.encryptedPayload, dekKey, {
    ...input.ad,
    field: "payload",
  })
  return decoder.decode(plaintext)
}

export async function unsealSecretMetadata<T>(input: {
  readonly encryptedDEK: string
  readonly encryptedMetadata: string
  readonly ad: Omit<AssociatedData, "field">
  readonly kek: KekConfig
  readonly kekID?: string
  readonly decode: (raw: unknown) => T
}): Promise<T> {
  const dekBytes = await unwrapDek(input.encryptedDEK, input.kek, { ...input.ad, field: "dek" }, input.kekID)
  let dekKey: CryptoKey
  try {
    dekKey = await importAesKey(dekBytes)
  } finally {
    dekBytes.fill(0)
  }
  const plaintext = await decryptAesGcmWithLegacyFallback(input.encryptedMetadata, dekKey, {
    ...input.ad,
    field: "metadata",
  })
  const parsed: unknown = JSON.parse(decoder.decode(plaintext))
  return input.decode(parsed)
}

const PASSWORD_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%^&*-_=+"
const PASSWORD_REJECTION_LIMIT = Math.floor(256 / PASSWORD_ALPHABET.length) * PASSWORD_ALPHABET.length

function generatePassword(length = 44): string {
  const chars: Array<string> = []
  const chunk = new Uint8Array(Math.max(length * 2, 64))
  while (chars.length < length) {
    crypto.getRandomValues(chunk)
    for (const byte of chunk) {
      if (byte >= PASSWORD_REJECTION_LIMIT) continue
      chars.push(PASSWORD_ALPHABET.charAt(byte % PASSWORD_ALPHABET.length))
      if (chars.length === length) break
    }
  }
  return chars.join("")
}

/**
 * Generates post-quantum secrets inside the vault boundary so the caller/agent never sees raw secret bytes.
 * - Symmetric 256-bit CSPRNG provides 128-bit post-quantum security against Grover's algorithm.
 * - Asymmetric ML-KEM-768 / ML-DSA-65 uses native WebCrypto (`workerd` `webcrypto_modern_algorithms` / Bun).
 *   Fails closed unless `options?.allowClassicalFallback === true` (and never downgrades ML-KEM-768 to Ed25519).
 */
export async function generatePostQuantumSecret(
  algorithm: Secret.PqAlgorithm,
  options?: { readonly allowClassicalFallback?: boolean },
): Promise<GeneratedPqSecret> {
  if (algorithm === "csprng-256-hex") {
    return { algorithm, value: toHex(crypto.getRandomValues(new Uint8Array(32))), postQuantumNative: true }
  }
  if (algorithm === "csprng-256-base64url") {
    return { algorithm, value: toBase64Url(crypto.getRandomValues(new Uint8Array(32))), postQuantumNative: true }
  }
  if (algorithm === "csprng-256-password") {
    return { algorithm, value: generatePassword(44), postQuantumNative: true }
  }

  const subtleName = algorithm === "ml-kem-768" ? "ML-KEM-768" : "ML-DSA-65"
  const usages: ReadonlyArray<PostQuantumKeyUsage> =
    algorithm === "ml-kem-768" ? ["encapsulateBits", "decapsulateBits"] : ["sign", "verify"]
  try {
    const generated = await crypto.subtle.generateKey({ name: subtleName }, true, usages)
    if (!("publicKey" in generated) || !("privateKey" in generated)) {
      throw new Error(`WebCrypto ${subtleName} did not return a key pair.`)
    }
    const publicJwk = await crypto.subtle.exportKey("jwk", generated.publicKey)
    const privateJwk = await crypto.subtle.exportKey("jwk", generated.privateKey)
    return {
      algorithm,
      value: JSON.stringify(privateJwk),
      publicKey: JSON.stringify(publicJwk),
      postQuantumNative: true,
    }
  } catch (err) {
    if (algorithm === "ml-kem-768" || options?.allowClassicalFallback !== true) {
      throw new Error(`Native ${subtleName} key generation failed and classical fallback is disabled.`, { cause: err })
    }
    const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])
    const publicJwk = await crypto.subtle.exportKey("jwk", pair.publicKey)
    const privateJwk = await crypto.subtle.exportKey("jwk", pair.privateKey)
    return {
      algorithm: "ed25519-fallback",
      value: JSON.stringify(privateJwk),
      publicKey: JSON.stringify(publicJwk),
      postQuantumNative: false,
    }
  }
}

/** Scrubs known secret literals (and their base64/base64url/hex/URL/JSON-escaped forms + extra needles) from text. */
export function scrubSecrets(
  text: string,
  secretValues: ReadonlyArray<string>,
  extraNeedles?: ReadonlyArray<string>,
): string {
  const needles = new Set<string>()
  const hexNeedles = new Set<string>()
  for (const raw of secretValues) {
    if (raw.length < 6) continue
    needles.add(raw)
    const encoded = encodeURIComponent(raw)
    if (encoded !== raw) {
      needles.add(encoded)
      const encodedLowerHex = encoded.replace(/%[0-9A-F]{2}/gu, (match) => match.toLowerCase())
      if (encodedLowerHex !== encoded) needles.add(encodedLowerHex)
    }
    const rfc3986 = encoded.replace(/[!'()*]/gu, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`)
    if (rfc3986 !== encoded) {
      needles.add(rfc3986)
      const rfc3986Lower = rfc3986.replace(/%[0-9A-F]{2}/gu, (match) => match.toLowerCase())
      if (rfc3986Lower !== rfc3986) needles.add(rfc3986Lower)
    }
    const rawBytes = encoder.encode(raw)
    const b64 = toBase64(rawBytes)
    if (b64.length >= 8) {
      needles.add(b64)
      const b64Unpadded = b64.replace(/=+$/u, "")
      if (b64Unpadded.length >= 8) needles.add(b64Unpadded)
    }
    const b64url = toBase64Url(rawBytes)
    if (b64url.length >= 8) needles.add(b64url)
    const hex = toHex(rawBytes)
    if (hex.length >= 12) {
      hexNeedles.add(hex)
    }
    const jsonEscaped = JSON.stringify(raw).slice(1, -1)
    if (jsonEscaped !== raw && jsonEscaped.length >= 6) needles.add(jsonEscaped)
  }
  if (extraNeedles) {
    for (const needle of extraNeedles) {
      if (needle.length >= 6) needles.add(needle)
    }
  }
  const entries = [
    ...Array.from(needles, (needle) => ({ needle, caseInsensitive: false })),
    ...Array.from(hexNeedles, (needle) => ({ needle, caseInsensitive: true })),
  ].sort((a, b) => b.needle.length - a.needle.length)
  let out = text
  for (const entry of entries) {
    out = entry.caseInsensitive
      ? out.replace(new RegExp(entry.needle, "giu"), "[TERCES_REDACTED]")
      : out.replaceAll(entry.needle, "[TERCES_REDACTED]")
  }
  return out
}

/** Simple AEAD helper for encrypting DO SQLite config secrets (e.g., triage API keys). */
export async function encryptConfigValue(plaintext: string, masterKey: string, context: string): Promise<string> {
  const kek = await deriveConfigKeyV2(masterKey)
  const sealed = await encryptAesGcm(encoder.encode(plaintext), kek, {
    scope: "config",
    tenantID: context,
    secretID: "config",
    version: 1,
    field: "value",
  })
  return `enc:v2:${sealed}`
}

export async function decryptConfigValue(stored: string, masterKey: string, context: string): Promise<string> {
  if (stored.startsWith("enc:v2:")) {
    const kek = await deriveConfigKeyV2(masterKey)
    const plain = await decryptAesGcm(stored.slice(7), kek, {
      scope: "config",
      tenantID: context,
      secretID: "config",
      version: 1,
      field: "value",
    })
    return decoder.decode(plain)
  }
  if (stored.startsWith("enc:v1:")) {
    const kek = await deriveLocalKekV1(masterKey)
    const plain = await decryptAesGcm(stored.slice(7), kek, {
      scope: "config",
      tenantID: context,
      secretID: "config",
      version: 1,
      field: "value",
    })
    return decoder.decode(plain)
  }
  throw new Error("Encrypted config value is missing a recognized enc:v2: or enc:v1: prefix.")
}
