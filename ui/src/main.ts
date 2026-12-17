// Compose screen. SPEC §6.1, build order step 3.
//
// This file never sees an API key and never touches the network: every effect
// goes through a Rust command.

import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { fillScore } from "./score";

// ------------------------------------------------------------------- types

interface KeyStatus {
  minimax: boolean;
}

/** One stored take, as `studio::StoredTake` serialises it. */
interface Take {
  song_slug: string;
  title: string;
  take: number;
  dir: string;
  audio_path: string;
  duration_secs: number;
  model: string;
  caption: string;
  created_at: string;
  call_secs: number;
  rating: number;
}

interface TakeResult extends Take {
  trace_id: string | null;
  bytes: number;
}

interface FieldIssue {
  field: string;
  message: string;
}

interface Failure {
  message: string;
  code: number | null;
  traceId: string | null;
  cancelled: boolean;
  fields: FieldIssue[];
}

/** One selectable model, as `available_models` returns it. */
interface ModelInfo {
  id: string;
  rpm: number;
  free_tier: boolean;
}

/** The whole output-panel state in one shape, as `get_settings`/`save_settings` return it. */
interface SettingsPayload {
  model: string;
  format: string;
  sample_rate: number;
  bitrate: number | null;
  library_root: string;
  is_custom_library_root: boolean;
  engine: Engine;
}

type Engine = "flash" | "minimax";

/** `studio::Recipe` — the parsed contents of a song.md. */
interface Recipe {
  title: string;
  created: string;
  model: string;
  instrumental: boolean;
  lyrics_optimizer: boolean;
  audio: { format: string; sample_rate: number; bitrate: number | null };
  cover: { reference_file: string; reference_sha256: string; rights_confirmed: boolean } | null;
  caption: string;
  lyrics: string;
}

function toFailure(raw: unknown): Failure {
  const r = (raw ?? {}) as Record<string, unknown>;
  if (typeof raw === "string") {
    return { message: raw, code: null, traceId: null, cancelled: false, fields: [] };
  }
  return {
    message: String(r.message ?? "Something went wrong"),
    code: (r.code as number | null) ?? null,
    traceId: (r.trace_id as string | null) ?? null,
    cancelled: Boolean(r.cancelled),
    fields: ((r.fields as FieldIssue[]) ?? []).map((f) => ({
      field: String(f.field),
      message: String(f.message),
    })),
  };
}

// ------------------------------------------------------------------- setup

const $ = <T extends HTMLElement>(id: string): T => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`missing element #${id}`);
  return el as T;
};

const els = {
  title: $<HTMLInputElement>("songTitle"),
  caption: $<HTMLTextAreaElement>("caption"),
  lyrics: $<HTMLTextAreaElement>("lyrics"),
  lyricsLabel: $<HTMLLabelElement>("lyricsLabel"),
  captionLabel: $<HTMLLabelElement>("captionLabel"),
  lengthHint: $<HTMLSpanElement>("lengthHint"),
  capCount: $<HTMLSpanElement>("capCount"),
  lyrCount: $<HTMLSpanElement>("lyrCount"),
  tags: $<HTMLDivElement>("tags"),
  strayWarn: $<HTMLDivElement>("strayWarn"),
  swInst: $<HTMLButtonElement>("swInst"),
  genBtn: $<HTMLButtonElement>("genBtn"),
  cancelBtn: $<HTMLButtonElement>("cancelBtn"),
  genPanel: $<HTMLDivElement>("genPanel"),
  elapsed: $<HTMLSpanElement>("elapsed"),
  notices: $<HTMLDivElement>("notices"),
  keyPill: $<HTMLSpanElement>("keyPill"),
  keyPillText: $<HTMLSpanElement>("keyPillText"),
  themeBtn: $<HTMLButtonElement>("themeBtn"),
  themeIcon: document.getElementById("themeIcon") as unknown as SVGSVGElement,
  settingsBtn: $<HTMLButtonElement>("settingsBtn"),
  scrim: $<HTMLDivElement>("scrim"),
  keyInput: $<HTMLInputElement>("keyInput"),
  keyWarn: $<HTMLDivElement>("keyWarn"),
  modalSave: $<HTMLButtonElement>("modalSave"),
  modalCancel: $<HTMLButtonElement>("modalCancel"),
  clearKey: $<HTMLButtonElement>("clearKey"),
  histList: $<HTMLDivElement>("histList"),
  histCount: $<HTMLSpanElement>("histCount"),
  histSearch: $<HTMLInputElement>("histSearch"),
  histRating: $<HTMLSelectElement>("histRating"),
  player: $<HTMLDivElement>("player"),
  playBtn: $<HTMLButtonElement>("playBtn"),
  playIcon: document.getElementById("playIcon") as unknown as SVGSVGElement,
  playName: $<HTMLSpanElement>("playName"),
  playPos: $<HTMLSpanElement>("playPos"),
  playDur: $<HTMLSpanElement>("playDur"),
  seek: $<HTMLInputElement>("seek"),
  revealBtn: $<HTMLButtonElement>("revealBtn"),
  outputSummary: $<HTMLSpanElement>("outputSummary"),
  modelSelect: $<HTMLSelectElement>("modelSelect"),
  formatSelect: $<HTMLSelectElement>("formatSelect"),
  sampleRateSelect: $<HTMLSelectElement>("sampleRateSelect"),
  bitrateSelect: $<HTMLSelectElement>("bitrateSelect"),
  libraryPath: $<HTMLSpanElement>("libraryPath"),
  chooseFolderBtn: $<HTMLButtonElement>("chooseFolderBtn"),
  resetFolderBtn: $<HTMLButtonElement>("resetFolderBtn"),
};

const CAPTION_MAX = 2000;
const LYRICS_MAX = 3500;

/** Bracketed text the API would sing rather than read as structure. */
interface StrayTag {
  text: string;
  line: number;
  suggestion: string | null;
}

let generating = false;
let timer: number | undefined;
let hasKey = false;
/** The Create screen's engine. Flash (local) unless the user picked MiniMax. */
let engine: Engine = "flash";
/** Flash's service answers and its models are loaded. */
let flashReady = false;
const FLASH_LIMIT = 4096;
const FLASH_TAGS = [
  "[Intro]", "[Verse 1]", "[Verse 2]", "[Pre-Chorus]", "[Chorus]", "[Post-Chorus]", "[Bridge]",
  "[Breakdown]", "[Instrumental Break]", "[Guitar Solo]", "[Interlude]", "[Final Chorus]", "[Outro]",
];
let takes: Take[] = [];
let currentDir: string | null = null;

const audio = new Audio();
audio.preload = "metadata";

// ------------------------------------------------------------ appearance

type Appearance = "system" | "light" | "dark";
const APPEARANCE_KEY = "musicmaxxer.appearance";
const darkMedia = window.matchMedia("(prefers-color-scheme: dark)");

const SUN_PATH =
  '<circle cx="12" cy="12" r="4"/><path d="M12 2v2.4M12 19.6V22M4.2 4.2l1.7 1.7M18.1 18.1l1.7 1.7M2 12h2.4M19.6 12H22M4.2 19.8l1.7-1.7M18.1 5.9l1.7-1.7"/>';
const MOON_PATH = '<path d="M20.5 14.4A8.5 8.5 0 1 1 9.6 3.5a7 7 0 0 0 10.9 10.9z"/>';

function getAppearance(): Appearance {
  const v = localStorage.getItem(APPEARANCE_KEY);
  return v === "light" || v === "dark" ? v : "system";
}

function resolveTheme(pref: Appearance): "light" | "dark" {
  return pref === "system" ? (darkMedia.matches ? "dark" : "light") : pref;
}

// SPEC §6: "System (auto), Light, Dark" — three radios in Settings, plus a
// one-click toggle in the titlebar. Both write the same preference.
function applyAppearance(pref: Appearance) {
  localStorage.setItem(APPEARANCE_KEY, pref);
  if (pref === "system") delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = pref;

  // The icon shows the mode a click would switch *to*, not the one that's
  // currently on — a moon in light mode invites you toward dark, and vice
  // versa.
  const resolved = resolveTheme(pref);
  els.themeIcon.innerHTML = resolved === "dark" ? SUN_PATH : MOON_PATH;
  els.themeBtn.title = `Appearance: ${pref}${pref === "system" ? ` (currently ${resolved})` : ""}`;

  for (const r of document.querySelectorAll<HTMLInputElement>('input[name="appearance"]')) {
    r.checked = r.value === pref;
  }
}

// Clicking sets an explicit preference for the mode the icon is showing,
// overriding System if that was selected.
els.themeBtn.addEventListener("click", () => {
  applyAppearance(resolveTheme(getAppearance()) === "dark" ? "light" : "dark");
});

for (const r of document.querySelectorAll<HTMLInputElement>('input[name="appearance"]')) {
  r.addEventListener("change", () => {
    if (r.checked) applyAppearance(r.value as Appearance);
  });
}

// Only matters while System is selected — an explicit choice does not care
// what the OS does.
darkMedia.addEventListener("change", () => {
  if (getAppearance() === "system") applyAppearance("system");
});

// -------------------------------------------------- unsaved-changes tracking

/** What a "current song project" is judged against for §6's abandon warning. */
interface FormSnapshot {
  title: string;
  caption: string;
  lyrics: string;
  instrumental: boolean;
}

let baseline: FormSnapshot | null = null;
/** The take whose recipe is currently loaded, so re-clicking it while clean
 *  does not reload and clobber the last notice for no reason. */
let loadedTakeDir: string | null = null;

function snapshotForm(): FormSnapshot {
  return {
    title: els.title.value,
    caption: els.caption.value,
    lyrics: els.lyrics.value,
    instrumental: instrumental(),
  };
}

function markClean() {
  baseline = snapshotForm();
}

function isDirty(): boolean {
  if (!baseline) return false;
  const cur = snapshotForm();
  return (
    cur.title !== baseline.title ||
    cur.caption !== baseline.caption ||
    cur.lyrics !== baseline.lyrics ||
    cur.instrumental !== baseline.instrumental
  );
}

// ------------------------------------------------------------------ notices

function notice(kind: "info" | "error" | "ok", html: string): HTMLDivElement {
  els.notices.innerHTML = "";
  const d = document.createElement("div");
  d.className = `notice ${kind === "info" ? "" : kind}`.trim();
  d.innerHTML = html;
  els.notices.appendChild(d);
  return d;
}

const clearNotices = () => (els.notices.innerHTML = "");

const escapeHtml = (s: string) =>
  s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

/// An in-app confirm, built from the same .scrim/.modal the Settings dialog
/// uses, rather than window.confirm(). Tauri's embedded webview has been
/// known to swallow native confirm/alert silently — no dialog, no error, the
/// call just resolves as cancelled — which is indistinguishable from a user
/// declining. `bodyHtml` is trusted; callers escape their own interpolation.
function confirmInApp(
  title: string,
  bodyHtml: string,
  confirmLabel: string,
  read?: (root: HTMLElement) => void,
  wide = false,
): Promise<boolean> {
  return new Promise((resolve) => {
    const scrim = document.createElement("div");
    scrim.className = "scrim is-on";
    scrim.innerHTML = `
      <div class="modal${wide ? " wide" : ""}" role="alertdialog" aria-modal="true">
        <div class="modal-head"><h2>${escapeHtml(title)}</h2></div>
        <div class="modal-body">${bodyHtml}</div>
        <div class="modal-foot">
          <div class="right">
            <button class="btn" id="confirmNo">Cancel</button>
            <button class="btn danger" id="confirmYes">${escapeHtml(confirmLabel)}</button>
          </div>
        </div>
      </div>`;
    document.body.appendChild(scrim);

    const finish = (ok: boolean) => {
      if (ok && read) read(scrim);
      document.removeEventListener("keydown", onKey);
      scrim.remove();
      resolve(ok);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") finish(false);
    };
    document.addEventListener("keydown", onKey);
    scrim.addEventListener("click", (e) => {
      if (e.target === scrim) finish(false);
    });
    scrim.querySelector("#confirmNo")!.addEventListener("click", () => finish(false));
    scrim.querySelector("#confirmYes")!.addEventListener("click", () => finish(true));
  });
}

// -------------------------------------------------------------- the form

function autogrow(el: HTMLTextAreaElement, min = 0) {
  // A hidden field measures as zero: leave it at its natural size until shown.
  if (!el.offsetParent) {
    el.style.height = "";
    return;
  }
  el.style.height = "auto";
  el.style.height = `${Math.max(el.scrollHeight, min)}px`;
}

function counts() {
  const cap = [...els.caption.value].length;
  const lyr = [...els.lyrics.value].length;

  if (engine === "flash") {
    const used = cap + lyr;
    els.capCount.textContent = `style + lyrics ${used.toLocaleString()} / ${FLASH_LIMIT.toLocaleString()}`;
    els.capCount.classList.toggle("over", used > FLASH_LIMIT);
    els.lyrCount.textContent = "";
    els.lyrCount.classList.remove("over");
    refreshGenerate();
    return;
  }

  els.capCount.textContent = `${cap.toLocaleString()} / ${CAPTION_MAX.toLocaleString()}`;
  els.lyrCount.textContent = `${lyr.toLocaleString()} / ${LYRICS_MAX.toLocaleString()}`;
  els.capCount.classList.toggle("over", cap > CAPTION_MAX);
  els.lyrCount.classList.toggle("over", lyr > LYRICS_MAX);

  refreshGenerate();
}

