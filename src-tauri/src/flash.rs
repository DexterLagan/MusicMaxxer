//! ACE-Music V1 Flash, the default engine. SPEC §6.5.
//!
//! Flash runs as a local HTTP service (`acemusic service start`) on
//! 127.0.0.1, on the first free port from 23765. Everything here talks to that
//! service from Rust; the webview never reaches it directly.
//!
//! A generate request becomes one Flash session per take (`batch`). Each
//! session gets a tracker task that polls its events, relays progress to the
//! webview as `flash-job` events, and saves the finished audio into the
//! library like any other take, with the full request and plan as its receipt.

use crate::local_cover::{flac_seconds, search_path};
use crate::{plain, AppState, Failure};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use studio::library::NewTake;
use studio::{CoverRef, StoredTake};
use tauri::{Emitter, Manager};
use tokio_util::sync::CancellationToken;

pub const MODEL: &str = "ace-music-v1-flash (local)";
const FIRST_PORT: u16 = 23765;
const LAST_PORT: u16 = 23784;
const SAMPLE_RATE: f64 = 48_000.0;
/// Flash's own limit on caption plus lyrics.
pub const TEXT_LIMIT: usize = 4096;

const AI_NOTE: &str = "Generated locally with ACE-Music V1 Flash (ACE Studio).";

/// The request fields the Advanced panel may set. Anything else from the
/// webview is dropped rather than forwarded.
const OPTION_KEYS: &[&str] = &[
    "duration",
    "max_duration",
    "seed",
    "abc",
    "bpm",
    "keyscale",
    "timesignature",
    "batch",
    "concurrency",
    "sampling",
    "sampler",
    "steps",
    "cfg_scale",
    "redo",
    "score_batch",
];

// ---------------------------------------------------------------- state

/// What a running take needs to be saved once it is finished.
#[derive(Debug, Clone)]
struct JobContext {
    title: String,
    caption: String,
    lyrics: String,
    instrumental: bool,
    /// "create", "cover" or "retake".
    kind: String,
    /// The request as sent, for the receipt.
    request: Value,
    cover: Option<CoverRef>,
    /// The score a cover followed, saved beside the take.
    score: Option<String>,
    /// Discard: stop the song and save nothing.
    discard: CancellationToken,
}

#[derive(Debug, Default)]
struct Live {
    /// End of the audio that can be fetched so far, in samples.
    audio_end: u64,
}

pub struct FlashState {
    client: reqwest::Client,
    base: Mutex<Option<String>>,
    jobs: Mutex<HashMap<String, Arc<JobContext>>>,
    live: Mutex<HashMap<String, Live>>,
    /// Whether this app started the service, so it stops it again on quit.
    started_here: AtomicBool,
}

impl FlashState {
    pub fn new() -> Self {
        FlashState {
            // The service is on 127.0.0.1: never route it through a proxy.
            client: reqwest::Client::builder()
                .no_proxy()
                .connect_timeout(Duration::from_millis(400))
                .build()
                .expect("an HTTP client with no TLS settings always builds"),
            base: Mutex::new(None),
            jobs: Mutex::new(HashMap::new()),
            live: Mutex::new(HashMap::new()),
            started_here: AtomicBool::new(false),
        }
    }

    /// The service's base URL, found by asking each candidate port who it is.
    async fn discover(&self) -> Option<String> {
        let cached = self.base.lock().unwrap().clone();
        if let Some(base) = cached {
            if self.is_flash(&base).await {
                return Some(base);
            }
        }
        for port in FIRST_PORT..=LAST_PORT {
            let base = format!("http://127.0.0.1:{port}");
            if self.is_flash(&base).await {
                *self.base.lock().unwrap() = Some(base.clone());
                return Some(base);
            }
        }
        *self.base.lock().unwrap() = None;
        None
    }

    async fn is_flash(&self, base: &str) -> bool {
        let Ok(r) = self
            .client
            .get(format!("{base}/api/identity"))
            .timeout(Duration::from_secs(2))
            .send()
            .await
        else {
            return false;
        };
        r.json::<Value>()
            .await
            .map(|v| v.get("service").and_then(Value::as_str) == Some("acemusic"))
            .unwrap_or(false)
    }

    async fn base(&self) -> Result<String, Failure> {
        self.discover().await.ok_or_else(|| {
            plain("ACE-Music Flash isn't running. Start it from the engine line.".to_owned())
        })
    }

    async fn get(&self, path: &str) -> Result<Value, Failure> {
        let base = self.base().await?;
        let r = self
            .client
            .get(format!("{base}{path}"))
            .timeout(Duration::from_secs(30))
            .send()
            .await
            .map_err(http)?;
        answer(r).await
    }

    async fn post(&self, path: &str, body: &Value) -> Result<Value, Failure> {
        let base = self.base().await?;
        let r = self
            .client
            .post(format!("{base}{path}"))
            .json(body)
            .timeout(Duration::from_secs(60))
            .send()
            .await
            .map_err(http)?;
        answer(r).await
    }

