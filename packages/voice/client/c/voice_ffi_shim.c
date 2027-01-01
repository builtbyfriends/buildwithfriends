#include <stdint.h>
#include <stddef.h>
#include <opus/opus.h>
#include <sodium.h>

/* ============================================================================
 * libsodium AEAD (IETF ChaCha20-Poly1305, 32-byte key, 12-byte nonce, 16-byte tag)
 * ============================================================================ */

int32_t bwf_sodium_init(void) {
    return (int32_t)sodium_init();
}

int32_t bwf_aead_chacha20poly1305_ietf_encrypt_detached(
    uint8_t *ciphertext,
    uint8_t *mac,
    const uint8_t *plaintext,
    uint64_t plaintext_len,
    const uint8_t *aad,
    uint64_t aad_len,
    const uint8_t *nonce,
    const uint8_t *key
) {
    unsigned long long mac_len = 0;
    int rc = crypto_aead_chacha20poly1305_ietf_encrypt_detached(
        ciphertext,
        mac,
        &mac_len,
        plaintext,
        (unsigned long long)plaintext_len,
        aad,
        (unsigned long long)aad_len,
        NULL,
        nonce,
        key
    );
    if (rc != 0 || mac_len != crypto_aead_chacha20poly1305_ietf_ABYTES) {
        return -1;
    }
    return 0;
}

int32_t bwf_aead_chacha20poly1305_ietf_decrypt_detached(
    uint8_t *plaintext,
    const uint8_t *ciphertext,
    uint64_t ciphertext_len,
    const uint8_t *mac,
    const uint8_t *aad,
    uint64_t aad_len,
    const uint8_t *nonce,
    const uint8_t *key
) {
    int rc = crypto_aead_chacha20poly1305_ietf_decrypt_detached(
        plaintext,
        NULL,
        ciphertext,
        (unsigned long long)ciphertext_len,
        mac,
        aad,
        (unsigned long long)aad_len,
        nonce,
        key
    );
    return (rc == 0) ? 0 : -1;
}

/* ============================================================================
 * libsodium DAVE / MLS Primitives (SHA-256, HKDF-SHA256, X25519, Ed25519, CSPRNG)
 * ============================================================================ */

int32_t bwf_sha256(uint8_t *out, const uint8_t *in, uint64_t in_len) {
    if (out == NULL) return -1;
    return (crypto_hash_sha256(out, in, (unsigned long long)in_len) == 0) ? 0 : -1;
}

int32_t bwf_hkdf_sha256_extract(
    uint8_t *prk_out,
    const uint8_t *salt,
    uint64_t salt_len,
    const uint8_t *ikm,
    uint64_t ikm_len
) {
    if (prk_out == NULL) return -1;
    uint8_t zero_salt[crypto_auth_hmacsha256_BYTES];
    const uint8_t *key_ptr = salt;
    size_t key_len = (size_t)salt_len;
    if (salt == NULL || salt_len == 0) {
        sodium_memzero(zero_salt, sizeof(zero_salt));
        key_ptr = zero_salt;
        key_len = sizeof(zero_salt);
    }
    crypto_auth_hmacsha256_state st;
    if (crypto_auth_hmacsha256_init(&st, key_ptr, key_len) != 0) return -1;
    if (ikm != NULL && ikm_len > 0) {
        if (crypto_auth_hmacsha256_update(&st, ikm, (unsigned long long)ikm_len) != 0) return -1;
    }
    int rc = crypto_auth_hmacsha256_final(&st, prk_out);
    sodium_memzero(&st, sizeof(st));
    return (rc == 0) ? 0 : -1;
}

