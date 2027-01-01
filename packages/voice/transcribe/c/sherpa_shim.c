#include <stdint.h>
#include <stddef.h>
#include <stdlib.h>
#include <string.h>

#include "sherpa-onnx/c-api/c-api.h"
#include "onnxruntime_c_api.h"

/* ---- VAD ---- */

void *bwf_vad_create(
    const char *ten_vad_model,
    const char *silero_vad_model,
    float threshold,
    float min_silence_duration,
    float min_speech_duration,
    int32_t sample_rate
) {
    SherpaOnnxVadModelConfig cfg;
    memset(&cfg, 0, sizeof(cfg));
    cfg.sample_rate = sample_rate;
    cfg.num_threads = 1;
    cfg.provider = "cpu";
    cfg.debug = 0;

    if (ten_vad_model && ten_vad_model[0] != '\0') {
        cfg.ten_vad.model = ten_vad_model;
        cfg.ten_vad.threshold = threshold;
        cfg.ten_vad.min_silence_duration = min_silence_duration;
        cfg.ten_vad.min_speech_duration = min_speech_duration;
        cfg.ten_vad.window_size = 256; /* 16 ms @ 16 kHz */
        cfg.ten_vad.max_speech_duration = 30.0f;
    } else if (silero_vad_model && silero_vad_model[0] != '\0') {
        cfg.silero_vad.model = silero_vad_model;
        cfg.silero_vad.threshold = threshold;
        cfg.silero_vad.min_silence_duration = min_silence_duration;
        cfg.silero_vad.min_speech_duration = min_speech_duration;
        cfg.silero_vad.window_size = 512; /* 32 ms @ 16 kHz */
        cfg.silero_vad.max_speech_duration = 30.0f;
    } else {
        return NULL;
    }

    return (void *)SherpaOnnxCreateVoiceActivityDetector(&cfg, 30.0f);
}

void bwf_vad_accept(void *vad, const float *samples, int32_t n) {
    if (!vad || !samples || n <= 0) return;
    SherpaOnnxVoiceActivityDetectorAcceptWaveform((const SherpaOnnxVoiceActivityDetector *)vad, samples, n);
}

int32_t bwf_vad_detected(void *vad) {
    if (!vad) return 0;
    return SherpaOnnxVoiceActivityDetectorDetected((const SherpaOnnxVoiceActivityDetector *)vad);
}

void bwf_vad_reset(void *vad) {
    if (!vad) return;
    SherpaOnnxVoiceActivityDetectorReset((const SherpaOnnxVoiceActivityDetector *)vad);
}

void bwf_vad_destroy(void *vad) {
    if (!vad) return;
    SherpaOnnxDestroyVoiceActivityDetector((const SherpaOnnxVoiceActivityDetector *)vad);
}

/* ---- Streaming ASR (Nemotron / Zipformer Transducer) ---- */

void *bwf_asr_create(
    const char *encoder,
    const char *decoder,
    const char *joiner,
    const char *tokens,
    const char *model_type,
    int32_t num_threads
) {
    SherpaOnnxOnlineRecognizerConfig cfg;
    memset(&cfg, 0, sizeof(cfg));
    cfg.feat_config.sample_rate = 16000;
    cfg.feat_config.feature_dim = 80;

    cfg.model_config.transducer.encoder = encoder;
    cfg.model_config.transducer.decoder = decoder;
    cfg.model_config.transducer.joiner = joiner;
    cfg.model_config.tokens = tokens;
    cfg.model_config.num_threads = num_threads > 0 ? num_threads : 2;
    cfg.model_config.provider = "cpu";
    cfg.model_config.debug = 0;
    if (model_type && model_type[0] != '\0') {
        cfg.model_config.model_type = model_type;
    }

    cfg.decoding_method = "greedy_search";
    cfg.max_active_paths = 4;
    cfg.enable_endpoint = 0; /* TurnEngine + smart-turn-v3 owns endpointing */

    return (void *)SherpaOnnxCreateOnlineRecognizer(&cfg);
}

