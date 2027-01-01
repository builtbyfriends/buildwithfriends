mod engine;
mod ffi;
mod mel;
mod models;

use engine::{EngineEvent, SendMode, TurnEngine};
use ffi::{AudioCapture, SmartTurn, StreamingAsr, Vad};
use serde::{Deserialize, Serialize};
use std::io::{self, BufRead, Write};
use std::sync::mpsc;
use std::thread;
use std::time::Duration;

#[derive(Debug, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
enum Order {
    Arm {
        #[serde(default = "default_auto")]
        mode: SendMode,
        grace_ms: Option<u64>,
    },
    Disarm,
    PttDown,
    PttUp,
    Cancel,
    SetMode {
        mode: SendMode,
        grace_ms: Option<u64>,
    },
}

fn default_auto() -> SendMode {
    SendMode::Auto
}

#[derive(Debug, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
enum News {
    Ready,
    Downloading { progress: f32, note: String },
    Failed { note: String },
}

fn emit_json<T: Serialize>(v: &T) {
    if let Ok(line) = serde_json::to_string(v) {
        let mut out = io::stdout().lock();
        let _ = writeln!(out, "{line}");
        let _ = out.flush();
    }
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.len() >= 2 && args[1] == "--download-models" {
        match models::ensure_models(|p, note| {
            emit_json(&News::Downloading {
                progress: p,
                note: note.to_string(),
            });
        }) {
            Ok(_) => emit_json(&News::Ready),
            Err(e) => {
                emit_json(&News::Failed { note: e });
                std::process::exit(1);
            }
        }
        return;
    }

    if args.len() >= 3 && args[1] == "--replay" {
        let mode = if args.iter().any(|a| a == "--draft") {
            SendMode::Draft
        } else {
            SendMode::Auto
        };
        if let Err(e) = run_replay(&args[2], mode) {
            eprintln!("replay error: {e}");
            std::process::exit(1);
        }
        return;
    }

    run_live();
}

fn load_engine(mode: SendMode) -> Result<TurnEngine, String> {
    let paths = models::ensure_models(|p, note| {
        emit_json(&News::Downloading {
            progress: p,
            note: note.to_string(),
        });
    })?;

    let vad = Vad::new_ten(&paths.ten_vad, 0.55, 0.20, 0.15)
        .ok_or_else(|| "Failed to initialize TEN VAD.".to_string())?;
    let asr = StreamingAsr::new(
        &paths.asr_encoder,
        &paths.asr_decoder,
        &paths.asr_joiner,
        &paths.asr_tokens,
        "nemo_transducer",
        2,
    )
    .ok_or_else(|| "Failed to initialize Nemotron streaming ASR.".to_string())?;
    let smart_turn = SmartTurn::new(&paths.smart_turn, 2);

    Ok(TurnEngine::new(vad, asr, smart_turn, mode))
}

