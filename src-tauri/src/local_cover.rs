//! The Cover tab's local engine: YuE2 covers of the user's own recordings.
//! SPEC §6.2.
//!
//! The work happens in Python, in the environments the local-covers kit
//! installs. Rust only starts `engines/yue2_cover.py` (embedded below) with the
//! YuE2 environment's interpreter, relays its JSON-lines progress to the
//! webview as `cover-progress` events, kills it on Cancel, and saves the result
//! into the library like any other take.

use crate::{plain, AppState, Failure, TakeResult};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use studio::library::NewTake;
use studio::{cover_preset, CoverPreset, CoverRef, COVER_PRESETS};
use tauri::Emitter;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio_util::sync::CancellationToken;

const BRIDGE: &str = include_str!("../../engines/yue2_cover.py");

const AI_NOTE: &str = "Generated locally with YuE2-3B (m-a-p) from a SheetSage2 \
transcription of the reference recording.";

#[derive(Debug, Serialize)]
pub struct EngineStatus {
    pub ok: bool,
    pub root: String,
    /// What is missing, in words, when `ok` is false.
    pub missing: Vec<String>,
}

#[derive(Debug, Deserialize)]
pub struct CoverRequest {
    pub title: String,
    pub source: String,
    pub preset: String,
    pub style: String,
    pub seed: Option<u64>,
    pub rights_confirmed: bool,
}

#[derive(Debug, Clone, Serialize)]
struct Progress {
    stage: String,
    label: String,
}

/// One line from the bridge.
#[derive(Debug, Deserialize)]
pub(crate) struct BridgeEvent {
    event: String,
    #[serde(default)]
    stage: String,
    #[serde(default)]
    label: String,
    #[serde(default)]
    message: String,
    #[serde(default)]
    log: Option<String>,
    #[serde(flatten)]
    pub(crate) rest: serde_json::Map<String, serde_json::Value>,
}

fn yue_python(root: &Path) -> PathBuf {
    root.join("engines/YuE/.venv/bin/python")
}

fn check_engines(root: &Path) -> Vec<String> {
    let mut missing = Vec::new();
    let need = [
        ("YuE2", root.join("engines/YuE/.venv/bin/yue2")),
        (
            "YuE2's instrumental scripts",
            root.join("engines/YuE/skills/yue2-music/instrumental/scripts/instrumental.py"),
        ),
        (
            "SheetSage2",
            root.join("engines/.venv-sheetsage2/bin/python"),
        ),
    ];
    for (name, path) in need {
        if !path.exists() {
            missing.push(format!("{name} (expected at {})", path.display()));
        }
    }
    if which_ffmpeg().is_none() {
        missing.push("ffmpeg (brew install ffmpeg)".to_owned());
    }
    missing
}

/// Apps started from Finder get a bare PATH, without Homebrew.
pub(crate) fn search_path() -> String {
    let mut parts: Vec<String> = vec!["/opt/homebrew/bin".into(), "/usr/local/bin".into()];
    if let Ok(p) = std::env::var("PATH") {
        parts.push(p);
    }
    parts.join(":")
}

fn which_ffmpeg() -> Option<PathBuf> {
    search_path()
        .split(':')
        .map(|d| Path::new(d).join("ffmpeg"))
        .find(|p| p.is_file())
}

/// Seconds of audio in a FLAC file, from its STREAMINFO block.
pub(crate) fn flac_seconds(bytes: &[u8]) -> f64 {
    if bytes.len() < 26 || &bytes[0..4] != b"fLaC" {
        return 0.0;
    }
    let si = &bytes[8..];
    let rate = ((si[10] as u32) << 12) | ((si[11] as u32) << 4) | ((si[12] as u32) >> 4);
    let total = (((si[13] & 0x0F) as u64) << 32)
        | ((si[14] as u64) << 24)
        | ((si[15] as u64) << 16)
        | ((si[16] as u64) << 8)
        | (si[17] as u64);
    if rate == 0 {
        0.0
    } else {
        total as f64 / rate as f64
    }
}

