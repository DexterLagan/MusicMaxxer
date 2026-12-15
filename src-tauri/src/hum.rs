//! Hum to track: record a melody in the Cover tab, score it, and let Flash
//! play it. SPEC §6.6.
//!
//! The webview records the microphone to a WAV (it owns the metronome, so it
//! knows the tempo) and hands the bytes to `save_recording`. `hum_transcribe`
//! then runs `engines/hum_score.py` (embedded below) with the Basic Pitch
//! environment's interpreter: Basic Pitch finds the notes and the script snaps
//! them to the metronome's grid and writes ABC. From there it is an ordinary
//! Flash cover.

use crate::local_cover::{run_bridge, scratch, Transcription};
use crate::{plain, AppState, Failure};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

const SCRIPT: &str = include_str!("../../engines/hum_score.py");

/// Biggest recording accepted: ten minutes of 48 kHz mono 16-bit is 55 MB.
const MAX_BYTES: usize = 64 * 1024 * 1024;

/// Tempo and metre of a recording, kept beside it as `<name>.json` so a hum
/// can be scored again later.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct HumInfo {
    pub bpm: f64,
    pub beats: u32,
}

pub fn recordings_dir() -> PathBuf {
    dirs::data_local_dir()
        .unwrap_or_else(std::env::temp_dir)
        .join("MusicMaxxer/recordings")
}

fn sidecar(wav: &Path) -> PathBuf {
    wav.with_extension("json")
}

/// A RIFF/WAVE header, at least.
fn looks_like_wav(bytes: &[u8]) -> bool {
    bytes.len() > 44 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WAVE"
}

fn valid(info: &HumInfo) -> Result<(), String> {
    if !(30.0..=300.0).contains(&info.bpm) {
        return Err("The tempo must be between 30 and 300 BPM.".into());
    }
    if !(2..=12).contains(&info.beats) {
        return Err("A bar must have 2 to 12 beats.".into());
    }
    Ok(())
}

/// Save a recording made in the Cover tab. The body is the WAV itself (raw
/// IPC, not JSON); the tempo and metre come as `x-bpm` and `x-beats` headers.
/// Returns the file's path, inside the player's allowed folder.
#[tauri::command]
pub fn save_recording(request: tauri::ipc::Request<'_>) -> Result<String, String> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("The recording didn't arrive as audio.".into());
    };
    if !looks_like_wav(bytes) {
        return Err("The recording isn't a WAV file.".into());
    }
    if bytes.len() > MAX_BYTES {
        return Err("The recording is too long (ten minutes at most).".into());
    }
    let header = |k: &str| {
        request
            .headers()
            .get(k)
            .and_then(|v| v.to_str().ok())
            .map(str::to_owned)
    };
    let info = HumInfo {
        bpm: header("x-bpm")
            .and_then(|v| v.parse().ok())
            .unwrap_or(100.0),
        beats: header("x-beats")
            .and_then(|v| v.parse().ok())
            .unwrap_or(4),
    };
    valid(&info)?;
    let dir = recordings_dir();
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let path = unique_name(&dir);
    std::fs::write(&path, bytes).map_err(|e| e.to_string())?;
    let json = serde_json::to_vec_pretty(&info).map_err(|e| e.to_string())?;
    std::fs::write(sidecar(&path), json).map_err(|e| e.to_string())?;
    Ok(path.to_string_lossy().into_owned())
}

/// `Hum 2026-12-15 14.03.27.wav` in local time is nicer, but this crate has no
/// calendar; seconds since 1970 keep names unique and sortable.
fn unique_name(dir: &Path) -> PathBuf {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let mut n = 0;
    loop {
        let name = if n == 0 {
            format!("hum-{secs}.wav")
        } else {
            format!("hum-{secs}-{n}.wav")
        };
        let p = dir.join(name);
        if !p.exists() {
            return p;
        }
        n += 1;
    }
}

/// The tempo a recording was made at, if MusicMaxxer recorded it.
#[tauri::command]
pub fn recording_info(source: String) -> Option<HumInfo> {
    let text = std::fs::read_to_string(sidecar(Path::new(&source))).ok()?;
    serde_json::from_str(&text).ok()
}

