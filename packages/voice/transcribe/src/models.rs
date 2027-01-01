use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

const TEN_VAD_URL: &str =
    "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/ten-vad.onnx";
const SMART_TURN_URL: &str =
    "https://huggingface.co/pipecat-ai/smart-turn-v3/resolve/main/smart-turn-v3.2-cpu.onnx";
const ASR_DIR_NAME: &str = "sherpa-onnx-nemotron-speech-streaming-en-0.6b-80ms-int8-2026-04-25";
const ASR_TAR_URL: &str = "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-nemotron-speech-streaming-en-0.6b-80ms-int8-2026-04-25.tar.bz2";

pub struct ModelPaths {
    pub ten_vad: String,
    pub smart_turn: String,
    pub asr_encoder: String,
    pub asr_decoder: String,
    pub asr_joiner: String,
    pub asr_tokens: String,
}

pub fn models_dir() -> PathBuf {
    if let Ok(dir) = std::env::var("BWF_MODELS_DIR") {
        if !dir.is_empty() {
            return PathBuf::from(dir);
        }
    }
    if let Ok(home) = std::env::var("HOME") {
        #[cfg(target_os = "macos")]
        {
            return PathBuf::from(home).join("Library/Application Support/buildwithfriends/models");
        }
        #[cfg(not(target_os = "macos"))]
        {
            return PathBuf::from(home).join(".local/share/buildwithfriends/models");
        }
    }
    PathBuf::from(".bwf-models")
}

pub fn ensure_models<F: FnMut(f32, &str)>(mut on_progress: F) -> Result<ModelPaths, String> {
    let dir = models_dir();
    fs::create_dir_all(&dir).map_err(|e| format!("create models dir: {e}"))?;

    let ten_vad = dir.join("ten-vad.onnx");
    if !ten_vad.exists() {
        on_progress(0.05, "Downloading voice activity model (TEN VAD)…");
        download_file(TEN_VAD_URL, &ten_vad)?;
    }

    let smart_turn = dir.join("smart-turn-v3.2-cpu.onnx");
    if !smart_turn.exists() {
        on_progress(0.15, "Downloading turn-detection model (Smart Turn v3)…");
        download_file(SMART_TURN_URL, &smart_turn)?;
    }

    let asr_dir = dir.join(ASR_DIR_NAME);
    let encoder = asr_dir.join("encoder.int8.onnx");
    let decoder = asr_dir.join("decoder.int8.onnx");
    let joiner = asr_dir.join("joiner.int8.onnx");
    let tokens = asr_dir.join("tokens.txt");

    if !(encoder.exists() && decoder.exists() && joiner.exists() && tokens.exists()) {
        on_progress(0.25, "Downloading local speech model (Nemotron 80ms)…");
        let tar_path = dir.join(format!("{ASR_DIR_NAME}.tar.bz2.part"));
        download_file(ASR_TAR_URL, &tar_path)?;
        on_progress(0.85, "Extracting local speech model…");
        let status = Command::new("tar")
            .args(["xjf"])
            .arg(&tar_path)
            .arg("-C")
            .arg(&dir)
            .status()
            .map_err(|e| format!("tar extract failed: {e}"))?;
        let _ = fs::remove_file(&tar_path);
        if !status.success() {
            return Err("Failed to extract speech model archive.".into());
        }
    }

    on_progress(1.0, "Local speech models ready.");
    Ok(ModelPaths {
        ten_vad: ten_vad.to_string_lossy().into_owned(),
        smart_turn: smart_turn.to_string_lossy().into_owned(),
        asr_encoder: encoder.to_string_lossy().into_owned(),
        asr_decoder: decoder.to_string_lossy().into_owned(),
        asr_joiner: joiner.to_string_lossy().into_owned(),
        asr_tokens: tokens.to_string_lossy().into_owned(),
    })
}

fn download_file(url: &str, dest: &Path) -> Result<(), String> {
    let tmp = dest.with_extension("part");
    let status = Command::new("curl")
        .args(["-fsSL", "--retry", "2", "-o"])
        .arg(&tmp)
        .arg(url)
        .status()
        .map_err(|e| format!("curl failed: {e}"))?;
    if !status.success() {
        let _ = fs::remove_file(&tmp);
        return Err(format!("Download failed for {url}"));
    }
    fs::rename(&tmp, dest).map_err(|e| format!("rename downloaded model: {e}"))?;
    Ok(())
}
