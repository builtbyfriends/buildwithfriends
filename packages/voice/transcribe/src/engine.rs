use crate::ffi::{SmartTurn, StreamingAsr, Vad};
use crate::mel::{WINDOW_SAMPLES, WhisperMel};
use serde::{Deserialize, Serialize};
use sonora::config::{EchoCanceller, GainController2, HighPassFilter, NoiseSuppression, NoiseSuppressionLevel};
use sonora::{AudioProcessing, Config, StreamConfig};
use std::collections::VecDeque;

const PRE_ROLL_SAMPLES: usize = 5_600; // 350 ms @ 16 kHz
const FRAME_16K: usize = 160; // 10 ms @ 16 kHz
const SILENCE_EOT_MS: u64 = 240; // Silence before checking command / smart-turn-v3
const RECHECK_EOT_MS: u64 = 320; // Interval between re-checks while holding
const MAX_HOLD_SILENCE_MS: u64 = 2_800; // Hard cap when smart-turn keeps saying hold
const DEFAULT_GRACE_MS: u64 = 1_000;
const SMART_TURN_THRESHOLD: f32 = 0.50;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SendMode {
    /// Audio-native EOT triggers a cancellable grace ring + explicit "send it" sends immediately.
    Auto,
    /// Drafts inline; only explicit "send it" (or PTT release) sends automatically.
    Draft,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum EngineEvent {
    Listening { on: bool },
    Level { level: f32 },
    Partial { committed: String, volatile: String },
    Grace { ms: u64, text: String, prob: f32 },
    GraceCancelled,
    Send { text: String, reason: String, prob: f32 },
    Cancelled,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Phase {
    Idle,
    Speaking,
    Grace { elapsed_ms: u64, duration_ms: u64 },
}

pub struct TurnEngine {
    vad: Vad,
    asr: StreamingAsr,
    smart_turn: Option<SmartTurn>,
    mel: WhisperMel,
    apm: AudioProcessing,

    mode: SendMode,
    grace_ms: u64,
    ptt_active: bool,
    phase: Phase,

    pre_roll: VecDeque<f32>,
    turn_audio: VecDeque<f32>,
    pending_asr_samples: Vec<f32>,

    silence_ms: u64,
    speech_ms: u64,
    last_eot_check_ms: u64,
    last_partial_text: String,
    committed_words: Vec<String>,
    grace_text: String,
    grace_prob: f32,
    level_tick: u64,
}

impl TurnEngine {
    pub fn new(vad: Vad, asr: StreamingAsr, smart_turn: Option<SmartTurn>, mode: SendMode) -> Self {
        let config = Config {
            high_pass_filter: Some(HighPassFilter::default()),
            echo_canceller: Some(EchoCanceller::default()),
            noise_suppression: Some(NoiseSuppression {
                level: NoiseSuppressionLevel::High,
                analyze_linear_aec_output_when_available: false,
            }),
            gain_controller2: Some(GainController2::default()),
            ..Default::default()
        };
        let stream_cfg = StreamConfig::new(48_000, 1);
        let apm = AudioProcessing::builder()
            .config(config)
            .capture_config(stream_cfg)
            .build();

        Self {
            vad,
            asr,
            smart_turn,
            mel: WhisperMel::new(),
            apm,
            mode,
            grace_ms: DEFAULT_GRACE_MS,
            ptt_active: false,
            phase: Phase::Idle,
            pre_roll: VecDeque::with_capacity(PRE_ROLL_SAMPLES + FRAME_16K),
            turn_audio: VecDeque::with_capacity(WINDOW_SAMPLES + FRAME_16K),
            pending_asr_samples: Vec::with_capacity(1600),
            silence_ms: 0,
            speech_ms: 0,
            last_eot_check_ms: 0,
            last_partial_text: String::new(),
            committed_words: Vec::new(),
            grace_text: String::new(),
            grace_prob: 0.0,
            level_tick: 0,
        }
    }

    pub fn set_mode(&mut self, mode: SendMode, grace_ms: Option<u64>) {
        self.mode = mode;
        if let Some(ms) = grace_ms {
            self.grace_ms = ms.clamp(400, 3000);
        }
    }

    pub fn ptt_down(&mut self) -> Vec<EngineEvent> {
        self.ptt_active = true;
        if self.phase == Phase::Idle {
            self.begin_speaking();
            return vec![EngineEvent::Listening { on: true }];
        }
        Vec::new()
    }

    pub fn ptt_up(&mut self) -> Vec<EngineEvent> {
        self.ptt_active = false;
        let mut events = Vec::new();
        if self.phase == Phase::Idle {
            return events;
        }
        let raw = self.flush_asr_text();
        let cleaned = clean_utterance(&raw);
        if !cleaned.is_empty() {
            let (stripped, _was_cmd) = strip_send_command(&cleaned);
            let final_text = if stripped.is_empty() { cleaned } else { stripped };
            events.push(EngineEvent::Send {
                text: final_text,
                reason: "ptt".into(),
                prob: 1.0,
            });
        } else {
            events.push(EngineEvent::Cancelled);
        }
        self.reset_turn();
        events.push(EngineEvent::Listening { on: false });
        events
    }

    pub fn cancel(&mut self) -> Vec<EngineEvent> {
        self.ptt_active = false;
        self.reset_turn();
        vec![EngineEvent::Cancelled, EngineEvent::Listening { on: false }]
    }

    /// Processes one 10 ms frame of 48 kHz mono i16 PCM (480 samples) from CoreAudio HAL.
    pub fn process_48k_frame(&mut self, pcm_48k: &[i16; 480]) -> Vec<EngineEvent> {
        let mut f48 = [0.0f32; 480];
        for i in 0..480 {
            f48[i] = pcm_48k[i] as f32 / 32768.0;
        }
        // Run sonora NS + AGC2 at native 48 kHz
        let mut clean_48k = [0.0f32; 480];
        let _ = self.apm.process_capture_f32(&[&f48], &mut [&mut clean_48k]);

        // 3:1 box-averaged decimation 48 kHz -> 16 kHz (160 samples = 10 ms)
        let mut f16 = [0.0f32; FRAME_16K];
        for i in 0..FRAME_16K {
            let base = i * 3;
            f16[i] = (clean_48k[base] + clean_48k[base + 1] + clean_48k[base + 2]) / 3.0;
        }
        self.process_16k_frame(&f16)
    }

    /// Processes one 10 ms frame of 16 kHz mono f32 PCM (160 samples).
    /// APM runs at 48 kHz in `process_48k_frame` before decimation; 16 kHz callers pass already-clean PCM.
    pub fn process_16k_frame(&mut self, frame: &[f32; FRAME_16K]) -> Vec<EngineEvent> {
        let clean = *frame;

        let mut events = Vec::new();

        // Compute RMS level every 50 ms for composer waveform
        self.level_tick += 10;
        if self.level_tick % 50 == 0 {
            let energy: f32 = clean.iter().map(|&x| x * x).sum::<f32>() / FRAME_16K as f32;
            let level = (energy.sqrt() * 6.5).clamp(0.0, 1.0);
            events.push(EngineEvent::Level { level });
        }

        // Maintain 350 ms pre-roll ring buffer
        for &s in &clean {
            if self.pre_roll.len() >= PRE_ROLL_SAMPLES {
                self.pre_roll.pop_front();
            }
            self.pre_roll.push_back(s);
        }

        self.vad.accept(&clean);
        let speech_now = self.vad.is_speech() || self.ptt_active;

        match self.phase {
            Phase::Idle => {
                if speech_now {
                    self.begin_speaking();
                    events.push(EngineEvent::Listening { on: true });
                    self.push_turn_audio(&clean);
                    self.decode_step(&mut events);
                }
            }
            Phase::Speaking => {
                self.push_turn_audio(&clean);
                if speech_now {
                    self.speech_ms += 10;
                    self.silence_ms = 0;
                    self.last_eot_check_ms = 0;
                    self.decode_step(&mut events);
                } else {
                    self.silence_ms += 10;
                    self.decode_step(&mut events);

                    if !self.ptt_active && self.silence_ms >= SILENCE_EOT_MS {
                        let should_check = self.last_eot_check_ms == 0
                            || self.silence_ms.saturating_sub(self.last_eot_check_ms) >= RECHECK_EOT_MS;
                        if should_check {
                            self.last_eot_check_ms = self.silence_ms;
                            self.evaluate_endpoint(&mut events);
                        }
                    }
                }
            }
            Phase::Grace { elapsed_ms, duration_ms } => {
                if speech_now {
                    // User resumed speaking during grace ring — cancel grace and keep appending!
                    self.phase = Phase::Speaking;
                    self.silence_ms = 0;
                    self.last_eot_check_ms = 0;
                    events.push(EngineEvent::GraceCancelled);
                    self.push_turn_audio(&clean);
                    self.decode_step(&mut events);
                } else {
                    let next_elapsed = elapsed_ms + 10;
                    if next_elapsed >= duration_ms {
                        let text = self.grace_text.clone();
                        let prob = self.grace_prob;
                        events.push(EngineEvent::Send {
                            text,
                            reason: "eot".into(),
                            prob,
                        });
                        self.reset_turn();
                        events.push(EngineEvent::Listening { on: false });
                    } else {
                        self.phase = Phase::Grace {
                            elapsed_ms: next_elapsed,
                            duration_ms,
                        };
                    }
                }
            }
        }

        events
    }

    fn begin_speaking(&mut self) {
        self.phase = Phase::Speaking;
        self.silence_ms = 0;
        self.speech_ms = 0;
        self.last_eot_check_ms = 0;
        self.last_partial_text.clear();
        self.committed_words.clear();
        self.turn_audio.clear();
        self.pending_asr_samples.clear();
        self.asr.reset();

        // Prepend 350 ms pre-roll so initial consonants are never clipped
        let pre: Vec<f32> = self.pre_roll.iter().copied().collect();
        self.asr.accept(&pre);
        for &s in &pre {
            self.turn_audio.push_back(s);
        }
    }

    fn push_turn_audio(&mut self, frame: &[f32; FRAME_16K]) {
        self.pending_asr_samples.extend_from_slice(frame);
        for &s in frame {
            if self.turn_audio.len() >= WINDOW_SAMPLES {
                self.turn_audio.pop_front();
            }
            self.turn_audio.push_back(s);
        }
    }

    fn decode_step(&mut self, events: &mut Vec<EngineEvent>) {
        // Feed ASR in >= 80 ms (1280 samples) chunks to match Nemotron 80 ms cache frames
        if self.pending_asr_samples.len() < 1280 {
            return;
        }
        self.asr.accept(&self.pending_asr_samples);
        self.pending_asr_samples.clear();

        let text = clean_utterance(&self.asr.decode_and_text());
        if text != self.last_partial_text && !text.is_empty() {
            self.last_partial_text = text.clone();
            let (committed, volatile) = split_committed_volatile(&mut self.committed_words, &text);
            events.push(EngineEvent::Partial { committed, volatile });
        }
    }

    fn flush_asr_text(&mut self) -> String {
        if !self.pending_asr_samples.is_empty() {
            self.asr.accept(&self.pending_asr_samples);
            self.pending_asr_samples.clear();
        }
        self.asr.flush_tail()
    }

    fn evaluate_endpoint(&mut self, events: &mut Vec<EngineEvent>) {
        // Feed any remaining buffered samples and decode without destroying stream state
        if !self.pending_asr_samples.is_empty() {
            self.asr.accept(&self.pending_asr_samples);
            self.pending_asr_samples.clear();
        }
        let current = clean_utterance(&self.asr.decode_and_text());
        if current.is_empty() {
            if self.silence_ms >= 900 {
                // Noise/cough triggered VAD but produced zero words — quietly reset
                self.reset_turn();
                events.push(EngineEvent::Listening { on: false });
            }
            return;
        }

        // Check utterance-atomic rollback commands ("scratch that", "cancel that")
        if is_cancel_command(&current) {
            self.reset_turn();
            events.push(EngineEvent::Cancelled);
            events.push(EngineEvent::Listening { on: false });
            return;
        }

        // Path 1: Explicit trailing send command ("send it", "over and out")
        let (_stripped, is_cmd) = strip_send_command(&current);
        if is_cmd {
            // Flush tail to make sure we didn't clip the word right before "send it"
            let flushed = clean_utterance(&self.flush_asr_text());
            let (final_body, still_cmd) = strip_send_command(&flushed);
            if still_cmd && !final_body.is_empty() {
                events.push(EngineEvent::Send {
                    text: final_body,
                    reason: "command".into(),
                    prob: 1.0,
                });
                self.reset_turn();
                events.push(EngineEvent::Listening { on: false });
                return;
            }
        }

        // Path 2: Audio-native prosodic EOT via Pipecat smart-turn-v3
        let prob = if let Some(ref st) = self.smart_turn {
            let audio: Vec<f32> = self.turn_audio.iter().copied().collect();
            let mel = self.mel.extract(&audio);
            st.predict(&mel).unwrap_or(0.0)
        } else if self.silence_ms >= 1_000 {
            1.0
        } else {
            0.0
        };

        let timed_out = self.silence_ms >= MAX_HOLD_SILENCE_MS;
        if prob >= SMART_TURN_THRESHOLD || timed_out {
            match self.mode {
                SendMode::Auto => {
                    // Emit updated clean partial and enter cancellable grace ring
                    let (committed, volatile) = (current.clone(), String::new());
                    events.push(EngineEvent::Partial { committed, volatile });
                    self.grace_text = current.clone();
                    self.grace_prob = prob;
                    self.phase = Phase::Grace {
                        elapsed_ms: 0,
                        duration_ms: self.grace_ms,
                    };
                    events.push(EngineEvent::Grace {
                        ms: self.grace_ms,
                        text: current,
                        prob,
                    });
                }
                SendMode::Draft => {
                    // Commit draft cleanly into composer without auto-sending
                    events.push(EngineEvent::Partial {
                        committed: current,
                        volatile: String::new(),
                    });
                    if timed_out {
                        self.reset_turn();
                        events.push(EngineEvent::Listening { on: false });
                    }
                }
            }
        }
    }

    fn reset_turn(&mut self) {
        self.phase = Phase::Idle;
        self.silence_ms = 0;
        self.speech_ms = 0;
        self.last_eot_check_ms = 0;
        self.last_partial_text.clear();
        self.committed_words.clear();
        self.grace_text.clear();
        self.grace_prob = 0.0;
        self.turn_audio.clear();
        self.pending_asr_samples.clear();
        self.vad.reset();
        self.asr.reset();
    }
}

/// Normalizes ASR whitespace and strips stray leading/trailing spaces.
pub fn clean_utterance(raw: &str) -> String {
    raw.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Splits streaming text into stable committed prefix + volatile trailing 1-2 words,
/// comparing punctuation-stripped lowercased tokens so punctuation flicker never resets LCP.
fn split_committed_volatile(prev_committed: &mut Vec<String>, text: &str) -> (String, String) {
    let words: Vec<&str> = text.split_whitespace().collect();
    if words.len() <= 2 {
        return (String::new(), text.to_string());
    }
    let commit_count = words.len() - 2;
    let mut stable = Vec::with_capacity(commit_count);
    for (i, w) in words[..commit_count].iter().enumerate() {
        if i < prev_committed.len() && norm_token(&prev_committed[i]) == norm_token(w) {
            stable.push(w.to_string());
        } else {
            stable.push(w.to_string());
        }
    }
    *prev_committed = stable.clone();
    let committed = stable.join(" ");
    let volatile = words[commit_count..].join(" ");
    (committed, volatile)
}

fn norm_token(w: &str) -> String {
    w.trim_matches(|c: char| !c.is_alphanumeric() && c != '\'')
        .to_ascii_lowercase()
}

fn is_cancel_command(text: &str) -> bool {
    let norm: Vec<String> = text.split_whitespace().map(norm_token).filter(|s| !s.is_empty()).collect();
    matches!(
        norm.as_slice(),
        [a, b] if (a == "scratch" && b == "that") || (a == "cancel" && b == "that")
    ) || matches!(norm.as_slice(), [a] if a == "cancel")
}

/// Checks if `text` ends with an explicit send command ("send it" or "over and out").
/// Returns `(stripped_body, matched)`. Never matches mid-sentence occurrences like "send it tomorrow".
pub fn strip_send_command(text: &str) -> (String, bool) {
    let words: Vec<&str> = text.split_whitespace().collect();
    let norm: Vec<String> = words.iter().map(|w| norm_token(w)).collect();
    let n = norm.len();

    let strip_n = if n >= 3 && norm[n - 3] == "over" && norm[n - 2] == "and" && norm[n - 1] == "out" {
        3
    } else if n >= 2 && norm[n - 2] == "send" && norm[n - 1] == "it" {
        2
    } else {
        return (text.to_string(), false);
    };

    if n == strip_n {
        return (String::new(), true);
    }

    let mut body = words[..n - strip_n].join(" ");
    // Trim trailing clause separator right before the spoken command (", send it" -> "")
    while body.ends_with(',') || body.ends_with(';') || body.ends_with('-') || body.ends_with('—') {
        body.pop();
        body = body.trim_end().to_string();
    }
    (body, true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strips_trailing_send_it_and_keeps_mid_sentence() {
        let (body, matched) = strip_send_command("Check the pull request, send it.");
        assert!(matched);
        assert_eq!(body, "Check the pull request");

        let (body2, matched2) = strip_send_command("Please send it to Bob tomorrow.");
        assert!(!matched2);
        assert_eq!(body2, "Please send it to Bob tomorrow.");

        let (body3, matched3) = strip_send_command("Run the build now send it");
        assert!(matched3);
        assert_eq!(body3, "Run the build now");
    }

    #[test]
    fn detects_cancel_commands() {
        assert!(is_cancel_command("Scratch that."));
        assert!(is_cancel_command("cancel that!"));
        assert!(!is_cancel_command("Don't cancel the deploy"));
    }
}
