#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include <onnxruntime/onnxruntime_c_api.h>
#include <opus/opus.h>
#include "ten_vad.h"

#ifndef M_PI
#define M_PI 3.14159265358979323846
#endif

#define BWF_SR_48K              48000
#define BWF_SR_16K              16000
#define BWF_HOP_16K             160
#define BWF_SMART_TURN_SAMPLES  128000
#define BWF_N_FFT               400
#define BWF_N_BINS              201
#define BWF_N_MELS              80
#define BWF_N_FRAMES            800
#define BWF_MAX_SSRCS           64
#define BWF_DECIM_TAPS          23
#define BWF_F0_HIST_CAP         32
#define BWF_MAX_OPUS_BYTES      1180

typedef struct {
    uint32_t ssrc;
    uint8_t active;
    uint64_t last_used_seq;
    OpusDecoder *opus_dec;
    int16_t decim_hist[BWF_DECIM_TAPS - 1];
    ten_vad_handle_t ten_vad;
    float pcm_8s[BWF_SMART_TURN_SAMPLES];
    uint32_t pcm_write_idx;
    uint64_t pcm_total_samples;
    float f0_hist[BWF_F0_HIST_CAP];
    uint32_t f0_count;
    float last_f0_hz;
    float last_f0_slope;
    float last_vad_prob;
    int32_t last_vad_flag;
} BwfSsrcSlot;

typedef struct {
    const OrtApi *ort;
    OrtEnv *env;
    OrtSessionOptions *opts;
    OrtSession *session;
    OrtMemoryInfo *mem_info;
    OpusEncoder *opus_enc;
    float vad_threshold;
    uint64_t use_seq;

    // Precomputed Whisper 80-bin Slaney mel spectrogram & mixed-radix 400-pt FFT tables
    float hann[BWF_N_FFT];
    float mel_fb[BWF_N_MELS * BWF_N_BINS];
    float w25_re[25][25];
    float w25_im[25][25];
    float tw400_re[25][16];
    float tw400_im[25][16];
    float decim_coeff[BWF_DECIM_TAPS];

    // Scratch buffers for Whisper feature extraction
    float linear_pcm[BWF_SMART_TURN_SAMPLES];
    float features[BWF_N_MELS * BWF_N_FRAMES];

    BwfSsrcSlot slots[BWF_MAX_SSRCS];
} BwfTurnCtx;

static double hz_to_mel_slaney(double f) {
    const double f_sp = 200.0 / 3.0;
    const double min_log_hz = 1000.0;
    const double min_log_mel = min_log_hz / f_sp;
    const double logstep = log(6.4) / 27.0;
    if (f >= min_log_hz) {
        return min_log_mel + log(f / min_log_hz) / logstep;
    }
    return f / f_sp;
}

static double mel_to_hz_slaney(double m) {
    const double f_sp = 200.0 / 3.0;
    const double min_log_hz = 1000.0;
    const double min_log_mel = min_log_hz / f_sp;
    const double logstep = log(6.4) / 27.0;
    if (m >= min_log_mel) {
        return min_log_hz * exp(logstep * (m - min_log_mel));
    }
    return f_sp * m;
}