int32_t bwf_hkdf_sha256_expand(
    uint8_t *okm_out,
    uint64_t okm_len,
    const uint8_t *prk,
    const uint8_t *info,
    uint64_t info_len
) {
    if (okm_out == NULL || prk == NULL) return -1;
    if (okm_len == 0) return 0;
    if (okm_len > 255ULL * crypto_auth_hmacsha256_BYTES) return -1;

    uint8_t t[crypto_auth_hmacsha256_BYTES];
    size_t t_len = 0;
    uint64_t produced = 0;
    uint8_t counter = 1;

    while (produced < okm_len) {
        crypto_auth_hmacsha256_state st;
        if (crypto_auth_hmacsha256_init(&st, prk, crypto_auth_hmacsha256_BYTES) != 0) {
            sodium_memzero(t, sizeof(t));
            return -1;
        }
        if (t_len > 0) {
            crypto_auth_hmacsha256_update(&st, t, (unsigned long long)t_len);
        }
        if (info != NULL && info_len > 0) {
            crypto_auth_hmacsha256_update(&st, info, (unsigned long long)info_len);
        }
        crypto_auth_hmacsha256_update(&st, &counter, 1ULL);
        crypto_auth_hmacsha256_final(&st, t);
        sodium_memzero(&st, sizeof(st));

        t_len = crypto_auth_hmacsha256_BYTES;
        uint64_t remain = okm_len - produced;
        uint64_t take = (remain < crypto_auth_hmacsha256_BYTES) ? remain : crypto_auth_hmacsha256_BYTES;
        for (uint64_t i = 0; i < take; i++) {
            okm_out[produced + i] = t[i];
        }
        produced += take;
        counter++;
    }
    sodium_memzero(t, sizeof(t));
    return 0;
}

int32_t bwf_x25519_scalarmult_base(uint8_t *pk_out, const uint8_t *sk) {
    if (pk_out == NULL || sk == NULL) return -1;
    return (crypto_scalarmult_curve25519_base(pk_out, sk) == 0) ? 0 : -1;
}

int32_t bwf_x25519_scalarmult(uint8_t *shared_out, const uint8_t *sk, const uint8_t *peer_pk) {
    if (shared_out == NULL || sk == NULL || peer_pk == NULL) return -1;
    return (crypto_scalarmult_curve25519(shared_out, sk, peer_pk) == 0) ? 0 : -1;
}

int32_t bwf_ed25519_seed_keypair(uint8_t *pk_out, uint8_t *sk_out, const uint8_t *seed) {
    if (pk_out == NULL || sk_out == NULL || seed == NULL) return -1;
    return (crypto_sign_ed25519_seed_keypair(pk_out, sk_out, seed) == 0) ? 0 : -1;
}

int32_t bwf_ed25519_sign_detached(
    uint8_t *sig_out,
    const uint8_t *msg,
    uint64_t msg_len,
    const uint8_t *sk
) {
    if (sig_out == NULL || sk == NULL) return -1;
    unsigned long long sig_len = 0;
    int rc = crypto_sign_ed25519_detached(sig_out, &sig_len, msg, (unsigned long long)msg_len, sk);
    return (rc == 0 && sig_len == crypto_sign_ed25519_BYTES) ? 0 : -1;
}

int32_t bwf_ed25519_verify_detached(
    const uint8_t *sig,
    const uint8_t *msg,
    uint64_t msg_len,
    const uint8_t *pk
) {
    if (sig == NULL || pk == NULL) return -1;
    return (crypto_sign_ed25519_verify_detached(sig, msg, (unsigned long long)msg_len, pk) == 0) ? 0 : -1;
}

void bwf_randombytes(uint8_t *out, uint64_t len) {
    if (out != NULL && len > 0) {
        randombytes_buf(out, (size_t)len);
    }
}

/* ============================================================================
 * libopus Encoder & Decoder (non-variadic ABI wrappers around opus_*_ctl)
 * ============================================================================ */

uint64_t bwf_opus_encoder_create(int32_t sample_rate, int32_t channels, int32_t application) {
    int err = OPUS_OK;
    OpusEncoder *enc = opus_encoder_create(
        (opus_int32)sample_rate,
        (int)channels,
        (int)application,
        &err
    );
    if (err != OPUS_OK || enc == NULL) {
        return 0;
    }
    (void)opus_encoder_ctl(enc, OPUS_SET_SIGNAL(OPUS_SIGNAL_VOICE));
    (void)opus_encoder_ctl(enc, OPUS_SET_COMPLEXITY(8));
    return (uint64_t)(uintptr_t)enc;
}

