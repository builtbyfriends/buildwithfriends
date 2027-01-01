export type PostQuantumKeyUsage = KeyUsage | "encapsulateBits" | "decapsulateBits"

declare global {
  interface SubtleCrypto {
    generateKey(
      algorithm: { readonly name: "ML-KEM-768" | "ML-DSA-65" },
      extractable: boolean,
      keyUsages: ReadonlyArray<PostQuantumKeyUsage>,
    ): Promise<CryptoKeyPair>
  }
}