static void init_dsp_tables(BwfTurnCtx *ctx) {
    // Periodic Hann window (matches WhisperFeatureExtractor)
    for (int n = 0; n < BWF_N_FFT; n++) {
        ctx->hann[n] = (float)(0.5 * (1.0 - cos(2.0 * M_PI * (double)n / (double)BWF_N_FFT)));
    }

    // 80-bin Slaney mel filterbank (0..8000 Hz)
    memset(ctx->mel_fb, 0, sizeof(ctx->mel_fb));
    double mel_min = hz_to_mel_slaney(0.0);
    double mel_max = hz_to_mel_slaney(8000.0);
    double mel_pts[BWF_N_MELS + 2];
    for (int i = 0; i < BWF_N_MELS + 2; i++) {
        double m = mel_min + (mel_max - mel_min) * (double)i / (double)(BWF_N_MELS + 1);
        mel_pts[i] = mel_to_hz_slaney(m);
    }
    double fft_freqs[BWF_N_BINS];
    for (int k = 0; k < BWF_N_BINS; k++) {
        fft_freqs[k] = (double)k * (double)BWF_SR_16K / (double)BWF_N_FFT;
    }
    for (int m = 0; m < BWF_N_MELS; m++) {
        double f_left = mel_pts[m];
        double f_center = mel_pts[m + 1];
        double f_right = mel_pts[m + 2];
        double enorm = 2.0 / (f_right - f_left);
        for (int k = 0; k < BWF_N_BINS; k++) {
            double lower = (fft_freqs[k] - f_left) / (f_center - f_left);
            double upper = (f_right - fft_freqs[k]) / (f_right - f_center);
            double w = lower < upper ? lower : upper;
            if (w > 0.0) {
                ctx->mel_fb[m * BWF_N_BINS + k] = (float)(w * enorm);
            }
        }
    }

    // 25-pt DFT matrix + 16x25 twiddles for exact 400-pt FFT
    for (int k = 0; k < 25; k++) {
        for (int n = 0; n < 25; n++) {
            double ang = -2.0 * M_PI * (double)k * (double)n / 25.0;
            ctx->w25_re[k][n] = (float)cos(ang);
            ctx->w25_im[k][n] = (float)sin(ang);
        }
    }
    for (int n2 = 0; n2 < 25; n2++) {
        for (int k1 = 0; k1 < 16; k1++) {
            double ang = -2.0 * M_PI * (double)n2 * (double)k1 / 400.0;
            ctx->tw400_re[n2][k1] = (float)cos(ang);
            ctx->tw400_im[n2][k1] = (float)sin(ang);
        }
    }

    // 23-tap Hamming-windowed sinc low-pass FIR for 48k -> 16k decimation (fc = 0.145)
    const int M = BWF_DECIM_TAPS - 1;
    const double fc = 0.145;
    double sum = 0.0;
    for (int i = 0; i < BWF_DECIM_TAPS; i++) {
        double x = (double)i - 0.5 * (double)M;
        double sinc = (fabs(x) < 1e-9) ? (2.0 * fc) : (sin(2.0 * M_PI * fc * x) / (M_PI * x));
        double win = 0.54 - 0.46 * cos(2.0 * M_PI * (double)i / (double)M);
        double tap = sinc * win;
        ctx->decim_coeff[i] = (float)tap;
        sum += tap;
    }
    for (int i = 0; i < BWF_DECIM_TAPS; i++) {
        ctx->decim_coeff[i] = (float)((double)ctx->decim_coeff[i] / sum);
    }
}

// Radix-2 16-pt complex FFT in-place (decimation in time)
static void fft16_real(const float *in, int stride, float *out_re, float *out_im) {
    static const int bitrev[16] = {0, 8, 4, 12, 2, 10, 6, 14, 1, 9, 5, 13, 3, 11, 7, 15};
    for (int i = 0; i < 16; i++) {
        out_re[i] = in[bitrev[i] * stride];
        out_im[i] = 0.0f;
    }
    for (int size = 2; size <= 16; size <<= 1) {
        int half = size >> 1;
        double step = -2.0 * M_PI / (double)size;
        float wstep_re = (float)cos(step);
        float wstep_im = (float)sin(step);
        for (int start = 0; start < 16; start += size) {
            float w_re = 1.0f;
            float w_im = 0.0f;
            for (int k = 0; k < half; k++) {
                int i0 = start + k;
                int i1 = i0 + half;
                float t_re = w_re * out_re[i1] - w_im * out_im[i1];
                float t_im = w_re * out_im[i1] + w_im * out_re[i1];
                out_re[i1] = out_re[i0] - t_re;
                out_im[i1] = out_im[i0] - t_im;
                out_re[i0] += t_re;
                out_im[i0] += t_im;
                float next_re = w_re * wstep_re - w_im * wstep_im;
                float next_im = w_re * wstep_im + w_im * wstep_re;
                w_re = next_re;
                w_im = next_im;
            }
        }
    }
}

