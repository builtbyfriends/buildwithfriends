/* The computer's microphone and speakers as 48 kHz mono 16-bit samples.
 *
 * The device threads and the caller share two single-writer, single-reader rings, so a slow network
 * never holds up a device thread. Echo cancellation belongs to the system: macOS has it in the voice
 * processing unit, and PulseAudio loads its own for a stream that asks for it. */
#define _GNU_SOURCE
#include <stdatomic.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#define RATE 48000
#define BLOCK 480   /* 10 ms */
#define RING 16384u /* a power of two, about 340 ms */

typedef struct {
    int16_t samples[RING];
    _Atomic uint32_t written, taken;
} Ring;

static Ring heard, spoken;
static _Atomic int mic_works, speaker_works, running;

static uint32_t ring_used(Ring *r) {
    return atomic_load_explicit(&r->written, memory_order_acquire) - atomic_load_explicit(&r->taken, memory_order_acquire);
}

/* Drops what doesn't fit: late sound is worse than lost sound. */
static void ring_put(Ring *r, const int16_t *in, uint32_t n) {
    uint32_t at = atomic_load_explicit(&r->written, memory_order_relaxed);
    uint32_t room = RING - (at - atomic_load_explicit(&r->taken, memory_order_acquire));
    if (n > room) n = room;
    for (uint32_t i = 0; i < n; i++) r->samples[(at + i) & (RING - 1)] = in[i];
    atomic_store_explicit(&r->written, at + n, memory_order_release);
}

static uint32_t ring_take(Ring *r, int16_t *out, uint32_t n) {
    uint32_t at = atomic_load_explicit(&r->taken, memory_order_relaxed);
    uint32_t have = atomic_load_explicit(&r->written, memory_order_acquire) - at;
    if (n > have) n = have;
    for (uint32_t i = 0; i < n; i++) out[i] = r->samples[(at + i) & (RING - 1)];
    atomic_store_explicit(&r->taken, at + n, memory_order_release);
    return n;
}

/* Takes exactly `n` microphone samples, or none and returns 0. */
int32_t bwf_audio_hear(int16_t *out, uint64_t n) {
    if (ring_used(&heard) < n) return 0;
    ring_take(&heard, out, (uint32_t)n);
    return 1;
}

void bwf_audio_speak(const int16_t *in, uint64_t n) { ring_put(&spoken, in, (uint32_t)n); }

/* How many samples still wait for the speakers. */
uint32_t bwf_audio_waiting(void) { return ring_used(&spoken); }

/* Live estimated render-to-capture stream delay (ms) for AEC3 alignment. */
int32_t bwf_audio_stream_delay_ms(void) {
    uint32_t queued = ring_used(&spoken) + ring_used(&heard);
    int32_t delay_ms = (int32_t)((queued * 1000u) / RATE) + 10;
    if (delay_ms < 10) return 10;
    if (delay_ms > 200) return 200;
    return delay_ms;
}

int32_t bwf_audio_mic_works(void) { return atomic_load(&mic_works); }
int32_t bwf_audio_speaker_works(void) { return atomic_load(&speaker_works); }

#if defined(__linux__)

#include <pthread.h>
#include <pulse/simple.h>
#include <stdlib.h>
#include <time.h>

static void rest(void) {
    struct timespec second = {1, 0};
    nanosleep(&second, NULL);
}

static pa_simple *open_stream(pa_stream_direction_t way) {
    pa_sample_spec spec = {.format = PA_SAMPLE_S16NE, .rate = RATE, .channels = 1};
    pa_buffer_attr room = {
        .maxlength = (uint32_t)-1,
        .tlength = 4 * BLOCK * sizeof(int16_t),
        .prebuf = (uint32_t)-1,
        .minreq = BLOCK * sizeof(int16_t),
        .fragsize = BLOCK * sizeof(int16_t),
    };
    return pa_simple_new(NULL, "Build with Friends", way, NULL, "Voice", &spec, NULL, &room, NULL);
}

/* Both threads open their device again a second after it goes away, as when headphones are unplugged. */
static void *listen_thread(void *unused) {
    int16_t block[BLOCK];
    while (atomic_load(&running)) {
        pa_simple *mic = open_stream(PA_STREAM_RECORD);
        atomic_store(&mic_works, mic != NULL);
        while (mic && atomic_load(&running) && pa_simple_read(mic, block, sizeof block, NULL) == 0) ring_put(&heard, block, BLOCK);
        atomic_store(&mic_works, 0);
        if (mic) pa_simple_free(mic);
        if (atomic_load(&running)) rest();
    }
    return unused;
}

