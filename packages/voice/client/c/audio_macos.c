#include <stdint.h>
#include <stddef.h>
#include <stdlib.h>
#include <string.h>
#include <stdatomic.h>

#ifdef __APPLE__
#include <CoreAudio/CoreAudio.h>
#include <AudioToolbox/AudioToolbox.h>
#include <AudioUnit/AudioUnit.h>
#endif

/* Transport type constants aligned across macOS & virtual/non-Apple test paths */
#define BWF_TRANSPORT_UNKNOWN      0u
#define BWF_TRANSPORT_BUILTIN      1u
#define BWF_TRANSPORT_USB          2u
#define BWF_TRANSPORT_BLUETOOTH    3u
#define BWF_TRANSPORT_BLUETOOTH_LE 4u
#define BWF_TRANSPORT_VIRTUAL      5u

#define BWF_SPSC_RING_SAMPLES 16384u

typedef struct {
    int16_t buf[BWF_SPSC_RING_SAMPLES];
    _Atomic uint64_t write_idx;
    _Atomic uint64_t read_idx;
    _Atomic uint64_t dropped_samples;
} BwfSpscRing;

typedef struct {
    uint32_t sample_rate;
    uint8_t capture_channels;
    uint8_t render_channels;
    uint32_t output_sample_rate;
    uint32_t input_sample_rate;
    uint32_t output_transport;
    uint32_t input_transport;
    uint8_t tuple_split_active;
    uint8_t is_virtual;
    BwfSpscRing capture_ring;
    BwfSpscRing render_ring;
#ifdef __APPLE__
    AudioUnit capture_unit;
    AudioUnit render_unit;
    uint8_t capture_unit_started;
    uint8_t render_unit_started;
    AudioBufferList *capture_abl;
    uint32_t capture_abl_frames;
#endif
} BwfAudioHal;

static void spsc_init(BwfSpscRing *r) {
    memset(r->buf, 0, sizeof(r->buf));
    atomic_store_explicit(&r->write_idx, 0ULL, memory_order_relaxed);
    atomic_store_explicit(&r->read_idx, 0ULL, memory_order_relaxed);
    atomic_store_explicit(&r->dropped_samples, 0ULL, memory_order_relaxed);
}

static uint32_t spsc_push(BwfSpscRing *r, const int16_t *samples, uint32_t count) {
    uint64_t rd = atomic_load_explicit(&r->read_idx, memory_order_acquire);
    uint64_t wr = atomic_load_explicit(&r->write_idx, memory_order_relaxed);
    uint64_t avail = (uint64_t)BWF_SPSC_RING_SAMPLES - (wr - rd);
    uint32_t to_write = count;
    if ((uint64_t)to_write > avail) {
        atomic_fetch_add_explicit(&r->dropped_samples, (uint64_t)to_write - avail, memory_order_relaxed);
        to_write = (uint32_t)avail;
    }
    for (uint32_t i = 0; i < to_write; i++) {
        r->buf[(wr + i) % BWF_SPSC_RING_SAMPLES] = samples[i];
    }
    atomic_store_explicit(&r->write_idx, wr + (uint64_t)to_write, memory_order_release);
    return to_write;
}

static uint32_t spsc_pop(BwfSpscRing *r, int16_t *out, uint32_t count) {
    uint64_t wr = atomic_load_explicit(&r->write_idx, memory_order_acquire);
    uint64_t rd = atomic_load_explicit(&r->read_idx, memory_order_relaxed);
    uint64_t avail = wr - rd;
    uint32_t to_read = ((uint64_t)count <= avail) ? count : (uint32_t)avail;
    for (uint32_t i = 0; i < to_read; i++) {
        out[i] = r->buf[(rd + i) % BWF_SPSC_RING_SAMPLES];
    }
    atomic_store_explicit(&r->read_idx, rd + (uint64_t)to_read, memory_order_release);
    return to_read;
}

#ifdef __APPLE__

static uint32_t map_ca_transport(uint32_t ca_transport) {
    switch (ca_transport) {
        case kAudioDeviceTransportTypeBuiltIn:
            return BWF_TRANSPORT_BUILTIN;
        case kAudioDeviceTransportTypeUSB:
            return BWF_TRANSPORT_USB;
        case kAudioDeviceTransportTypeBluetooth:
            return BWF_TRANSPORT_BLUETOOTH;
        case kAudioDeviceTransportTypeBluetoothLE:
            return BWF_TRANSPORT_BLUETOOTH_LE;
        case kAudioDeviceTransportTypeVirtual:
        case kAudioDeviceTransportTypeAggregate:
            return BWF_TRANSPORT_VIRTUAL;
        default:
            return BWF_TRANSPORT_UNKNOWN;
    }
}