// Mixed-radix 400-pt real FFT (16 x 25) -> 201 power spectrum bins
static void rfft400_power(const BwfTurnCtx *ctx, const float *frame, float *out_pwr) {
    float stage1_re[25][16];
    float stage1_im[25][16];

    for (int n2 = 0; n2 < 25; n2++) {
        fft16_real(&frame[n2], 25, stage1_re[n2], stage1_im[n2]);
        for (int k1 = 0; k1 < 16; k1++) {
            float re = stage1_re[n2][k1];
            float im = stage1_im[n2][k1];
            float tw_r = ctx->tw400_re[n2][k1];
            float tw_i = ctx->tw400_im[n2][k1];
            stage1_re[n2][k1] = re * tw_r - im * tw_i;
            stage1_im[n2][k1] = re * tw_i + im * tw_r;
        }
    }

    for (int k = 0; k < BWF_N_BINS; k++) {
        int k1 = k & 15;
        int k2 = k >> 4;
        float sum_re = 0.0f;
        float sum_im = 0.0f;
        const float *wr = ctx->w25_re[k2];
        const float *wi = ctx->w25_im[k2];
        for (int n2 = 0; n2 < 25; n2++) {
            float r = stage1_re[n2][k1];
            float im = stage1_im[n2][k1];
            sum_re += r * wr[n2] - im * wi[n2];
            sum_im += r * wi[n2] + im * wr[n2];
        }
        out_pwr[k] = sum_re * sum_re + sum_im * sum_im;
    }
}

static void release_ssrc_slot(BwfSsrcSlot *slot) {
    if (slot->opus_dec != NULL) {
        opus_decoder_destroy(slot->opus_dec);
        slot->opus_dec = NULL;
    }
    if (slot->ten_vad != NULL) {
        ten_vad_destroy(&slot->ten_vad);
        slot->ten_vad = NULL;
    }
    memset(slot, 0, sizeof(*slot));
}

static BwfSsrcSlot *get_or_create_slot(BwfTurnCtx *ctx, uint32_t ssrc) {
    int free_idx = -1;
    int lru_idx = 0;
    uint64_t lru_seq = UINT64_MAX;

    for (int i = 0; i < BWF_MAX_SSRCS; i++) {
        if (ctx->slots[i].active) {
            if (ctx->slots[i].ssrc == ssrc) {
                ctx->use_seq += 1ULL;
                ctx->slots[i].last_used_seq = ctx->use_seq;
                return &ctx->slots[i];
            }
            if (ctx->slots[i].last_used_seq < lru_seq) {
                lru_seq = ctx->slots[i].last_used_seq;
                lru_idx = i;
            }
        } else if (free_idx < 0) {
            free_idx = i;
        }
    }

    int idx = (free_idx >= 0) ? free_idx : lru_idx;
    BwfSsrcSlot *slot = &ctx->slots[idx];
    if (slot->active) {
        release_ssrc_slot(slot);
    }

    int opus_err = 0;
    slot->opus_dec = opus_decoder_create(BWF_SR_48K, 1, &opus_err);
    if (opus_err != OPUS_OK || slot->opus_dec == NULL) {
        release_ssrc_slot(slot);
        return NULL;
    }
    if (ten_vad_create(&slot->ten_vad, BWF_HOP_16K, ctx->vad_threshold) != 0 || slot->ten_vad == NULL) {
        release_ssrc_slot(slot);
        return NULL;
    }

    slot->ssrc = ssrc;
    slot->active = 1;
    ctx->use_seq += 1ULL;
    slot->last_used_seq = ctx->use_seq;
    return slot;
}

static const BwfSsrcSlot *find_slot_const(const BwfTurnCtx *ctx, uint32_t ssrc) {
    for (int i = 0; i < BWF_MAX_SSRCS; i++) {
        if (ctx->slots[i].active && ctx->slots[i].ssrc == ssrc) {
            return &ctx->slots[i];
        }
    }
    return NULL;
}