static void *speak_thread(void *unused) {
    int16_t block[BLOCK];
    while (atomic_load(&running)) {
        pa_simple *speaker = open_stream(PA_STREAM_PLAYBACK);
        atomic_store(&speaker_works, speaker != NULL);
        while (speaker && atomic_load(&running)) {
            uint32_t n = ring_take(&spoken, block, BLOCK);
            memset(block + n, 0, (BLOCK - n) * sizeof(int16_t));
            if (pa_simple_write(speaker, block, sizeof block, NULL) != 0) break;
        }
        atomic_store(&speaker_works, 0);
        if (speaker) pa_simple_free(speaker);
        if (atomic_load(&running)) rest();
    }
    return unused;
}

int32_t bwf_audio_open(void) {
    if (atomic_exchange(&running, 1)) return 0;
    setenv("PULSE_PROP", "media.role=phone filter.want=echo-cancel", 0);
    pthread_t thread;
    if (pthread_create(&thread, NULL, listen_thread, NULL) != 0) return -1;
    pthread_detach(thread);
    if (pthread_create(&thread, NULL, speak_thread, NULL) != 0) return -1;
    pthread_detach(thread);
    return 0;
}

void bwf_audio_close(void) { atomic_store(&running, 0); }

#elif defined(__APPLE__)

#include <AudioToolbox/AudioToolbox.h>
#include <CoreAudio/CoreAudio.h>

static AudioUnit unit;

static OSStatus on_heard(void *ctx, AudioUnitRenderActionFlags *flags, const AudioTimeStamp *when, UInt32 bus, UInt32 frames, AudioBufferList *unused) {
    (void)ctx; (void)unused;
    static int16_t block[8192];
    if (frames > 8192) return noErr;
    AudioBufferList list = {.mNumberBuffers = 1, .mBuffers = {{.mNumberChannels = 1, .mDataByteSize = frames * 2, .mData = block}}};
    OSStatus failed = AudioUnitRender(unit, flags, when, bus, frames, &list);
    atomic_store(&mic_works, failed == noErr);
    if (failed == noErr) ring_put(&heard, block, frames);
    return failed;
}

static OSStatus on_speak(void *ctx, AudioUnitRenderActionFlags *flags, const AudioTimeStamp *when, UInt32 bus, UInt32 frames, AudioBufferList *out) {
    (void)ctx; (void)flags; (void)when; (void)bus;
    int16_t *block = out->mBuffers[0].mData;
    uint32_t n = ring_take(&spoken, block, frames);
    memset(block + n, 0, (frames - n) * sizeof(int16_t));
    return noErr;
}

static uint32_t ca_transport(AudioDeviceID dev) {
    uint32_t tr = 0;
    UInt32 sz = sizeof tr;
    AudioObjectPropertyAddress a = {kAudioDevicePropertyTransportType, kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain};
    return (AudioObjectGetPropertyData(dev, &a, 0, NULL, &sz, &tr) == noErr) ? tr : 0;
}

static uint32_t ca_has_input(AudioDeviceID dev) {
    AudioObjectPropertyAddress a = {kAudioDevicePropertyStreamConfiguration, kAudioObjectPropertyScopeInput, kAudioObjectPropertyElementMain};
    UInt32 sz = 0;
    if (AudioObjectGetPropertyDataSize(dev, &a, 0, NULL, &sz) != noErr || sz == 0) return 0;
    AudioBufferList *abl = (AudioBufferList *)malloc(sz);
    if (!abl) return 0;
    uint32_t ch = 0;
    if (AudioObjectGetPropertyData(dev, &a, 0, NULL, &sz, abl) == noErr) {
        for (UInt32 i = 0; i < abl->mNumberBuffers; i++) ch += abl->mBuffers[i].mNumberChannels;
    }
    free(abl);
    return ch;
}