    async fn bytes(&self, path: &str) -> Result<Vec<u8>, Failure> {
        let base = self.base().await?;
        let r = self
            .client
            .get(format!("{base}{path}"))
            .timeout(Duration::from_secs(120))
            .send()
            .await
            .map_err(http)?;
        if !r.status().is_success() {
            let code = r.status().as_u16();
            let text = r.text().await.unwrap_or_default();
            return Err(plain(format!("Flash answered {code}: {}", short(&text))));
        }
        Ok(r.bytes().await.map_err(http)?.to_vec())
    }
}

impl Default for FlashState {
    fn default() -> Self {
        Self::new()
    }
}

fn http(e: reqwest::Error) -> Failure {
    plain(format!("Couldn't reach ACE-Music Flash: {e}"))
}

fn short(text: &str) -> String {
    let t = text.trim();
    if t.chars().count() > 300 {
        format!("{}…", t.chars().take(300).collect::<String>())
    } else {
        t.to_owned()
    }
}

async fn answer(r: reqwest::Response) -> Result<Value, Failure> {
    let status = r.status();
    let text = r.text().await.unwrap_or_default();
    let body: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
    if status.is_success() {
        return Ok(body);
    }
    let reason = body
        .get("error")
        .and_then(Value::as_str)
        .map(str::to_owned)
        .unwrap_or_else(|| short(&text));
    let mut f = plain(match status.as_u16() {
        503 => "ACE-Music Flash is still loading its models. Try again in a moment.".to_owned(),
        code => format!("Flash answered {code}: {reason}"),
    });
    f.code = Some(status.as_u16() as i64);
    Err(f)
}

// ---------------------------------------------------------------- status

#[derive(Debug, Serialize)]
pub struct FlashStatus {
    /// The `acemusic` binary exists.
    pub installed: bool,
    pub bin: String,
    /// The service answers.
    pub running: bool,
    pub url: Option<String>,
    /// `warming`, `ready`, `failed` or `cold`.
    pub readiness: Option<String>,
    pub busy: bool,
    pub queued: usize,
    pub sampling_defaults: Value,
    pub started_here: bool,
}

fn acemusic_bin(state: &AppState) -> PathBuf {
    state.settings.lock().unwrap().effective_acemusic()
}

#[tauri::command]
pub async fn flash_status(state: tauri::State<'_, AppState>) -> Result<FlashStatus, Failure> {
    let bin = acemusic_bin(&state);
    let f = &state.flash;
    let mut st = FlashStatus {
        installed: bin.is_file(),
        bin: bin.to_string_lossy().into_owned(),
        running: false,
        url: None,
        readiness: None,
        busy: false,
        queued: 0,
        sampling_defaults: Value::Null,
        started_here: f.started_here.load(Ordering::Relaxed),
    };
    if let Some(base) = f.discover().await {
        st.running = true;
        st.url = Some(base);
        if let Ok(info) = f.get("/api/info").await {
            st.readiness = info
                .get("readiness")
                .and_then(Value::as_str)
                .map(str::to_owned);
            st.busy = info.get("busy").and_then(Value::as_bool).unwrap_or(false);
            st.queued = info
                .get("queued")
                .and_then(Value::as_array)
                .map(Vec::len)
                .unwrap_or(0);
            st.sampling_defaults = info
                .get("sampling_defaults")
                .cloned()
                .unwrap_or(Value::Null);
        }
    }
    Ok(st)
}

/// Start the service in the background and wait until its models are loaded.
/// `acemusic service start` does both and returns; it takes ten seconds to a
/// minute, longer on the very first start.
#[tauri::command]
pub async fn flash_start(state: tauri::State<'_, AppState>) -> Result<FlashStatus, Failure> {
    if state.flash.discover().await.is_none() {
        let bin = acemusic_bin(&state);
        if !bin.is_file() {
            return Err(plain(format!(
                "ACE-Music Flash isn't installed (expected {}).",
                bin.display()
            )));
        }
        let out = tokio::process::Command::new(&bin)
            .args(["service", "start", "--json", "--quiet"])
            .env("PATH", search_path())
            .stdin(std::process::Stdio::null())
            .output()
            .await
            .map_err(|e| plain(format!("Couldn't start {}: {e}", bin.display())))?;
        if !out.status.success() {
            let err = String::from_utf8_lossy(&out.stderr);
            let msg = String::from_utf8_lossy(&out.stdout);
            return Err(plain(format!(
                "ACE-Music Flash didn't start: {}",
                short(if err.trim().is_empty() { &msg } else { &err })
            )));
        }
        state.flash.started_here.store(true, Ordering::Relaxed);
    }
    flash_status(state).await
}

/// Stop the service and free its memory.
#[tauri::command]
pub async fn flash_stop(state: tauri::State<'_, AppState>) -> Result<(), Failure> {
    state.flash.post("/api/shutdown", &json!({})).await?;
    state.flash.started_here.store(false, Ordering::Relaxed);
    *state.flash.base.lock().unwrap() = None;
    Ok(())
}