static uint32_t query_device_transport(AudioDeviceID dev) {
    if (dev == kAudioObjectUnknown) return BWF_TRANSPORT_UNKNOWN;
    uint32_t transport = 0;
    UInt32 size = sizeof(transport);
    AudioObjectPropertyAddress addr = {
        kAudioDevicePropertyTransportType,
        kAudioObjectPropertyScopeGlobal,
        kAudioObjectPropertyElementMain
    };
    OSStatus st = AudioObjectGetPropertyData(dev, &addr, 0, NULL, &size, &transport);
    if (st != noErr) return BWF_TRANSPORT_UNKNOWN;
    return map_ca_transport(transport);
}

static uint32_t query_device_sample_rate(AudioDeviceID dev, AudioObjectPropertyScope scope) {
    if (dev == kAudioObjectUnknown) return 0;
    Float64 sr = 0.0;
    UInt32 size = sizeof(sr);
    AudioObjectPropertyAddress addr = {
        kAudioDevicePropertyNominalSampleRate,
        scope,
        kAudioObjectPropertyElementMain
    };
    OSStatus st = AudioObjectGetPropertyData(dev, &addr, 0, NULL, &size, &sr);
    if (st != noErr || sr <= 0.0) return 0;
    return (uint32_t)(sr + 0.5);
}

static uint32_t device_channel_count(AudioDeviceID dev, AudioObjectPropertyScope scope) {
    if (dev == kAudioObjectUnknown) return 0;
    AudioObjectPropertyAddress addr = {
        kAudioDevicePropertyStreamConfiguration,
        scope,
        kAudioObjectPropertyElementMain
    };
    UInt32 size = 0;
    if (AudioObjectGetPropertyDataSize(dev, &addr, 0, NULL, &size) != noErr || size == 0) {
        return 0;
    }
    AudioBufferList *abl = (AudioBufferList *)malloc(size);
    if (!abl) return 0;
    uint32_t channels = 0;
    if (AudioObjectGetPropertyData(dev, &addr, 0, NULL, &size, abl) == noErr) {
        for (UInt32 i = 0; i < abl->mNumberBuffers; i++) {
            channels += abl->mBuffers[i].mNumberChannels;
        }
    }
    free(abl);
    return channels;
}

static AudioDeviceID query_default_device(AudioObjectPropertySelector selector) {
    AudioDeviceID dev = kAudioObjectUnknown;
    UInt32 size = sizeof(dev);
    AudioObjectPropertyAddress addr = {
        selector,
        kAudioObjectPropertyScopeGlobal,
        kAudioObjectPropertyElementMain
    };
    if (AudioObjectGetPropertyData(kAudioObjectSystemObject, &addr, 0, NULL, &size, &dev) != noErr) {
        return kAudioObjectUnknown;
    }
    return dev;
}

