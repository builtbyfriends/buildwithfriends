use std::path::PathBuf;

fn main() {
    let manifest_dir = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap());
    let sherpa_dir = manifest_dir.join("target/sherpa-onnx");
    let include_dir = sherpa_dir.join("include");
    let lib_dir = sherpa_dir.join("lib");

    assert!(
        lib_dir.join("libsherpa-onnx-c-api.a").exists(),
        "Missing sherpa-onnx static libs in {}. Run packages/voice/transcribe/tools/build-libs.sh first.",
        lib_dir.display()
    );

    println!("cargo:rerun-if-changed=c/sherpa_shim.c");
    println!("cargo:rerun-if-changed=../client/c/audio_macos.c");

    cc::Build::new()
        .file("c/sherpa_shim.c")
        .include(&include_dir)
        .flag_if_supported("-std=c11")
        .warnings(false)
        .compile("bwf_sherpa_shim");

    let mut audio_cc = cc::Build::new();
    audio_cc
        .file("../client/c/audio_macos.c")
        .flag_if_supported("-std=c11")
        .warnings(false);
    audio_cc.compile("bwf_audio_hal");

    println!("cargo:rustc-link-search=native={}", lib_dir.display());
    for lib in [
        "sherpa-onnx-c-api",
        "sherpa-onnx-core",
        "kaldi-native-fbank-core",
        "kissfft-float",
        "ssentencepiece_core",
        "sherpa-onnx-fst",
        "sherpa-onnx-kaldifst-core",
        "sherpa-onnx-fstfar",
        "sherpa-onnx-fstngram",
        "sherpa-onnx-fstlookahead",
        "kaldi-decoder-core",
        "kaldi-native-io-core",
        "kaldi-hmm-gmm-core",
        "utf8proc",
        "onnxruntime",
    ] {
        println!("cargo:rustc-link-lib=static={lib}");
    }

    #[cfg(target_os = "macos")]
    {
        println!("cargo:rustc-link-lib=c++");
        for fw in ["Foundation", "Accelerate", "CoreAudio", "AudioToolbox", "AudioUnit"] {
            println!("cargo:rustc-link-lib=framework={fw}");
        }
    }

    #[cfg(target_os = "linux")]
    {
        println!("cargo:rustc-link-lib=stdc++");
        println!("cargo:rustc-link-lib=m");
        println!("cargo:rustc-link-lib=pthread");
        println!("cargo:rustc-link-lib=dl");
    }
}