function instrumental(): boolean {
  return els.swInst.getAttribute("aria-pressed") === "true";
}

function refreshGenerate() {
  if (generating) return;
  const cap = [...els.caption.value].length;
  const lyr = [...els.lyrics.value].length;
  if (engine === "flash") {
    const n = Number(fl.batch.value) || 1;
    els.genBtn.textContent = n === 1 ? "Generate" : `Generate ${n} takes`;
    els.genBtn.disabled = !flashReady || cap === 0 || cap + lyr > FLASH_LIMIT;
    els.genBtn.title = !flashReady
      ? "ACE-Music Flash isn't ready yet"
      : cap === 0
        ? "Describe the style first"
        : "";
    return;
  }
  els.genBtn.textContent = "Generate";
  els.genBtn.title = "";
  const tooLong = cap > CAPTION_MAX || lyr > LYRICS_MAX;
  const needsCaption = cap === 0;
  const needsLyrics = !instrumental() && els.lyrics.value.trim() === "";

  els.genBtn.disabled = !hasKey || tooLong || needsCaption || needsLyrics;
}

// SPEC §6.1: Instrumental keeps the field live and relabels it. Disabling it
// would cap the take at about three seconds (§3.5).
els.swInst.addEventListener("click", () => {
  const on = !instrumental();
  els.swInst.setAttribute("aria-pressed", String(on));
  els.lyricsLabel.textContent = on ? "Structure" : "Lyrics";
  els.lengthHint.textContent =
    engine === "flash"
      ? on
        ? "tags shape the song — sung lines are dropped"
        : "tags with notes shape each section"
      : on
        ? "sections set the length — words are ignored"
        : "sections set the length";
  els.lyrics.placeholder = on
    ? "[Intro]\n[Build Up]\n[Inst]\n[Solo]\n[Outro]"
    : "[Verse]\nOne line per line. Section tags above insert at the cursor.";
  refreshGenerate();
});

// SPEC §6.1: structure tags are the app's only control over take length
// (§3.5), so the bar stays visible whether or not the take has vocals. The
// list comes from Rust so there is one copy, not two that can drift.
async function buildTagBar() {
  const tags = engine === "flash" ? FLASH_TAGS : await invoke<string[]>("structure_tags");
  els.tags.innerHTML = "";

  for (const tag of tags) {
    const b = document.createElement("button");
    b.className = "tag";
    b.type = "button";
    b.textContent = tag;
    b.addEventListener("click", () => {
      const ta = els.lyrics;
      const start = ta.selectionStart;
      const before = ta.value.slice(0, start);
      const insert = `${before && !before.endsWith("\n") ? "\n" : ""}${tag}\n`;
      ta.value = before + insert + ta.value.slice(ta.selectionEnd);
      const caret = start + insert.length;
      ta.focus();
      ta.setSelectionRange(caret, caret);
      ta.dispatchEvent(new Event("input"));
    });
    els.tags.appendChild(b);
  }
}

// --------------------------------------------------- stray-tag warning

let strays: StrayTag[] = [];
let lintTimer: number | undefined;

/// SPEC §3.1: only fourteen exact tags are recognised. Anything else in
/// brackets is sung aloud — including [Verse 1] — and the response gives no
/// hint that it happened, so it has to be caught before sending.
async function lintLyrics() {
  if (engine === "flash") {
    renderFlashLint(flashLint(els.lyrics.value));
    return;
  }
  try {
    strays = await invoke<StrayTag[]>("lint_lyrics", { lyrics: els.lyrics.value });
  } catch {
    strays = [];
  }
  renderStrayWarning();
}

function renderStrayWarning() {
  if (!strays.length) {
    els.strayWarn.innerHTML = "";
    els.strayWarn.hidden = true;
    return;
  }

  const rows = strays
    .map(
      (s) =>
        `<li>line ${s.line}: <code>${escapeHtml(s.text)}</code>${
          s.suggestion ? ` — did you mean <code>${escapeHtml(s.suggestion)}</code>?` : ""
        }</li>`,
    )
    .join("");

  els.strayWarn.hidden = false;
  els.strayWarn.innerHTML = `
    <div class="notice warn">
      <strong>${strays.length} bracketed ${strays.length === 1 ? "line" : "lines"} will be sung.</strong>
      MiniMax recognises only the fourteen tags above — anything else in brackets
      becomes lyrics. Performance direction belongs in the Caption.
      <ul>${rows}</ul>
      ${
        strays.some((s) => s.suggestion)
          ? '<div class="row"><button class="btn" id="fixStrays">Fix the ones with suggestions</button></div>'
          : ""
      }
    </div>`;

  document.getElementById("fixStrays")?.addEventListener("click", fixStrays);
}

/// Replace each guessable stray with the tag it resembles. What was inside the
/// brackets is dropped, not moved — it is direction, and only the writer knows
/// how it should read in the Caption.
function fixStrays() {
  const lines = els.lyrics.value.split("\n");
  for (const s of strays) {
    if (!s.suggestion) continue;
    const index = s.line - 1;
    const line = lines[index];
    if (line !== undefined) lines[index] = line.split(s.text).join(s.suggestion);
  }
  els.lyrics.value = lines.join("\n");
  els.lyrics.dispatchEvent(new Event("input"));
  notice(
    "info",
    "Tags corrected. The wording inside them was dropped — if it was vocal or performance direction, add it to the Caption.",
  );
}

els.caption.addEventListener("input", () => {
  autogrow(els.caption);
  counts();
});
els.lyrics.addEventListener("input", () => {
  autogrow(els.lyrics, 208);
  counts();
  // Debounced: the check is local and cheap, but not worth a round trip per
  // keystroke while someone is mid-word.
  if (lintTimer !== undefined) window.clearTimeout(lintTimer);
  lintTimer = window.setTimeout(() => void lintLyrics(), 250);
});

// --------------------------------------------------------- output settings

// Model/format/library live in the Settings dialog, alongside the API key
// and appearance -- moved out of an inline Compose panel, which turned out
// more discoverable than useful sitting on the primary writing screen. A
// plain summary stays on Compose (#outputSummary, set below) so the current
// choice is still visible at a glance without opening the dialog.

// SPEC §3.1's six model IDs, minus the two cover models Compose can never
// use (no reference audio here) -- the list comes from Rust, with the RPM
// figure stashed on each option, so the summary line never drifts from the
// dropdown that produced it.
async function buildModelSelect() {
  const models = await invoke<ModelInfo[]>("available_models");
  els.modelSelect.innerHTML = "";
  for (const m of models) {
    const opt = document.createElement("option");
    opt.value = m.id;
    opt.textContent = `${m.id} — ${m.rpm} rpm${m.free_tier ? "" : " (paid)"}`;
    opt.dataset.rpm = String(m.rpm);
    els.modelSelect.appendChild(opt);
  }
}

function refreshOutputSummary() {
  const rpm = els.modelSelect.selectedOptions[0]?.dataset.rpm ?? "?";
  const khz = (Number(els.sampleRateSelect.value) / 1000).toFixed(1);
  els.outputSummary.textContent = `${els.modelSelect.value} · ${els.formatSelect.value} ${khz} kHz · ${rpm} rpm`;
}

function applySettingsPayload(payload: SettingsPayload) {
  els.modelSelect.value = payload.model;
  els.formatSelect.value = payload.format;
  els.sampleRateSelect.value = String(payload.sample_rate);
  els.bitrateSelect.disabled = payload.format !== "mp3";
  // "" selects the N/A option -- wav/pcm genuinely have no bitrate, rather
  // than showing a disabled-but-real-looking 32 kbps that means nothing.
  els.bitrateSelect.value = payload.bitrate !== null ? String(payload.bitrate) : "";

  els.libraryPath.textContent = payload.library_root;
  els.libraryPath.title = payload.library_root;
  els.resetFolderBtn.hidden = !payload.is_custom_library_root;

  refreshOutputSummary();
}

/** Whatever the dialog currently shows for the library folder -- null means
 *  "using the platform default", matching what save_settings expects. */
function currentLibraryRootOverride(): string | null {
  return els.resetFolderBtn.hidden ? null : els.libraryPath.textContent;
}

/** mp3 needs a real bitrate to submit; wav/pcm must send none. Handles the
 *  N/A placeholder (value "") on both sides of that boundary. */
function currentBitrate(): number | null {
  if (els.formatSelect.value !== "mp3") return null;
  return els.bitrateSelect.value ? Number(els.bitrateSelect.value) : 256000;
}

/// Every control here persists the moment it changes, the same as ratings,
/// appearance and the API key -- there is no separate "Save settings" step.
async function saveOutputSettings(libraryRoot: string | null) {
  try {
    const payload = await invoke<SettingsPayload>("save_settings", {
      settings: {
        model: els.modelSelect.value,
        format: els.formatSelect.value,
        sample_rate: Number(els.sampleRateSelect.value),
        bitrate: currentBitrate(),
        library_root: libraryRoot,
      },
    });
    applySettingsPayload(payload);
  } catch (e) {
    notice("error", escapeHtml(String(e)));
  }
}

els.modelSelect.addEventListener("change", () => {
  void saveOutputSettings(currentLibraryRootOverride());
});
els.formatSelect.addEventListener("change", () => {
  // Snappy: reflect the N/A-vs-real-bitrate state immediately rather than
  // waiting on the round trip.
  const isMp3 = els.formatSelect.value === "mp3";
  els.bitrateSelect.disabled = !isMp3;
  els.bitrateSelect.value = isMp3 ? els.bitrateSelect.value || "256000" : "";
  void saveOutputSettings(currentLibraryRootOverride());
});
els.sampleRateSelect.addEventListener("change", () => {
  void saveOutputSettings(currentLibraryRootOverride());
});
els.bitrateSelect.addEventListener("change", () => {
  void saveOutputSettings(currentLibraryRootOverride());
});

els.chooseFolderBtn.addEventListener("click", async () => {
  const picked = await invoke<string | null>("pick_library_folder");
  if (!picked) return; // cancelled -- not an error
  await saveOutputSettings(picked);
  await refreshHistory();
});
els.resetFolderBtn.addEventListener("click", async () => {
  await saveOutputSettings(null);
  await refreshHistory();
});

// ------------------------------------------------------------------- keys

async function refreshKeyStatus() {
  const status = (await invoke<KeyStatus>("key_status")) ?? { minimax: false };
  hasKey = status.minimax;
  paintPill();
  refreshGenerate();
}

// A saved key shows as bullets, the way every other password field does. The
// real key is never sent to the webview — this is a fixed-width placeholder
// standing in for "something is stored", not a masked value.
const MASK = "•".repeat(14);
let keyEdited = false;

function openSettings(prompt?: string) {
  els.keyWarn.innerHTML = prompt ? `<div class="notice">${escapeHtml(prompt)}</div>` : "";
  keyEdited = false;
  els.keyInput.value = hasKey ? MASK : "";
  els.keyInput.placeholder = "paste your MiniMax API key";
  applyAppearance(getAppearance()); // syncs the radios to the current choice
  els.scrim.classList.add("is-on");
  els.keyInput.focus();
  // Typing replaces the placeholder wholesale rather than appending to it.
  if (hasKey) els.keyInput.select();
}

els.keyInput.addEventListener("input", () => {
  keyEdited = true;
});

const closeSettings = () => els.scrim.classList.remove("is-on");

els.settingsBtn.addEventListener("click", () => openSettings());
els.modalCancel.addEventListener("click", closeSettings);
els.scrim.addEventListener("click", (e) => {
  if (e.target === els.scrim) closeSettings();
});

els.modalSave.addEventListener("click", async () => {
  // Untouched field: the stored key stands. Saving the bullets would overwrite
  // a working key with sixteen dots.
  if (!keyEdited) {
    closeSettings();
    return;
  }
  const key = els.keyInput.value.trim();
  if (!key) {
    closeSettings();
    return;
  }
  try {
    // A suspicious key still saves — only the API can judge it (SPEC §2).
    const warning = await invoke<string | null>("save_key", { key });
    els.keyInput.value = "";
    closeSettings();
    await refreshKeyStatus();
    if (warning) {
      notice("info", `<strong>Key saved.</strong> ${escapeHtml(warning)}.`);
    } else {
      clearNotices();
    }
  } catch (e) {
    els.keyWarn.innerHTML = `<div class="notice error">${escapeHtml(String(e))}</div>`;
  }
});

els.clearKey.addEventListener("click", async () => {
  await invoke("clear_key");
  els.keyInput.value = "";
  closeSettings();
  await refreshKeyStatus();
  notice("info", "Key cleared.");
});

// ----------------------------------------------------------- history rail

const mmss = (secs: number) =>
  `${Math.floor(secs / 60)}:${String(Math.floor(secs % 60)).padStart(2, "0")}`;

const clock = (iso: string) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? "—"
    : d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
};

function visibleTakes(): Take[] {
  const q = els.histSearch.value.trim().toLowerCase();
  const min = Number(els.histRating.value);
  const exact = min === 5;

  return takes.filter((t) => {
    const matches = !q || `${t.title} ${t.caption}`.toLowerCase().includes(q);
    const rated = exact ? t.rating === 5 : t.rating >= min;
    return matches && rated;
  });
}