static AudioDeviceID select_non_bluetooth_input_device(AudioDeviceID default_in, uint32_t *out_transport) {
    uint32_t def_tr = query_device_transport(default_in);
    if (default_in != kAudioObjectUnknown &&
        def_tr != BWF_TRANSPORT_BLUETOOTH &&
        def_tr != BWF_TRANSPORT_BLUETOOTH_LE) {
        if (out_transport) *out_transport = def_tr;
        return default_in;
    }

    AudioObjectPropertyAddress dev_addr = {
        kAudioHardwarePropertyDevices,
        kAudioObjectPropertyScopeGlobal,
        kAudioObjectPropertyElementMain
    };
    UInt32 size = 0;
    if (AudioObjectGetPropertyDataSize(kAudioObjectSystemObject, &dev_addr, 0, NULL, &size) != noErr || size == 0) {
        if (out_transport) *out_transport = def_tr;
        return default_in;
    }
    uint32_t count = size / sizeof(AudioDeviceID);
    AudioDeviceID *devs = (AudioDeviceID *)malloc(size);
    if (!devs) {
        if (out_transport) *out_transport = def_tr;
        return default_in;
    }
    AudioDeviceID builtin_pick = kAudioObjectUnknown;
    AudioDeviceID usb_pick = kAudioObjectUnknown;
    AudioDeviceID other_pick = kAudioObjectUnknown;
    uint32_t other_tr = BWF_TRANSPORT_UNKNOWN;

    if (AudioObjectGetPropertyData(kAudioObjectSystemObject, &dev_addr, 0, NULL, &size, devs) == noErr) {
        for (uint32_t i = 0; i < count; i++) {
            AudioDeviceID d = devs[i];
            if (device_channel_count(d, kAudioObjectPropertyScopeInput) == 0) continue;
            uint32_t tr = query_device_transport(d);
            if (tr == BWF_TRANSPORT_BUILTIN && builtin_pick == kAudioObjectUnknown) {
                builtin_pick = d;
            } else if (tr == BWF_TRANSPORT_USB && usb_pick == kAudioObjectUnknown) {
                usb_pick = d;
            } else if (tr != BWF_TRANSPORT_BLUETOOTH &&
                       tr != BWF_TRANSPORT_BLUETOOTH_LE &&
                       other_pick == kAudioObjectUnknown) {
                other_pick = d;
                other_tr = tr;
            }
        }
    }
    free(devs);

    if (builtin_pick != kAudioObjectUnknown) {
        if (out_transport) *out_transport = BWF_TRANSPORT_BUILTIN;
        return builtin_pick;
    }
    if (usb_pick != kAudioObjectUnknown) {
        if (out_transport) *out_transport = BWF_TRANSPORT_USB;
        return usb_pick;
    }
    if (other_pick != kAudioObjectUnknown) {
        if (out_transport) *out_transport = other_tr;
        return other_pick;
    }
    if (out_transport) *out_transport = def_tr;
    return default_in;
}

static OSStatus ca_capture_cb(
    void *inRefCon,
    AudioUnitRenderActionFlags *ioActionFlags,
    const AudioTimeStamp *inTimeStamp,
    UInt32 inBusNumber,
    UInt32 inNumberFrames,
    AudioBufferList *ioData
) {
    (void)ioData;
    BwfAudioHal *hal = (BwfAudioHal *)inRefCon;
    if (!hal || !hal->capture_unit || !hal->capture_abl) return noErr;
    if (inNumberFrames > hal->capture_abl_frames) {
        return kAudioUnitErr_TooManyFramesToProcess;
    }
    hal->capture_abl->mNumberBuffers = 1;
    hal->capture_abl->mBuffers[0].mNumberChannels = hal->capture_channels;
    hal->capture_abl->mBuffers[0].mDataByteSize =
        inNumberFrames * (UInt32)hal->capture_channels * (UInt32)sizeof(int16_t);

    OSStatus st = AudioUnitRender(
        hal->capture_unit,
        ioActionFlags,
        inTimeStamp,
        inBusNumber,
        inNumberFrames,
        hal->capture_abl
    );
    if (st == noErr) {
        spsc_push(
            &hal->capture_ring,
            (const int16_t *)hal->capture_abl->mBuffers[0].mData,
            inNumberFrames * (uint32_t)hal->capture_channels
        );
    }
    return noErr;
}

static OSStatus ca_render_cb(
    void *inRefCon,
    AudioUnitRenderActionFlags *ioActionFlags,
    const AudioTimeStamp *inTimeStamp,
    UInt32 inBusNumber,
    UInt32 inNumberFrames,
    AudioBufferList *ioData
) {
    (void)ioActionFlags;
    (void)inTimeStamp;
    (void)inBusNumber;
    BwfAudioHal *hal = (BwfAudioHal *)inRefCon;
    if (!ioData || ioData->mNumberBuffers == 0) return noErr;
    int16_t *dst = (int16_t *)ioData->mBuffers[0].mData;
    uint32_t total_samples = inNumberFrames * (uint32_t)hal->render_channels;
    if (!hal) {
        memset(dst, 0, total_samples * sizeof(int16_t));
        return noErr;
    }
    uint32_t got = spsc_pop(&hal->render_ring, dst, total_samples);
    if (got < total_samples) {
        memset(dst + got, 0, (total_samples - got) * sizeof(int16_t));
    }
    ioData->mBuffers[0].mDataByteSize = total_samples * (uint32_t)sizeof(int16_t);
    return noErr;
}

