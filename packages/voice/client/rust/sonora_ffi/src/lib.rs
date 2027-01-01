use std::slice;
use sonora::config::{
    AdaptiveDigital, EchoCanceller, GainController2, HighPassFilter, MaxProcessingRate,
    NoiseSuppression, NoiseSuppressionLevel, Pipeline,
};
use sonora::{AudioProcessing, Config, StreamConfig};

struct SonoraState {
    apm: AudioProcessing,
    channels: usize,
    frame_samples: usize,
    enable_aec3: bool,
    in_planes: Vec<Vec<f32>>,
    out_planes: Vec<Vec<f32>>,
}

impl SonoraState {
    fn new(
        sample_rate: u32,
        channels: usize,
        enable_aec3: bool,
        enable_ns: bool,
        enable_agc2: bool,
    ) -> Option<Self> {
        if sample_rate == 0 || !sample_rate.is_multiple_of(100) {
            return None;
        }
        if channels == 0 || channels > 2 {
            return None;
        }

        let frame_samples = (sample_rate / 100) as usize;
        let stream_cfg = StreamConfig::new(sample_rate, channels as u16);

        let config = Config {
            pipeline: Pipeline {
                maximum_internal_processing_rate: if sample_rate >= 48000 {
                    MaxProcessingRate::Rate48kHz
                } else {
                    MaxProcessingRate::Rate32kHz
                },
                multi_channel_render: channels > 1,
                multi_channel_capture: channels > 1,
                ..Default::default()
            },
            high_pass_filter: Some(HighPassFilter::default()),
            echo_canceller: if enable_aec3 {
                Some(EchoCanceller::default())
            } else {
                None
            },
            noise_suppression: if enable_ns {
                Some(NoiseSuppression {
                    level: NoiseSuppressionLevel::High,
                    analyze_linear_aec_output_when_available: enable_aec3,
                })
            } else {
                None
            },
            gain_controller2: if enable_agc2 {
                Some(GainController2 {
                    input_volume_controller: false,
                    adaptive_digital: Some(AdaptiveDigital::default()),
                    ..Default::default()
                })
            } else {
                None
            },
            ..Default::default()
        };

        let apm = AudioProcessing::builder()
            .config(config)
            .capture_config(stream_cfg)
            .render_config(stream_cfg)
            .build();

        let in_planes = (0..channels).map(|_| vec![0.0f32; frame_samples]).collect();
        let out_planes = (0..channels).map(|_| vec![0.0f32; frame_samples]).collect();

        Some(Self {
            apm,
            channels,
            frame_samples,
            enable_aec3,
            in_planes,
            out_planes,
        })
    }
}

#[inline]
fn i16_to_f32(v: i16) -> f32 {
    (v as f32) / 32768.0f32
}