function renderHistory() {
  const list = els.histList;
  const shown = visibleTakes();
  els.histCount.textContent = String(takes.length);
  list.innerHTML = "";

  if (!shown.length) {
    const empty = document.createElement("div");
    empty.className = "hist-empty";
    empty.textContent = takes.length
      ? "No takes match that filter."
      : "No takes yet. Everything you generate is saved with its run.json.";
    list.appendChild(empty);
    return;
  }

  for (const t of shown) {
    const row = document.createElement("div");
    row.className = `hist-item${t.dir === currentDir ? " is-current" : ""}`;
    row.innerHTML = `
      <div class="hi-row1">
        <span>${clock(t.created_at)}</span><span>${escapeHtml(t.model)}</span>
        <span class="dur">${mmss(t.duration_secs)}</span>
      </div>
      <div class="hi-title">${escapeHtml(t.title)}
        <span style="font-family:var(--mono);font-size:10px;color:var(--text-3);font-weight:400">take ${t.take}</span>
      </div>
      <div class="hi-sub">${escapeHtml(t.caption)}</div>
      <div class="hi-foot">
        <div class="stars" role="group" aria-label="Rating"></div>
        <div class="hi-acts">
          ${
            isFlashTake(t)
              ? `<button class="mini flash" data-act="retake" title="Keep the start, write the rest again">Retake</button>
                 <button class="mini flash" data-act="rerender" title="Load every setting, seed included">Settings</button>`
              : ""
          }
          <button class="mini" data-act="reveal">Reveal</button>
          <button class="mini danger" data-act="delete">Delete</button>
        </div>
      </div>`;

    const stars = row.querySelector(".stars")!;
    for (let n = 1; n <= 5; n++) {
      const b = document.createElement("button");
      b.className = `star${n <= t.rating ? " on" : ""}`;
      b.type = "button";
      b.textContent = n <= t.rating ? "★" : "☆";
      b.title = `${n} star${n === 1 ? "" : "s"}`;
      b.setAttribute("aria-label", b.title);
      b.addEventListener("click", (e) => {
        e.stopPropagation();
        // Clicking the current rating again clears it.
        void rate(t, t.rating === n ? 0 : n);
      });
      stars.appendChild(b);
    }

    row.querySelector('[data-act="retake"]')?.addEventListener("click", (e) => {
      e.stopPropagation();
      void retake(t);
    });
    row.querySelector('[data-act="rerender"]')?.addEventListener("click", (e) => {
      e.stopPropagation();
      void loadExactSettings(t);
    });
    row.querySelector('[data-act="reveal"]')!.addEventListener("click", (e) => {
      e.stopPropagation();
      void invoke("reveal", { path: t.audio_path });
    });
    row.querySelector('[data-act="delete"]')!.addEventListener("click", (e) => {
      e.stopPropagation();
      void remove(t);
    });
    row.addEventListener("click", () => {
      play(t);
      // Local covers have no Compose form to restore: their recipe is the
      // preset, the style and the reference recording in run.json.
      if (!isLocalTake(t)) void loadTakeIntoEditor(t);
    });

    list.appendChild(row);
  }
}

async function refreshHistory() {
  try {
    takes = await invoke<Take[]>("list_takes");
  } catch (e) {
    notice("error", escapeHtml(String(e)));
    takes = [];
  }
  renderHistory();
}

async function rate(take: Take, stars: number) {
  try {
    await invoke("set_rating", { dir: take.dir, stars });
    take.rating = stars;
    renderHistory();
  } catch (e) {
    notice("error", escapeHtml(String(e)));
  }
}

async function remove(take: Take) {
  const label = `${take.title} — take ${take.take}`;
  const ok = await confirmInApp(
    "Delete this take?",
    `<p>${escapeHtml(label)} — the audio and its run.json go with it.</p>`,
    "Delete",
  );
  if (!ok) return;

  try {
    await invoke("delete_take", { dir: take.dir });
    if (currentDir === take.dir) stopPlayback();
    await refreshHistory();
    notice("info", `Deleted ${escapeHtml(label)}.`);
  } catch (e) {
    notice("error", escapeHtml(String(e)));
  }
}

els.histSearch.addEventListener("input", renderHistory);
els.histRating.addEventListener("change", renderHistory);

// ---------------------------------------------------------------- player

function setPlayIcon(playing: boolean) {
  els.playIcon.innerHTML = playing
    ? '<path d="M7 5h4v14H7zM13 5h4v14h-4z" />'
    : '<path d="M8 5l12 7-12 7z" />';
  els.playBtn.setAttribute("aria-label", playing ? "Pause" : "Play");
}

/** Load a take into the player without starting it. */
function cue(take: Take) {
  currentDir = take.dir;
  // Streamed through the asset protocol rather than read into memory — a
  // four-minute wav is about 40 MB.
  audio.src = convertFileSrc(take.audio_path);
  els.playName.textContent = `${take.title} — take ${take.take}`;
  els.playDur.textContent = mmss(take.duration_secs);
  els.playPos.textContent = "0:00";
  els.seek.value = "0";
  paintSeek(0);
  els.player.classList.add("is-on");
  renderHistory();
}

function play(take: Take) {
  if (currentDir === take.dir) {
    void togglePlay();
    return;
  }
  cue(take);
  void audio.play().catch((e) => notice("error", escapeHtml(String(e))));
}

async function togglePlay() {
  if (audio.paused) await audio.play().catch(() => undefined);
  else audio.pause();
}

function stopPlayback() {
  audio.pause();
  audio.removeAttribute("src");
  audio.load();
  currentDir = null;
  els.player.classList.remove("is-on");
}

els.playBtn.addEventListener("click", () => void togglePlay());
els.revealBtn.addEventListener("click", () => {
  const take = takes.find((t) => t.dir === currentDir);
  if (take) void invoke("reveal", { path: take.audio_path });
});

audio.addEventListener("play", () => setPlayIcon(true));
audio.addEventListener("pause", () => setPlayIcon(false));
audio.addEventListener("ended", () => setPlayIcon(false));

audio.addEventListener("loadedmetadata", () => {
  if (Number.isFinite(audio.duration)) els.playDur.textContent = mmss(audio.duration);
});

function paintSeek(fraction: number) {
  els.seek.style.setProperty("--played", `${Math.max(0, Math.min(1, fraction)) * 100}%`);
}

audio.addEventListener("timeupdate", () => {
  if (!Number.isFinite(audio.duration) || audio.duration === 0) return;
  els.playPos.textContent = mmss(audio.currentTime);
  if (!seeking) {
    const fraction = audio.currentTime / audio.duration;
    els.seek.value = String(Math.round(fraction * 1000));
    paintSeek(fraction);
  }
});

let seeking = false;
els.seek.addEventListener("pointerdown", () => (seeking = true));
els.seek.addEventListener("input", () => {
  const fraction = Number(els.seek.value) / 1000;
  paintSeek(fraction);
  if (Number.isFinite(audio.duration)) {
    els.playPos.textContent = mmss(fraction * audio.duration);
  }
});
els.seek.addEventListener("change", () => {
  if (Number.isFinite(audio.duration)) {
    audio.currentTime = (Number(els.seek.value) / 1000) * audio.duration;
  }
  seeking = false;
});

/// Nudge playback. Shift for a bigger jump.
function scrub(seconds: number) {
  if (!currentDir || !Number.isFinite(audio.duration)) return;
  audio.currentTime = Math.max(0, Math.min(audio.duration, audio.currentTime + seconds));
}

// ------------------------------------------------------- recipes (song.md)

function applyRecipe(recipe: Recipe, source: string) {
  loadedTakeDir = null; // the caller sets this back if the source was a take
  els.title.value = recipe.title;
  els.caption.value = recipe.caption;
  els.lyrics.value = recipe.lyrics;

  const wantInstrumental = recipe.instrumental;
  if (wantInstrumental !== instrumental()) els.swInst.click();

  els.caption.dispatchEvent(new Event("input"));
  els.lyrics.dispatchEvent(new Event("input"));

  // SPEC §7.3: a missing reference never blocks the restore — everything else
  // comes back and the reference is flagged.
  if (recipe.cover) {
    notice(
      "info",
      `<strong>Restored from ${escapeHtml(source)}</strong> — title, caption, lyrics and flags.
       This is a cover recipe; its reference audio
       (<code>${escapeHtml(recipe.cover.reference_file)}</code>) is not loaded, because the
       Cover tab is not built yet.`,
    );
  } else {
    notice(
      "info",
      `<strong>Restored from ${escapeHtml(source)}</strong> — title, caption, lyrics and flags.`,
    );
  }
  markClean();
}

/// Load the recipe that produced a take back into the compose form, so
/// generating again starts from exactly what made it. Warns before discarding
/// anything typed since the last generate or load that hasn't been used yet.
async function loadTakeIntoEditor(t: Take) {
  if (loadedTakeDir === t.dir && !isDirty()) return;

  if (isDirty()) {
    const ok = await confirmInApp(
      "Abandon current song project?",
      "<p>The changes in the editor haven't been used to generate anything yet.</p>",
      "Discard and load",
    );
    if (!ok) return;
  }

  try {
    const recipe = await invoke<Recipe>("take_recipe", { dir: t.dir });
    applyRecipe(recipe, `${t.title} — take ${t.take}`);
    loadedTakeDir = t.dir;
  } catch (e) {
    notice("error", escapeHtml(String(e)));
  }
}

async function openRecipe(path: string) {
  try {
    const recipe = await invoke<Recipe>("read_recipe", { path });
    const name = path.split("/").pop() ?? path;
    applyRecipe(recipe, name);
  } catch (e) {
    notice("error", `<strong>${escapeHtml(String(e))}</strong>`);
  }
}

// Tauri's native drag-drop gives real filesystem paths, unlike the HTML5 API.
void getCurrentWebview().onDragDropEvent((event) => {
  const payload = event.payload;
  if (payload.type === "over" || payload.type === "enter") {
    document.body.classList.add("is-dropping");
    return;
  }
  document.body.classList.remove("is-dropping");
  if (payload.type !== "drop") return;

  const first = payload.paths[0];
  if (first) void openRecipe(first);
});

// -------------------------------------------------------------- generating

function startTimer() {
  let seconds = 0;
  els.elapsed.textContent = "00:00";
  timer = window.setInterval(() => {
    seconds += 1;
    const m = String(Math.floor(seconds / 60)).padStart(2, "0");
    const s = String(seconds % 60).padStart(2, "0");
    els.elapsed.textContent = `${m}:${s}`;
  }, 1000);
}

function stopTimer() {
  if (timer !== undefined) window.clearInterval(timer);
  timer = undefined;
}

function setGenerating(on: boolean) {
  generating = on;
  els.genPanel.classList.toggle("is-on", on);
  els.genBtn.textContent = on ? "Generating…" : "Generate";
  els.genBtn.disabled = on;
  if (on) startTimer();
  else {
    stopTimer();
    refreshGenerate();
  }
  refreshCoverGenerate();
}

function showTake(result: TakeResult) {
  const mb = (result.bytes / (1024 * 1024)).toFixed(1);
  notice(
    "ok",
    `<strong>${escapeHtml(result.title)}</strong> — take ${result.take}, ${mmss(result.duration_secs)}
     <dl>
       <dt>duration</dt><dd>${result.duration_secs.toFixed(1)}s</dd>
       <dt>size</dt><dd>${mb} MB</dd>
       <dt>generated in</dt><dd>${result.call_secs.toFixed(1)}s</dd>
       <dt>trace</dt><dd>${escapeHtml(result.trace_id ?? "—")}</dd>
     </dl>
     <details><summary>Where is it?</summary>
       <code>${escapeHtml(result.dir)}</code>
     </details>`,
  );
}

function showFailure(f: Failure) {
  if (f.cancelled) {
    notice("info", "Cancelled. The request was dropped and nothing was written.");
    return;
  }
  const details = [
    f.code !== null ? `status_code ${f.code}` : null,
    f.traceId ? `trace_id ${f.traceId}` : null,
  ]
    .filter(Boolean)
    .join(" · ");

  notice(
    "error",
    `<strong>${escapeHtml(f.message)}</strong>
     ${
       f.fields.length
         ? `<ul>${f.fields.map((i) => `<li>${escapeHtml(i.message)}</li>`).join("")}</ul>`
         : ""
     }
     ${details ? `<details><summary>Details</summary><code>${escapeHtml(details)}</code></details>` : ""}`,
  );
}