static int setup_macos_audio_units(BwfAudioHal *hal) {
    AudioDeviceID def_out = query_default_device(kAudioHardwarePropertyDefaultOutputDevice);
    AudioDeviceID def_in = query_default_device(kAudioHardwarePropertyDefaultInputDevice);
    uint32_t out_tr = query_device_transport(def_out);
    uint32_t in_tr = BWF_TRANSPORT_UNKNOWN;
    AudioDeviceID sel_in = select_non_bluetooth_input_device(def_in, &in_tr);

    hal->output_transport = out_tr;
    hal->input_transport = in_tr;
    hal->output_sample_rate = query_device_sample_rate(def_out, kAudioObjectPropertyScopeOutput);
    if (hal->output_sample_rate == 0) hal->output_sample_rate = hal->sample_rate;
    hal->input_sample_rate = query_device_sample_rate(sel_in, kAudioObjectPropertyScopeInput);
    if (hal->input_sample_rate == 0) hal->input_sample_rate = hal->sample_rate;
    hal->tuple_split_active = (def_out != kAudioObjectUnknown && sel_in != kAudioObjectUnknown && def_out != sel_in) ? 1u : 0u;

    /* Separate render AudioUnit (kAudioUnitSubType_DefaultOutput keeps BT on 48 kHz A2DP) */
    if (def_out != kAudioObjectUnknown) {
        AudioComponentDescription rdesc = {
            kAudioUnitType_Output,
            kAudioUnitSubType_DefaultOutput,
            kAudioUnitManufacturer_Apple,
            0,
            0
        };
        AudioComponent rcomp = AudioComponentFindNext(NULL, &rdesc);
        if (rcomp && AudioComponentInstanceNew(rcomp, &hal->render_unit) == noErr) {
            AudioStreamBasicDescription rfmt = {0};
            rfmt.mSampleRate = (Float64)hal->sample_rate;
            rfmt.mFormatID = kAudioFormatLinearPCM;
            rfmt.mFormatFlags = kAudioFormatFlagIsSignedInteger | kAudioFormatFlagIsPacked;
            rfmt.mBitsPerChannel = 16;
            rfmt.mChannelsPerFrame = hal->render_channels;
            rfmt.mBytesPerFrame = (UInt32)(hal->render_channels * 2);
            rfmt.mFramesPerPacket = 1;
            rfmt.mBytesPerPacket = rfmt.mBytesPerFrame;
            AudioUnitSetProperty(hal->render_unit, kAudioUnitProperty_StreamFormat,
                                 kAudioUnitScope_Input, 0, &rfmt, sizeof(rfmt));
            AURenderCallbackStruct rcb = { ca_render_cb, hal };
            AudioUnitSetProperty(hal->render_unit, kAudioUnitProperty_SetRenderCallback,
                                 kAudioUnitScope_Input, 0, &rcb, sizeof(rcb));
            if (AudioUnitInitialize(hal->render_unit) == noErr &&
                AudioOutputUnitStart(hal->render_unit) == noErr) {
                hal->render_unit_started = 1;
            }
        }
    }

    /* Separate capture AudioUnit (kAudioUnitSubType_HALOutput with input bus 1 enabled, output bus 0 disabled) */
    if (sel_in != kAudioObjectUnknown) {
        AudioComponentDescription cdesc = {
            kAudioUnitType_Output,
            kAudioUnitSubType_HALOutput,
            kAudioUnitManufacturer_Apple,
            0,
            0
        };
        AudioComponent ccomp = AudioComponentFindNext(NULL, &cdesc);
        if (ccomp && AudioComponentInstanceNew(ccomp, &hal->capture_unit) == noErr) {
            UInt32 enable_io = 1;
            UInt32 disable_io = 0;
            AudioUnitSetProperty(hal->capture_unit, kAudioOutputUnitProperty_EnableIO,
                                 kAudioUnitScope_Input, 1, &enable_io, sizeof(enable_io));
            AudioUnitSetProperty(hal->capture_unit, kAudioOutputUnitProperty_EnableIO,
                                 kAudioUnitScope_Output, 0, &disable_io, sizeof(disable_io));
            AudioUnitSetProperty(hal->capture_unit, kAudioOutputUnitProperty_CurrentDevice,
                                 kAudioUnitScope_Global, 0, &sel_in, sizeof(sel_in));

            AudioStreamBasicDescription cfmt = {0};
            cfmt.mSampleRate = (Float64)hal->sample_rate;
            cfmt.mFormatID = kAudioFormatLinearPCM;
            cfmt.mFormatFlags = kAudioFormatFlagIsSignedInteger | kAudioFormatFlagIsPacked;
            cfmt.mBitsPerChannel = 16;
            cfmt.mChannelsPerFrame = hal->capture_channels;
            cfmt.mBytesPerFrame = (UInt32)(hal->capture_channels * 2);
            cfmt.mFramesPerPacket = 1;
            cfmt.mBytesPerPacket = cfmt.mBytesPerFrame;
            AudioUnitSetProperty(hal->capture_unit, kAudioUnitProperty_StreamFormat,
                                 kAudioUnitScope_Output, 1, &cfmt, sizeof(cfmt));

            UInt32 max_frames = 4096;
            UInt32 mf_sz = sizeof(max_frames);
            AudioUnitGetProperty(hal->capture_unit, kAudioUnitProperty_MaximumFramesPerSlice,
                                 kAudioUnitScope_Global, 0, &max_frames, &mf_sz);
            if (max_frames < 1024 || max_frames > 16384) max_frames = 4096;
            hal->capture_abl_frames = max_frames;
            hal->capture_abl = (AudioBufferList *)calloc(1, sizeof(AudioBufferList));
            if (hal->capture_abl) {
                hal->capture_abl->mNumberBuffers = 1;
                hal->capture_abl->mBuffers[0].mNumberChannels = hal->capture_channels;
                hal->capture_abl->mBuffers[0].mDataByteSize =
                    max_frames * (UInt32)hal->capture_channels * (UInt32)sizeof(int16_t);
                hal->capture_abl->mBuffers[0].mData =
                    calloc(max_frames * (size_t)hal->capture_channels, sizeof(int16_t));
            }

            AURenderCallbackStruct ccb = { ca_capture_cb, hal };
            AudioUnitSetProperty(hal->capture_unit, kAudioOutputUnitProperty_SetInputCallback,
                                 kAudioUnitScope_Global, 0, &ccb, sizeof(ccb));
            if (AudioUnitInitialize(hal->capture_unit) == noErr &&
                AudioOutputUnitStart(hal->capture_unit) == noErr) {
                hal->capture_unit_started = 1;
            }
        }
    }

    return 0;
}