static void update_f0_estimate(BwfSsrcSlot *slot) {
    // Analyze most recent 480 samples (30 ms @ 16 kHz) for pitch period in [53, 200] (80..300 Hz)
    if (slot->pcm_total_samples < 480ULL) {
        return;
    }
    float win[480];
    uint32_t start = (slot->pcm_write_idx + BWF_SMART_TURN_SAMPLES - 480u) % BWF_SMART_TURN_SAMPLES;
    double energy = 0.0;
    for (int i = 0; i < 480; i++) {
        float s = slot->pcm_8s[(start + (uint32_t)i) % BWF_SMART_TURN_SAMPLES];
        win[i] = s;
        energy += (double)s * (double)s;
    }
    if (energy < 1e-4) {
        return;
    }

    int best_lag = 0;
    double best_corr = 0.0;
    for (int lag = 53; lag <= 200; lag++) {
        double num = 0.0;
        double e1 = 0.0;
        double e2 = 0.0;
        int len = 480 - lag;
        for (int i = 0; i < len; i++) {
            double a = (double)win[i];
            double b = (double)win[i + lag];
            num += a * b;
            e1 += a * a;
            e2 += b * b;
        }
        double denom = sqrt(e1 * e2);
        if (denom > 1e-9) {
            double c = num / denom;
            if (c > best_corr) {
                best_corr = c;
                best_lag = lag;
            }
        }
    }

    if (best_lag <= 0 || best_corr < 0.55) {
        return;
    }
    float f0 = (float)BWF_SR_16K / (float)best_lag;
    if (slot->f0_count < BWF_F0_HIST_CAP) {
        slot->f0_hist[slot->f0_count++] = f0;
    } else {
        memmove(&slot->f0_hist[0], &slot->f0_hist[1], (BWF_F0_HIST_CAP - 1) * sizeof(float));
        slot->f0_hist[BWF_F0_HIST_CAP - 1] = f0;
    }
    slot->last_f0_hz = f0;

    if (slot->f0_count >= 3u) {
        // Linear regression slope (Hz/sec assuming 10ms hop steps)
        double n = (double)slot->f0_count;
        double sx = 0.0, sy = 0.0, sxx = 0.0, sxy = 0.0;
        for (uint32_t i = 0; i < slot->f0_count; i++) {
            double x = (double)i * 0.01;
            double y = (double)slot->f0_hist[i];
            sx += x;
            sy += y;
            sxx += x * x;
            sxy += x * y;
        }
        double denom = n * sxx - sx * sx;
        if (fabs(denom) > 1e-9) {
            slot->last_f0_slope = (float)((n * sxy - sx * sy) / denom);
        }
    }
}

uint64_t bwf_turn_ctx_create(const uint8_t *model_path_cstr, float vad_threshold) {
    if (model_path_cstr == NULL || model_path_cstr[0] == '\0') {
        return 0ULL;
    }

    const OrtApiBase *base = OrtGetApiBase();
    if (base == NULL) {
        return 0ULL;
    }
    const OrtApi *ort = base->GetApi(ORT_API_VERSION);
    if (ort == NULL) {
        return 0ULL;
    }

    BwfTurnCtx *ctx = (BwfTurnCtx *)calloc(1, sizeof(BwfTurnCtx));
    if (ctx == NULL) {
        return 0ULL;
    }
    ctx->ort = ort;
    ctx->vad_threshold = (vad_threshold > 0.0f && vad_threshold < 1.0f) ? vad_threshold : 0.5f;
    init_dsp_tables(ctx);

    OrtStatus *st = ort->CreateEnv(ORT_LOGGING_LEVEL_WARNING, "bwf-turn", &ctx->env);
    if (st != NULL) {
        ort->ReleaseStatus(st);
        goto fail;
    }
    st = ort->CreateSessionOptions(&ctx->opts);
    if (st != NULL) {
        ort->ReleaseStatus(st);
        goto fail;
    }
    st = ort->SetIntraOpNumThreads(ctx->opts, 1);
    if (st != NULL) {
        ort->ReleaseStatus(st);
        goto fail;
    }
    st = ort->SetSessionGraphOptimizationLevel(ctx->opts, ORT_ENABLE_ALL);
    if (st != NULL) {
        ort->ReleaseStatus(st);
        goto fail;
    }
    st = ort->CreateSession(ctx->env, (const char *)model_path_cstr, ctx->opts, &ctx->session);
    if (st != NULL) {
        ort->ReleaseStatus(st);
        goto fail;
    }
    st = ort->CreateCpuMemoryInfo(OrtArenaAllocator, OrtMemTypeDefault, &ctx->mem_info);
    if (st != NULL) {
        ort->ReleaseStatus(st);
        goto fail;
    }

    int enc_err = 0;
    ctx->opus_enc = opus_encoder_create(BWF_SR_48K, 1, OPUS_APPLICATION_VOIP, &enc_err);
    if (enc_err != OPUS_OK || ctx->opus_enc == NULL) {
        goto fail;
    }
    (void)opus_encoder_ctl(ctx->opus_enc, OPUS_SET_BITRATE(32000));
    (void)opus_encoder_ctl(ctx->opus_enc, OPUS_SET_INBAND_FEC(1));

    return (uint64_t)(uintptr_t)ctx;

fail:
    if (ctx->opus_enc != NULL) opus_encoder_destroy(ctx->opus_enc);
    if (ctx->mem_info != NULL) ort->ReleaseMemoryInfo(ctx->mem_info);
    if (ctx->session != NULL) ort->ReleaseSession(ctx->session);
    if (ctx->opts != NULL) ort->ReleaseSessionOptions(ctx->opts);
    if (ctx->env != NULL) ort->ReleaseEnv(ctx->env);
    free(ctx);
    return 0ULL;
}