async function generate() {
  if (generating) return;
  if (engine === "flash") {
    await generateFlash();
    return;
  }

  // Last gate before three minutes and a rate-limit slot. A writer may want a
  // bracketed line sung, so this asks rather than blocks.
  if (strays.length) {
    const rows = strays
      .map((s) => `<li>line ${s.line}: <code>${escapeHtml(s.text)}</code></li>`)
      .join("");
    const ok = await confirmInApp(
      "Generate with unrecognised tags?",
      `<p>${strays.length} bracketed ${strays.length === 1 ? "line" : "lines"} will be sung aloud —
       only the fourteen listed tags are recognised as structure.</p><ul>${rows}</ul>`,
      "Generate anyway",
    );
    if (!ok) return;
  }

  clearNotices();
  setGenerating(true);

  try {
    const result = await invoke<TakeResult>("generate", {
      req: {
        title: els.title.value,
        caption: els.caption.value,
        lyrics: els.lyrics.value,
        instrumental: instrumental(),
        model: els.modelSelect.value,
        format: els.formatSelect.value,
        sample_rate: Number(els.sampleRateSelect.value),
        bitrate: currentBitrate(),
      },
    });
    showTake(result);
    // What's on screen just produced this take, so it is the new "clean"
    // state — and re-clicking this row in a moment should not reload it.
    markClean();
    loadedTakeDir = result.dir;
    await refreshHistory();
    // Cue the new take without starting it — a four-minute autoplay after a
    // three-minute wait is startling, not helpful.
    const fresh = takes.find((t) => t.dir === result.dir);
    if (fresh) cue(fresh);
  } catch (e) {
    showFailure(toFailure(e));
  } finally {
    setGenerating(false);
  }
}

els.genBtn.addEventListener("click", generate);
els.cancelBtn.addEventListener("click", () => void invoke("cancel"));

const typing = () => {
  const el = document.activeElement;
  return el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement;
};

document.addEventListener("keydown", (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
    if (activeTab === "cover") {
      if (!cover.genBtn.disabled) void generateCover();
    } else if (!els.genBtn.disabled) {
      void generate();
    }
    return;
  }
  if (e.key === "Escape" && els.scrim.classList.contains("is-on")) {
    closeSettings();
    return;
  }
  // Transport shortcuts, but never while the caret is in a text field.
  if (typing() || !currentDir) return;

  if (e.key === " ") {
    e.preventDefault();
    void togglePlay();
  } else if (e.key === "ArrowLeft") {
    e.preventDefault();
    scrub(e.shiftKey ? -30 : -5);
  } else if (e.key === "ArrowRight") {
    e.preventDefault();
    scrub(e.shiftKey ? 30 : 5);
  }
});

// ------------------------------------------------------------ cover tab
// SPEC §6.2: covers of the user's own recordings, rendered locally by YuE2.

interface CoverPreset {
  id: string;
  name: string;
  description: string;
  engine: string;
  plan: "melody" | "harmony";
  style: string;
  seed: number;
}

interface EngineStatus {
  ok: boolean;
  root: string;
  missing: string[];
}

const cover = {
  tabCompose: $<HTMLButtonElement>("tabCompose"),
  tabCover: $<HTMLButtonElement>("tabCover"),
  composePane: $<HTMLElement>("composePane"),
  pane: $<HTMLElement>("coverPane"),
  title: $<HTMLInputElement>("coverTitle"),
  source: $<HTMLSpanElement>("coverSource"),
  pick: $<HTMLButtonElement>("coverPick"),
  preset: $<HTMLSelectElement>("coverPreset"),
  presetDesc: $<HTMLParagraphElement>("coverPresetDesc"),
  style: $<HTMLTextAreaElement>("coverStyle"),
  styleReset: $<HTMLButtonElement>("coverStyleReset"),
  seed: $<HTMLInputElement>("coverSeed"),
  rights: $<HTMLInputElement>("coverRights"),
  genBtn: $<HTMLButtonElement>("coverGenBtn"),
  genPanel: $<HTMLDivElement>("coverGenPanel"),
  stage: $<HTMLElement>("coverStage"),
  cancelBtn: $<HTMLButtonElement>("coverCancelBtn"),
  elapsed: $<HTMLSpanElement>("coverElapsed"),
  engineLine: $<HTMLSpanElement>("engineLine"),
  engineHelp: $<HTMLDivElement>("engineHelp"),
};

let activeTab: "compose" | "cover" = "compose";
let presets: CoverPreset[] = [];
let sourcePath: string | null = null;
let engineOk = false;
let coverTimer: number | undefined;

/** YuE2 covers have no Create form to restore: their recipe is the preset. */
function isLocalTake(t: Take): boolean {
  return t.model.startsWith("yue2");
}

function isFlashTake(t: Take): boolean {
  return t.model.startsWith("ace-music");
}

function showTab(tab: "compose" | "cover") {
  activeTab = tab;
  const onCover = tab === "cover";
  cover.tabCompose.classList.toggle("is-on", !onCover);
  cover.tabCover.classList.toggle("is-on", onCover);
  cover.tabCompose.setAttribute("aria-selected", String(!onCover));
  cover.tabCover.setAttribute("aria-selected", String(onCover));
  cover.composePane.hidden = onCover;
  cover.pane.hidden = !onCover;
  if (onCover) {
    void refreshEngine();
    // Sized while hidden, it would have collapsed to nothing.
    autogrow(cover.style);
  } else {
    autogrow(els.caption);
    autogrow(els.lyrics, 208);
  }
}

function currentPreset(): CoverPreset | undefined {
  return presets.find((p) => p.id === cover.preset.value);
}

function applyPreset(resetStyle: boolean) {
  const p = currentPreset();
  if (!p) return;
  cover.presetDesc.textContent = p.description;
  if (resetStyle || !cover.style.value.trim()) cover.style.value = p.style;
  if (resetStyle || !cover.seed.value) cover.seed.value = String(p.seed);
  autogrow(cover.style);
  paintCoverEngine();
  void refreshEngine();
}

function refreshCoverGenerate() {
  const ready = isFlashPreset(currentPreset()) ? flashReady : engineOk;
  const recording = document.getElementById("recBtn")?.classList.contains("is-on") ?? false;
  cover.genBtn.disabled = generating || recording || !ready || !sourcePath || !cover.rights.checked;
  cover.genBtn.textContent = generating
    ? "Working…"
    : isFlashPreset(currentPreset())
      ? `Generate ${cv.batch.value === "1" ? "cover" : `${cv.batch.value} covers`}`
      : "Generate cover";
  cover.genBtn.title = !ready
    ? isFlashPreset(currentPreset())
      ? "ACE-Music Flash isn't ready yet"
      : "The local engine isn't installed"
    : !sourcePath
      ? "Choose a recording first"
      : !cover.rights.checked
        ? "Confirm you hold the rights to the recording"
        : "";
}

async function refreshEngine() {
  if (isFlashPreset(currentPreset())) {
    paintCoverEngine();
    refreshCoverGenerate();
    return;
  }
  try {
    const st = await invoke<EngineStatus>("engine_status");
    engineOk = st.ok;
    cover.engineLine.textContent = st.ok ? "YuE2 · local" : "Local engine not found";
    cover.engineLine.title = st.root;
    cover.engineHelp.hidden = st.ok;
    if (!st.ok) {
      cover.engineHelp.innerHTML = `<strong>The local YuE2 engine isn't installed.</strong>
        <p>Looked in <code>${escapeHtml(st.root)}</code>. Missing:</p>
        <ul>${st.missing.map((m) => `<li>${escapeHtml(m)}</li>`).join("")}</ul>
        <p>Install it with <code>experiments/local-covers/setup.sh</code> from the repository,
        or point the app at the folder where it is installed.</p>
        <div class="row">
          <button class="btn" type="button" data-act="pick">Choose engines folder…</button>
          <button class="btn" type="button" data-act="reset">Use the default</button>
          <button class="btn" type="button" data-act="check">Check again</button>
        </div>`;
      cover.engineHelp.querySelector('[data-act="pick"]')!.addEventListener("click", () =>
        void setEngines(true));
      cover.engineHelp.querySelector('[data-act="reset"]')!.addEventListener("click", () =>
        void setEngines(false));
      cover.engineHelp.querySelector('[data-act="check"]')!.addEventListener("click", () =>
        void refreshEngine());
    }
  } catch (e) {
    engineOk = false;
    cover.engineLine.textContent = String(e);
  }
  refreshCoverGenerate();
}

async function setEngines(pick: boolean) {
  try {
    await invoke<EngineStatus>("set_engines_root", { pick });
  } catch (e) {
    notice("error", escapeHtml(String(e)));
  }
  await refreshEngine();
}

async function loadPresets() {
  presets = await invoke<CoverPreset[]>("cover_presets");
  cover.preset.innerHTML = presets
    .map((p) => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.name)}</option>`)
    .join("");
  applyPreset(true);
}

function setCoverGenerating(on: boolean) {
  generating = on;
  cover.genPanel.classList.toggle("is-on", on);
  if (on) {
    cover.stage.textContent = "Starting";
    let seconds = 0;
    cover.elapsed.textContent = "00:00";
    coverTimer = window.setInterval(() => {
      seconds += 1;
      cover.elapsed.textContent =
        `${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
    }, 1000);
  } else if (coverTimer !== undefined) {
    window.clearInterval(coverTimer);
    coverTimer = undefined;
  }
  refreshCoverGenerate();
  refreshGenerate();
}

async function generateCover() {
  if (generating || !sourcePath) return;
  const p = currentPreset();
  if (!p) return;
  if (isFlashPreset(p)) {
    await generateFlashCover();
    return;
  }
  clearNotices();
  setCoverGenerating(true);
  const seed = Number.parseInt(cover.seed.value, 10);
  try {
    const result = await invoke<TakeResult>("cover_generate", {
      req: {
        title: cover.title.value.trim() || baseName(sourcePath),
        source: sourcePath,
        preset: p.id,
        style: cover.style.value,
        seed: Number.isFinite(seed) && seed >= 0 ? seed : null,
        rights_confirmed: cover.rights.checked,
      },
    });
    showTake(result);
    await refreshHistory();
    const fresh = takes.find((t) => t.dir === result.dir);
    if (fresh) cue(fresh);
  } catch (e) {
    showFailure(toFailure(e));
  } finally {
    setCoverGenerating(false);
  }
}

function baseName(path: string): string {
  const name = path.split(/[\\/]/).pop() ?? path;
  return name.replace(/\.[^.]+$/, "");
}

cover.tabCompose.addEventListener("click", () => showTab("compose"));
cover.tabCover.addEventListener("click", () => showTab("cover"));
cover.pick.addEventListener("click", async () => {
  const path = await invoke<string | null>("pick_source_audio");
  if (!path) return;
  sourcePath = path;
  transcript = null;
  await learnHum(path);
  paintCoverEngine();
  cover.source.textContent = path;
  cover.source.title = path;
  if (!cover.title.value.trim()) cover.title.value = `${baseName(path)} (cover)`;
  refreshCoverGenerate();
});
cover.preset.addEventListener("change", () => applyPreset(true));
cover.styleReset.addEventListener("click", () => applyPreset(true));
cover.style.addEventListener("input", () => autogrow(cover.style));
cover.rights.addEventListener("change", refreshCoverGenerate);
cover.genBtn.addEventListener("click", () => void generateCover());
cover.cancelBtn.addEventListener("click", () => void invoke("cancel"));
void listen<{ stage: string; label: string }>("cover-progress", (e) => {
  cover.stage.textContent = e.payload.label;
});

// ---------------------------------------------------------- Flash (local)
// SPEC §6.5: ACE-Music V1 Flash, the default engine. Every call goes through
// Rust; the webview never reaches the local service itself.

interface FlashStatus {
  installed: boolean;
  bin: string;
  running: boolean;
  url: string | null;
  readiness: string | null;
  busy: boolean;
  queued: number;
  sampling_defaults: Record<string, Record<string, number>> | null;
  started_here: boolean;
}

interface JobUpdate {
  id: string;
  title: string;
  kind: string;
  status: string;
  label: string;
  progress: number;
  audio_secs: number;
  duration: number;
  seed: number | null;
  bpm: number | null;
  keyscale: string | null;
  timesignature: number | null;
  elapsed: number;
  warning: string | null;
  error: string | null;
  take: Take | null;
}

interface Started {
  ids: string[];
  options: Record<string, unknown> | null;
}

interface Transcription {
  abc: string;
  duration: number;
  sha256: string;
  source: string;
  warnings: unknown;
  secs: number;
}

const fl = {
  seg: $<HTMLDivElement>("engineSeg"),
  batch: $<HTMLSelectElement>("optBatch"),
  advanced: $<HTMLDetailsElement>("advanced"),
  advSummary: $<HTMLSpanElement>("advSummary"),
  advReset: $<HTMLButtonElement>("advReset"),
  duration: $<HTMLInputElement>("optDuration"),
  durationAuto: $<HTMLInputElement>("optDurationAuto"),
  bpm: $<HTMLInputElement>("optBpm"),
  key: $<HTMLSelectElement>("optKey"),
  timesig: $<HTMLSelectElement>("optTimesig"),
  seed: $<HTMLInputElement>("optSeed"),
  seedDice: $<HTMLButtonElement>("optSeedDice"),
  abc: $<HTMLSelectElement>("optAbc"),
  sliders: $<HTMLDivElement>("sliders"),
  sampTable: $<HTMLTableElement>("sampTable"),
  sampler: $<HTMLSelectElement>("optSampler"),
  steps: $<HTMLInputElement>("optSteps"),
  cfg: $<HTMLInputElement>("optCfg"),
  redo: $<HTMLInputElement>("optRedo"),
  scoreBatch: $<HTMLInputElement>("optScoreBatch"),
  concurrency: $<HTMLSelectElement>("optConcurrency"),
  examplesBtn: $<HTMLButtonElement>("examplesBtn"),
  promptsBtn: $<HTMLButtonElement>("promptsBtn"),
  savePromptBtn: $<HTMLButtonElement>("savePromptBtn"),
  queue: $<HTMLDivElement>("queue"),
  queueList: $<HTMLDivElement>("queueList"),
  queueCount: $<HTMLSpanElement>("queueCount"),
  queueClear: $<HTMLButtonElement>("queueClear"),
  flashLine: $<HTMLSpanElement>("flashLine"),
  flashStartBtn: $<HTMLButtonElement>("flashStartBtn"),
  flashStopBtn: $<HTMLButtonElement>("flashStopBtn"),
};