void *bwf_asr_stream_create(void *asr) {
    if (!asr) return NULL;
    return (void *)SherpaOnnxCreateOnlineStream((const SherpaOnnxOnlineRecognizer *)asr);
}

void bwf_asr_stream_accept(void *stream, int32_t sample_rate, const float *samples, int32_t n) {
    if (!stream || !samples || n <= 0) return;
    SherpaOnnxOnlineStreamAcceptWaveform((const SherpaOnnxOnlineStream *)stream, sample_rate, samples, n);
}

void bwf_asr_stream_input_finished(void *stream) {
    if (!stream) return;
    SherpaOnnxOnlineStreamInputFinished((const SherpaOnnxOnlineStream *)stream);
}

int32_t bwf_asr_decode_ready(void *asr, void *stream) {
    if (!asr || !stream) return 0;
    int32_t steps = 0;
    while (SherpaOnnxIsOnlineStreamReady(
        (const SherpaOnnxOnlineRecognizer *)asr,
        (const SherpaOnnxOnlineStream *)stream
    )) {
        SherpaOnnxDecodeOnlineStream(
            (const SherpaOnnxOnlineRecognizer *)asr,
            (const SherpaOnnxOnlineStream *)stream
        );
        steps++;
    }
    return steps;
}

int32_t bwf_asr_get_text(void *asr, void *stream, char *out_buf, int32_t out_cap) {
    if (!asr || !stream || !out_buf || out_cap <= 0) return -1;
    const SherpaOnnxOnlineRecognizerResult *res = SherpaOnnxGetOnlineStreamResult(
        (const SherpaOnnxOnlineRecognizer *)asr,
        (const SherpaOnnxOnlineStream *)stream
    );
    if (!res) {
        out_buf[0] = '\0';
        return 0;
    }
    int32_t len = 0;
    if (res->text) {
        size_t n = strlen(res->text);
        if ((int32_t)n >= out_cap) n = (size_t)(out_cap - 1);
        memcpy(out_buf, res->text, n);
        out_buf[n] = '\0';
        len = (int32_t)n;
    } else {
        out_buf[0] = '\0';
    }
    SherpaOnnxDestroyOnlineRecognizerResult(res);
    return len;
}

void bwf_asr_reset(void *asr, void *stream) {
    if (!asr || !stream) return;
    SherpaOnnxOnlineStreamReset(
        (const SherpaOnnxOnlineRecognizer *)asr,
        (const SherpaOnnxOnlineStream *)stream
    );
}

void bwf_asr_stream_destroy(void *stream) {
    if (!stream) return;
    SherpaOnnxDestroyOnlineStream((const SherpaOnnxOnlineStream *)stream);
}

void bwf_asr_destroy(void *asr) {
    if (!asr) return;
    SherpaOnnxDestroyOnlineRecognizer((const SherpaOnnxOnlineRecognizer *)asr);
}

/* ---- Pipecat Smart Turn v3 (ONNX Runtime C API) ---- */

typedef struct {
    const OrtApi *api;
    OrtEnv *env;
    OrtSessionOptions *opts;
    OrtSession *session;
    OrtMemoryInfo *mem;
    char *input_name;
    char *output_name;
} BwfSmartTurn;