/// On quit: stop the service only if this app started it.
pub fn shutdown_if_started(state: &AppState) {
    if !state.flash.started_here.load(Ordering::Relaxed) {
        return;
    }
    let Some(base) = state.flash.base.lock().unwrap().clone() else {
        return;
    };
    let _ = std::thread::spawn(move || {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build();
        if let Ok(rt) = rt {
            rt.block_on(async {
                if let Ok(c) = reqwest::Client::builder().no_proxy().build() {
                    let _ = c
                        .post(format!("{base}/api/shutdown"))
                        .json(&json!({}))
                        .timeout(Duration::from_secs(3))
                        .send()
                        .await;
                }
            });
        }
    })
    .join();
}

// ---------------------------------------------------------------- generate

#[derive(Debug, Deserialize)]
pub struct FlashCover {
    pub source: String,
    pub sha256: String,
    pub rights_confirmed: bool,
    /// "melody" or "harmony": which transcription the score came from.
    pub plan: String,
}

#[derive(Debug, Deserialize)]
pub struct FlashRequest {
    pub title: String,
    pub caption: String,
    #[serde(default)]
    pub lyrics: String,
    #[serde(default)]
    pub instrumental: bool,
    /// The Advanced panel: only keys in `OPTION_KEYS` are forwarded.
    #[serde(default)]
    pub options: Map<String, Value>,
    /// An ABC score to follow (covers, or an edited score).
    #[serde(default)]
    pub score: Option<String>,
    #[serde(default)]
    pub cover: Option<FlashCover>,
}

#[derive(Debug, Serialize)]
pub struct Started {
    pub ids: Vec<String>,
    /// The request with every default filled in, as Flash reports it.
    pub options: Value,
}

/// Instrumental keeps the section tags, which shape the song, and drops any
/// sung lines. Flash reads a tags-only lyric sheet as an instrumental.
pub fn instrumental_lyrics(lyrics: &str) -> String {
    lyrics
        .lines()
        .map(str::trim)
        .filter(|l| l.starts_with('[') && l.ends_with(']'))
        .collect::<Vec<_>>()
        .join("\n")
}

/// The JSON body for `POST /api/sessions`.
pub fn session_body(req: &FlashRequest) -> Result<Value, String> {
    let caption = req.caption.trim();
    if caption.is_empty() {
        return Err("Describe the song in the Style field first.".to_owned());
    }
    let lyrics = if req.instrumental {
        instrumental_lyrics(&req.lyrics)
    } else {
        req.lyrics.trim_end().to_owned()
    };
    let used = caption.chars().count() + lyrics.chars().count();
    if used > TEXT_LIMIT {
        return Err(format!(
            "Style and lyrics together are {used} characters; Flash takes at most {TEXT_LIMIT}."
        ));
    }
    let mut body = Map::new();
    for (k, v) in &req.options {
        if OPTION_KEYS.contains(&k.as_str()) && !v.is_null() {
            body.insert(k.clone(), v.clone());
        }
    }
    body.insert("caption".into(), json!(caption));
    body.insert("lyrics".into(), json!(lyrics));
    if let Some(score) = req.score.as_deref().filter(|s| !s.trim().is_empty()) {
        body.insert("score".into(), json!(score));
        // A followed score is the plan: writing another one is pointless.
        body.remove("abc");
    }
    Ok(Value::Object(body))
}

#[tauri::command]
pub async fn flash_generate(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    req: FlashRequest,
) -> Result<Started, Failure> {
    let body = session_body(&req).map_err(plain)?;
    let cover = match &req.cover {
        Some(c) if !c.rights_confirmed => {
            return Err(plain(
                "Confirm that you hold the rights to this recording first.".to_owned(),
            ))
        }
        Some(c) => Some(CoverRef {
            reference_file: Path::new(&c.source)
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_default(),
            reference_sha256: c.sha256.clone(),
            rights_confirmed: true,
        }),
        None => None,
    };

    let reply = state.flash.post("/api/sessions", &body).await?;
    let ids: Vec<String> = reply
        .get("batch")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(|v| v.as_str().map(str::to_owned))
                .collect()
        })
        .filter(|v: &Vec<String>| !v.is_empty())
        .or_else(|| {
            reply
                .get("id")
                .and_then(Value::as_str)
                .map(|s| vec![s.to_owned()])
        })
        .ok_or_else(|| plain("Flash accepted the request but returned no song id.".to_owned()))?;
    let options = reply.get("options").cloned().unwrap_or(Value::Null);

    let mut request = body.clone();
    if let (Some(c), Some(obj)) = (&req.cover, request.as_object_mut()) {
        obj.insert(
            "cover".into(),
            json!({
                "reference_path": c.source,
                "reference_sha256": c.sha256,
                "score_from": c.plan,
                "rights_confirmed": true,
            }),
        );
    }
    let ctx = JobContext {
        title: req.title.clone(),
        caption: req.caption.trim().to_owned(),
        lyrics: body["lyrics"].as_str().unwrap_or_default().to_owned(),
        instrumental: req.instrumental || req.cover.is_some(),
        kind: if req.cover.is_some() {
            "cover"
        } else {
            "create"
        }
        .to_owned(),
        request,
        cover,
        score: req.score.clone().filter(|s| !s.trim().is_empty()),
        discard: CancellationToken::new(),
    };
    for id in &ids {
        track(&app, &state, id.clone(), ctx.clone());
    }
    Ok(Started { ids, options })
}