void bwf_opus_encoder_destroy(uint64_t handle) {
    if (handle != 0) {
        opus_encoder_destroy((OpusEncoder *)(uintptr_t)handle);
    }
}

int32_t bwf_opus_encoder_set_bitrate(uint64_t handle, int32_t bitrate_bps) {
    if (handle == 0) return OPUS_BAD_ARG;
    return (int32_t)opus_encoder_ctl(
        (OpusEncoder *)(uintptr_t)handle,
        OPUS_SET_BITRATE((opus_int32)bitrate_bps)
    );
}

int32_t bwf_opus_encoder_set_dtx(uint64_t handle, int32_t enabled) {
    if (handle == 0) return OPUS_BAD_ARG;
    return (int32_t)opus_encoder_ctl(
        (OpusEncoder *)(uintptr_t)handle,
        OPUS_SET_DTX(enabled ? 1 : 0)
    );
}

int32_t bwf_opus_encoder_set_inband_fec(uint64_t handle, int32_t enabled) {
    if (handle == 0) return OPUS_BAD_ARG;
    return (int32_t)opus_encoder_ctl(
        (OpusEncoder *)(uintptr_t)handle,
        OPUS_SET_INBAND_FEC(enabled ? 1 : 0)
    );
}

int32_t bwf_opus_encoder_set_packet_loss_perc(uint64_t handle, int32_t perc) {
    if (handle == 0) return OPUS_BAD_ARG;
    return (int32_t)opus_encoder_ctl(
        (OpusEncoder *)(uintptr_t)handle,
        OPUS_SET_PACKET_LOSS_PERC((int)perc)
    );
}

int32_t bwf_opus_encoder_set_dred_duration(uint64_t handle, int32_t dred_frames_10ms) {
    if (handle == 0) return OPUS_BAD_ARG;
#ifdef OPUS_SET_DRED_DURATION
    return (int32_t)opus_encoder_ctl(
        (OpusEncoder *)(uintptr_t)handle,
        OPUS_SET_DRED_DURATION((int)dred_frames_10ms)
    );
#else
    (void)dred_frames_10ms;
    return OPUS_UNIMPLEMENTED;
#endif
}

int32_t bwf_opus_encoder_encode(
    uint64_t handle,
    const int16_t *pcm,
    int32_t frame_size,
    uint8_t *out_data,
    int32_t max_data_bytes
) {
    if (handle == 0 || pcm == NULL || out_data == NULL) return OPUS_BAD_ARG;
    return (int32_t)opus_encode(
        (OpusEncoder *)(uintptr_t)handle,
        (const opus_int16 *)pcm,
        (int)frame_size,
        (unsigned char *)out_data,
        (opus_int32)max_data_bytes
    );
}

uint64_t bwf_opus_decoder_create(int32_t sample_rate, int32_t channels) {
    int err = OPUS_OK;
    OpusDecoder *dec = opus_decoder_create((opus_int32)sample_rate, (int)channels, &err);
    if (err != OPUS_OK || dec == NULL) {
        return 0;
    }
    return (uint64_t)(uintptr_t)dec;
}

void bwf_opus_decoder_destroy(uint64_t handle) {
    if (handle != 0) {
        opus_decoder_destroy((OpusDecoder *)(uintptr_t)handle);
    }
}

int32_t bwf_opus_decoder_decode(
    uint64_t handle,
    const uint8_t *data,
    int32_t len,
    int16_t *pcm_out,
    int32_t frame_size,
    int32_t decode_fec
) {
    if (handle == 0 || pcm_out == NULL) return OPUS_BAD_ARG;
    return (int32_t)opus_decode(
        (OpusDecoder *)(uintptr_t)handle,
        (const unsigned char *)data,
        (opus_int32)len,
        (opus_int16 *)pcm_out,
        (int)frame_size,
        decode_fec ? 1 : 0
    );
}