#endif /* __APPLE__ */

uint64_t bwf_audio_hal_open(uint32_t sample_rate, uint8_t capture_channels, uint8_t render_channels) {
    if (sample_rate < 100u || (sample_rate % 100u) != 0u ||
        capture_channels == 0 || capture_channels > 2 ||
        render_channels == 0 || render_channels > 2) {
        return 0;
    }
    BwfAudioHal *hal = (BwfAudioHal *)calloc(1, sizeof(BwfAudioHal));
    if (!hal) return 0;
    hal->sample_rate = sample_rate;
    hal->capture_channels = capture_channels;
    hal->render_channels = render_channels;
    hal->output_sample_rate = sample_rate;
    hal->input_sample_rate = sample_rate;
    hal->is_virtual = 0;
    spsc_init(&hal->capture_ring);
    spsc_init(&hal->render_ring);

#ifdef __APPLE__
    setup_macos_audio_units(hal);
#else
    hal->output_transport = BWF_TRANSPORT_VIRTUAL;
    hal->input_transport = BWF_TRANSPORT_VIRTUAL;
    hal->tuple_split_active = 1;
#endif
    return (uint64_t)(uintptr_t)hal;
}

uint64_t bwf_audio_hal_open_virtual(uint32_t sample_rate, uint8_t capture_channels, uint8_t render_channels) {
    if (sample_rate < 100u || (sample_rate % 100u) != 0u ||
        capture_channels == 0 || capture_channels > 2 ||
        render_channels == 0 || render_channels > 2) {
        return 0;
    }
    BwfAudioHal *hal = (BwfAudioHal *)calloc(1, sizeof(BwfAudioHal));
    if (!hal) return 0;
    hal->sample_rate = sample_rate;
    hal->capture_channels = capture_channels;
    hal->render_channels = render_channels;
    hal->output_sample_rate = sample_rate;
    hal->input_sample_rate = sample_rate;
    hal->output_transport = BWF_TRANSPORT_BLUETOOTH;
    hal->input_transport = BWF_TRANSPORT_BUILTIN;
    hal->tuple_split_active = 1;
    hal->is_virtual = 1;
    spsc_init(&hal->capture_ring);
    spsc_init(&hal->render_ring);
    return (uint64_t)(uintptr_t)hal;
}