/** Flash's documented defaults, used until the service reports its own. */
let samplingDefaults: Record<string, Record<string, number>> = {
  plan: { temperature: 1.0, top_k: 30, top_p: 0.9, penalty: 1.0, window: 0 },
  abc: { temperature: 0.7, top_k: 30, top_p: 0.9, penalty: 1.005, window: 100 },
  music: { temperature: 1.0, top_k: 100, top_p: 0.95, penalty: 1.2, window: 50 },
};
const STAGES = ["plan", "abc", "music"] as const;
const STAGE_NAMES: Record<string, string> = { plan: "Plan", abc: "Score", music: "Music" };
const SAMP_FIELDS = ["temperature", "top_k", "top_p", "penalty", "window"] as const;
/** The jazz takes Dexter rated excellent: Flash's recipe, three minutes long. */
const DEFAULT_DURATION = 180;
const ADV_KEY = "musicmaxxer.flash.advanced";
const DIT_KEY = "musicmaxxer.flash.ditDefaults";
let flashStatus: FlashStatus | null = null;
let flashStarting = false;

const KEYS = (() => {
  const major = ["C", "D♭", "D", "E♭", "E", "F", "F♯", "G", "A♭", "A", "B♭", "B"];
  const minor = ["C", "C♯", "D", "E♭", "E", "F", "F♯", "G", "G♯", "A", "B♭", "B"];
  return [...major.map((k) => `${k} major`), ...minor.map((k) => `${k} minor`)];
})();

// ---- engine

function applyEngine(next: Engine) {
  engine = next;
  document.body.dataset.engine = next;
  for (const b of fl.seg.querySelectorAll<HTMLButtonElement>("button")) {
    b.setAttribute("aria-checked", String(b.dataset.engine === next));
  }
  for (const r of document.querySelectorAll<HTMLInputElement>('input[name="engine"]')) {
    r.checked = r.value === next;
  }
  els.captionLabel.textContent = next === "flash" ? "Style" : "Caption";
  els.caption.placeholder =
    next === "flash"
      ? "Genre, mood, instruments, voice, tempo… e.g. Warm late-night jazz trio, brushed drums, upright bass, 120 BPM"
      : "Genre, tempo, key, mood, vocal character, arrangement…";
  strays = [];
  els.strayWarn.hidden = true;
  // The instrumental switch's hint text depends on the engine.
  const inst = instrumental();
  els.lengthHint.textContent =
    next === "flash"
      ? inst
        ? "tags shape the song — sung lines are dropped"
        : "tags with notes shape each section"
      : inst
        ? "sections set the length — words are ignored"
        : "sections set the length";
  void buildTagBar();
  void lintLyrics();
  counts();
  paintPill();
}

async function setEngine(next: Engine) {
  try {
    await invoke<SettingsPayload>("set_engine", { engine: next });
  } catch (e) {
    notice("error", escapeHtml(String(e)));
  }
  applyEngine(next);
  if (next === "flash" && !flashReady) void bootFlash();
  if (next === "minimax" && !hasKey) openSettings("Enter your MiniMax API key to use MiniMax.");
}

function paintPill() {
  if (engine === "minimax") {
    els.keyPill.dataset.state = hasKey ? "set" : "unset";
    els.keyPillText.textContent = hasKey ? "MiniMax · key in Keychain" : "MiniMax · no API key";
    els.keyPill.title = "";
    return;
  }
  const st = flashStatus;
  let text = "Flash · checking…";
  if (flashStarting) text = "Flash · starting…";
  else if (st && !st.installed && !st.running) text = "Flash · not installed";
  else if (st && !st.running) text = "Flash · off (click to start)";
  else if (st && st.readiness === "ready")
    text = st.busy ? `Flash · rendering${st.queued ? ` (+${st.queued})` : ""}` : "Flash · ready";
  else if (st) text = `Flash · ${st.readiness ?? "loading"}…`;
  els.keyPill.dataset.state = flashReady ? "set" : "unset";
  els.keyPillText.textContent = text;
  els.keyPill.title = st?.url ?? st?.bin ?? "";
  fl.flashLine.textContent = text.replace(" (click to start)", "");
  fl.flashStartBtn.disabled = Boolean(st?.running) || flashStarting;
  fl.flashStopBtn.disabled = !st?.running;
}

async function refreshFlash(): Promise<FlashStatus | null> {
  try {
    flashStatus = await invoke<FlashStatus>("flash_status");
  } catch {
    flashStatus = null;
  }
  const was = flashReady;
  flashReady = Boolean(flashStatus?.running && flashStatus.readiness === "ready");
  if (flashStatus?.sampling_defaults) {
    samplingDefaults = flashStatus.sampling_defaults;
    paintSamplingPlaceholders();
  }
  paintPill();
  if (was !== flashReady) {
    refreshGenerate();
    refreshCoverGenerate();
  }
  return flashStatus;
}

/** Find the service, start it if needed, and wait for its models. */
async function bootFlash() {
  const st = await refreshFlash();
  if (!st) return;
  if (!st.installed && !st.running) {
    notice(
      "error",
      `<strong>ACE-Music Flash isn't installed.</strong> MusicMaxxer looked for
       <code>${escapeHtml(st.bin)}</code>. Install it with
       <code>curl -fsSL https://acemusic.ai/install.sh | sh</code> (see the Flash README), or switch
       Create to MiniMax.`,
    );
    return;
  }
  if (!st.running) await startFlash();
  await waitForFlash();
}

async function startFlash() {
  if (flashStarting) return;
  flashStarting = true;
  paintPill();
  try {
    await invoke<FlashStatus>("flash_start");
  } catch (e) {
    showFailure(toFailure(e));
  } finally {
    flashStarting = false;
  }
  await refreshFlash();
}

async function waitForFlash() {
  for (let i = 0; i < 120 && engine === "flash"; i++) {
    const st = await refreshFlash();
    if (!st?.running || st.readiness === "ready" || st.readiness === "failed") break;
    await new Promise((r) => setTimeout(r, 2000));
  }
}

fl.seg.addEventListener("click", (e) => {
  const b = (e.target as HTMLElement).closest<HTMLButtonElement>("button[data-engine]");
  if (b && b.dataset.engine !== engine) void setEngine(b.dataset.engine as Engine);
});
for (const r of document.querySelectorAll<HTMLInputElement>('input[name="engine"]')) {
  r.addEventListener("change", () => {
    if (r.checked) void setEngine(r.value as Engine);
  });
}
els.keyPill.addEventListener("click", () => {
  if (engine === "flash" && flashStatus && !flashStatus.running && flashStatus.installed) {
    void startFlash().then(waitForFlash);
  } else if (engine === "minimax") {
    openSettings();
  }
});
fl.flashStartBtn.addEventListener("click", () => void startFlash().then(waitForFlash));
fl.flashStopBtn.addEventListener("click", async () => {
  try {
    await invoke("flash_stop");
  } catch (e) {
    showFailure(toFailure(e));
  }
  await new Promise((r) => setTimeout(r, 800));
  await refreshFlash();
});
// Notice a service that stopped or started outside the app.
window.setInterval(() => {
  if (engine === "flash" || flashStatus?.running) void refreshFlash();
}, 15000);

// ---- lyric checker

interface LintIssue {
  line: number;
  message: string;
}

/** Flash's lyric conventions (docs/PROMPTING.md), checked locally on every edit. */
function flashLint(text: string): LintIssue[] {
  const out: LintIssue[] = [];
  const verses: number[] = [];
  text.split("\n").forEach((raw, i) => {
    const line = raw.trim();
    const n = i + 1;
    if (/[{}]/.test(line)) {
      out.push({
        line: n,
        message:
          "Curly braces aren't supported. Use [Section - notes] for direction or (words) for backing vocals.",
      });
    }
    const opens = (line.match(/\[/g) ?? []).length;
    const closes = (line.match(/\]/g) ?? []).length;
    if (opens !== closes) out.push({ line: n, message: "Unbalanced square brackets." });
    const po = (line.match(/\(/g) ?? []).length;
    const pc = (line.match(/\)/g) ?? []).length;
    if (po !== pc) out.push({ line: n, message: "Unbalanced parentheses." });
    if (/^\[[^\]]*\]\s*\S/.test(line) && !/^\[[^\]]*\]\s*$/.test(line)) {
      out.push({ line: n, message: "Put the sung line under the tag, not on the same line." });
    }
    if (/^\[\s*verse\s*(-[^\]]*)?\]$/i.test(line)) verses.push(n);
  });
  if (verses.length > 1) {
    out.push({
      line: verses[1]!,
      message: "Number repeated verses ([Verse 1], [Verse 2]) so each one is sung as written.",
    });
  }
  return out;
}

function renderFlashLint(issues: LintIssue[]) {
  if (!issues.length) {
    els.strayWarn.innerHTML = "";
    els.strayWarn.hidden = true;
    return;
  }
  els.strayWarn.hidden = false;
  els.strayWarn.innerHTML = `
    <div class="notice warn">
      <strong>${issues.length} ${issues.length === 1 ? "thing" : "things"} Flash may not read the way you mean.</strong>
      <ul>${issues
        .map((i) => `<li>line ${i.line}: ${escapeHtml(i.message)}</li>`)
        .join("")}</ul>
    </div>`;
}

// ---- Advanced panel