fn track(app: &tauri::AppHandle, state: &AppState, id: String, mut ctx: JobContext) {
    ctx.discard = CancellationToken::new();
    let ctx = Arc::new(ctx);
    state
        .flash
        .jobs
        .lock()
        .unwrap()
        .insert(id.clone(), ctx.clone());
    state
        .flash
        .live
        .lock()
        .unwrap()
        .insert(id.clone(), Live::default());
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        follow(app, id, ctx).await;
    });
}

// ---------------------------------------------------------------- tracking

/// What the queue panel shows for one take.
#[derive(Debug, Clone, Default, Serialize)]
pub struct JobUpdate {
    pub id: String,
    pub title: String,
    pub kind: String,
    pub status: String,
    /// The stage in words.
    pub label: String,
    /// 0 to 1, from the audio rendered against the planned length.
    pub progress: f64,
    pub audio_secs: f64,
    pub duration: f64,
    pub seed: Option<i64>,
    pub bpm: Option<f64>,
    pub keyscale: Option<String>,
    pub timesignature: Option<f64>,
    pub elapsed: f64,
    pub warning: Option<String>,
    pub error: Option<String>,
    pub fork: Option<Value>,
    /// Set once the take is saved into the library.
    pub take: Option<StoredTake>,
}

/// Everything gathered from a song's events.
#[derive(Debug, Default)]
struct Trace {
    seq: u64,
    metadata: Value,
    abc_final: Option<String>,
    abc_partial: Option<String>,
    warnings: Vec<String>,
    fork: Option<Value>,
}

fn stage_label(stage: &str) -> &'static str {
    match stage {
        "plan" => "Planning the song",
        "abc" => "Writing the score",
        "music" => "Composing",
        _ => "Working",
    }
}

fn apply(u: &mut JobUpdate, t: &mut Trace, ev: &Value, live_end: &mut u64) {
    if let Some(e) = ev.get("elapsed").and_then(Value::as_f64) {
        u.elapsed = e;
    }
    match ev.get("event").and_then(Value::as_str).unwrap_or_default() {
        "status" => {
            if let Some(s) = ev.get("status").and_then(Value::as_str) {
                u.status = s.to_owned();
            }
            if let Some(seed) = ev.get("seed").and_then(Value::as_i64) {
                u.seed = Some(seed);
            }
        }
        "metadata" => {
            let m = ev.get("metadata").cloned().unwrap_or(Value::Null);
            u.bpm = m.get("bpm").and_then(Value::as_f64);
            u.keyscale = m.get("keyscale").and_then(Value::as_str).map(str::to_owned);
            u.timesignature = m.get("timesignature").and_then(Value::as_f64);
            if let Some(d) = m.get("duration").and_then(Value::as_f64) {
                u.duration = d;
            }
            t.metadata = m;
        }
        // Flash streams the whole score so far in each `abc` event; the last one is final.
        "abc" => t.abc_partial = ev.get("text").and_then(Value::as_str).map(str::to_owned),
        "abc_final" => t.abc_final = ev.get("text").and_then(Value::as_str).map(str::to_owned),
        "lm_progress" => {
            let stage = ev.get("stage").and_then(Value::as_str).unwrap_or_default();
            u.label = stage_label(stage).to_owned();
        }
        "dit" | "decoder" => {
            if u.audio_secs == 0.0 {
                u.label = "Rendering audio".to_owned();
            }
        }
        "audio" => {
            if let Some(end) = ev.get("end").and_then(Value::as_u64) {
                *live_end = (*live_end).max(end);
                u.audio_secs = *live_end as f64 / SAMPLE_RATE;
                u.label = "Rendering audio".to_owned();
            }
        }
        "fork" => {
            t.fork = Some(json!({
                "source": ev.get("source"),
                "seed": ev.get("seed"),
                "seconds": ev.get("seconds"),
            }));
            u.fork = t.fork.clone();
        }
        "warning" => {
            if let Some(m) = ev.get("message").and_then(Value::as_str) {
                t.warnings.push(m.to_owned());
                u.warning = Some(m.to_owned());
            }
        }
        "error" => {
            u.error = ev.get("message").and_then(Value::as_str).map(str::to_owned);
        }
        _ => {}
    }
    if u.duration > 0.0 {
        u.progress = (u.audio_secs / u.duration).clamp(0.0, 1.0);
    }
}