void bwf_turn_ctx_destroy(uint64_t handle) {
    if (handle == 0ULL) {
        return;
    }
    BwfTurnCtx *ctx = (BwfTurnCtx *)(uintptr_t)handle;
    for (int i = 0; i < BWF_MAX_SSRCS; i++) {
        if (ctx->slots[i].active) {
            release_ssrc_slot(&ctx->slots[i]);
        }
    }
    if (ctx->opus_enc != NULL) {
        opus_encoder_destroy(ctx->opus_enc);
    }
    if (ctx->mem_info != NULL) {
        ctx->ort->ReleaseMemoryInfo(ctx->mem_info);
    }
    if (ctx->session != NULL) {
        ctx->ort->ReleaseSession(ctx->session);
    }
    if (ctx->opts != NULL) {
        ctx->ort->ReleaseSessionOptions(ctx->opts);
    }
    if (ctx->env != NULL) {
        ctx->ort->ReleaseEnv(ctx->env);
    }
    free(ctx);
}

int32_t bwf_turn_opus_decode_16k(
    uint64_t handle,
    uint32_t ssrc,
    const uint8_t *opus_pkt,
    uint32_t opus_len,
    int16_t *out_pcm_16k,
    uint32_t out_cap_samples
) {
    if (handle == 0ULL || opus_pkt == NULL || opus_len == 0u || out_pcm_16k == NULL) {
        return -1;
    }
    BwfTurnCtx *ctx = (BwfTurnCtx *)(uintptr_t)handle;
    BwfSsrcSlot *slot = get_or_create_slot(ctx, ssrc);
    if (slot == NULL || slot->opus_dec == NULL) {
        return -1;
    }

    int16_t pcm48k[2880];
    int n48 = opus_decode(slot->opus_dec, opus_pkt, (opus_int32)opus_len, pcm48k, 2880, 0);
    if (n48 <= 0) {
        return -1;
    }
    int n16 = n48 / 3;
    if ((uint32_t)n16 > out_cap_samples) {
        return -1;
    }

    // Anti-aliased 3:1 FIR decimation (48 kHz -> 16 kHz) preserving tap history across frames
    const int hist_len = BWF_DECIM_TAPS - 1;
    int16_t work[22 + 2880];
    memcpy(work, slot->decim_hist, (size_t)hist_len * sizeof(int16_t));
    memcpy(&work[hist_len], pcm48k, (size_t)n48 * sizeof(int16_t));

    for (int i = 0; i < n16; i++) {
        int center = i * 3 + hist_len;
        float acc = 0.0f;
        for (int t = 0; t < BWF_DECIM_TAPS; t++) {
            acc += ctx->decim_coeff[t] * (float)work[center - t];
        }
        if (acc > 32767.0f) acc = 32767.0f;
        if (acc < -32768.0f) acc = -32768.0f;
        out_pcm_16k[i] = (int16_t)lrintf(acc);
    }

    if (n48 >= hist_len) {
        memcpy(slot->decim_hist, &pcm48k[n48 - hist_len], (size_t)hist_len * sizeof(int16_t));
    } else {
        memcpy(slot->decim_hist, &work[n48], (size_t)hist_len * sizeof(int16_t));
    }

    return n16;
}

