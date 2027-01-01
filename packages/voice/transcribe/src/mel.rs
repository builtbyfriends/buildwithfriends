use rustfft::{FftPlanner, num_complex::Complex};
use std::f32::consts::PI;

pub const SAMPLE_RATE: usize = 16_000;
pub const WINDOW_SAMPLES: usize = 8 * SAMPLE_RATE; // 128,000 samples (8 s)
pub const N_FFT: usize = 400;
pub const HOP_LENGTH: usize = 160;
pub const N_MELS: usize = 80;
pub const N_FRAMES: usize = 800;
const N_BINS: usize = N_FFT / 2 + 1; // 201

/// Exact Whisper 80-bin log-mel feature extractor for Pipecat smart-turn-v3 (chunk_length=8).
pub struct WhisperMel {
    hann: [f32; N_FFT],
    mel_filters: Vec<f32>, // [N_MELS * N_BINS]
    fft: std::sync::Arc<dyn rustfft::Fft<f32>>,
}

impl WhisperMel {
    pub fn new() -> Self {
        let mut hann = [0.0f32; N_FFT];
        for (i, slot) in hann.iter_mut().enumerate() {
            *slot = 0.5 * (1.0 - (2.0 * PI * i as f32 / N_FFT as f32).cos());
        }
        let mel_filters = build_slaney_mel_filters();
        let mut planner = FftPlanner::<f32>::new();
        let fft = planner.plan_fft_forward(N_FFT);
        Self { hann, mel_filters, fft }
    }

    /// Extracts `[80, 800]` float32 log-mel tensor (row-major `[mel * 800 + frame]`).
    /// Pads zeros at the start if `audio.len() < 128_000`, or takes the last 8 s if longer.
    pub fn extract(&self, audio: &[f32]) -> Vec<f32> {
        let mut padded = vec![0.0f32; WINDOW_SAMPLES];
        if audio.len() >= WINDOW_SAMPLES {
            padded.copy_from_slice(&audio[audio.len() - WINDOW_SAMPLES..]);
        } else {
            let offset = WINDOW_SAMPLES - audio.len();
            padded[offset..].copy_from_slice(audio);
        }

        // WhisperFeatureExtractor(do_normalize=True): zero-mean unit-variance normalization
        let mean = padded.iter().sum::<f32>() / WINDOW_SAMPLES as f32;
        let var = padded.iter().map(|&x| (x - mean) * (x - mean)).sum::<f32>() / WINDOW_SAMPLES as f32;
        let inv_std = 1.0 / (var + 1e-7).sqrt();
        for x in &mut padded {
            *x = (*x - mean) * inv_std;
        }

        // Reflect-pad by N_FFT / 2 on both sides (center=True STFT)
        let pad = N_FFT / 2;
        let mut signal = vec![0.0f32; WINDOW_SAMPLES + 2 * pad];
        signal[pad..pad + WINDOW_SAMPLES].copy_from_slice(&padded);
        for i in 0..pad {
            signal[pad - 1 - i] = padded[i + 1];
            signal[pad + WINDOW_SAMPLES + i] = padded[WINDOW_SAMPLES - 2 - i];
        }

        let mut mel_spec = vec![0.0f32; N_MELS * N_FRAMES];
        let mut buf = vec![Complex::new(0.0f32, 0.0f32); N_FFT];
        let mut mag_sq = [0.0f32; N_BINS];
        let mut max_val = f32::NEG_INFINITY;

        for frame in 0..N_FRAMES {
            let start = frame * HOP_LENGTH;
            for i in 0..N_FFT {
                buf[i] = Complex::new(signal[start + i] * self.hann[i], 0.0);
            }
            self.fft.process(&mut buf);
            for k in 0..N_BINS {
                mag_sq[k] = buf[k].re * buf[k].re + buf[k].im * buf[k].im;
            }
            for m in 0..N_MELS {
                let row = &self.mel_filters[m * N_BINS..(m + 1) * N_BINS];
                let mut sum = 0.0f32;
                for k in 0..N_BINS {
                    sum += row[k] * mag_sq[k];
                }
                let log_val = sum.max(1e-10).log10();
                if log_val > max_val {
                    max_val = log_val;
                }
                mel_spec[m * N_FRAMES + frame] = log_val;
            }
        }

        let floor = max_val - 8.0;
        for v in &mut mel_spec {
            *v = (v.max(floor) + 4.0) / 4.0;
        }
        mel_spec
    }
}

fn hz_to_mel_slaney(hz: f32) -> f32 {
    let f_sp = 200.0 / 3.0;
    let min_log_hz = 1000.0;
    let min_log_mel = min_log_hz / f_sp;
    let logstep = (6.4f32).ln() / 27.0;
    if hz >= min_log_hz {
        min_log_mel + (hz / min_log_hz).ln() / logstep
    } else {
        hz / f_sp
    }
}

fn mel_to_hz_slaney(mel: f32) -> f32 {
    let f_sp = 200.0 / 3.0;
    let min_log_hz = 1000.0;
    let min_log_mel = min_log_hz / f_sp;
    let logstep = (6.4f32).ln() / 27.0;
    if mel >= min_log_mel {
        min_log_hz * (logstep * (mel - min_log_mel)).exp()
    } else {
        mel * f_sp
    }
}

fn build_slaney_mel_filters() -> Vec<f32> {
    let f_max = (SAMPLE_RATE / 2) as f32;
    let mel_min = hz_to_mel_slaney(0.0);
    let mel_max = hz_to_mel_slaney(f_max);
    let mut mel_pts = Vec::with_capacity(N_MELS + 2);
    for i in 0..(N_MELS + 2) {
        let m = mel_min + (mel_max - mel_min) * (i as f32) / ((N_MELS + 1) as f32);
        mel_pts.push(mel_to_hz_slaney(m));
    }

    let mut fft_freqs = [0.0f32; N_BINS];
    for (k, slot) in fft_freqs.iter_mut().enumerate() {
        *slot = (k as f32) * (SAMPLE_RATE as f32) / (N_FFT as f32);
    }

    let mut weights = vec![0.0f32; N_MELS * N_BINS];
    for m in 0..N_MELS {
        let f_left = mel_pts[m];
        let f_center = mel_pts[m + 1];
        let f_right = mel_pts[m + 2];
        let enorm = 2.0 / (f_right - f_left);
        for k in 0..N_BINS {
            let f = fft_freqs[k];
            let lower = (f - f_left) / (f_center - f_left);
            let upper = (f_right - f) / (f_right - f_center);
            weights[m * N_BINS + k] = lower.min(upper).max(0.0) * enorm;
        }
    }
    weights
}