function buildAdvanced() {
  fl.key.innerHTML =
    '<option value="">auto</option>' +
    KEYS.map((k) => `<option value="${escapeHtml(k)}">${escapeHtml(k)}</option>`).join("");

  fl.sampTable.innerHTML =
    `<tr><th></th>${SAMP_FIELDS.map((f) => `<th>${f.replace("_", " ")}</th>`).join("")}</tr>` +
    STAGES.map(
      (st) =>
        `<tr><td>${STAGE_NAMES[st]}</td>${SAMP_FIELDS.map(
          (f) =>
            `<td><input class="input" id="samp-${st}-${f}" type="number" step="${
              f === "top_k" || f === "window" ? 1 : 0.005
            }" min="0" /></td>`,
        ).join("")}</tr>`,
    ).join("");

  const sliders: [string, string, string, string, number, number, number][] = [
    ["Creativity", "music temperature", "music", "temperature", 0.5, 1.5, 0.01],
    ["Strangeness", "music top-k", "music", "top_k", 10, 400, 5],
    ["Variety", "music repetition penalty", "music", "penalty", 1.0, 1.5, 0.01],
    ["Score freedom", "score temperature", "abc", "temperature", 0.3, 1.2, 0.01],
    ["Structure surprise", "plan temperature", "plan", "temperature", 0.5, 1.5, 0.01],
  ];
  fl.sliders.innerHTML = sliders
    .map(
      ([name, what, st, f, min, max, step]) => `
      <label class="slider" title="Double-click to reset to the default">
        <span class="what">${name}<small>${what}</small></span>
        <input type="range" data-cell="samp-${st}-${f}" min="${min}" max="${max}" step="${step}" />
        <span class="val" data-val="samp-${st}-${f}"></span>
      </label>`,
    )
    .join("");
  for (const r of fl.sliders.querySelectorAll<HTMLInputElement>('input[type="range"]')) {
    const cell = $<HTMLInputElement>(r.dataset.cell!);
    r.addEventListener("input", () => {
      cell.value = r.value;
      syncSlider(cell.id);
      saveAdvanced();
    });
    r.addEventListener("dblclick", () => {
      cell.value = "";
      syncSlider(cell.id);
      saveAdvanced();
    });
  }
  for (const input of fl.sampTable.querySelectorAll<HTMLInputElement>("input")) {
    input.addEventListener("input", () => {
      syncSlider(input.id);
      saveAdvanced();
    });
  }
  for (const el of [
    fl.duration, fl.durationAuto, fl.bpm, fl.key, fl.timesig, fl.seed, fl.abc, fl.sampler,
    fl.steps, fl.cfg, fl.redo, fl.scoreBatch, fl.concurrency, fl.batch,
  ]) {
    el.addEventListener("input", saveAdvanced);
    el.addEventListener("change", saveAdvanced);
  }
  fl.durationAuto.addEventListener("change", () => {
    fl.duration.disabled = fl.durationAuto.checked;
  });
  fl.batch.addEventListener("change", refreshGenerate);
  fl.seedDice.addEventListener("click", () => {
    fl.seed.value = String(Math.floor(Math.random() * 2 ** 31));
    saveAdvanced();
  });
  fl.advReset.addEventListener("click", (e) => {
    e.preventDefault();
    resetAdvanced();
  });
  paintSamplingPlaceholders();
  paintDitPlaceholders();
}

function defaultFor(cellId: string): number | undefined {
  const [, st, f] = cellId.split("-");
  return samplingDefaults[st!]?.[f!];
}

function paintSamplingPlaceholders() {
  for (const st of STAGES) {
    for (const f of SAMP_FIELDS) {
      const el = document.getElementById(`samp-${st}-${f}`) as HTMLInputElement | null;
      const d = samplingDefaults[st]?.[f];
      if (el && d !== undefined) el.placeholder = String(d);
      if (el) syncSlider(el.id);
    }
  }
}

function syncSlider(cellId: string) {
  const r = fl.sliders.querySelector<HTMLInputElement>(`input[data-cell="${cellId}"]`);
  const v = fl.sliders.querySelector<HTMLSpanElement>(`[data-val="${cellId}"]`);
  if (!r || !v) return;
  const cell = document.getElementById(cellId) as HTMLInputElement;
  const set = cell.value.trim() !== "";
  const value = set ? Number(cell.value) : (defaultFor(cellId) ?? Number(r.min));
  r.value = String(value);
  v.textContent = String(Number(value.toFixed(3)));
  v.classList.toggle("is-default", !set);
}

function paintDitPlaceholders() {
  let d: Record<string, unknown> = {};
  try {
    d = JSON.parse(localStorage.getItem(DIT_KEY) ?? "{}");
  } catch {}
  fl.steps.placeholder = d.steps !== undefined ? String(d.steps) : "default";
  fl.cfg.placeholder = d.cfg_scale !== undefined ? String(d.cfg_scale) : "default";
  fl.redo.placeholder = d.redo !== undefined ? String(d.redo) : "default";
  fl.scoreBatch.placeholder = d.score_batch !== undefined ? String(d.score_batch) : "default";
  const sampler = fl.sampler.querySelector<HTMLOptionElement>('option[value=""]');
  if (sampler) sampler.textContent = d.sampler ? `default (${d.sampler})` : "default";
}

/** Flash fills in every default in its reply: remember the DiT ones as hints. */
function learnDefaults(options: Record<string, unknown> | null) {
  if (!options) return;
  const keep: Record<string, unknown> = {};
  for (const k of ["steps", "cfg_scale", "sampler", "redo", "score_batch"]) {
    if (options[k] !== undefined && options[k] !== null) keep[k] = options[k];
  }
  // Only from requests that left them unset, so a custom value isn't taken as a default.
  if (!fl.steps.value && !fl.cfg.value && !fl.sampler.value && !fl.redo.value && !fl.scoreBatch.value) {
    localStorage.setItem(DIT_KEY, JSON.stringify(keep));
    paintDitPlaceholders();
  }
}

const num = (el: HTMLInputElement): number | undefined => {
  const v = el.value.trim();
  if (v === "") return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
};

/** The request options the Advanced panel describes. Blank means Flash's default. */
function collectOptions(): Record<string, unknown> {
  const o: Record<string, unknown> = {};
  if (!fl.durationAuto.checked) o.duration = num(fl.duration) ?? DEFAULT_DURATION;
  const bpm = num(fl.bpm);
  if (bpm !== undefined) o.bpm = bpm;
  if (fl.key.value) o.keyscale = fl.key.value;
  if (fl.timesig.value) o.timesignature = Number(fl.timesig.value);
  const seed = num(fl.seed);
  if (seed !== undefined) o.seed = Math.trunc(seed);
  if (fl.abc.value) o.abc = fl.abc.value === "true";
  o.batch = Number(fl.batch.value) || 1;
  o.concurrency = Number(fl.concurrency.value) || 1;
  const sampling: Record<string, Record<string, number>> = {};
  for (const st of STAGES) {
    for (const f of SAMP_FIELDS) {
      const v = num($<HTMLInputElement>(`samp-${st}-${f}`));
      if (v !== undefined) (sampling[st] ??= {})[f] = v;
    }
  }
  if (Object.keys(sampling).length) o.sampling = sampling;
  if (fl.sampler.value) o.sampler = fl.sampler.value;
  const steps = num(fl.steps);
  if (steps !== undefined) o.steps = Math.trunc(steps);
  const cfg = num(fl.cfg);
  if (cfg !== undefined) o.cfg_scale = cfg;
  const redo = num(fl.redo);
  if (redo !== undefined) o.redo = Math.trunc(redo);
  const sb = num(fl.scoreBatch);
  if (sb !== undefined) o.score_batch = Math.trunc(sb);
  return o;
}

const ADV_FIELDS = (): (HTMLInputElement | HTMLSelectElement)[] => [
  fl.duration, fl.bpm, fl.key, fl.timesig, fl.seed, fl.abc, fl.sampler, fl.steps, fl.cfg,
  fl.redo, fl.scoreBatch, fl.concurrency, fl.batch,
  ...fl.sampTable.querySelectorAll<HTMLInputElement>("input"),
];

function saveAdvanced() {
  const state: Record<string, string | boolean> = { durationAuto: fl.durationAuto.checked };
  for (const el of ADV_FIELDS()) state[el.id] = el.value;
  localStorage.setItem(ADV_KEY, JSON.stringify(state));
  paintAdvSummary();
}

function restoreAdvanced() {
  let state: Record<string, string | boolean> = {};
  try {
    state = JSON.parse(localStorage.getItem(ADV_KEY) ?? "{}");
  } catch {}
  for (const el of ADV_FIELDS()) {
    const v = state[el.id];
    if (typeof v === "string") el.value = v;
  }
  if (!fl.duration.value) fl.duration.value = String(DEFAULT_DURATION);
  fl.durationAuto.checked = state.durationAuto === true;
  fl.duration.disabled = fl.durationAuto.checked;
  for (const st of STAGES) for (const f of SAMP_FIELDS) syncSlider(`samp-${st}-${f}`);
  paintAdvSummary();
}

function resetAdvanced() {
  const batch = fl.batch.value;
  for (const el of ADV_FIELDS()) el.value = "";
  fl.batch.value = batch;
  fl.concurrency.value = "1";
  fl.duration.value = String(DEFAULT_DURATION);
  fl.durationAuto.checked = false;
  fl.duration.disabled = false;
  for (const st of STAGES) for (const f of SAMP_FIELDS) syncSlider(`samp-${st}-${f}`);
  saveAdvanced();
}

function paintAdvSummary() {
  const o = collectOptions();
  const bits = [o.duration ? mmss(Number(o.duration)) : "auto length"];
  if (o.bpm) bits.push(`${o.bpm} BPM`);
  if (o.keyscale) bits.push(String(o.keyscale));
  bits.push(o.seed !== undefined ? `seed ${o.seed}` : "random seed");
  const custom =
    (o.sampling ? Object.values(o.sampling as object).reduce((n, s) => n + Object.keys(s).length, 0) : 0) +
    ["sampler", "steps", "cfg_scale", "redo", "score_batch"].filter((k) => o[k] !== undefined).length;
  if (custom) bits.push(`${custom} custom`);
  fl.advSummary.textContent = bits.join(" · ");
}

// ---- generate, queue

const jobs = new Map<string, JobUpdate>();
let historyTimer: number | undefined;

async function generateFlash() {
  const title = els.title.value.trim() || "Untitled";
  clearNotices();
  try {
    const started = await invoke<Started>("flash_generate", {
      req: {
        title,
        caption: els.caption.value,
        lyrics: els.lyrics.value,
        instrumental: instrumental(),
        options: collectOptions(),
      },
    });
    learnDefaults(started.options);
    for (const id of started.ids) addJob(id, title, "create");
    markClean();
    loadedTakeDir = null;
  } catch (e) {
    showFailure(toFailure(e));
  }
}

function addJob(id: string, title: string, kind: string) {
  if (!jobs.has(id)) {
    jobs.set(id, {
      id, title, kind, status: "queued", label: "Sent", progress: 0, audio_secs: 0, duration: 0,
      seed: null, bpm: null, keyscale: null, timesignature: null, elapsed: 0, warning: null,
      error: null, take: null,
    });
  }
  renderQueue();
}

void listen<JobUpdate>("flash-job", (e) => {
  const u = e.payload;
  const before = jobs.get(u.id);
  jobs.set(u.id, u);
  renderQueue();
  if (u.take && !before?.take) {
    if (historyTimer !== undefined) window.clearTimeout(historyTimer);
    historyTimer = window.setTimeout(async () => {
      await refreshHistory();
      // The first finished take is cued, never auto-played.
      if (audio.paused && u.take && !currentDir?.startsWith("preview:")) {
        const fresh = takes.find((t) => t.dir === u.take!.dir);
        if (fresh && !currentDir) cue(fresh);
      }
    }, 300);
  }
});

const ACTIVE = new Set(["queued", "created", "running", "pausing", "paused"]);

function renderQueue() {
  const list = [...jobs.values()];
  fl.queue.hidden = list.length === 0;
  fl.queueCount.textContent = String(list.filter((j) => ACTIVE.has(j.status)).length);
  fl.queueList.innerHTML = "";
  for (const j of list) {
    const row = document.createElement("div");
    const failed = j.status === "failed" || Boolean(j.error);
    row.className = `job${failed ? " is-failed" : ""}${currentDir === `preview:${j.id}` ? " is-current" : ""}`;
    const meta = [
      j.seed !== null ? `seed ${j.seed}` : null,
      j.bpm ? `${Math.round(j.bpm)} BPM` : null,
      j.keyscale,
      j.timesignature ? `${j.timesignature}/4` : null,
      j.duration ? `${mmss(j.audio_secs)} / ${mmss(j.duration)}` : j.audio_secs ? mmss(j.audio_secs) : null,
      j.kind !== "create" ? j.kind : null,
    ]
      .filter(Boolean)
      .join(" · ");
    row.innerHTML = `
      <div class="job-row1"><span class="t">${escapeHtml(j.title)}${
        j.take ? ` <span class="s">take ${j.take.take}</span>` : ""
      }</span><span class="s">${escapeHtml(j.label)}</span></div>
      <div class="job-meta">${escapeHtml(j.error ?? meta)}</div>
      ${ACTIVE.has(j.status) ? `<div class="bar"><i style="width:${Math.round(j.progress * 100)}%"></i></div>` : ""}
      <div class="job-acts"></div>`;
    const acts = row.querySelector(".job-acts")!;
    const btn = (label: string, fn: () => void, cls = "mini") => {
      const b = document.createElement("button");
      b.className = cls;
      b.type = "button";
      b.textContent = label;
      b.addEventListener("click", (e) => {
        e.stopPropagation();
        fn();
      });
      acts.appendChild(b);
    };
    if (ACTIVE.has(j.status)) {
      if (j.audio_secs > 0) btn("Listen so far", () => void listenPreview(j));
      if (j.status === "paused") btn("Resume", () => void control(j, "resume"));
      else if (j.status === "running") btn("Pause", () => void control(j, "pause"));
      btn("Stop & keep", () => void control(j, "stop"));
      btn("Discard", () => void control(j, "discard"), "mini danger");
    } else if (j.take) {
      const take = j.take;
      btn("Play", () => {
        const t = takes.find((x) => x.dir === take.dir) ?? take;
        play(t);
      });
      btn("Retake", () => void retake(take));
    }
    fl.queueList.appendChild(row);
  }
}

fl.queueClear.addEventListener("click", () => {
  for (const [id, j] of jobs) if (!ACTIVE.has(j.status)) jobs.delete(id);
  renderQueue();
});

async function control(j: JobUpdate, action: string) {
  try {
    await invoke("flash_control", { id: j.id, action });
  } catch (e) {
    showFailure(toFailure(e));
  }
}

/** Play what a running take has rendered so far, picking up where playback was. */
async function listenPreview(j: JobUpdate) {
  const same = currentDir === `preview:${j.id}`;
  const at = same ? audio.currentTime : 0;
  const wasPlaying = same && !audio.paused;
  if (same && wasPlaying && j.audio_secs - at > 20) {
    // Plenty still buffered: a refresh would only interrupt the listening.
    return;
  }
  try {
    const [path, secs] = await invoke<[string, number]>("flash_preview", { id: j.id });
    currentDir = `preview:${j.id}`;
    audio.src = convertFileSrc(path);
    els.playName.textContent = `${j.title} — rendering, ${mmss(secs)} so far`;
    els.playDur.textContent = mmss(secs);
    els.player.classList.add("is-on");
    audio.addEventListener(
      "loadedmetadata",
      () => {
        audio.currentTime = Math.min(at, Math.max(0, secs - 1));
      },
      { once: true },
    );
    await audio.play().catch(() => undefined);
    renderQueue();
    renderHistory();
  } catch (e) {
    showFailure(toFailure(e));
  }
}

async function retake(t: Take) {
  const at =
    currentDir === t.dir && Number.isFinite(audio.currentTime) && audio.currentTime > 1
      ? Math.floor(audio.currentTime)
      : 30;
  let seconds = at;
  let seed: number | null = null;
  const ok = await confirmInApp(
    "Retake",
    `<p>Keeps the start of <strong>${escapeHtml(t.title)}</strong> (take ${t.take}) and writes the rest
       again as a new take. The original stays.</p>
     <div class="adv-grid">
       <label class="opt">Keep the first (seconds)
         <input class="input" id="retakeSecs" type="number" min="0" step="1" value="${at}" /></label>
       <label class="opt">Seed
         <input class="input" id="retakeSeed" type="number" min="0" step="1" placeholder="random" /></label>
     </div>`,
    "Retake",
    (root) => {
      seconds = Number((root.querySelector("#retakeSecs") as HTMLInputElement).value) || 0;
      const s = (root.querySelector("#retakeSeed") as HTMLInputElement).value.trim();
      seed = s === "" ? null : Math.trunc(Number(s));
    },
  );
  if (!ok) return;
  try {
    const started = await invoke<Started>("flash_retake", { dir: t.dir, seconds, seed });
    for (const id of started.ids) addJob(id, t.title, "retake");
  } catch (e) {
    showFailure(toFailure(e));
  }
}

/** Load a Flash take's every setting, seed included, so Generate renders it again. */
async function loadExactSettings(t: Take) {
  try {
    const r = await invoke<{
      title: string;
      caption: string;
      lyrics: string;
      instrumental: boolean;
      request: Record<string, unknown>;
    }>("take_request", { dir: t.dir });
    const req = r.request ?? {};
    const filled = (req.options as Record<string, unknown> | null) ?? {};
    const pick = (k: string) => (req[k] !== undefined ? req[k] : filled[k]);

    if (req.kind === "cover" && typeof req.score === "string") {
      await loadCoverSettings(r.title, r.caption, req);
      return;
    }
    showTab("compose");
    if (engine !== "flash") await setEngine("flash");
    els.title.value = r.title;
    els.caption.value = r.caption;
    els.lyrics.value = r.lyrics;
    if (r.instrumental !== instrumental()) els.swInst.click();
    els.caption.dispatchEvent(new Event("input"));
    els.lyrics.dispatchEvent(new Event("input"));

    const dur = req.duration;
    fl.durationAuto.checked = dur === undefined;
    fl.duration.disabled = fl.durationAuto.checked;
    fl.duration.value = dur !== undefined ? String(dur) : String(DEFAULT_DURATION);
    fl.bpm.value = req.bpm !== undefined ? String(req.bpm) : "";
    fl.key.value = typeof req.keyscale === "string" ? req.keyscale : "";
    fl.timesig.value = req.timesignature !== undefined ? String(req.timesignature) : "";
    fl.seed.value = req.seed !== undefined && req.seed !== null ? String(req.seed) : "";
    fl.abc.value = pick("abc") === undefined ? "" : String(pick("abc"));
    fl.batch.value = "1";
    const sampling = (pick("sampling") as Record<string, Record<string, number>> | undefined) ?? {};
    for (const st of STAGES) {
      for (const f of SAMP_FIELDS) {
        const v = sampling[st]?.[f];
        $<HTMLInputElement>(`samp-${st}-${f}`).value = v !== undefined ? String(v) : "";
        syncSlider(`samp-${st}-${f}`);
      }
    }
    const setNum = (el: HTMLInputElement, k: string) => {
      const v = pick(k);
      el.value = v !== undefined && v !== null ? String(v) : "";
    };
    setNum(fl.steps, "steps");
    setNum(fl.cfg, "cfg_scale");
    setNum(fl.redo, "redo");
    setNum(fl.scoreBatch, "score_batch");
    fl.sampler.value = typeof pick("sampler") === "string" ? String(pick("sampler")) : "";
    fl.advanced.open = true;
    saveAdvanced();
    refreshGenerate();
    markClean();
    loadedTakeDir = t.dir;
    notice(
      "info",
      `<strong>Loaded every setting from ${escapeHtml(t.title)}, take ${t.take}</strong>${
        req.seed !== undefined ? `, seed ${escapeHtml(String(req.seed))}` : ""
      }. Generate renders it again; change the seed for a variation.`,
    );
  } catch (e) {
    notice("error", escapeHtml(String(e)));
  }
}

// ---- prompts

interface Example {
  id?: string;
  name?: string;
  language?: string;
  family?: string;
  style?: string;
  caption: string;
  lyrics: string;
}

let examplesCache: Example[] | null = null;

async function pickPrompt(kind: "examples" | "saved") {
  let items: Example[] = [];
  try {
    if (kind === "examples") {
      examplesCache ??= await invoke<Example[]>("flash_examples");
      items = examplesCache ?? [];
    } else {
      const r = await invoke<{ prompts: Example[] }>("flash_prompts");
      items = r.prompts ?? [];
    }
  } catch (e) {
    showFailure(toFailure(e));
    return;
  }
  if (!items.length) {
    notice("info", kind === "saved" ? "No saved prompts yet. Save one with Save prompt." : "No examples.");
    return;
  }
  let chosen: Example | null = null;
  const body = `
    <input class="search" id="exFilter" placeholder="Filter by style, language or words" />
    <div class="examples-list" id="exList"></div>`;
  const dialog = confirmInApp(
    kind === "examples" ? "Flash examples" : "Saved prompts",
    body,
    "Use",
    () => undefined,
    true,
  );
  const list = document.getElementById("exList")!;
  const filter = document.getElementById("exFilter") as HTMLInputElement;
  const paint = () => {
    const q = filter.value.trim().toLowerCase();
    list.innerHTML = "";
    for (const ex of items) {
      const label = ex.name || [ex.family, ex.style, ex.language].filter(Boolean).join(" · ") || ex.id || "";
      if (q && !`${label} ${ex.caption} ${ex.lyrics}`.toLowerCase().includes(q)) continue;
      const b = document.createElement("button");
      b.className = "example";
      b.type = "button";
      b.innerHTML = `${escapeHtml(label)}<small>${escapeHtml(ex.caption)}</small>`;
      b.addEventListener("click", () => {
        chosen = ex;
        (document.getElementById("confirmYes") as HTMLButtonElement).click();
      });
      list.appendChild(b);
    }
  };
  filter.addEventListener("input", paint);
  paint();
  filter.focus();
  if (!(await dialog) || !chosen) return;
  const ex = chosen as Example;
  if (isDirty()) {
    const ok = await confirmInApp(
      "Replace the style and lyrics?",
      "<p>The changes in the editor haven't been used to generate anything yet.</p>",
      "Replace",
    );
    if (!ok) return;
  }
  els.caption.value = ex.caption;
  els.lyrics.value = ex.lyrics ?? "";
  const inst = !ex.lyrics || ex.lyrics.split("\n").every((l) => !l.trim() || /^\[.*\]$/.test(l.trim()));
  if (inst !== instrumental()) els.swInst.click();
  els.caption.dispatchEvent(new Event("input"));
  els.lyrics.dispatchEvent(new Event("input"));
}

fl.examplesBtn.addEventListener("click", () => void pickPrompt("examples"));
fl.promptsBtn.addEventListener("click", () => void pickPrompt("saved"));
fl.savePromptBtn.addEventListener("click", async () => {
  if (!els.caption.value.trim()) {
    notice("info", "Write a style first.");
    return;
  }
  try {
    await invoke("flash_prompt", {
      action: "save",
      prompt: {
        name: els.title.value.trim() || els.caption.value.trim().slice(0, 40),
        caption: els.caption.value,
        lyrics: els.lyrics.value,
      },
    });
    notice("ok", "Prompt saved. It's under Saved… next to the style.");
  } catch (e) {
    showFailure(toFailure(e));
  }
});

// ---- Flash covers

let transcript: (Transcription & { plan: string }) | null = null;

interface HumInfo {
  bpm: number;
  beats: number;
}

/** Recordings made here, by path, with the tempo they were hummed to. */
const hums = new Map<string, HumInfo>();

async function learnHum(path: string) {
  if (hums.has(path)) return;
  try {
    const info = await invoke<HumInfo | null>("recording_info", { source: path });
    if (info) hums.set(path, info);
  } catch {}
}

const cv = {
  scoreBox: $<HTMLDetailsElement>("scoreBox"),
  scoreInfo: $<HTMLSpanElement>("scoreInfo"),
  scoreText: $<HTMLTextAreaElement>("scoreText"),
  scoreRedo: $<HTMLButtonElement>("scoreRedo"),
  batch: $<HTMLSelectElement>("coverBatch"),
  note: $<HTMLParagraphElement>("coverGenNote"),
  length: $<HTMLInputElement>("coverLength"),
  freedom: $<HTMLInputElement>("coverFreedom"),
  freedomVal: $<HTMLSpanElement>("coverFreedomVal"),
};

/** Whether the score on hand belongs to the current recording and preset. A
 * hum's score is the same whatever the preset's plan. */
function transcriptFits(): boolean {
  if (!transcript || transcript.source !== sourcePath) return false;
  return transcript.plan === "hum" || transcript.plan === currentPreset()?.plan;
}

// ---- Freedom: Flash's music temperature, the one knob on how loosely a
// cover plays its score. Flash has no audio-strength setting.

let freedomTouched = false;

function freedomDefault(): number {
  return samplingDefaults.music?.temperature ?? 1.0;
}

function freedomValue(): number | undefined {
  return freedomTouched ? Number(cv.freedom.value) : undefined;
}

function setFreedom(v: number | undefined) {
  freedomTouched = v !== undefined;
  cv.freedom.value = String(v ?? freedomDefault());
  paintFreedom();
}

function paintFreedom() {
  const v = Number(cv.freedom.value);
  cv.freedomVal.textContent = freedomTouched ? v.toFixed(2) : `${v.toFixed(2)} (default)`;
  cv.freedomVal.title = freedomTouched ? "" : "Flash's default";
}

cv.freedom.addEventListener("input", () => {
  freedomTouched = true;
  paintFreedom();
});
cv.freedom.addEventListener("dblclick", () => setFreedom(undefined));
setFreedom(undefined);

function isFlashPreset(p: CoverPreset | undefined): boolean {
  return p?.engine === "flash";
}

function paintCoverEngine() {
  const p = currentPreset();
  const flash = isFlashPreset(p);
  cover.pane.dataset.engine = flash ? "flash" : "yue2";
  $<HTMLSpanElement>("coverStyleHint").textContent = flash
    ? "Flash reads it as written, so keep “instrumental, no vocals” in it"
    : "instrumental · no vocals is added for you";
  cv.note.textContent = flash
    ? sourcePath && hums.has(sourcePath)
      ? "Runs on this computer: Basic Pitch writes down the hummed notes (under a minute), then Flash plays them in the new style, about 15 s per take. Takes appear on the right."
      : "Runs on this computer: SheetSage2 transcribes the recording once (a few minutes), then Flash plays the score in the new style, about 15 s per take. Takes appear on the right."
    : "Runs on this computer: transcription, then YuE2. About 3 to 6 minutes for a one-minute recording on an M5 Max, longer the first time.";
  if (flash) {
    cover.engineLine.textContent = flashReady ? "Flash · local" : "Flash isn't ready";
    cover.engineHelp.hidden = true;
  }
  cv.scoreBox.hidden = !(flash && transcriptFits());
}

async function transcribe(): Promise<boolean> {
  const p = currentPreset();
  if (!p || !sourcePath) return false;
  setCoverGenerating(true);
  const hum = hums.get(sourcePath);
  cover.stage.textContent = hum
    ? "Finding the hummed notes (Basic Pitch)"
    : "Transcribing the recording (SheetSage2)";
  try {
    const t = hum
      ? await invoke<Transcription>("hum_transcribe", { source: sourcePath, bpm: hum.bpm, beats: hum.beats })
      : await invoke<Transcription>("cover_transcribe", { source: sourcePath, plan: p.plan });
    transcript = { ...t, plan: hum ? "hum" : p.plan };
    cv.scoreText.value = t.abc;
    if (hum) {
      const w = (t.warnings ?? {}) as { notes?: number; key?: string; bars?: number };
      cv.scoreInfo.textContent = `${mmss(t.duration)} · ${w.bars ?? "?"} bars at ${hum.bpm} BPM · ${w.notes ?? "?"} notes · key ${w.key ?? "?"}`;
    } else {
      cv.scoreInfo.textContent = `${mmss(t.duration)} · ${p.plan === "harmony" ? "melody + chords" : "melody"} · transcribed in ${Math.round(t.secs)} s`;
    }
    cv.scoreBox.hidden = false;
    return true;
  } catch (e) {
    showFailure(toFailure(e));
    return false;
  } finally {
    setCoverGenerating(false);
    paintCoverEngine();
  }
}

async function generateFlashCover() {
  const p = currentPreset();
  if (!p || !sourcePath) return;
  clearNotices();
  if (!transcriptFits() && !(await transcribe())) return;
  const t = transcript!;
  const seed = Number.parseInt(cover.seed.value, 10);
  const options: Record<string, unknown> = collectOptions();
  for (const k of ["duration", "bpm", "keyscale", "timesignature", "abc", "seed"]) delete options[k];
  // Length: the recording's, or the one asked for. A longer track repeats the
  // score whole, so the melody carries on instead of Flash running out of it.
  const length = Math.max(5, Math.round(t.duration));
  const asked = num(cv.length);
  const target = asked !== undefined ? Math.min(600, Math.max(5, Math.round(asked))) : length;
  const filled = fillScore(cv.scoreText.value, length, target);
  options.duration = target;
  options.batch = Number(cv.batch.value) || 1;
  if (Number.isFinite(seed) && seed >= 0) options.seed = seed;
  const freedom = freedomValue();
  if (freedom !== undefined) {
    const sampling = (options.sampling ?? {}) as Record<string, Record<string, number>>;
    sampling.music = { ...(sampling.music ?? {}), temperature: freedom };
    options.sampling = sampling;
  }
  const title = cover.title.value.trim() || `${baseName(sourcePath)} (cover)`;
  try {
    const started = await invoke<Started>("flash_generate", {
      req: {
        title,
        caption: cover.style.value.trim() || p.style,
        lyrics: "",
        instrumental: true,
        options,
        score: filled.abc,
        cover: {
          source: sourcePath,
          sha256: t.sha256,
          rights_confirmed: cover.rights.checked,
          plan: t.plan === "hum" ? "hum" : p.plan,
        },
      },
    });
    for (const id of started.ids) addJob(id, title, "cover");
    const repeated =
      filled.repeats > 1 ? ` The melody repeats ${filled.repeats} times to fill ${mmss(target)}.` : "";
    notice(
      "ok",
      `<strong>${started.ids.length} ${started.ids.length === 1 ? "take" : "takes"} queued.</strong> They render on the right; each is saved to the library when it finishes.${repeated}`,
    );
  } catch (e) {
    showFailure(toFailure(e));
  }
}

/** A Flash cover take's settings: style, seed, recording and the score it followed. */
async function loadCoverSettings(title: string, caption: string, req: Record<string, unknown>) {
  showTab("cover");
  const c = (req.cover as Record<string, unknown> | undefined) ?? {};
  const plan = c.score_from === "harmony" ? "harmony" : "melody";
  const preset = presets.find((p) => p.engine === "flash" && p.plan === plan);
  if (preset) {
    cover.preset.value = preset.id;
    applyPreset(false);
  }
  cover.title.value = title;
  cover.style.value = caption;
  autogrow(cover.style);
  if (req.seed !== undefined) cover.seed.value = String(req.seed);
  cv.batch.value = "1";
  if (typeof c.reference_path === "string") {
    sourcePath = c.reference_path;
    cover.source.textContent = sourcePath;
    cover.source.title = sourcePath;
    await learnHum(sourcePath);
  }
  cv.length.value = "";
  const music = (req.sampling as Record<string, Record<string, number>> | undefined)?.music;
  setFreedom(music?.temperature);
  transcript = {
    abc: String(req.score),
    duration: Number(req.duration ?? 0),
    sha256: String(c.reference_sha256 ?? ""),
    source: sourcePath ?? "",
    warnings: null,
    secs: 0,
    plan: c.score_from === "hum" ? "hum" : plan,
  };
  cv.scoreText.value = String(req.score);
  cv.scoreInfo.textContent = "from the take";
  paintCoverEngine();
  cv.scoreBox.open = true;
  refreshCoverGenerate();
  notice("info", "<strong>Loaded the cover's style, seed and score.</strong> Tick the rights box to generate it again.");
}

cv.batch.addEventListener("change", refreshCoverGenerate);
cv.scoreRedo.addEventListener("click", (e) => {
  e.preventDefault();
  transcript = null;
  void transcribe();
});

// ---------------------------------------------------------- hum recorder
// SPEC §6.6: hum a melody to MusicMaxxer's click, then cover it with Flash.
// The webview records the microphone (Web Audio, so it shares a clock with
// the click) and Rust saves the WAV; hum_transcribe scores it at this tempo.

const rec = {
  open: $<HTMLButtonElement>("recOpen"),
  panel: $<HTMLDivElement>("recPanel"),
  bpm: $<HTMLInputElement>("recBpm"),
  beats: $<HTMLSelectElement>("recBeats"),
  click: $<HTMLInputElement>("recClick"),
  btn: $<HTMLButtonElement>("recBtn"),
  status: $<HTMLSpanElement>("recStatus"),
  level: $<HTMLElement>("recLevel"),
  audio: $<HTMLAudioElement>("recAudio"),
};
const REC_KEY = "musicmaxxer.hum";
const REC_MAX_SECS = 600;

interface HumTake {
  ctx: AudioContext;
  stream: MediaStream;
  node: ScriptProcessorNode;
  chunks: Float32Array[];
  /** Context time of the first captured sample. */
  firstAt: number | null;
  /** Context time of the first downbeat after the count-in. */
  startAt: number;
  beat: number;
  beats: number;
  bpm: number;
  nextClick: number;
  clickN: number;
  timer: number;
}
let live: HumTake | null = null;

function restoreRec() {
  try {
    const s = JSON.parse(localStorage.getItem(REC_KEY) ?? "{}");
    if (s.bpm) rec.bpm.value = String(s.bpm);
    if (s.beats) rec.beats.value = String(s.beats);
    if (typeof s.click === "boolean") rec.click.checked = s.click;
  } catch {}
}

function saveRec() {
  localStorage.setItem(
    REC_KEY,
    JSON.stringify({ bpm: rec.bpm.value, beats: rec.beats.value, click: rec.click.checked }),
  );
}

/** A short, high blip: well above any hummed note, so Basic Pitch ignores it. */
function click(ctx: AudioContext, at: number, accent: boolean) {
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.frequency.value = accent ? 2400 : 1800;
  gain.gain.setValueAtTime(0.0001, at);
  gain.gain.exponentialRampToValueAtTime(accent ? 0.5 : 0.3, at + 0.002);
  gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.05);
  osc.connect(gain).connect(ctx.destination);
  osc.start(at);
  osc.stop(at + 0.06);
}

/** Schedule clicks a little ahead of time, and keep the status line current. */
function tick() {
  const t = live;
  if (!t) return;
  const now = t.ctx.currentTime;
  while (t.nextClick < now + 0.25 && (rec.click.checked || t.nextClick < t.startAt - 1e-6)) {
    click(t.ctx, t.nextClick, t.clickN % t.beats === 0);
    t.nextClick += t.beat;
    t.clickN++;
  }
  // With the click off, keep the counter moving so turning it on stays in time.
  while (t.nextClick < now) {
    t.nextClick += t.beat;
    t.clickN++;
  }
  if (now < t.startAt) {
    const n = Math.min(t.beats, Math.floor((now - (t.startAt - t.beats * t.beat)) / t.beat) + 1);
    rec.status.textContent = `Count-in ${Math.max(n, 1)} of ${t.beats}…`;
  } else {
    const secs = now - t.startAt;
    const bar = Math.floor(secs / (t.beat * t.beats)) + 1;
    rec.status.textContent = `Recording ${mmss(secs)} · bar ${bar}`;
    if (secs > REC_MAX_SECS) void stopRecording();
  }
}

async function startRecording() {
  if (live || generating) return;
  clearNotices();
  const bpm = Math.round(Number(rec.bpm.value));
  const beats = Number(rec.beats.value) || 4;
  if (!(bpm >= 40 && bpm <= 240)) {
    notice("error", "<strong>Pick a tempo between 40 and 240 BPM.</strong>");
    return;
  }
  if (!navigator.mediaDevices?.getUserMedia) {
    notice(
      "error",
      "<strong>This window can't reach a microphone.</strong> Record the hum in another app and use Choose… instead.",
    );
    return;
  }
  saveRec();
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      // Raw input: echo cancelling and noise suppression smear a held note.
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 },
    });
  } catch (e) {
    notice(
      "error",
      `<strong>MusicMaxxer couldn't open the microphone.</strong> Allow it in System Settings → Privacy &amp; Security → Microphone, then try again. (${escapeHtml(String(e))})`,
    );
    return;
  }
  const ctx = new AudioContext();
  await ctx.resume();
  const source = ctx.createMediaStreamSource(stream);
  const node = ctx.createScriptProcessor(4096, 1, 1);
  const beat = 60 / bpm;
  const firstClick = ctx.currentTime + 0.2;
  const t: HumTake = {
    ctx,
    stream,
    node,
    chunks: [],
    firstAt: null,
    startAt: firstClick + beats * beat,
    beat,
    beats,
    bpm,
    nextClick: firstClick,
    clickN: 0,
    timer: 0,
  };
  node.onaudioprocess = (e) => {
    const data = e.inputBuffer.getChannelData(0);
    // The buffer has just been filled: its first sample is one buffer ago.
    if (t.firstAt === null) t.firstAt = ctx.currentTime - data.length / ctx.sampleRate;
    t.chunks.push(new Float32Array(data));
    let peak = 0;
    for (let i = 0; i < data.length; i++) peak = Math.max(peak, Math.abs(data[i]!));
    rec.level.style.width = `${Math.min(100, Math.round(Math.sqrt(peak) * 100))}%`;
    rec.level.classList.toggle("hot", peak > 0.95);
  };
  source.connect(node);
  node.connect(ctx.destination); // a ScriptProcessor only runs when connected; it outputs silence
  live = t;
  t.timer = window.setInterval(tick, 40);
  tick();
  rec.btn.textContent = "■ Stop";
  rec.btn.classList.add("is-on");
  rec.audio.hidden = true;
  refreshCoverGenerate();
}