int32_t bwf_turn_opus_encode_48k(
    uint64_t handle,
    const int16_t *pcm_48k,
    uint32_t frame_samples,
    uint8_t *out_opus,
    uint32_t out_cap_bytes
) {
    if (handle == 0ULL || pcm_48k == NULL || out_opus == NULL || out_cap_bytes == 0u) {
        return -1;
    }
    BwfTurnCtx *ctx = (BwfTurnCtx *)(uintptr_t)handle;
    if (ctx->opus_enc == NULL) {
        return -1;
    }
    uint32_t max_bytes = out_cap_bytes > BWF_MAX_OPUS_BYTES ? BWF_MAX_OPUS_BYTES : out_cap_bytes;
    int encoded = opus_encode(ctx->opus_enc, pcm_48k, (int)frame_samples, out_opus, (opus_int32)max_bytes);
    return encoded > 0 ? encoded : -1;
}

int32_t bwf_ten_vad_step(
    uint64_t handle,
    uint32_t ssrc,
    const int16_t *pcm_16k,
    uint32_t samples,
    float *out_prob,
    int32_t *out_flag
) {
    if (handle == 0ULL || pcm_16k == NULL || samples == 0u || out_prob == NULL || out_flag == NULL) {
        return -1;
    }
    BwfTurnCtx *ctx = (BwfTurnCtx *)(uintptr_t)handle;
    BwfSsrcSlot *slot = get_or_create_slot(ctx, ssrc);
    if (slot == NULL || slot->ten_vad == NULL) {
        return -1;
    }

    // Push normalized [-1.0, 1.0] samples into the 8-second 16 kHz rolling ring
    for (uint32_t i = 0; i < samples; i++) {
        slot->pcm_8s[slot->pcm_write_idx] = (float)pcm_16k[i] / 32768.0f;
        slot->pcm_write_idx = (slot->pcm_write_idx + 1u) % BWF_SMART_TURN_SAMPLES;
    }
    slot->pcm_total_samples += (uint64_t)samples;

    float max_prob = 0.0f;
    int any_flag = 0;
    uint32_t hops = samples / BWF_HOP_16K;

    for (uint32_t h = 0; h < hops; h++) {
        float p = 0.0f;
        int flag = 0;
        int rc = ten_vad_process(slot->ten_vad, &pcm_16k[h * BWF_HOP_16K], BWF_HOP_16K, &p, &flag);
        if (rc != 0) {
            return -1;
        }
        if (p > max_prob) {
            max_prob = p;
        }
        if (flag != 0) {
            any_flag = 1;
        }
    }

    // Handle trailing partial hop if caller passed non-multiple of 160 samples
    uint32_t rem = samples % BWF_HOP_16K;
    if (rem > 0u) {
        int16_t padded[BWF_HOP_16K];
        memset(padded, 0, sizeof(padded));
        memcpy(padded, &pcm_16k[hops * BWF_HOP_16K], (size_t)rem * sizeof(int16_t));
        float p = 0.0f;
        int flag = 0;
        if (ten_vad_process(slot->ten_vad, padded, BWF_HOP_16K, &p, &flag) == 0) {
            if (p > max_prob) max_prob = p;
            if (flag != 0) any_flag = 1;
        }
    }

    slot->last_vad_prob = max_prob;
    slot->last_vad_flag = any_flag;
    if (any_flag != 0 || max_prob >= 0.35f) {
        update_f0_estimate(slot);
    }

    *out_prob = max_prob;
    *out_flag = any_flag;
    return 0;
}