/// Score a hummed recording at the tempo it was sung to.
#[tauri::command]
pub async fn hum_transcribe(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    source: String,
    bpm: f64,
    beats: u32,
) -> Result<Transcription, Failure> {
    let path = PathBuf::from(&source);
    if !path.is_file() {
        return Err(plain(format!("Can't find {}", path.display())));
    }
    valid(&HumInfo { bpm, beats }).map_err(plain)?;
    let root = state.settings.lock().unwrap().effective_engines_root();
    let python = root.join("engines/.venv-basic-pitch/bin/python");
    if !python.is_file() {
        return Err(plain(format!(
            "Basic Pitch isn't installed (expected {}). Install it with \
             experiments/local-covers/setup.sh.",
            python.display()
        )));
    }
    let work = scratch("hum")?;
    let script = work.join("hum_score.py");
    std::fs::write(&script, SCRIPT).map_err(|e| plain(e.to_string()))?;
    let args: Vec<std::ffi::OsString> = vec![
        "--source".into(),
        path.into(),
        "--bpm".into(),
        bpm.to_string().into(),
        "--beats".into(),
        beats.to_string().into(),
    ];
    let started = std::time::Instant::now();
    let done = run_bridge(&app, &state, &python, &script, args, &work).await;
    let _ = std::fs::remove_dir_all(&work);
    let done = done?;
    let field = |k: &str| done.rest.get(k).cloned().unwrap_or(serde_json::Value::Null);
    Ok(Transcription {
        abc: field("abc").as_str().unwrap_or_default().to_owned(),
        duration: field("duration").as_f64().unwrap_or(0.0),
        sha256: field("source_sha256")
            .as_str()
            .unwrap_or_default()
            .to_owned(),
        source,
        warnings: serde_json::json!({
            "notes": field("notes"),
            "key": field("key"),
            "bars": field("bars"),
        }),
        secs: started.elapsed().as_secs_f64(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wav_check() {
        let mut ok = b"RIFF\0\0\0\0WAVEfmt ".to_vec();
        ok.resize(64, 0);
        assert!(looks_like_wav(&ok));
        assert!(!looks_like_wav(b"RIFF\0\0\0\0AVI "));
        assert!(!looks_like_wav(b"ID3 not a wav at all, an mp3 pretending to be one"));
    }

    #[test]
    fn tempo_limits() {
        assert!(valid(&HumInfo { bpm: 100.0, beats: 4 }).is_ok());
        assert!(valid(&HumInfo { bpm: 10.0, beats: 4 }).is_err());
        assert!(valid(&HumInfo { bpm: 100.0, beats: 1 }).is_err());
    }

    /// The scoring half of the script, without Basic Pitch: a G major run
    /// with a held note across the barline and an F natural.
    #[test]
    fn script_scores_notes() {
        let dir = std::env::temp_dir().join(format!("hum-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let script = dir.join("hum_score.py");
        std::fs::write(&script, SCRIPT).unwrap();
        let notes = "[[0.02,0.25,67],[0.26,0.5,69],[0.5,0.74,71],[0.76,1.0,72],\
                     [1.0,1.24,74],[1.25,1.5,76],[1.5,1.75,78],[1.75,2.6,79],\
                     [2.6,2.85,77],[2.9,3.1,78],[3.1,3.3,107],[3.5,4.0,67]]";
        let Ok(out) = std::process::Command::new("python3")
            .arg(&script)
            .args(["--bpm", "120", "--beats", "4", "--notes", notes])
            .output()
        else {
            eprintln!("python3 not available; skipped");
            return;
        };
        let _ = std::fs::remove_dir_all(&dir);
        let text = String::from_utf8_lossy(&out.stdout);
        let done: serde_json::Value =
            serde_json::from_str(text.lines().last().expect("a done line")).unwrap();
        assert_eq!(done["event"], "done", "{text}");
        assert_eq!(done["key"], "G");
        assert_eq!(done["bars"], 2);
        let abc = done["abc"].as_str().unwrap();
        assert!(abc.contains("Q:1/4=120\nK:G\n"), "{abc}");
        // The click-high note (107) is dropped; g is tied over the barline.
        assert!(abc.contains("G2 A2 B2 c2 d2 e2 f2 g2- | g5 =f2 ^f2 z3 G4 |]"), "{abc}");
    }
}