#[tauri::command]
pub fn cover_presets() -> Vec<CoverPreset> {
    COVER_PRESETS.to_vec()
}

#[tauri::command]
pub fn engine_status(state: tauri::State<'_, AppState>) -> EngineStatus {
    let root = state.settings.lock().unwrap().effective_engines_root();
    let missing = check_engines(&root);
    EngineStatus {
        ok: missing.is_empty(),
        root: root.to_string_lossy().into_owned(),
        missing,
    }
}

/// Native picker for the recording to cover.
#[tauri::command]
pub fn pick_source_audio() -> Option<String> {
    rfd::FileDialog::new()
        .set_title("Choose a recording to cover")
        .add_filter(
            "Audio",
            &["wav", "mp3", "flac", "aif", "aiff", "m4a", "ogg"],
        )
        .pick_file()
        .map(|p| p.to_string_lossy().into_owned())
}

/// Point the app at a different local engines folder. `None` resets it to
/// the default.
#[tauri::command]
pub fn set_engines_root(
    state: tauri::State<'_, AppState>,
    pick: bool,
) -> Result<EngineStatus, String> {
    let chosen = if pick {
        match rfd::FileDialog::new()
            .set_title("Choose the local engines folder")
            .pick_folder()
        {
            Some(p) => Some(p),
            None => return Ok(engine_status(state)),
        }
    } else {
        None
    };
    {
        let mut s = state.settings.lock().unwrap();
        s.engines_root = chosen;
        s.save().map_err(|e| e.to_string())?;
    }
    Ok(engine_status(state))
}

/// Run the bridge, relay its stages as `cover-progress`, and return its
/// `done` line. Cancel kills it.
pub(crate) async fn run_bridge(
    app: &tauri::AppHandle,
    state: &AppState,
    python: &Path,
    bridge: &Path,
    args: Vec<std::ffi::OsString>,
    work: &Path,
) -> Result<BridgeEvent, Failure> {
    let mut child = tokio::process::Command::new(python)
        .arg(bridge)
        .args(args)
        .env("PATH", search_path())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| plain(format!("Could not start the local engine: {e}")))?;

    let token = CancellationToken::new();
    *state.current.lock().unwrap() = Some(token.clone());

    let stdout = child.stdout.take().expect("stdout is piped");
    let mut lines = BufReader::new(stdout).lines();
    let mut done: Option<BridgeEvent> = None;
    let mut error: Option<BridgeEvent> = None;
    loop {
        tokio::select! {
            _ = token.cancelled() => {
                let _ = child.kill().await;
                state.current.lock().unwrap().take();
                let mut f = plain("Cancelled.".to_owned());
                f.cancelled = true;
                return Err(f);
            }
            line = lines.next_line() => {
                match line {
                    Ok(Some(line)) => {
                        let Ok(ev) = serde_json::from_str::<BridgeEvent>(&line) else { continue };
                        match ev.event.as_str() {
                            "stage" => {
                                let _ = app.emit("cover-progress", Progress {
                                    stage: ev.stage.clone(), label: ev.label.clone(),
                                });
                            }
                            "done" => done = Some(ev),
                            "error" => error = Some(ev),
                            _ => {}
                        }
                    }
                    _ => break,
                }
            }
        }
    }
    let _ = child.wait().await;
    state.current.lock().unwrap().take();

    match (done, error) {
        (Some(d), _) => Ok(d),
        (None, Some(e)) => {
            let log = e.log.map(|l| format!(" Details: {l}")).unwrap_or_default();
            Err(plain(format!("{}{log}", e.message)))
        }
        (None, None) => Err(plain(format!(
            "The local engine stopped without a result. Details: {}",
            work.join("job/engine.log").display()
        ))),
    }
}

pub(crate) fn scratch(kind: &str) -> Result<PathBuf, Failure> {
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let work = std::env::temp_dir().join(format!("musicmaxxer-{kind}-{stamp}"));
    std::fs::create_dir_all(&work).map_err(|e| plain(e.to_string()))?;
    Ok(work)
}

