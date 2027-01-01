/* Streaming GTCRN (523 KB MIT ONNX) neural speech enhancement for 48 kHz mono 20 ms frames.
 * Dynamically loads libonnxruntime via dlopen so builds have zero link-time ORT requirement
 * and gracefully fall back to pass-through if ORT or the model file is unavailable. */

#include <math.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#if !defined(_WIN32)
#include <dlfcn.h>
#include <unistd.h>
#endif

#if __has_include(<onnxruntime/onnxruntime_c_api.h>)
#include <onnxruntime/onnxruntime_c_api.h>
#define BWF_HAS_ORT_HEADER 1
#elif __has_include("../../../../services/voice/.models/onnxruntime/onnxruntime_c_api.h")
#include "../../../../services/voice/.models/onnxruntime/onnxruntime_c_api.h"
#define BWF_HAS_ORT_HEADER 1
#elif __has_include("../../../services/voice/.models/onnxruntime/onnxruntime_c_api.h")
#include "../../../services/voice/.models/onnxruntime/onnxruntime_c_api.h"
#define BWF_HAS_ORT_HEADER 1
#else
#define BWF_HAS_ORT_HEADER 0
#endif

#ifndef M_PI
#define M_PI 3.14159265358979323846
#endif

#if BWF_HAS_ORT_HEADER && !defined(_WIN32)

#define GTCRN_NFFT 512
#define GTCRN_HOP 256
#define GTCRN_BINS 257
#define GTCRN_FRAME_48K 960
#define GTCRN_FRAME_16K 320

#define GTCRN_CONV_LEN (2 * 1 * 16 * 16 * 33)
#define GTCRN_TRA_LEN  (2 * 3 * 1 * 1 * 16)
#define GTCRN_INTER_LEN (2 * 1 * 33 * 16)

typedef struct {
    float b0, b1, b2, a1, a2;
    float z1, z2;
} BwfBiquadF32;