async fn follow(app: tauri::AppHandle, id: String, ctx: Arc<JobContext>) {
    let state = app.state::<AppState>();
    let mut u = JobUpdate {
        id: id.clone(),
        title: ctx.title.clone(),
        kind: ctx.kind.clone(),
        status: "queued".into(),
        label: "Waiting in the queue".into(),
        duration: ctx
            .request
            .get("duration")
            .and_then(Value::as_f64)
            .unwrap_or(0.0),
        ..JobUpdate::default()
    };
    let _ = app.emit("flash-job", &u);
    let mut t = Trace::default();
    let mut misses = 0u32;
    let mut last_sent = String::new();

    loop {
        if ctx.discard.is_cancelled() {
            u.status = "discarded".into();
            u.label = "Discarded".into();
            let _ = app.emit("flash-job", &u);
            break;
        }
        let path = format!("/api/sessions/{id}/events?since={}", t.seq);
        let page = match state.flash.get(&path).await {
            Ok(v) => {
                misses = 0;
                v
            }
            Err(e) => {
                // A song still waiting in Flash's queue has no event log yet,
                // so /events answers 400 "No such file or directory". Its own
                // record still answers: keep waiting while it says queued.
                if let Some(status) = session_status(&state, &id).await {
                    misses = 0;
                    if status == "failed" {
                        u.status = status;
                        u.label = "Failed".into();
                        u.error = Some(e.message);
                        let _ = app.emit("flash-job", &u);
                        break;
                    }
                    if u.status != status {
                        u.status = status;
                        let _ = app.emit("flash-job", &u);
                    }
                    tokio::select! {
                        _ = tokio::time::sleep(Duration::from_millis(1500)) => {}
                        _ = ctx.discard.cancelled() => {}
                    }
                    continue;
                }
                misses += 1;
                if misses >= 30 {
                    u.status = "failed".into();
                    u.error = Some(e.message);
                    let _ = app.emit("flash-job", &u);
                    break;
                }
                tokio::time::sleep(Duration::from_secs(2)).await;
                continue;
            }
        };
        let events = page
            .get("events")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let mut end = state
            .flash
            .live
            .lock()
            .unwrap()
            .get(&id)
            .map(|l| l.audio_end)
            .unwrap_or(0);
        for ev in &events {
            if let Some(seq) = ev.get("seq").and_then(Value::as_u64) {
                t.seq = t.seq.max(seq);
            }
            apply(&mut u, &mut t, ev, &mut end);
        }
        if let Some(l) = state.flash.live.lock().unwrap().get_mut(&id) {
            l.audio_end = end;
        }
        if let Some(s) = page.get("status").and_then(Value::as_str) {
            u.status = s.to_owned();
        }
        match u.status.as_str() {
            "queued" | "created" => u.label = "Waiting in the queue".into(),
            "paused" => u.label = "Paused".into(),
            "pausing" => u.label = "Pausing".into(),
            _ => {}
        }

        let finished = matches!(u.status.as_str(), "complete" | "stopped");
        if finished {
            u.label = "Saving".into();
            let _ = app.emit("flash-job", &u);
            match save(&state, &id, &ctx, &u, &t).await {
                Ok(take) => {
                    u.progress = 1.0;
                    u.label = if u.status == "stopped" {
                        "Stopped, kept what was rendered".into()
                    } else {
                        "Done".into()
                    };
                    u.take = Some(take);
                }
                Err(e) => {
                    u.error = Some(e.message);
                    u.label = "Couldn't save".into();
                }
            }
            let _ = app.emit("flash-job", &u);
            break;
        }
        if u.status == "failed" {
            u.label = "Failed".into();
            if u.error.is_none() {
                u.error = Some("Flash reported a failure without a reason.".into());
            }
            let _ = app.emit("flash-job", &u);
            break;
        }
        let now = serde_json::to_string(&u).unwrap_or_default();
        if now != last_sent {
            let _ = app.emit("flash-job", &u);
            last_sent = now;
        }
        // A full page means more events are waiting: read them straight away.
        if events.len() < 256 {
            let wait = if u.status == "paused" { 1500 } else { 700 };
            tokio::select! {
                _ = tokio::time::sleep(Duration::from_millis(wait)) => {}
                _ = ctx.discard.cancelled() => {}
            }
        }
    }
    state.flash.jobs.lock().unwrap().remove(&id);
    state.flash.live.lock().unwrap().remove(&id);
    clear_previews(&id, None);
}

/// A song's status from its record (`GET /api/sessions/{id}`), which exists
/// from the moment Flash accepts it, unlike its event log.
async fn session_status(state: &AppState, id: &str) -> Option<String> {
    let song = state.flash.get(&format!("/api/sessions/{id}")).await.ok()?;
    song.get("status")
        .and_then(Value::as_str)
        .map(str::to_owned)
}