#[inline]
fn f32_to_i16(v: f32) -> i16 {
    let scaled = (v * 32767.0f32).round();
    if scaled >= 32767.0f32 {
        32767
    } else if scaled <= -32768.0f32 {
        -32768
    } else {
        scaled as i16
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn bwf_sonora_create(
    sample_rate: u32,
    channels: u8,
    enable_aec3: i32,
    enable_ns: i32,
    enable_agc2: i32,
) -> u64 {
    let Some(state) = SonoraState::new(
        sample_rate,
        channels as usize,
        enable_aec3 != 0,
        enable_ns != 0,
        enable_agc2 != 0,
    ) else {
        return 0;
    };
    Box::into_raw(Box::new(state)) as u64
}

/// Feeds a 10ms far-end render frame into the echo canceller.
///
/// # Safety
/// `handle` must be 0 or a live handle returned by `bwf_sonora_create` with no concurrent access.
/// `farend_i16` must be null or valid for reads of `samples` interleaved `i16` values.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn bwf_sonora_process_render(
    handle: u64,
    farend_i16: *const i16,
    samples: u32,
) -> i32 {
    if handle == 0 || farend_i16.is_null() {
        return -1;
    }
    let state = unsafe { &mut *(handle as *mut SonoraState) };
    let expected = state.frame_samples * state.channels;
    if (samples as usize) != expected {
        return -2;
    }

    let src = unsafe { slice::from_raw_parts(farend_i16, expected) };
    for ch in 0..state.channels {
        let plane = &mut state.in_planes[ch];
        for i in 0..state.frame_samples {
            plane[i] = i16_to_f32(src[i * state.channels + ch]);
        }
    }

    let res = if state.channels == 1 {
        let in_refs: [&[f32]; 1] = [&state.in_planes[0]];
        let (out0, _) = state.out_planes.split_at_mut(1);
        let mut out_refs: [&mut [f32]; 1] = [&mut out0[0]];
        state.apm.process_render_f32(&in_refs, &mut out_refs)
    } else {
        let in_refs: [&[f32]; 2] = [&state.in_planes[0], &state.in_planes[1]];
        let (first, rest) = state.out_planes.split_at_mut(1);
        let mut out_refs: [&mut [f32]; 2] = [&mut first[0], &mut rest[0]];
        state.apm.process_render_f32(&in_refs, &mut out_refs)
    };

    match res {
        Ok(()) => 0,
        Err(_) => -3,
    }
}

/// Processes a 10ms near-end capture frame and writes the cleaned PCM into `out_i16`.
///
/// # Safety
/// `handle` must be 0 or a live handle returned by `bwf_sonora_create` with no concurrent access.
/// `nearend_i16` must be null or valid for reads of `samples` interleaved `i16` values, and
/// `out_i16` must be null or valid for writes of `samples` interleaved `i16` values.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn bwf_sonora_process_capture(
    handle: u64,
    nearend_i16: *const i16,
    samples: u32,
    stream_delay_ms: i32,
    out_i16: *mut i16,
) -> i32 {
    if handle == 0 || nearend_i16.is_null() || out_i16.is_null() {
        return -1;
    }
    let state = unsafe { &mut *(handle as *mut SonoraState) };
    let expected = state.frame_samples * state.channels;
    if (samples as usize) != expected {
        return -2;
    }

    if state.enable_aec3 {
        let _ = state.apm.set_stream_delay_ms(stream_delay_ms.clamp(0, 500));
    }

    let src = unsafe { slice::from_raw_parts(nearend_i16, expected) };
    for ch in 0..state.channels {
        let plane = &mut state.in_planes[ch];
        for i in 0..state.frame_samples {
            plane[i] = i16_to_f32(src[i * state.channels + ch]);
        }
    }

    let res = if state.channels == 1 {
        let in_refs: [&[f32]; 1] = [&state.in_planes[0]];
        let (out0, _) = state.out_planes.split_at_mut(1);
        let mut out_refs: [&mut [f32]; 1] = [&mut out0[0]];
        state.apm.process_capture_f32(&in_refs, &mut out_refs)
    } else {
        let in_refs: [&[f32]; 2] = [&state.in_planes[0], &state.in_planes[1]];
        let (first, rest) = state.out_planes.split_at_mut(1);
        let mut out_refs: [&mut [f32]; 2] = [&mut first[0], &mut rest[0]];
        state.apm.process_capture_f32(&in_refs, &mut out_refs)
    };

    if res.is_err() {
        return -3;
    }

    let dst = unsafe { slice::from_raw_parts_mut(out_i16, expected) };
    for i in 0..state.frame_samples {
        for ch in 0..state.channels {
            dst[i * state.channels + ch] = f32_to_i16(state.out_planes[ch][i]);
        }
    }
    0
}

/// Destroys a handle previously returned by `bwf_sonora_create`.
///
/// # Safety
/// `handle` must be 0 or a live handle returned by `bwf_sonora_create` that has not been destroyed
/// and is not concurrently accessed.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn bwf_sonora_destroy(handle: u64) {
    if handle != 0 {
        let _ = unsafe { Box::from_raw(handle as *mut SonoraState) };
    }
}