int32_t bwf_smart_turn_eval(
    uint64_t handle,
    uint32_t ssrc,
    float *out_turn_prob,
    float *out_f0_slope
) {
    if (handle == 0ULL || out_turn_prob == NULL || out_f0_slope == NULL) {
        return -1;
    }
    BwfTurnCtx *ctx = (BwfTurnCtx *)(uintptr_t)handle;
    if (ctx->session == NULL) {
        return -1;
    }
    BwfSsrcSlot *slot = get_or_create_slot(ctx, ssrc);
    if (slot == NULL) {
        return -1;
    }

    // Linearize rolling 8s buffer (zeros at start when < 8s accumulated, matching smart-turn)
    if (slot->pcm_total_samples < BWF_SMART_TURN_SAMPLES) {
        uint32_t have = (uint32_t)slot->pcm_total_samples;
        uint32_t pad = BWF_SMART_TURN_SAMPLES - have;
        memset(ctx->linear_pcm, 0, (size_t)pad * sizeof(float));
        if (have > 0u) {
            memcpy(&ctx->linear_pcm[pad], slot->pcm_8s, (size_t)have * sizeof(float));
        }
    } else {
        uint32_t tail_len = BWF_SMART_TURN_SAMPLES - slot->pcm_write_idx;
        if (tail_len > 0u) {
            memcpy(ctx->linear_pcm, &slot->pcm_8s[slot->pcm_write_idx], (size_t)tail_len * sizeof(float));
        }
        if (slot->pcm_write_idx > 0u) {
            memcpy(&ctx->linear_pcm[tail_len], slot->pcm_8s, (size_t)slot->pcm_write_idx * sizeof(float));
        }
    }

    // Compute Whisper 80-bin log-mel spectrogram [1, 80, 800]
    float global_max = -1e30f;
    float frame[BWF_N_FFT];
    float pwr[BWF_N_BINS];

    for (int t = 0; t < BWF_N_FRAMES; t++) {
        int center = t * BWF_HOP_16K;
        for (int n = 0; n < BWF_N_FFT; n++) {
            int idx = center + n - (BWF_N_FFT / 2);
            if (idx < 0) idx = -idx;
            if (idx >= BWF_SMART_TURN_SAMPLES) idx = 2 * BWF_SMART_TURN_SAMPLES - 2 - idx;
            frame[n] = ctx->linear_pcm[idx] * ctx->hann[n];
        }
        rfft400_power(ctx, frame, pwr);
        for (int m = 0; m < BWF_N_MELS; m++) {
            const float *fb = &ctx->mel_fb[m * BWF_N_BINS];
            float s = 0.0f;
            for (int k = 0; k < BWF_N_BINS; k++) {
                s += fb[k] * pwr[k];
            }
            if (s < 1e-10f) s = 1e-10f;
            float ls = log10f(s);
            ctx->features[m * BWF_N_FRAMES + t] = ls;
            if (ls > global_max) {
                global_max = ls;
            }
        }
    }

    float clamp_min = global_max - 8.0f;
    for (int i = 0; i < BWF_N_MELS * BWF_N_FRAMES; i++) {
        float v = ctx->features[i];
        if (v < clamp_min) v = clamp_min;
        ctx->features[i] = (v + 4.0f) / 4.0f;
    }

    int64_t in_dims[3] = {1, BWF_N_MELS, BWF_N_FRAMES};
    OrtValue *in_tensor = NULL;
    OrtValue *out_tensor = NULL;
    const char *in_names[1] = {"input_features"};
    const char *out_names[1] = {"logits"};

    OrtStatus *st = ctx->ort->CreateTensorWithDataAsOrtValue(
        ctx->mem_info,
        ctx->features,
        (size_t)(BWF_N_MELS * BWF_N_FRAMES) * sizeof(float),
        in_dims,
        3,
        ONNX_TENSOR_ELEMENT_DATA_TYPE_FLOAT,
        &in_tensor
    );
    if (st != NULL) {
        ctx->ort->ReleaseStatus(st);
        return -1;
    }

    st = ctx->ort->Run(
        ctx->session,
        NULL,
        in_names,
        (const OrtValue *const *)&in_tensor,
        1,
        out_names,
        1,
        &out_tensor
    );
    if (st != NULL) {
        ctx->ort->ReleaseStatus(st);
        ctx->ort->ReleaseValue(in_tensor);
        return -1;
    }

    float *out_data = NULL;
    st = ctx->ort->GetTensorMutableData(out_tensor, (void **)&out_data);
    if (st != NULL || out_data == NULL) {
        if (st != NULL) ctx->ort->ReleaseStatus(st);
        ctx->ort->ReleaseValue(in_tensor);
        ctx->ort->ReleaseValue(out_tensor);
        return -1;
    }

    float prob = out_data[0];
    if (!isfinite(prob)) prob = 0.5f;
    if (prob < 0.0f) prob = 0.0f;
    if (prob > 1.0f) prob = 1.0f;

    ctx->ort->ReleaseValue(in_tensor);
    ctx->ort->ReleaseValue(out_tensor);

    *out_turn_prob = prob;
    *out_f0_slope = slot->last_f0_slope;
    return 0;
}