int32_t bwf_opus_decoder_decode_plc(
    uint64_t handle,
    int16_t *pcm_out,
    int32_t frame_size
) {
    if (handle == 0 || pcm_out == NULL) return OPUS_BAD_ARG;
    return (int32_t)opus_decode(
        (OpusDecoder *)(uintptr_t)handle,
        NULL,
        0,
        (opus_int16 *)pcm_out,
        (int)frame_size,
        0
    );
}

/* ============================================================================
 * libopus 1.5/1.6 DRED (Deep Redundancy / FARGAN) Wrappers
 * ============================================================================ */

uint64_t bwf_opus_dred_decoder_create(void) {
    int err = OPUS_OK;
    OpusDREDDecoder *ddec = opus_dred_decoder_create(&err);
    if (err != OPUS_OK || ddec == NULL) {
        return 0;
    }
    return (uint64_t)(uintptr_t)ddec;
}

void bwf_opus_dred_decoder_destroy(uint64_t handle) {
    if (handle != 0) {
        opus_dred_decoder_destroy((OpusDREDDecoder *)(uintptr_t)handle);
    }
}

uint64_t bwf_opus_dred_alloc(void) {
    int err = OPUS_OK;
    OpusDRED *dred = opus_dred_alloc(&err);
    if (err != OPUS_OK || dred == NULL) {
        return 0;
    }
    return (uint64_t)(uintptr_t)dred;
}

void bwf_opus_dred_free(uint64_t handle) {
    if (handle != 0) {
        opus_dred_free((OpusDRED *)(uintptr_t)handle);
    }
}

int32_t bwf_opus_dred_parse(
    uint64_t dred_dec_handle,
    uint64_t dred_handle,
    const uint8_t *data,
    int32_t len,
    int32_t max_dred_samples,
    int32_t sampling_rate,
    int32_t *dred_end_out,
    int32_t defer_processing
) {
    if (dred_dec_handle == 0 || dred_handle == 0 || data == NULL || len <= 0) {
        return OPUS_BAD_ARG;
    }
    int dred_end = 0;
    int rc = opus_dred_parse(
        (OpusDREDDecoder *)(uintptr_t)dred_dec_handle,
        (OpusDRED *)(uintptr_t)dred_handle,
        (const unsigned char *)data,
        (opus_int32)len,
        (opus_int32)max_dred_samples,
        (opus_int32)sampling_rate,
        &dred_end,
        defer_processing ? 1 : 0
    );
    if (dred_end_out != NULL) {
        *dred_end_out = (int32_t)dred_end;
    }
    return (int32_t)rc;
}

int32_t bwf_opus_dred_process(
    uint64_t dred_dec_handle,
    uint64_t src_dred_handle,
    uint64_t dst_dred_handle
) {
    if (dred_dec_handle == 0 || src_dred_handle == 0 || dst_dred_handle == 0) {
        return OPUS_BAD_ARG;
    }
    return (int32_t)opus_dred_process(
        (OpusDREDDecoder *)(uintptr_t)dred_dec_handle,
        (const OpusDRED *)(uintptr_t)src_dred_handle,
        (OpusDRED *)(uintptr_t)dst_dred_handle
    );
}

int32_t bwf_opus_decoder_dred_decode(
    uint64_t dec_handle,
    uint64_t dred_handle,
    int32_t dred_offset,
    int16_t *pcm_out,
    int32_t frame_size
) {
    if (dec_handle == 0 || dred_handle == 0 || pcm_out == NULL) {
        return OPUS_BAD_ARG;
    }
    return (int32_t)opus_decoder_dred_decode(
        (OpusDecoder *)(uintptr_t)dec_handle,
        (const OpusDRED *)(uintptr_t)dred_handle,
        (opus_int32)dred_offset,
        (opus_int16 *)pcm_out,
        (opus_int32)frame_size
    );
}