async function stopRecording() {
  const t = live;
  if (!t) return;
  live = null;
  window.clearInterval(t.timer);
  t.node.onaudioprocess = null;
  t.node.disconnect();
  for (const track of t.stream.getTracks()) track.stop();
  const rate = t.ctx.sampleRate;
  await t.ctx.close();
  rec.btn.textContent = "● Record";
  rec.btn.classList.remove("is-on");
  rec.level.style.width = "0";
  refreshCoverGenerate();

  // Keep what came after the count-in.
  const all = new Float32Array(t.chunks.reduce((n, c) => n + c.length, 0));
  let o = 0;
  for (const c of t.chunks) {
    all.set(c, o);
    o += c.length;
  }
  const skip = Math.max(0, Math.round(((t.startAt - (t.firstAt ?? t.startAt)) * rate)));
  const samples = all.subarray(Math.min(skip, all.length));
  if (samples.length < rate * 1) {
    rec.status.textContent = "Too short: stopped during the count-in. Try again.";
    return;
  }
  rec.status.textContent = "Saving…";
  try {
    const path = await invoke<string>("save_recording", wav(samples, rate), {
      headers: { "x-bpm": String(t.bpm), "x-beats": String(t.beats) },
    });
    hums.set(path, { bpm: t.bpm, beats: t.beats });
    useHum(path, samples.length / rate, t.bpm);
  } catch (e) {
    rec.status.textContent = "Couldn't save the recording.";
    notice("error", escapeHtml(String(e)));
  }
}