async fn save(
    state: &AppState,
    id: &str,
    ctx: &JobContext,
    u: &JobUpdate,
    t: &Trace,
) -> Result<StoredTake, Failure> {
    // Flash can report `complete` a moment before the encoded file is on disk,
    // and then answers 400 (os error 2). Give it a few seconds to catch up.
    let mut attempt = 0;
    let bytes = loop {
        match state.flash.bytes(&format!("/api/sessions/{id}/flac")).await {
            Ok(b) => break b,
            Err(_) if attempt < 10 => {
                attempt += 1;
                tokio::time::sleep(Duration::from_millis(1500)).await;
            }
            Err(e) => return Err(e),
        }
    };
    // The options as Flash filled them in, defaults included: the exact recipe.
    let options = state
        .flash
        .get(&format!("/api/sessions/{id}"))
        .await
        .ok()
        .and_then(|s| s.get("options").cloned())
        .unwrap_or(Value::Null);
    let mut request = ctx.request.clone();
    if let Some(obj) = request.as_object_mut() {
        obj.insert("engine".into(), json!("ace-music-v1-flash"));
        obj.insert("session".into(), json!(id));
        obj.insert("kind".into(), json!(ctx.kind));
        obj.insert("options".into(), options);
        if let Some(seed) = u.seed {
            obj.insert("seed".into(), json!(seed));
        }
        if let Some(f) = &t.fork {
            obj.insert("fork".into(), f.clone());
        }
    }
    let extra = json!({
        "metadata": t.metadata,
        "seed": u.seed,
        "status": u.status,
        "render_secs": u.elapsed,
        "warnings": t.warnings,
        "has_score": t.abc_final.is_some() || t.abc_partial.is_some() || ctx.score.is_some(),
    });

    let stored = {
        // Takes of one batch finish close together and share a song folder:
        // one save at a time, so each claims its own take number.
        let _guard = state.save_lock.lock().unwrap();
        state
            .library()
            .save(NewTake {
                title: &ctx.title,
                model: MODEL,
                caption: &ctx.caption,
                lyrics: &ctx.lyrics,
                instrumental: ctx.instrumental,
                lyrics_optimizer: false,
                request,
                extra_info: extra,
                trace_id: Some(id.to_owned()),
                call_secs: u.elapsed,
                duration_secs: flac_seconds(&bytes),
                audio: &bytes,
                extension: "flac",
                sample_rate: 48_000,
                bitrate: None,
                ai_note: Some(AI_NOTE.to_owned()),
                cover: ctx.cover.clone(),
            })
            .map_err(|e| plain(e.to_string()))?
    };

    let dir = Path::new(&stored.dir);
    if let Some(abc) = t.abc_final.as_ref().or(t.abc_partial.as_ref()) {
        let _ = std::fs::write(dir.join("score.abc"), abc);
    }
    if let Some(score) = &ctx.score {
        let _ = std::fs::write(dir.join("source-score.abc"), score);
    }
    Ok(stored)
}

// ---------------------------------------------------------------- control

/// `pause`, `resume`, `stop` (keep what was rendered) or `discard` (stop and
/// save nothing).
#[tauri::command]
pub async fn flash_control(
    state: tauri::State<'_, AppState>,
    id: String,
    action: String,
) -> Result<(), Failure> {
    let verb = match action.as_str() {
        "pause" | "resume" | "stop" => action.as_str(),
        "discard" => {
            if let Some(ctx) = state.flash.jobs.lock().unwrap().get(&id) {
                ctx.discard.cancel();
            }
            "stop"
        }
        other => return Err(plain(format!("Unknown action {other}"))),
    };
    state
        .flash
        .post(&format!("/api/sessions/{id}/{verb}"), &json!({}))
        .await
        .map(|_| ())
}

/// A new take that keeps the first `seconds` of a saved take and writes the
/// rest again. The original stays.
#[tauri::command]
pub async fn flash_retake(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    dir: String,
    seconds: f64,
    seed: Option<i64>,
) -> Result<Started, Failure> {
    let record = state
        .library()
        .run_record(&dir)
        .map_err(|e| plain(e.to_string()))?;
    let session = record
        .request
        .get("session")
        .and_then(Value::as_str)
        .ok_or_else(|| plain("Only Flash takes can be retaken.".to_owned()))?
        .to_owned();
    // Flash's retake requires a seed (its own CLI draws one when none is given).
    let body = json!({ "seconds": seconds.max(0.0), "seed": retake_seed(seed) });
    let reply = state
        .flash
        .post(&format!("/api/sessions/{session}/retake"), &body)
        .await?;
    let id = reply
        .get("id")
        .and_then(Value::as_str)
        .ok_or_else(|| plain("Flash started the retake but returned no id.".to_owned()))?
        .to_owned();

    let mut request = record.request.clone();
    if let Some(obj) = request.as_object_mut() {
        obj.insert(
            "retake_of".into(),
            json!({"session": session, "seconds": seconds, "take_dir": dir}),
        );
        obj.remove("options");
    }
    let score = std::fs::read_to_string(Path::new(&dir).join("source-score.abc")).ok();
    let ctx = JobContext {
        title: record.title.clone(),
        caption: record.caption.clone(),
        lyrics: record.lyrics.clone(),
        instrumental: record.instrumental,
        kind: "retake".into(),
        request,
        cover: None,
        score,
        discard: CancellationToken::new(),
    };
    track(&app, &state, id.clone(), ctx);
    Ok(Started {
        ids: vec![id],
        options: reply.get("options").cloned().unwrap_or(Value::Null),
    })
}

