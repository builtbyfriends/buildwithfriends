use std::ffi::{CString, c_char, c_void};

unsafe extern "C" {
    fn bwf_vad_create(
        ten_vad_model: *const c_char,
        silero_vad_model: *const c_char,
        threshold: f32,
        min_silence_duration: f32,
        min_speech_duration: f32,
        sample_rate: i32,
    ) -> *mut c_void;
    fn bwf_vad_accept(vad: *mut c_void, samples: *const f32, n: i32);
    fn bwf_vad_detected(vad: *mut c_void) -> i32;
    fn bwf_vad_reset(vad: *mut c_void);
    fn bwf_vad_destroy(vad: *mut c_void);

    fn bwf_asr_create(
        encoder: *const c_char,
        decoder: *const c_char,
        joiner: *const c_char,
        tokens: *const c_char,
        model_type: *const c_char,
        num_threads: i32,
    ) -> *mut c_void;
    fn bwf_asr_stream_create(asr: *mut c_void) -> *mut c_void;
    fn bwf_asr_stream_accept(stream: *mut c_void, sample_rate: i32, samples: *const f32, n: i32);
    fn bwf_asr_stream_input_finished(stream: *mut c_void);
    fn bwf_asr_decode_ready(asr: *mut c_void, stream: *mut c_void) -> i32;
    fn bwf_asr_get_text(asr: *mut c_void, stream: *mut c_void, out_buf: *mut c_char, out_cap: i32)
        -> i32;
    fn bwf_asr_reset(asr: *mut c_void, stream: *mut c_void);
    fn bwf_asr_stream_destroy(stream: *mut c_void);
    fn bwf_asr_destroy(asr: *mut c_void);

    fn bwf_smart_turn_create(onnx_path: *const c_char, num_threads: i32) -> *mut c_void;
    fn bwf_smart_turn_predict(handle: *mut c_void, mel_80x800: *const f32, len: i32) -> f32;
    fn bwf_smart_turn_destroy(handle: *mut c_void);

    fn bwf_audio_hal_open(sample_rate: u32, capture_channels: u8, render_channels: u8) -> u64;
    fn bwf_audio_hal_read_10ms(handle: u64, out_pcm: *mut i16, max_samples: u32) -> i32;
    fn bwf_audio_hal_close(handle: u64);
}

pub struct Vad {
    ptr: *mut c_void,
}

unsafe impl Send for Vad {}

impl Vad {
    pub fn new_ten(model_path: &str, threshold: f32, min_silence_s: f32, min_speech_s: f32) -> Option<Self> {
        let c_ten = CString::new(model_path).ok()?;
        let c_empty = CString::new("").ok()?;
        let ptr = unsafe {
            bwf_vad_create(
                c_ten.as_ptr(),
                c_empty.as_ptr(),
                threshold,
                min_silence_s,
                min_speech_s,
                16000,
            )
        };
        if ptr.is_null() { None } else { Some(Self { ptr }) }
    }

    pub fn accept(&mut self, samples: &[f32]) {
        unsafe { bwf_vad_accept(self.ptr, samples.as_ptr(), samples.len() as i32) };
    }

    pub fn is_speech(&self) -> bool {
        unsafe { bwf_vad_detected(self.ptr) != 0 }
    }

    pub fn reset(&mut self) {
        unsafe { bwf_vad_reset(self.ptr) };
    }
}

impl Drop for Vad {
    fn drop(&mut self) {
        unsafe { bwf_vad_destroy(self.ptr) };
    }
}

pub struct StreamingAsr {
    asr: *mut c_void,
    stream: *mut c_void,
}

unsafe impl Send for StreamingAsr {}