static void biquad_lpf_7200(BwfBiquadF32 *bq, float q) {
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

static inline float biquad_step(BwfBiquadF32 *bq, float x) {
    float y = bq->b0 * x + bq->z1;
    bq->z1 = bq->b1 * x - bq->a1 * y + bq->z2;
    bq->z2 = bq->b2 * x - bq->a2 * y;
    return y;
}

typedef struct {
    void *ort_dl;
    const OrtApi *api;
    OrtEnv *env;
    OrtSessionOptions *opts;
    OrtSession *session;
    OrtMemoryInfo *mem_info;

    float win[GTCRN_NFFT];
    float fft_cos[GTCRN_NFFT / 2];
    float fft_sin[GTCRN_NFFT / 2];

    /* 48k -> 16k decimation and 16k -> 48k interpolation LPF cascades */
    BwfBiquadF32 dec_lp1, dec_lp2;
    BwfBiquadF32 int_lp1, int_lp2;
    float prev_up_16k;

    /* 16 kHz streaming STFT queues (capacity 1024) */
    float in_q[1024];
    uint32_t in_q_len;
    float out_q[1024];
    uint32_t out_q_len;

    float stft_in[GTCRN_NFFT];
    float ola_tail[GTCRN_HOP];

    /* Pre-allocated ORT tensor backing buffers */
    float mix_buf[GTCRN_BINS * 2];
    float conv_cache[GTCRN_CONV_LEN];
    float tra_cache[GTCRN_TRA_LEN];
    float inter_cache[GTCRN_INTER_LEN];

    float enh_buf[GTCRN_BINS * 2];
    float conv_out[GTCRN_CONV_LEN];
    float tra_out[GTCRN_TRA_LEN];
    float inter_out[GTCRN_INTER_LEN];

    float smooth_hi_gain;
} BwfGtcrnCtx;

static void gtcrn_fft512(const BwfGtcrnCtx *ctx, float *re, float *im, int inverse) {
    /* Bit-reversal permutation */
    int j = 0;
    for (int i = 1; i < GTCRN_NFFT; i++) {
        int bit = GTCRN_NFFT >> 1;
        while (j & bit) {
            j ^= bit;
            bit >>= 1;
        }
        j ^= bit;
        if (i < j) {
            float tr = re[i]; re[i] = re[j]; re[j] = tr;
            float ti = im[i]; im[i] = im[j]; im[j] = ti;
        }
    }
    /* Cooley-Tukey radix-2 */
    for (int len = 2; len <= GTCRN_NFFT; len <<= 1) {
        int half = len >> 1;
        int step = GTCRN_NFFT / len;
        for (int i = 0; i < GTCRN_NFFT; i += len) {
            for (int k = 0; k < half; k++) {
                int tw = k * step;
                float wr = ctx->fft_cos[tw];
                float wi = inverse ? ctx->fft_sin[tw] : -ctx->fft_sin[tw];
                int u = i + k;
                int v = u + half;
                float vr = re[v] * wr - im[v] * wi;
                float vi = re[v] * wi + im[v] * wr;
                re[v] = re[u] - vr;
                im[v] = im[u] - vi;
                re[u] = re[u] + vr;
                im[u] = im[u] + vi;
            }
        }
    }
    if (inverse) {
        const float inv_n = 1.0f / (float)GTCRN_NFFT;
        for (int i = 0; i < GTCRN_NFFT; i++) {
            re[i] *= inv_n;
            im[i] *= inv_n;
        }
    }
}

static void *open_ort_library(void) {
    const char *env_p = getenv("BWF_ORT_LIB_PATH");
    if (env_p && env_p[0] != '\0') {
        void *h = dlopen(env_p, RTLD_LAZY | RTLD_LOCAL);
        if (h) return h;
    }
    const char *candidates[] = {
        "../../../services/voice/.models/libonnxruntime.so",
        "services/voice/.models/libonnxruntime.so",
        "libonnxruntime.so.1",
        "libonnxruntime.so",
        "libonnxruntime.dylib",
        "/opt/homebrew/lib/libonnxruntime.dylib",
        "/usr/local/lib/libonnxruntime.dylib",
    };
    for (size_t i = 0; i < sizeof(candidates) / sizeof(candidates[0]); i++) {
        void *h = dlopen(candidates[i], RTLD_LAZY | RTLD_LOCAL);
        if (h) return h;
    }
    return NULL;
}

static int gtcrn_run_hop(BwfGtcrnCtx *ctx, const float *hop256, float *out256) {
    memmove(ctx->stft_in, ctx->stft_in + GTCRN_HOP, GTCRN_HOP * sizeof(float));
    memcpy(ctx->stft_in + GTCRN_HOP, hop256, GTCRN_HOP * sizeof(float));

    float re[GTCRN_NFFT];
    float im[GTCRN_NFFT];
    for (int i = 0; i < GTCRN_NFFT; i++) {
        re[i] = ctx->stft_in[i] * ctx->win[i];
        im[i] = 0.0f;
    }
    gtcrn_fft512(ctx, re, im, 0);

    for (int k = 0; k < GTCRN_BINS; k++) {
        ctx->mix_buf[k * 2] = re[k];
        ctx->mix_buf[k * 2 + 1] = im[k];
    }

    const OrtApi *api = ctx->api;
    const int64_t mix_shape[4] = {1, GTCRN_BINS, 1, 2};
    const int64_t conv_shape[5] = {2, 1, 16, 16, 33};
    const int64_t tra_shape[5] = {2, 3, 1, 1, 16};
    const int64_t inter_shape[4] = {2, 1, 33, 16};

    OrtValue *in_vals[4] = {NULL, NULL, NULL, NULL};
    OrtValue *out_vals[4] = {NULL, NULL, NULL, NULL};
    OrtStatus *st = NULL;

    st = api->CreateTensorWithDataAsOrtValue(ctx->mem_info, ctx->mix_buf, sizeof(ctx->mix_buf), mix_shape, 4, ONNX_TENSOR_ELEMENT_DATA_TYPE_FLOAT, &in_vals[0]);
    if (st) goto fail;
    st = api->CreateTensorWithDataAsOrtValue(ctx->mem_info, ctx->conv_cache, sizeof(ctx->conv_cache), conv_shape, 5, ONNX_TENSOR_ELEMENT_DATA_TYPE_FLOAT, &in_vals[1]);
    if (st) goto fail;
    st = api->CreateTensorWithDataAsOrtValue(ctx->mem_info, ctx->tra_cache, sizeof(ctx->tra_cache), tra_shape, 5, ONNX_TENSOR_ELEMENT_DATA_TYPE_FLOAT, &in_vals[2]);
    if (st) goto fail;
    st = api->CreateTensorWithDataAsOrtValue(ctx->mem_info, ctx->inter_cache, sizeof(ctx->inter_cache), inter_shape, 4, ONNX_TENSOR_ELEMENT_DATA_TYPE_FLOAT, &in_vals[3]);
    if (st) goto fail;

    st = api->CreateTensorWithDataAsOrtValue(ctx->mem_info, ctx->enh_buf, sizeof(ctx->enh_buf), mix_shape, 4, ONNX_TENSOR_ELEMENT_DATA_TYPE_FLOAT, &out_vals[0]);
    if (st) goto fail;
    st = api->CreateTensorWithDataAsOrtValue(ctx->mem_info, ctx->conv_out, sizeof(ctx->conv_out), conv_shape, 5, ONNX_TENSOR_ELEMENT_DATA_TYPE_FLOAT, &out_vals[1]);
    if (st) goto fail;
    st = api->CreateTensorWithDataAsOrtValue(ctx->mem_info, ctx->tra_out, sizeof(ctx->tra_out), tra_shape, 5, ONNX_TENSOR_ELEMENT_DATA_TYPE_FLOAT, &out_vals[2]);
    if (st) goto fail;
    st = api->CreateTensorWithDataAsOrtValue(ctx->mem_info, ctx->inter_out, sizeof(ctx->inter_out), inter_shape, 4, ONNX_TENSOR_ELEMENT_DATA_TYPE_FLOAT, &out_vals[3]);
    if (st) goto fail;

    static const char *in_names[4] = {"mix", "conv_cache", "tra_cache", "inter_cache"};
    static const char *out_names[4] = {"enh", "conv_cache_out", "tra_cache_out", "inter_cache_out"};

    st = api->Run(ctx->session, NULL, in_names, (const OrtValue *const *)in_vals, 4, out_names, 4, out_vals);
    if (st) goto fail;

    memcpy(ctx->conv_cache, ctx->conv_out, sizeof(ctx->conv_cache));
    memcpy(ctx->tra_cache, ctx->tra_out, sizeof(ctx->tra_cache));
    memcpy(ctx->inter_cache, ctx->inter_out, sizeof(ctx->inter_cache));

    for (int i = 0; i < 4; i++) {
        api->ReleaseValue(in_vals[i]);
        api->ReleaseValue(out_vals[i]);
    }

    /* Hermitian symmetric spectrum for 512-pt iFFT */
    for (int k = 0; k < GTCRN_BINS; k++) {
        re[k] = ctx->enh_buf[k * 2];
        im[k] = ctx->enh_buf[k * 2 + 1];
    }
    for (int k = 1; k < GTCRN_NFFT / 2; k++) {
        re[GTCRN_NFFT - k] = re[k];
        im[GTCRN_NFFT - k] = -im[k];
    }
    gtcrn_fft512(ctx, re, im, 1);

    for (int i = 0; i < GTCRN_HOP; i++) {
        out256[i] = ctx->ola_tail[i] + re[i] * ctx->win[i];
        ctx->ola_tail[i] = re[GTCRN_HOP + i] * ctx->win[GTCRN_HOP + i];
    }
    return 0;

fail:
    if (st) api->ReleaseStatus(st);
    for (int i = 0; i < 4; i++) {
        if (in_vals[i]) api->ReleaseValue(in_vals[i]);
        if (out_vals[i]) api->ReleaseValue(out_vals[i]);
    }
    return -1;
}

uint64_t bwf_gtcrn_create(const uint8_t *model_path_bytes, uint64_t model_path_len) {
    char path_buf[1024];
    path_buf[0] = '\0';
    if (model_path_bytes != NULL && model_path_len > 0 && model_path_len < sizeof(path_buf)) {
        memcpy(path_buf, model_path_bytes, (size_t)model_path_len);
        path_buf[model_path_len] = '\0';
    } else {
        const char *env_m = getenv("BWF_GTCRN_MODEL_PATH");
        if (env_m && env_m[0] != '\0' && strlen(env_m) < sizeof(path_buf)) {
            strcpy(path_buf, env_m);
        } else {
            const char *bundled[] = {
                "assets/gtcrn_simple.onnx",
                "packages/voice/client/assets/gtcrn_simple.onnx",
                "../client/assets/gtcrn_simple.onnx",
                "../voice/client/assets/gtcrn_simple.onnx",
            };
            for (size_t i = 0; i < sizeof(bundled) / sizeof(bundled[0]); i++) {
                if (access(bundled[i], R_OK) == 0) {
                    strcpy(path_buf, bundled[i]);
                    break;
                }
            }
        }
    }
    if (path_buf[0] == '\0') {
        return 0;
    }

    void *dl = open_ort_library();
    if (!dl) return 0;

    typedef const OrtApiBase *(*OrtGetApiBaseFn)(void);
    OrtGetApiBaseFn get_base = (OrtGetApiBaseFn)dlsym(dl, "OrtGetApiBase");
    if (!get_base) {
        dlclose(dl);
        return 0;
    }
    const OrtApiBase *base = get_base();
    if (!base) {
        dlclose(dl);
        return 0;
    }
    const OrtApi *api = base->GetApi(ORT_API_VERSION);
    if (!api) {
        dlclose(dl);
        return 0;
    }

    BwfGtcrnCtx *ctx = (BwfGtcrnCtx *)calloc(1, sizeof(BwfGtcrnCtx));
    if (!ctx) {
        dlclose(dl);
        return 0;
    }
    ctx->ort_dl = dl;
    ctx->api = api;

    OrtStatus *st = api->CreateEnv(ORT_LOGGING_LEVEL_ERROR, "bwf_gtcrn", &ctx->env);
    if (st) goto fail;
    st = api->CreateSessionOptions(&ctx->opts);
    if (st) goto fail;
    st = api->SetIntraOpNumThreads(ctx->opts, 1);
    if (st) goto fail;
    st = api->SetInterOpNumThreads(ctx->opts, 1);
    if (st) goto fail;
    st = api->SetSessionGraphOptimizationLevel(ctx->opts, ORT_ENABLE_ALL);
    if (st) goto fail;
    st = api->CreateSession(ctx->env, path_buf, ctx->opts, &ctx->session);
    if (st) goto fail;
    st = api->CreateCpuMemoryInfo(OrtArenaAllocator, OrtMemTypeDefault, &ctx->mem_info);
    if (st) goto fail;

    /* Precompute sqrt-Hann window and FFT twiddle tables */
    for (int i = 0; i < GTCRN_NFFT; i++) {
        double h = 0.5 * (1.0 - cos(2.0 * M_PI * (double)i / (double)GTCRN_NFFT));
        ctx->win[i] = (float)sqrt(h);
    }
    for (int k = 0; k < GTCRN_NFFT / 2; k++) {
        double ang = 2.0 * M_PI * (double)k / (double)GTCRN_NFFT;
        ctx->fft_cos[k] = (float)cos(ang);
        ctx->fft_sin[k] = (float)sin(ang);
    }
    biquad_lpf_7200(&ctx->dec_lp1, 0.5411961f);
    biquad_lpf_7200(&ctx->dec_lp2, 1.3065630f);
    biquad_lpf_7200(&ctx->int_lp1, 0.5411961f);
    biquad_lpf_7200(&ctx->int_lp2, 1.3065630f);
    ctx->smooth_hi_gain = 0.0f;

    /* Exact minimum zero-underflow priming: 192 samples (12 ms) aligns 320-sample (20 ms) pulls with 256-sample (16 ms) hops */
    ctx->out_q_len = 192;
    return (uint64_t)(uintptr_t)ctx;

fail:
    if (st) api->ReleaseStatus(st);
    if (ctx->mem_info) api->ReleaseMemoryInfo(ctx->mem_info);
    if (ctx->session) api->ReleaseSession(ctx->session);
    if (ctx->opts) api->ReleaseSessionOptions(ctx->opts);
    if (ctx->env) api->ReleaseEnv(ctx->env);
    dlclose(dl);
    free(ctx);
    return 0;
}

int32_t bwf_gtcrn_process_20ms(
    uint64_t handle,
    const int16_t *in_48k,
    int16_t *out_48k
) {
    if (handle == 0 || in_48k == NULL || out_48k == NULL) {
        if (in_48k != NULL && out_48k != NULL) {
            memcpy(out_48k, in_48k, GTCRN_FRAME_48K * sizeof(int16_t));
        }
        return -1;
    }
    BwfGtcrnCtx *ctx = (BwfGtcrnCtx *)(uintptr_t)handle;

    /* 1. Low-pass filter & decimate 48 kHz (960) -> 16 kHz (320); save high-band residual (8..24 kHz) */
    float hi_band[GTCRN_FRAME_48K];
    float in_16k[GTCRN_FRAME_16K];
    float in_16k_sq = 0.0f;
    for (int i = 0; i < GTCRN_FRAME_48K; i++) {
        float x = (float)in_48k[i] * (1.0f / 32768.0f);
        float lp = biquad_step(&ctx->dec_lp2, biquad_step(&ctx->dec_lp1, x));
        hi_band[i] = x - lp;
        if ((i % 3) == 0) {
            in_16k[i / 3] = lp;
            in_16k_sq += lp * lp;
        }
    }

    /* 2. Push 320 samples into 16 kHz input queue and run as many 256-sample GTCRN hops as ready */
    memcpy(ctx->in_q + ctx->in_q_len, in_16k, GTCRN_FRAME_16K * sizeof(float));
    ctx->in_q_len += GTCRN_FRAME_16K;

    while (ctx->in_q_len >= GTCRN_HOP && ctx->out_q_len + GTCRN_HOP <= 1024) {
        float enh_hop[GTCRN_HOP];
        if (gtcrn_run_hop(ctx, ctx->in_q, enh_hop) != 0) {
            memcpy(out_48k, in_48k, GTCRN_FRAME_48K * sizeof(int16_t));
            return -1;
        }
        memcpy(ctx->out_q + ctx->out_q_len, enh_hop, GTCRN_HOP * sizeof(float));
        ctx->out_q_len += GTCRN_HOP;
        ctx->in_q_len -= GTCRN_HOP;
        if (ctx->in_q_len > 0) {
            memmove(ctx->in_q, ctx->in_q + GTCRN_HOP, ctx->in_q_len * sizeof(float));
        }
    }

    /* 3. Pull 320 enhanced 16 kHz samples and upsample back to 48 kHz (960) */
    float out_16k[GTCRN_FRAME_16K];
    float out_16k_sq = 0.0f;
    if (ctx->out_q_len >= GTCRN_FRAME_16K) {
        memcpy(out_16k, ctx->out_q, GTCRN_FRAME_16K * sizeof(float));
        ctx->out_q_len -= GTCRN_FRAME_16K;
        if (ctx->out_q_len > 0) {
            memmove(ctx->out_q, ctx->out_q + GTCRN_FRAME_16K, ctx->out_q_len * sizeof(float));
        }
    } else {
        memset(out_16k, 0, sizeof(out_16k));
    }
    for (int i = 0; i < GTCRN_FRAME_16K; i++) {
        out_16k_sq += out_16k[i] * out_16k[i];
    }

    /* Speech-retention ratio gates the 8..24 kHz air band (only preserves crispness on clean voice) */
    float in_rms = sqrtf(in_16k_sq / (float)GTCRN_FRAME_16K + 1e-10f);
    float out_rms = sqrtf(out_16k_sq / (float)GTCRN_FRAME_16K + 1e-10f);
    float ratio = out_rms / (in_rms + 1e-6f);
    if (ratio > 1.0f) ratio = 1.0f;
    float target_hi = (out_rms > 0.008f) ? (ratio * ratio * 0.55f) : 0.0f;
    ctx->smooth_hi_gain = ctx->smooth_hi_gain * 0.7f + target_hi * 0.3f;

    for (int i = 0; i < GTCRN_FRAME_16K; i++) {
        float y0 = ctx->prev_up_16k;
        float y1 = out_16k[i];
        ctx->prev_up_16k = y1;
        float s0 = y0 * (2.0f / 3.0f) + y1 * (1.0f / 3.0f);
        float s1 = y0 * (1.0f / 3.0f) + y1 * (2.0f / 3.0f);
        float s2 = y1;
        float u[3] = {
            biquad_step(&ctx->int_lp2, biquad_step(&ctx->int_lp1, s0)),
            biquad_step(&ctx->int_lp2, biquad_step(&ctx->int_lp1, s1)),
            biquad_step(&ctx->int_lp2, biquad_step(&ctx->int_lp1, s2)),
        };
        for (int k = 0; k < 3; k++) {
            int idx = i * 3 + k;
            float mixed = u[k] + hi_band[idx] * ctx->smooth_hi_gain;
            float scaled = mixed * 32768.0f;
            if (scaled > 32767.0f) scaled = 32767.0f;
            if (scaled < -32768.0f) scaled = -32768.0f;
            out_48k[idx] = (int16_t)lrintf(scaled);
        }
    }
    return 0;
}

void bwf_gtcrn_destroy(uint64_t handle) {
    if (handle == 0) return;
    BwfGtcrnCtx *ctx = (BwfGtcrnCtx *)(uintptr_t)handle;
    const OrtApi *api = ctx->api;
    if (ctx->mem_info) api->ReleaseMemoryInfo(ctx->mem_info);
    if (ctx->session) api->ReleaseSession(ctx->session);
    if (ctx->opts) api->ReleaseSessionOptions(ctx->opts);
    if (ctx->env) api->ReleaseEnv(ctx->env);
    if (ctx->ort_dl) dlclose(ctx->ort_dl);
    free(ctx);
}

#else

uint64_t bwf_gtcrn_create(const uint8_t *model_path_bytes, uint64_t model_path_len) {
    (void)model_path_bytes;
    (void)model_path_len;
    return 0;
}

int32_t bwf_gtcrn_process_20ms(uint64_t handle, const int16_t *in_48k, int16_t *out_48k) {
    (void)handle;
    if (in_48k != NULL && out_48k != NULL) {
        memcpy(out_48k, in_48k, 960 * sizeof(int16_t));
    }
    return -1;
}

void bwf_gtcrn_destroy(uint64_t handle) {
    (void)handle;
}

#endif