/** Make a fresh hum the Cover tab's recording, ready for a Flash preset. */
function useHum(path: string, secs: number, bpm: number) {
  sourcePath = path;
  transcript = null;
  cover.source.textContent = `Hum · ${mmss(secs)} at ${bpm} BPM`;
  cover.source.title = path;
  if (!cover.title.value.trim()) cover.title.value = "Hummed melody";
  // A hum is a melody: Flash writes the chords.
  if (!isFlashPreset(currentPreset()) || currentPreset()?.plan !== "melody") {
    const p = presets.find((x) => x.engine === "flash" && x.plan === "melody");
    if (p) {
      cover.preset.value = p.id;
      applyPreset(false);
    }
  }
  rec.audio.src = convertFileSrc(path);
  rec.audio.hidden = false;
  rec.status.textContent = `Saved ${mmss(secs)}. Listen back, or record again.`;
  paintCoverEngine();
  refreshCoverGenerate();
}

/** 16-bit mono WAV. */
function wav(samples: Float32Array, rate: number): Uint8Array {
  const out = new ArrayBuffer(44 + samples.length * 2);
  const v = new DataView(out);
  const text = (at: number, s: string) => {
    for (let i = 0; i < s.length; i++) v.setUint8(at + i, s.charCodeAt(i));
  };
  text(0, "RIFF");
  v.setUint32(4, 36 + samples.length * 2, true);
  text(8, "WAVE");
  text(12, "fmt ");
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, rate, true);
  v.setUint32(28, rate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  text(36, "data");
  v.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) {
    const x = Math.max(-1, Math.min(1, samples[i]!));
    v.setInt16(44 + i * 2, x < 0 ? x * 0x8000 : x * 0x7fff, true);
  }
  return new Uint8Array(out);
}

rec.open.addEventListener("click", () => {
  rec.panel.hidden = !rec.panel.hidden;
  rec.open.setAttribute("aria-expanded", String(!rec.panel.hidden));
});
rec.btn.addEventListener("click", () => void (live ? stopRecording() : startRecording()));
for (const el of [rec.bpm, rec.beats, rec.click]) el.addEventListener("change", saveRec);
restoreRec();

// ------------------------------------------------------------------- boot

applyAppearance(getAppearance());
document.body.dataset.engine = engine;
buildAdvanced();
restoreAdvanced();
autogrow(els.caption);
autogrow(els.lyrics, 208);
counts();
markClean();
void buildTagBar();
void lintLyrics();
setPlayIcon(false);
paintSeek(0);
// The model select must exist before a settings payload can pick an option
// out of it, so this is sequential rather than a second fire-and-forget.
void buildModelSelect().then(async () => {
  try {
    const payload = await invoke<SettingsPayload>("get_settings");
    applySettingsPayload(payload);
    applyEngine(payload.engine ?? "flash");
  } catch (e) {
    notice("error", escapeHtml(String(e)));
  }
  // MiniMax without a key: open Settings with the field focused rather than
  // leaving Generate silently disabled. Flash needs no key.
  await refreshKeyStatus();
  if (engine === "minimax" && !hasKey) openSettings("Enter your MiniMax API key to get started.");
  if (engine === "flash") void bootFlash();
});
// Cue the newest take on launch, so the transport is there rather than hidden
// until you happen to click a row.
void refreshHistory().then(() => {
  if (takes[0]) cue(takes[0]);
});
void loadPresets().catch((e) => notice("error", escapeHtml(String(e))));