int32_t bwf_audio_hal_read_10ms(uint64_t handle, int16_t *out_pcm, uint32_t max_samples) {
    if (handle == 0 || out_pcm == NULL) return -1;
    BwfAudioHal *hal = (BwfAudioHal *)(uintptr_t)handle;
    uint32_t need = (hal->sample_rate / 100u) * (uint32_t)hal->capture_channels;
    if (max_samples < need) return -2;
    uint64_t wr = atomic_load_explicit(&hal->capture_ring.write_idx, memory_order_acquire);
    uint64_t rd = atomic_load_explicit(&hal->capture_ring.read_idx, memory_order_relaxed);
    if ((wr - rd) < (uint64_t)need) {
        return 0;
    }
    return (int32_t)spsc_pop(&hal->capture_ring, out_pcm, need);
}

int32_t bwf_audio_hal_write_10ms(uint64_t handle, const int16_t *in_pcm, uint32_t samples) {
    if (handle == 0 || in_pcm == NULL) return -1;
    BwfAudioHal *hal = (BwfAudioHal *)(uintptr_t)handle;
    uint32_t expected = (hal->sample_rate / 100u) * (uint32_t)hal->render_channels;
    if (samples != expected) return -2;
    return (int32_t)spsc_push(&hal->render_ring, in_pcm, samples);
}

int32_t bwf_audio_hal_push_virtual_capture(uint64_t handle, const int16_t *in_pcm, uint32_t samples) {
    if (handle == 0 || in_pcm == NULL) return -1;
    BwfAudioHal *hal = (BwfAudioHal *)(uintptr_t)handle;
    return (int32_t)spsc_push(&hal->capture_ring, in_pcm, samples);
}

int32_t bwf_audio_hal_pop_virtual_render(uint64_t handle, int16_t *out_pcm, uint32_t max_samples) {
    if (handle == 0 || out_pcm == NULL) return -1;
    BwfAudioHal *hal = (BwfAudioHal *)(uintptr_t)handle;
    uint32_t need = (hal->sample_rate / 100u) * (uint32_t)hal->render_channels;
    if (max_samples < need) return -2;
    uint64_t wr = atomic_load_explicit(&hal->render_ring.write_idx, memory_order_acquire);
    uint64_t rd = atomic_load_explicit(&hal->render_ring.read_idx, memory_order_relaxed);
    if ((wr - rd) < (uint64_t)need) {
        return 0;
    }
    return (int32_t)spsc_pop(&hal->render_ring, out_pcm, need);
}

int32_t bwf_audio_hal_get_route_info(
    uint64_t handle,
    uint32_t *out_output_sr,
    uint32_t *out_input_sr,
    uint32_t *out_output_transport,
    uint32_t *out_input_transport,
    uint8_t *out_tuple_split,
    uint8_t *out_is_virtual
) {
    if (handle == 0) return -1;
    BwfAudioHal *hal = (BwfAudioHal *)(uintptr_t)handle;
    if (out_output_sr) *out_output_sr = hal->output_sample_rate;
    if (out_input_sr) *out_input_sr = hal->input_sample_rate;
    if (out_output_transport) *out_output_transport = hal->output_transport;
    if (out_input_transport) *out_input_transport = hal->input_transport;
    if (out_tuple_split) *out_tuple_split = hal->tuple_split_active;
    if (out_is_virtual) *out_is_virtual = hal->is_virtual;
    return 0;
}

void bwf_audio_hal_close(uint64_t handle) {
    if (handle == 0) return;
    BwfAudioHal *hal = (BwfAudioHal *)(uintptr_t)handle;
#ifdef __APPLE__
    if (hal->capture_unit) {
        if (hal->capture_unit_started) AudioOutputUnitStop(hal->capture_unit);
        AudioUnitUninitialize(hal->capture_unit);
        AudioComponentInstanceDispose(hal->capture_unit);
    }
    if (hal->render_unit) {
        if (hal->render_unit_started) AudioOutputUnitStop(hal->render_unit);
        AudioUnitUninitialize(hal->render_unit);
        AudioComponentInstanceDispose(hal->render_unit);
    }
    if (hal->capture_abl) {
        free(hal->capture_abl->mBuffers[0].mData);
        free(hal->capture_abl);
    }
#endif
    free(hal);
}
