/* Dynamic TEN-VAD (10 ms causal neural VAD) shim for 48 kHz mono 20 ms client frames.
 * Dynamically loads libten_vad via dlopen so builds have zero link-time TEN-VAD requirement
 * and gracefully fall back to adaptive energy/ZCR VAD when the shared library is absent. */

#include <math.h>
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#if !defined(_WIN32)
#include <dlfcn.h>
#endif

#ifndef M_PI
#define M_PI 3.14159265358979323846
#endif

#if !defined(_WIN32)

#define TENVAD_FRAME_48K 960
#define TENVAD_FRAME_16K 320
#define TENVAD_HOP_16K   160

typedef void *bwf_ten_vad_handle_t;
typedef int (*ten_vad_create_fn)(bwf_ten_vad_handle_t *handle, size_t hop_size, float threshold);
typedef int (*ten_vad_process_fn)(bwf_ten_vad_handle_t handle, const int16_t *audio_data, size_t audio_data_length, float *out_probability, int *out_flag);
typedef int (*ten_vad_destroy_fn)(bwf_ten_vad_handle_t *handle);

typedef struct {
    float b0, b1, b2, a1, a2;
    float z1, z2;
} BwfVadBiquad;

static void vad_biquad_lpf_7200(BwfVadBiquad *bq, float q) {
    double w0 = 2.0 * M_PI * 7200.0 / 48000.0;
    double cw = cos(w0);
    double sw = sin(w0);
    double alpha = sw / (2.0 * (double)q);
    double a0 = 1.0 + alpha;
    bq->b0 = (float)(((1.0 - cw) * 0.5) / a0);
    bq->b1 = (float)((1.0 - cw) / a0);
    bq->b2 = (float)(((1.0 - cw) * 0.5) / a0);
    bq->a1 = (float)((-2.0 * cw) / a0);
    bq->a2 = (float)((1.0 - alpha) / a0);
    bq->z1 = 0.0f;
    bq->z2 = 0.0f;
}

static inline float vad_biquad_step(BwfVadBiquad *bq, float x) {
    float y = bq->b0 * x + bq->z1;
    bq->z1 = bq->b1 * x - bq->a1 * y + bq->z2;
    bq->z2 = bq->b2 * x - bq->a2 * y;
    return y;
}

typedef struct {
    void *dl;
    ten_vad_process_fn process_fn;
    ten_vad_destroy_fn destroy_fn;
    bwf_ten_vad_handle_t vad;
    BwfVadBiquad dec_lp1;
    BwfVadBiquad dec_lp2;
} BwfTenVadCtx;

static void *open_ten_vad_library(void) {
    const char *env_p = getenv("BWF_TEN_VAD_LIB_PATH");
    if (env_p && env_p[0] != '\0') {
        void *h = dlopen(env_p, RTLD_LAZY | RTLD_LOCAL);
        if (h) return h;
    }
    const char *candidates[] = {
        "services/voice/.models/libten_vad.dylib",
        "../services/voice/.models/libten_vad.dylib",
        "../../services/voice/.models/libten_vad.dylib",
        "../../../services/voice/.models/libten_vad.dylib",
        "packages/voice/client/.models/libten_vad.dylib",
        ".models/libten_vad.dylib",
        "services/voice/.models/libten_vad.so",
        "../services/voice/.models/libten_vad.so",
        "../../services/voice/.models/libten_vad.so",
        "../../../services/voice/.models/libten_vad.so",
        "packages/voice/client/.models/libten_vad.so",
        ".models/libten_vad.so",
        "libten_vad.dylib",
        "libten_vad.so",
        "/opt/homebrew/lib/libten_vad.dylib",
        "/usr/local/lib/libten_vad.dylib",
    };
    for (size_t i = 0; i < sizeof(candidates) / sizeof(candidates[0]); i++) {
        void *h = dlopen(candidates[i], RTLD_LAZY | RTLD_LOCAL);
        if (h) return h;
    }
    return NULL;
}

