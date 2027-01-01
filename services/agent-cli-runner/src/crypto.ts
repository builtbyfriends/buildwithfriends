const IV_BYTES = 12

async function deriveKey(secret: string): Promise<CryptoKey> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret))
  return crypto.subtle.importKey("raw", digest, { name: "AES-GCM" }, false, ["encrypt", "decrypt"])
}

/** Encrypts a CLI auth archive blob with AES-256-GCM, prefixing a random 12-byte IV. */
export async function encryptAuthBlob(plaintext: Uint8Array, secret: string): Promise<Uint8Array> {
  const key = await deriveKey(secret)
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES))
  const copy = new Uint8Array(plaintext.byteLength)
  copy.set(plaintext)
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, copy))
  const out = new Uint8Array(IV_BYTES + ciphertext.byteLength)
  out.set(iv, 0)
  out.set(ciphertext, IV_BYTES)
  return out
}

/** Decrypts a CLI auth archive blob produced by `encryptAuthBlob`. */
export async function decryptAuthBlob(payload: Uint8Array, secret: string): Promise<Uint8Array> {
  if (payload.byteLength <= IV_BYTES) {
    throw new Error("Encrypted auth blob is truncated.")
  }
  const key = await deriveKey(secret)
  const iv = new Uint8Array(payload.subarray(0, IV_BYTES))
  const ciphertext = new Uint8Array(payload.subarray(IV_BYTES))
  const plaintext = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, ciphertext)
  return new Uint8Array(plaintext)
}