impl StreamingAsr {
    pub fn new(encoder: &str, decoder: &str, joiner: &str, tokens: &str, model_type: &str, threads: i32) -> Option<Self> {
        let c_enc = CString::new(encoder).ok()?;
        let c_dec = CString::new(decoder).ok()?;
        let c_joi = CString::new(joiner).ok()?;
        let c_tok = CString::new(tokens).ok()?;
        let c_typ = CString::new(model_type).ok()?;
        let asr = unsafe {
            bwf_asr_create(
                c_enc.as_ptr(),
                c_dec.as_ptr(),
                c_joi.as_ptr(),
                c_tok.as_ptr(),
                c_typ.as_ptr(),
                threads,
            )
        };
        if asr.is_null() {
            return None;
        }
        let stream = unsafe { bwf_asr_stream_create(asr) };
        if stream.is_null() {
            unsafe { bwf_asr_destroy(asr) };
            return None;
        }
        Some(Self { asr, stream })
    }

    pub fn accept(&mut self, samples: &[f32]) {
        unsafe { bwf_asr_stream_accept(self.stream, 16000, samples.as_ptr(), samples.len() as i32) };
    }

    pub fn decode_and_text(&mut self) -> String {
        unsafe { bwf_asr_decode_ready(self.asr, self.stream) };
        let mut buf = vec![0u8; 8192];
        let n = unsafe {
            bwf_asr_get_text(
                self.asr,
                self.stream,
                buf.as_mut_ptr() as *mut c_char,
                buf.len() as i32,
            )
        };
        if n <= 0 {
            return String::new();
        }
        String::from_utf8_lossy(&buf[..n as usize]).trim().to_string()
    }

    pub fn flush_tail(&mut self) -> String {
        let silence = [0.0f32; 4800]; // 300 ms tail padding to release right-context hold
        self.accept(&silence);
        unsafe { bwf_asr_stream_input_finished(self.stream) };
        self.decode_and_text()
    }

    pub fn reset(&mut self) {
        unsafe { bwf_asr_reset(self.asr, self.stream) };
    }
}

impl Drop for StreamingAsr {
    fn drop(&mut self) {
        unsafe {
            bwf_asr_stream_destroy(self.stream);
            bwf_asr_destroy(self.asr);
        }
    }
}

pub struct SmartTurn {
    ptr: *mut c_void,
}

unsafe impl Send for SmartTurn {}

impl SmartTurn {
    pub fn new(onnx_path: &str, threads: i32) -> Option<Self> {
        let c_path = CString::new(onnx_path).ok()?;
        let ptr = unsafe { bwf_smart_turn_create(c_path.as_ptr(), threads) };
        if ptr.is_null() { None } else { Some(Self { ptr }) }
    }

    pub fn predict(&self, mel_80x800: &[f32]) -> Option<f32> {
        let p = unsafe { bwf_smart_turn_predict(self.ptr, mel_80x800.as_ptr(), mel_80x800.len() as i32) };
        if p >= 0.0 { Some(p) } else { None }
    }
}

impl Drop for SmartTurn {
    fn drop(&mut self) {
        unsafe { bwf_smart_turn_destroy(self.ptr) };
    }
}

pub struct AudioCapture {
    handle: u64,
}

impl AudioCapture {
    /// Opens CoreAudio HAL Tuple at 48 kHz mono capture (keeps AirPods on 48 kHz A2DP output).
    pub fn open_48k() -> Option<Self> {
        let handle = unsafe { bwf_audio_hal_open(48000, 1, 2) };
        if handle == 0 { None } else { Some(Self { handle }) }
    }

    /// Pops up to 480 samples (10 ms @ 48 kHz) from the lock-free SPSC ring.
    pub fn read_10ms(&self, out: &mut [i16; 480]) -> usize {
        let n = unsafe { bwf_audio_hal_read_10ms(self.handle, out.as_mut_ptr(), 480) };
        if n > 0 { n as usize } else { 0 }
    }
}

impl Drop for AudioCapture {
    fn drop(&mut self) {
        unsafe { bwf_audio_hal_close(self.handle) };
    }
}