void *bwf_smart_turn_create(const char *onnx_path, int32_t num_threads) {
    if (!onnx_path || onnx_path[0] == '\0') return NULL;
    const OrtApiBase *base = OrtGetApiBase();
    if (!base) return NULL;
    const OrtApi *api = base->GetApi(17);
    if (!api) return NULL;

    BwfSmartTurn *st = (BwfSmartTurn *)calloc(1, sizeof(BwfSmartTurn));
    if (!st) return NULL;
    st->api = api;

    OrtStatus *status = api->CreateEnv(ORT_LOGGING_LEVEL_ERROR, "bwf_smart_turn", &st->env);
    if (status) { api->ReleaseStatus(status); free(st); return NULL; }

    status = api->CreateSessionOptions(&st->opts);
    if (status) { api->ReleaseStatus(status); api->ReleaseEnv(st->env); free(st); return NULL; }

    api->SetIntraOpNumThreads(st->opts, num_threads > 0 ? num_threads : 2);
    api->SetInterOpNumThreads(st->opts, 1);
    api->SetSessionGraphOptimizationLevel(st->opts, ORT_ENABLE_ALL);

    status = api->CreateSession(st->env, onnx_path, st->opts, &st->session);
    if (status) {
        api->ReleaseStatus(status);
        api->ReleaseSessionOptions(st->opts);
        api->ReleaseEnv(st->env);
        free(st);
        return NULL;
    }

    status = api->CreateCpuMemoryInfo(OrtArenaAllocator, OrtMemTypeDefault, &st->mem);
    if (status) {
        api->ReleaseStatus(status);
        api->ReleaseSession(st->session);
        api->ReleaseSessionOptions(st->opts);
        api->ReleaseEnv(st->env);
        free(st);
        return NULL;
    }

    OrtAllocator *alloc = NULL;
    status = api->GetAllocatorWithDefaultOptions(&alloc);
    if (!status && alloc) {
        char *in_name = NULL;
        char *out_name = NULL;
        OrtStatus *s1 = api->SessionGetInputName(st->session, 0, alloc, &in_name);
        OrtStatus *s2 = api->SessionGetOutputName(st->session, 0, alloc, &out_name);
        if (!s1 && in_name) {
            st->input_name = strdup(in_name);
            api->AllocatorFree(alloc, in_name);
        } else if (s1) {
            api->ReleaseStatus(s1);
        }
        if (!s2 && out_name) {
            st->output_name = strdup(out_name);
            api->AllocatorFree(alloc, out_name);
        } else if (s2) {
            api->ReleaseStatus(s2);
        }
    } else if (status) {
        api->ReleaseStatus(status);
    }
    if (!st->input_name) st->input_name = strdup("input_features");
    if (!st->output_name) st->output_name = strdup("logits");

    return (void *)st;
}

float bwf_smart_turn_predict(void *handle, const float *mel_80x800, int32_t len) {
    if (!handle || !mel_80x800 || len != 80 * 800) return -1.0f;
    BwfSmartTurn *st = (BwfSmartTurn *)handle;
    const OrtApi *api = st->api;

    int64_t shape[3] = {1, 80, 800};
    OrtValue *input_tensor = NULL;
    OrtStatus *status = api->CreateTensorWithDataAsOrtValue(
        st->mem,
        (void *)mel_80x800,
        (size_t)len * sizeof(float),
        shape,
        3,
        ONNX_TENSOR_ELEMENT_DATA_TYPE_FLOAT,
        &input_tensor
    );
    if (status || !input_tensor) {
        if (status) api->ReleaseStatus(status);
        return -1.0f;
    }

    const char *input_names[1] = { st->input_name };
    const char *output_names[1] = { st->output_name };
    OrtValue *output_tensor = NULL;

    status = api->Run(
        st->session,
        NULL,
        input_names,
        (const OrtValue *const *)&input_tensor,
        1,
        output_names,
        1,
        &output_tensor
    );
    api->ReleaseValue(input_tensor);
    if (status || !output_tensor) {
        if (status) api->ReleaseStatus(status);
        return -1.0f;
    }

    float *out_data = NULL;
    status = api->GetTensorMutableData(output_tensor, (void **)&out_data);
    float prob = -1.0f;
    if (!status && out_data) {
        prob = out_data[0];
    } else if (status) {
        api->ReleaseStatus(status);
    }
    api->ReleaseValue(output_tensor);
    return prob;
}

void bwf_smart_turn_destroy(void *handle) {
    if (!handle) return;
    BwfSmartTurn *st = (BwfSmartTurn *)handle;
    const OrtApi *api = st->api;
    if (st->input_name) free(st->input_name);
    if (st->output_name) free(st->output_name);
    if (st->mem) api->ReleaseMemoryInfo(st->mem);
    if (st->session) api->ReleaseSession(st->session);
    if (st->opts) api->ReleaseSessionOptions(st->opts);
    if (st->env) api->ReleaseEnv(st->env);
    free(st);
}