#[derive(Debug, Serialize)]
pub struct Transcription {
    pub abc: String,
    pub duration: f64,
    pub sha256: String,
    pub source: String,
    pub warnings: serde_json::Value,
    pub secs: f64,
}

/// Transcribe a recording to an ABC score with SheetSage2, for the Flash
/// cover preset: Flash then plays that score in the new style.
#[tauri::command]
pub async fn cover_transcribe(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    source: String,
    plan: String,
) -> Result<Transcription, Failure> {
    let path = PathBuf::from(&source);
    if !path.is_file() {
        return Err(plain(format!("Can't find {}", path.display())));
    }
    let plan = if plan == "melody" {
        "melody"
    } else {
        "harmony"
    };
    let root = state.settings.lock().unwrap().effective_engines_root();
    let python = root.join("engines/.venv-sheetsage2/bin/python");
    if !python.is_file() {
        return Err(plain(format!(
            "SheetSage2 isn't installed (expected {}). Install it with \
             experiments/local-covers/setup.sh.",
            python.display()
        )));
    }
    let work = scratch("transcribe")?;
    let bridge = work.join("yue2_cover.py");
    std::fs::write(&bridge, BRIDGE).map_err(|e| plain(e.to_string()))?;
    let args: Vec<std::ffi::OsString> = vec![
        "transcribe".into(),
        "--engines-root".into(),
        root.into(),
        "--source".into(),
        path.into(),
        "--workdir".into(),
        work.join("job").into(),
        "--plan".into(),
        plan.into(),
    ];
    let started = std::time::Instant::now();
    let done = run_bridge(&app, &state, &python, &bridge, args, &work).await;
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
        warnings: field("warnings"),
        secs: started.elapsed().as_secs_f64(),
    })
}