/// The given seed, or a fresh one in Flash's range (0 to i32::MAX) when the
/// user asked for a new one.
fn retake_seed(seed: Option<i64>) -> i64 {
    match seed {
        Some(s) if s >= 0 => s,
        _ => {
            let nanos = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            // Mix the clock so takes started in the same second still differ.
            let mixed = (nanos as u64).wrapping_mul(0x9E37_79B9_7F4A_7C15) >> 33;
            (mixed % i32::MAX as u64) as i64
        }
    }
}

/// A take's request as it was sent, for loading its exact settings back.
#[tauri::command]
pub fn take_request(state: tauri::State<'_, AppState>, dir: String) -> Result<Value, String> {
    state
        .library()
        .run_record(&dir)
        .map(|r| {
            json!({
                "model": r.model,
                "title": r.title,
                "caption": r.caption,
                "lyrics": r.lyrics,
                "instrumental": r.instrumental,
                "request": r.request,
            })
        })
        .map_err(|e| e.to_string())
}

// ---------------------------------------------------------------- preview

fn preview_dir() -> PathBuf {
    dirs_local().join("MusicMaxxer/preview")
}

/// Each preview gets its own name, so the player never serves a stale copy.
fn preview_path(id: &str, end: u64) -> PathBuf {
    preview_dir().join(format!("{id}-{end}.wav"))
}

/// Remove a take's previews, all of them or all but `keep`.
fn clear_previews(id: &str, keep: Option<&Path>) {
    let Ok(entries) = std::fs::read_dir(preview_dir()) else {
        return;
    };
    for e in entries.flatten() {
        let p = e.path();
        let ours = p
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|n| n.starts_with(&format!("{id}-")));
        if ours && Some(p.as_path()) != keep {
            let _ = std::fs::remove_file(&p);
        }
    }
}

fn dirs_local() -> PathBuf {
    dirs::data_local_dir().unwrap_or_else(std::env::temp_dir)
}

/// A WAV of everything rendered so far, for listening while a take is still
/// being generated. Returns the file's path (inside the player's allowed
/// folder) and its length in seconds.
#[tauri::command]
pub async fn flash_preview(
    state: tauri::State<'_, AppState>,
    id: String,
) -> Result<(String, f64), Failure> {
    let end = state
        .flash
        .live
        .lock()
        .unwrap()
        .get(&id)
        .map(|l| l.audio_end)
        .unwrap_or(0);
    if end == 0 {
        return Err(plain(
            "No audio yet. Try again in a few seconds.".to_owned(),
        ));
    }
    const CHUNK: u64 = 1_536_000;
    let mut pcm: Vec<u8> = Vec::with_capacity((end * 4) as usize);
    let mut start = 0;
    while start < end {
        let stop = (start + CHUNK).min(end);
        let raw = state
            .flash
            .bytes(&format!("/api/sessions/{id}/pcm?start={start}&end={stop}"))
            .await?;
        pcm.extend(f32_to_i16(&raw));
        start = stop;
    }
    let path = preview_path(&id, end);
    std::fs::create_dir_all(preview_dir()).map_err(|e| plain(e.to_string()))?;
    std::fs::write(&path, wav(&pcm, 48_000, 2)).map_err(|e| plain(e.to_string()))?;
    clear_previews(&id, Some(&path));
    Ok((
        path.to_string_lossy().into_owned(),
        end as f64 / SAMPLE_RATE,
    ))
}

/// Little-endian f32 samples to little-endian 16-bit ones.
pub fn f32_to_i16(raw: &[u8]) -> Vec<u8> {
    raw.chunks_exact(4)
        .flat_map(|c| {
            let v = f32::from_le_bytes([c[0], c[1], c[2], c[3]]);
            ((v.clamp(-1.0, 1.0) * 32767.0).round() as i16).to_le_bytes()
        })
        .collect()
}

/// A 16-bit PCM WAV file around `data`.
pub fn wav(data: &[u8], rate: u32, channels: u16) -> Vec<u8> {
    let mut out = Vec::with_capacity(44 + data.len());
    let block = channels * 2;
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&(36 + data.len() as u32).to_le_bytes());
    out.extend_from_slice(b"WAVEfmt ");
    out.extend_from_slice(&16u32.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&channels.to_le_bytes());
    out.extend_from_slice(&rate.to_le_bytes());
    out.extend_from_slice(&(rate * block as u32).to_le_bytes());
    out.extend_from_slice(&block.to_le_bytes());
    out.extend_from_slice(&16u16.to_le_bytes());
    out.extend_from_slice(b"data");
    out.extend_from_slice(&(data.len() as u32).to_le_bytes());
    out.extend_from_slice(data);
    out
}

// ---------------------------------------------------------------- prompts

/// Flash's 200 built-in example prompts.
#[tauri::command]
pub async fn flash_examples(state: tauri::State<'_, AppState>) -> Result<Value, Failure> {
    state.flash.get("/examples.json").await
}