fn run_live() {
    let (tx, rx) = mpsc::channel::<Order>();
    thread::spawn(move || {
        let stdin = io::stdin();
        for line in stdin.lock().lines().map_while(Result::ok) {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            if let Ok(order) = serde_json::from_str::<Order>(trimmed) {
                if tx.send(order).is_err() {
                    break;
                }
            }
        }
    });

    let mut engine: Option<TurnEngine> = None;
    let mut audio: Option<AudioCapture> = None;
    let mut armed = false;
    let mut frame_buf = [0i16; 480];

    emit_json(&News::Ready);

    loop {
        // Drain control orders from desktop app
        loop {
            let res = if armed {
                rx.try_recv().map_err(|e| match e {
                    mpsc::TryRecvError::Empty => false,
                    mpsc::TryRecvError::Disconnected => true,
                })
            } else {
                rx.recv().map_err(|_| true)
            };

            match res {
                Ok(order) => match order {
                    Order::Arm { mode, grace_ms } => {
                        if engine.is_none() {
                            match load_engine(mode) {
                                Ok(e) => engine = Some(e),
                                Err(note) => {
                                    emit_json(&News::Failed { note });
                                    continue;
                                }
                            }
                        }
                        if let Some(ref mut e) = engine {
                            e.set_mode(mode, grace_ms);
                        }
                        if audio.is_none() {
                            match AudioCapture::open_48k() {
                                Some(cap) => audio = Some(cap),
                                None => {
                                    emit_json(&News::Failed {
                                        note: "Could not open microphone.".into(),
                                    });
                                    continue;
                                }
                            }
                        }
                        armed = true;
                        emit_json(&EngineEvent::Listening { on: true });
                    }
                    Order::Disarm => {
                        armed = false;
                        if let Some(ref mut e) = engine {
                            for ev in e.cancel() {
                                emit_json(&ev);
                            }
                        }
                        // Close CoreAudio capture immediately so macOS orange mic dot turns off
                        audio = None;
                    }
                    Order::PttDown => {
                        if engine.is_none() {
                            match load_engine(SendMode::Auto) {
                                Ok(e) => engine = Some(e),
                                Err(note) => {
                                    emit_json(&News::Failed { note });
                                    continue;
                                }
                            }
                        }
                        if audio.is_none() {
                            match AudioCapture::open_48k() {
                                Some(cap) => audio = Some(cap),
                                None => {
                                    emit_json(&News::Failed {
                                        note: "Could not open microphone.".into(),
                                    });
                                    continue;
                                }
                            }
                        }
                        armed = true;
                        if let Some(ref mut e) = engine {
                            for ev in e.ptt_down() {
                                emit_json(&ev);
                            }
                        }
                    }
                    Order::PttUp => {
                        if let Some(ref mut e) = engine {
                            for ev in e.ptt_up() {
                                emit_json(&ev);
                            }
                        }
                        armed = false;
                        audio = None;
                    }
                    Order::Cancel => {
                        if let Some(ref mut e) = engine {
                            for ev in e.cancel() {
                                emit_json(&ev);
                            }
                        }
                    }
                    Order::SetMode { mode, grace_ms } => {
                        if let Some(ref mut e) = engine {
                            e.set_mode(mode, grace_ms);
                        }
                    }
                },
                Err(true) => {
                    // stdin closed: desktop exited, tear down audio cleanly
                    return;
                }
                Err(false) => break,
            }
        }

        if armed {
            if let (Some(cap), Some(eng)) = (audio.as_ref(), engine.as_mut()) {
                let mut got_frame = false;
                while cap.read_10ms(&mut frame_buf) == 480 {
                    got_frame = true;
                    for ev in eng.process_48k_frame(&frame_buf) {
                        emit_json(&ev);
                    }
                }
                if !got_frame {
                    thread::sleep(Duration::from_millis(5));
                }
            }
        }
    }
}

/// Deterministic virtual-clock replay of a 16 kHz mono 16-bit PCM WAV file.
fn run_replay(wav_path: &str, mode: SendMode) -> Result<(), String> {
    let bytes = std::fs::read(wav_path).map_err(|e| format!("read {wav_path}: {e}"))?;
    let samples = parse_wav_pcm16_16k(&bytes)?;
    let mut eng = load_engine(mode)?;

    let mut t_ms: u64 = 0;
    let mut frame = [0.0f32; 160];
    // Feed audio + 4.0 s trailing silence so grace / EOT can complete deterministically
    let total = samples.len() + 16_000 * 4;
    let mut idx = 0;
    while idx < total {
        for i in 0..160 {
            frame[i] = if idx + i < samples.len() {
                samples[idx + i]
            } else {
                0.0
            };
        }
        idx += 160;
        t_ms += 10;
        for ev in eng.process_16k_frame(&frame) {
            if !matches!(ev, EngineEvent::Level { .. }) {
                let obj = serde_json::json!({ "t_ms": t_ms, "event": ev });
                emit_json(&obj);
            }
        }
    }
    Ok(())
}

fn parse_wav_pcm16_16k(bytes: &[u8]) -> Result<Vec<f32>, String> {
    if bytes.len() < 44 || &bytes[0..4] != b"RIFF" || &bytes[8..12] != b"WAVE" {
        return Err("Not a valid RIFF/WAVE file".into());
    }
    let mut pos = 12;
    while pos + 8 <= bytes.len() {
        let id = &bytes[pos..pos + 4];
        let size = u32::from_le_bytes(bytes[pos + 4..pos + 8].try_into().unwrap()) as usize;
        pos += 8;
        if id == b"data" {
            let end = (pos + size).min(bytes.len());
            let mut out = Vec::with_capacity((end - pos) / 2);
            let mut i = pos;
            while i + 1 < end {
                let s = i16::from_le_bytes([bytes[i], bytes[i + 1]]);
                out.push(s as f32 / 32768.0);
                i += 2;
            }
            return Ok(out);
        }
        pos += size + (size % 2);
    }
    Err("No data chunk found in WAV".into())
}