static AudioDeviceID pick_non_bt_input(void) {
    AudioDeviceID def = kAudioObjectUnknown;
    UInt32 sz = sizeof def;
    AudioObjectPropertyAddress da = {kAudioHardwarePropertyDefaultInputDevice, kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain};
    if (AudioObjectGetPropertyData(kAudioObjectSystemObject, &da, 0, NULL, &sz, &def) != noErr) return kAudioObjectUnknown;
    uint32_t tr = ca_transport(def);
    if (tr != kAudioDeviceTransportTypeBluetooth && tr != kAudioDeviceTransportTypeBluetoothLE) return kAudioObjectUnknown;
    AudioObjectPropertyAddress la = {kAudioHardwarePropertyDevices, kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain};
    sz = 0;
    if (AudioObjectGetPropertyDataSize(kAudioObjectSystemObject, &la, 0, NULL, &sz) != noErr || sz == 0) return kAudioObjectUnknown;
    AudioDeviceID *devs = (AudioDeviceID *)malloc(sz);
    if (!devs) return kAudioObjectUnknown;
    AudioDeviceID pick = kAudioObjectUnknown;
    if (AudioObjectGetPropertyData(kAudioObjectSystemObject, &la, 0, NULL, &sz, devs) == noErr) {
        uint32_t n = sz / sizeof(AudioDeviceID);
        for (uint32_t i = 0; i < n; i++) {
            if (!ca_has_input(devs[i])) continue;
            uint32_t dtr = ca_transport(devs[i]);
            if (dtr == kAudioDeviceTransportTypeBuiltIn) { pick = devs[i]; break; }
            if (dtr == kAudioDeviceTransportTypeUSB && pick == kAudioObjectUnknown) pick = devs[i];
        }
    }
    free(devs);
    return pick;
}

int32_t bwf_audio_open(void) {
    if (atomic_exchange(&running, 1)) return 0;
    AudioComponentDescription want = {.componentType = kAudioUnitType_Output, .componentSubType = kAudioUnitSubType_VoiceProcessingIO, .componentManufacturer = kAudioUnitManufacturer_Apple};
    AudioComponent found = AudioComponentFindNext(NULL, &want);
    if (!found || AudioComponentInstanceNew(found, &unit) != noErr) return -1;
    AudioStreamBasicDescription format = {
        .mSampleRate = RATE, .mFormatID = kAudioFormatLinearPCM,
        .mFormatFlags = kAudioFormatFlagIsSignedInteger | kAudioFormatFlagIsPacked,
        .mBytesPerPacket = 2, .mFramesPerPacket = 1, .mBytesPerFrame = 2, .mChannelsPerFrame = 1, .mBitsPerChannel = 16,
    };
    UInt32 on = 1, off = 0;
    AURenderCallbackStruct hear = {.inputProc = on_heard}, speak = {.inputProc = on_speak};
    /* Element 1 is the microphone and element 0 the speakers. */
    if (AudioUnitSetProperty(unit, kAudioOutputUnitProperty_EnableIO, kAudioUnitScope_Input, 1, &on, sizeof on) != noErr ||
        AudioUnitSetProperty(unit, kAudioUnitProperty_StreamFormat, kAudioUnitScope_Output, 1, &format, sizeof format) != noErr ||
        AudioUnitSetProperty(unit, kAudioUnitProperty_StreamFormat, kAudioUnitScope_Input, 0, &format, sizeof format) != noErr ||
        AudioUnitSetProperty(unit, kAudioOutputUnitProperty_SetInputCallback, kAudioUnitScope_Global, 0, &hear, sizeof hear) != noErr ||
        AudioUnitSetProperty(unit, kAudioUnitProperty_SetRenderCallback, kAudioUnitScope_Input, 0, &speak, sizeof speak) != noErr) {
        AudioComponentInstanceDispose(unit);
        return -1;
    }
    /* Avoid Bluetooth HFP 8 kHz degradation by binding built-in/USB mic when AirPods/BT is default. */
    AudioDeviceID non_bt = pick_non_bt_input();
    if (non_bt != kAudioObjectUnknown) {
        (void)AudioUnitSetProperty(unit, kAudioOutputUnitProperty_CurrentDevice, kAudioUnitScope_Global, 1, &non_bt, sizeof non_bt);
    }
    /* Keep Apple Neural Engine Voice Isolation + hardware AEC enabled, but disable Apple AGC
     * so our Blood StudioVoiceChain owns vocal dynamics cleanly. */
    (void)AudioUnitSetProperty(unit, kAUVoiceIOProperty_BypassVoiceProcessing, kAudioUnitScope_Global, 0, &off, sizeof off);
    (void)AudioUnitSetProperty(unit, kAUVoiceIOProperty_VoiceProcessingEnableAGC, kAudioUnitScope_Global, 0, &off, sizeof off);
    if (AudioUnitInitialize(unit) != noErr || AudioOutputUnitStart(unit) != noErr) {
        AudioComponentInstanceDispose(unit);
        return -1;
    }
    atomic_store(&speaker_works, 1);
    return 0;
}

void bwf_audio_close(void) {
    if (!atomic_exchange(&running, 0)) return;
    AudioOutputUnitStop(unit);
    AudioUnitUninitialize(unit);
    AudioComponentInstanceDispose(unit);
}

#else

int32_t bwf_audio_open(void) { return -1; }
void bwf_audio_close(void) {}

#endif