/// Prompts saved in Flash's own library, newest first.
#[tauri::command]
pub async fn flash_prompts(state: tauri::State<'_, AppState>) -> Result<Value, Failure> {
    state.flash.get("/api/prompts").await
}

/// `save` (name, caption, lyrics) or `delete` (id).
#[tauri::command]
pub async fn flash_prompt(
    state: tauri::State<'_, AppState>,
    action: String,
    prompt: Map<String, Value>,
) -> Result<Value, Failure> {
    let mut body = Map::new();
    match action.as_str() {
        "save" => {
            for k in ["name", "caption", "lyrics", "style", "language"] {
                if let Some(v) = prompt.get(k) {
                    body.insert(k.into(), v.clone());
                }
            }
        }
        "delete" => {
            body.insert(
                "id".into(),
                prompt.get("id").cloned().unwrap_or(Value::Null),
            );
        }
        other => return Err(plain(format!("Unknown prompt action {other}"))),
    }
    body.insert("action".into(), json!(action));
    state.flash.post("/api/prompts", &Value::Object(body)).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn req(caption: &str, lyrics: &str, instrumental: bool) -> FlashRequest {
        FlashRequest {
            title: "t".into(),
            caption: caption.into(),
            lyrics: lyrics.into(),
            instrumental,
            options: Map::new(),
            score: None,
            cover: None,
        }
    }

    #[test]
    fn retake_always_sends_a_seed() {
        assert_eq!(retake_seed(Some(42)), 42);
        for s in [None, Some(-1)] {
            let drawn = retake_seed(s);
            assert!((0..i32::MAX as i64).contains(&drawn));
        }
    }

    #[test]
    fn instrumental_keeps_only_the_tags() {
        let l = "[Intro - solo piano]\nla la la\n\n[Verse]\nwords here\n[Outro]";
        assert_eq!(
            instrumental_lyrics(l),
            "[Intro - solo piano]\n[Verse]\n[Outro]"
        );
    }

    #[test]
    fn body_forwards_known_options_only() {
        let mut r = req("Warm jazz trio, 120 BPM", "", true);
        r.options.insert("duration".into(), json!(180));
        r.options.insert("steps".into(), json!(8));
        r.options.insert("bpm".into(), Value::Null);
        r.options.insert("workspace".into(), json!("elsewhere"));
        let b = session_body(&r).unwrap();
        assert_eq!(b["duration"], 180);
        assert_eq!(b["steps"], 8);
        assert!(b.get("bpm").is_none());
        assert!(b.get("workspace").is_none());
        assert_eq!(b["caption"], "Warm jazz trio, 120 BPM");
        assert_eq!(b["lyrics"], "");
    }

    #[test]
    fn a_score_replaces_writing_one() {
        let mut r = req("guitar", "", true);
        r.options.insert("abc".into(), json!(true));
        r.score = Some("X:1\nK:C\nCDEF|".into());
        let b = session_body(&r).unwrap();
        assert!(b.get("abc").is_none());
        assert_eq!(b["score"], "X:1\nK:C\nCDEF|");
    }

    #[test]
    fn body_enforces_flash_limits() {
        assert!(session_body(&req("  ", "", false)).is_err());
        let long = "a".repeat(TEXT_LIMIT);
        assert!(session_body(&req("x", &long, false)).is_err());
    }

    #[test]
    fn preview_wav_is_well_formed() {
        let raw: Vec<u8> = [0.5f32, -1.5, 0.0, 1.0]
            .iter()
            .flat_map(|v| v.to_le_bytes())
            .collect();
        let pcm = f32_to_i16(&raw);
        assert_eq!(pcm.len(), 8);
        assert_eq!(i16::from_le_bytes([pcm[2], pcm[3]]), -32767);
        let w = wav(&pcm, 48_000, 2);
        assert_eq!(&w[0..4], b"RIFF");
        assert_eq!(w.len(), 44 + 8);
        assert_eq!(u32::from_le_bytes([w[40], w[41], w[42], w[43]]), 8);
    }

    #[test]
    fn events_drive_progress() {
        let mut u = JobUpdate::default();
        let mut t = Trace::default();
        let mut end = 0;
        apply(
            &mut u,
            &mut t,
            &json!({"seq":1,"event":"status","status":"running","seed":42}),
            &mut end,
        );
        apply(
            &mut u,
            &mut t,
            &json!({"seq":2,"event":"metadata","metadata":{"bpm":118,"keyscale":"A major","duration":10}}),
            &mut end,
        );
        apply(
            &mut u,
            &mut t,
            &json!({"seq":3,"event":"audio","start":0,"end":240000,"elapsed":4.0}),
            &mut end,
        );
        assert_eq!(u.seed, Some(42));
        assert_eq!(u.keyscale.as_deref(), Some("A major"));
        assert!((u.progress - 0.5).abs() < 1e-9);
        assert_eq!(end, 240_000);
        assert_eq!(u.elapsed, 4.0);
    }
}