uint64_t bwf_ten_vad_client_create(float threshold) {
    void *dl = open_ten_vad_library();
    if (!dl) return 0;

    ten_vad_create_fn create_fn = (ten_vad_create_fn)dlsym(dl, "ten_vad_create");
    ten_vad_process_fn process_fn = (ten_vad_process_fn)dlsym(dl, "ten_vad_process");
    ten_vad_destroy_fn destroy_fn = (ten_vad_destroy_fn)dlsym(dl, "ten_vad_destroy");
    if (!create_fn || !process_fn || !destroy_fn) {
        dlclose(dl);
        return 0;
    }

    float clamped = threshold;
    if (clamped < 0.05f) clamped = 0.05f;
    if (clamped > 0.95f) clamped = 0.95f;

    bwf_ten_vad_handle_t vad = NULL;
    if (create_fn(&vad, TENVAD_HOP_16K, clamped) != 0 || vad == NULL) {
        dlclose(dl);
        return 0;
    }

    BwfTenVadCtx *ctx = (BwfTenVadCtx *)calloc(1, sizeof(BwfTenVadCtx));
    if (!ctx) {
        destroy_fn(&vad);
        dlclose(dl);
        return 0;
    }
    ctx->dl = dl;
    ctx->process_fn = process_fn;
    ctx->destroy_fn = destroy_fn;
    ctx->vad = vad;
    vad_biquad_lpf_7200(&ctx->dec_lp1, 0.5411961f);
    vad_biquad_lpf_7200(&ctx->dec_lp2, 1.3065630f);
    return (uint64_t)(uintptr_t)ctx;
}

int32_t bwf_ten_vad_client_process_20ms(
    uint64_t handle,
    const int16_t *in_48k,
    float *out_prob
) {
    if (handle == 0 || in_48k == NULL || out_prob == NULL) {
        return -1;
    }
    BwfTenVadCtx *ctx = (BwfTenVadCtx *)(uintptr_t)handle;

    int16_t pcm_16k[TENVAD_FRAME_16K];
    for (int i = 0; i < TENVAD_FRAME_48K; i++) {
        float x = (float)in_48k[i];
        float lp = vad_biquad_step(&ctx->dec_lp2, vad_biquad_step(&ctx->dec_lp1, x));
        if ((i % 3) == 0) {
            if (lp > 32767.0f) lp = 32767.0f;
            if (lp < -32768.0f) lp = -32768.0f;
            pcm_16k[i / 3] = (int16_t)lrintf(lp);
        }
    }

    float p0 = 0.0f, p1 = 0.0f;
    int f0 = 0, f1 = 0;
    if (ctx->process_fn(ctx->vad, pcm_16k, TENVAD_HOP_16K, &p0, &f0) != 0) {
        return -1;
    }
    if (ctx->process_fn(ctx->vad, pcm_16k + TENVAD_HOP_16K, TENVAD_HOP_16K, &p1, &f1) != 0) {
        return -1;
    }
    float max_p = (p0 > p1) ? p0 : p1;
    if (!isfinite(max_p)) max_p = 0.0f;
    if (max_p < 0.0f) max_p = 0.0f;
    if (max_p > 1.0f) max_p = 1.0f;
    *out_prob = max_p;
    return (f0 != 0 || f1 != 0) ? 1 : 0;
}

void bwf_ten_vad_client_destroy(uint64_t handle) {
    if (handle == 0) return;
    BwfTenVadCtx *ctx = (BwfTenVadCtx *)(uintptr_t)handle;
    if (ctx->vad != NULL && ctx->destroy_fn != NULL) {
        ctx->destroy_fn(&ctx->vad);
    }
    if (ctx->dl != NULL) {
        dlclose(ctx->dl);
    }
    free(ctx);
}

#else

uint64_t bwf_ten_vad_client_create(float threshold) {
    (void)threshold;
    return 0;
}

int32_t bwf_ten_vad_client_process_20ms(uint64_t handle, const int16_t *in_48k, float *out_prob) {
    (void)handle;
    (void)in_48k;
    if (out_prob) *out_prob = 0.0f;
    return -1;
}

void bwf_ten_vad_client_destroy(uint64_t handle) {
    (void)handle;
}

#endif