int32_t bwf_muvap_score(
    uint64_t handle,
    uint32_t ssrc,
    uint8_t role_u8,
    float overlap_ratio_f32,
    float f0_slope_f32,
    uint32_t pause_ms_u32,
    float smart_turn_prob_f32,
    float *out_yield_prob_f32
) {
    if (out_yield_prob_f32 == NULL) {
        return -1;
    }

    float slope = f0_slope_f32;
    if (handle != 0ULL && (!isfinite(slope) || fabsf(slope) < 1e-6f)) {
        const BwfSsrcSlot *slot = find_slot_const((const BwfTurnCtx *)(uintptr_t)handle, ssrc);
        if (slot != NULL && isfinite(slot->last_f0_slope)) {
            slope = slot->last_f0_slope;
        }
    }
    if (!isfinite(slope)) {
        slope = 0.0f;
    }

    float st = smart_turn_prob_f32;
    if (!isfinite(st)) st = 0.5f;
    if (st < 0.01f) st = 0.01f;
    if (st > 0.99f) st = 0.99f;
    float logit = logf(st / (1.0f - st));

    // Role-relative bias (MuVAP arXiv:2606.16731):
    // 0=peer, 1=active_floor_holder (stronger hold bias), 2=addressed_speaker (clean yield), 3=bystander
    float role_bias = 0.0f;
    if (role_u8 == 1u) {
        role_bias = -0.35f;
    } else if (role_u8 == 2u) {
        role_bias = 0.30f;
    } else if (role_u8 == 3u) {
        role_bias = -0.25f;
    }

    // Falling pitch (negative slope) signals yield; rising pitch signals continuation/question hold
    float clamped_slope = slope;
    if (clamped_slope > 150.0f) clamped_slope = 150.0f;
    if (clamped_slope < -150.0f) clamped_slope = -150.0f;
    float prosody_term = -0.008f * clamped_slope;

    // Pause duration reinforces turn yield; multi-human overlap suppresses AI floor entry
    float capped_pause = pause_ms_u32 > 1000u ? 1000.0f : (float)pause_ms_u32;
    float pause_term = 0.0035f * capped_pause;

    float overlap = overlap_ratio_f32;
    if (!isfinite(overlap)) overlap = 0.0f;
    if (overlap < 0.0f) overlap = 0.0f;
    if (overlap > 1.0f) overlap = 1.0f;
    float overlap_term = -1.6f * overlap;

    float combined = 0.85f * logit + role_bias + prosody_term + pause_term + overlap_term;
    float yield_prob = 1.0f / (1.0f + expf(-combined));
    if (!isfinite(yield_prob)) yield_prob = 0.5f;
    if (yield_prob < 0.0f) yield_prob = 0.0f;
    if (yield_prob > 1.0f) yield_prob = 1.0f;

    *out_yield_prob_f32 = yield_prob;
    return 0;
}

int32_t bwf_turn_get_f0_slope(
    uint64_t handle,
    uint32_t ssrc,
    float *out_f0_hz,
    float *out_f0_slope
) {
    if (handle == 0ULL || out_f0_hz == NULL || out_f0_slope == NULL) {
        return -1;
    }
    const BwfSsrcSlot *slot = find_slot_const((const BwfTurnCtx *)(uintptr_t)handle, ssrc);
    if (slot == NULL) {
        *out_f0_hz = 0.0f;
        *out_f0_slope = 0.0f;
        return -1;
    }
    *out_f0_hz = slot->last_f0_hz;
    *out_f0_slope = slot->last_f0_slope;
    return 0;
}