#[tauri::command]
pub async fn cover_generate(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    req: CoverRequest,
) -> Result<TakeResult, Failure> {
    if !req.rights_confirmed {
        return Err(plain(
            "Confirm that you hold the rights to this recording first.".to_owned(),
        ));
    }
    let source = PathBuf::from(&req.source);
    if !source.is_file() {
        return Err(plain(format!("Can't find {}", source.display())));
    }
    let preset =
        cover_preset(&req.preset).ok_or_else(|| plain(format!("Unknown preset {}", req.preset)))?;
    if preset.engine != "yue2" {
        return Err(plain(format!(
            "{} runs on Flash, not through this command.",
            preset.name
        )));
    }
    let style = if req.style.trim().is_empty() {
        preset.style.to_owned()
    } else {
        req.style.trim().to_owned()
    };
    let seed = req.seed.unwrap_or(preset.seed);

    let root = state.settings.lock().unwrap().effective_engines_root();
    let missing = check_engines(&root);
    if !missing.is_empty() {
        return Err(plain(format!(
            "The local YuE2 engine isn't installed. Missing: {}",
            missing.join("; ")
        )));
    }

    let work = scratch("cover")?;
    let bridge = work.join("yue2_cover.py");
    std::fs::write(&bridge, BRIDGE).map_err(|e| plain(e.to_string()))?;

    let args: Vec<std::ffi::OsString> = vec![
        "cover".into(),
        "--engines-root".into(),
        root.clone().into(),
        "--source".into(),
        source.clone().into(),
        "--style".into(),
        style.clone().into(),
        "--workdir".into(),
        work.join("job").into(),
        "--plan".into(),
        preset.plan.as_str().into(),
        "--seed".into(),
        seed.to_string().into(),
    ];
    let started = std::time::Instant::now();
    let done = run_bridge(&app, &state, &yue_python(&root), &bridge, args, &work).await?;
    let elapsed = started.elapsed().as_secs_f64();

    let field = |k: &str| done.rest.get(k).cloned().unwrap_or(serde_json::Value::Null);
    let audio_path = field("audio")
        .as_str()
        .map(PathBuf::from)
        .ok_or_else(|| plain("The local engine reported no audio file.".to_owned()))?;
    let bytes = std::fs::read(&audio_path).map_err(|e| plain(e.to_string()))?;
    let sha = field("source_sha256")
        .as_str()
        .unwrap_or_default()
        .to_owned();
    let reference_file = source
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();

    let request = serde_json::json!({
        "engine": "yue2",
        "preset": preset.id,
        "plan": preset.plan.as_str(),
        "seed": seed,
        "style": style,
        "reference_file": reference_file,
        "reference_path": source.to_string_lossy(),
        "reference_sha256": sha,
        "rights_confirmed": true,
        "yue2_request": field("request"),
        "transcription_warnings": field("warnings"),
        "stage_secs": field("timings"),
    });

    let stored = state
        .library()
        .save(NewTake {
            title: &req.title,
            model: "yue2-3b (local)",
            caption: &style,
            lyrics: "",
            instrumental: true,
            lyrics_optimizer: false,
            request,
            extra_info: field("result"),
            trace_id: None,
            call_secs: elapsed,
            duration_secs: flac_seconds(&bytes),
            audio: &bytes,
            extension: "flac",
            sample_rate: 48_000,
            bitrate: None,
            ai_note: Some(AI_NOTE.to_owned()),
            cover: Some(CoverRef {
                reference_file,
                reference_sha256: sha,
                rights_confirmed: true,
            }),
        })
        .map_err(|e| plain(e.to_string()))?;

    // The scores travel with the take: the YuE2 input and SheetSage2's own files.
    let score_dir = Path::new(&stored.dir).join("score");
    if std::fs::create_dir_all(&score_dir).is_ok() {
        let mut files: Vec<(PathBuf, String)> = Vec::new();
        if let Some(p) = field("score").as_str() {
            files.push((PathBuf::from(p), "yue2-input.abc".to_owned()));
        }
        if let Some(p) = field("transcription").as_str() {
            files.push((PathBuf::from(p), "transcription.abc".to_owned()));
        }
        if let Some(mids) = field("midi").as_array() {
            for m in mids.iter().filter_map(|m| m.as_str()) {
                let p = PathBuf::from(m);
                let name = p
                    .file_name()
                    .unwrap_or_default()
                    .to_string_lossy()
                    .into_owned();
                files.push((p, name));
            }
        }
        for (from, name) in files {
            let _ = std::fs::copy(&from, score_dir.join(name));
        }
    }
    let _ = std::fs::remove_dir_all(&work);

    Ok(TakeResult {
        take: stored,
        trace_id: None,
        bytes: bytes.len() as u64,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use studio::ScorePlan;

    #[test]
    fn flac_seconds_reads_streaminfo() {
        // fLaC + block header + STREAMINFO for 48 kHz, 2 ch, 16 bit, 96 000 samples.
        let mut b = b"fLaC".to_vec();
        b.extend_from_slice(&[0x80, 0, 0, 34]);
        let mut si = vec![0u8; 34];
        let rate: u32 = 48_000;
        si[10] = (rate >> 12) as u8;
        si[11] = (rate >> 4) as u8;
        si[12] = ((rate & 0xF) << 4) as u8 | (1 << 1);
        let total: u64 = 96_000;
        si[13] = 0xF0 | ((total >> 32) & 0x0F) as u8;
        si[14] = (total >> 24) as u8;
        si[15] = (total >> 16) as u8;
        si[16] = (total >> 8) as u8;
        si[17] = total as u8;
        b.extend_from_slice(&si);
        assert!((flac_seconds(&b) - 2.0).abs() < 1e-9);
        assert_eq!(flac_seconds(b"nope"), 0.0);
    }

    #[test]
    fn plan_names_match_the_bridge() {
        assert_eq!(ScorePlan::Melody.as_str(), "melody");
        assert_eq!(ScorePlan::Harmony.as_str(), "harmony");
        assert!(BRIDGE.contains("choices=(\"melody\", \"harmony\")"));
    }
}
