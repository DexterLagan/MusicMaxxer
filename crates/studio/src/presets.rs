//! Built-in presets for the Cover tab's local engines. SPEC §6.2.
//!
//! A preset is a recipe that was listened to and kept: the engine, how the
//! source is turned into a score, the style prompt and the seed. The style is
//! only a starting point. The form lets the user edit it before generating, and
//! the receipt records what was actually sent.

use serde::Serialize;

/// How a YuE2 cover uses the transcribed score.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ScorePlan {
    /// Melody only: YuE2 writes new harmony and the arrangement.
    Melody,
    /// Melody plus the transcribed chords (`--keep-harmony`).
    Harmony,
}

impl ScorePlan {
    pub fn as_str(self) -> &'static str {
        match self {
            ScorePlan::Melody => "melody",
            ScorePlan::Harmony => "harmony",
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct CoverPreset {
    pub id: &'static str,
    pub name: &'static str,
    /// One line for the picker.
    pub description: &'static str,
    /// The engine that runs it: `flash` (ACE-Music V1 Flash plays the
    /// transcribed score) or `yue2`.
    pub engine: &'static str,
    pub plan: ScorePlan,
    pub style: &'static str,
    pub seed: u64,
}

/// The style both kept recipes were rendered with (Whisper, 11 Dec 2026).
/// The bridge prefixes "Instrumental," and appends the no-vocals conditions.
const FULL_BAND_STYLE: &str = "polished modern production of a guitar instrumental, \
warm full band arrangement, acoustic and electric guitars, bass, soft live drums, studio quality";

/// Flash takes the caption as written, so the instrumental wording is part of
/// the style rather than added by a bridge.
const FLASH_FULL_BAND_STYLE: &str = "Instrumental guitar piece, polished modern production, \
warm full band arrangement, acoustic and electric guitars, bass, soft live drums, studio quality, \
no vocals";

/// YuE2's instrumental recipe default seed, used for both kept takes.
const DEFAULT_SEED: u64 = 831_001;

/// The first preset is the default.
pub const COVER_PRESETS: [CoverPreset; 4] = [
    CoverPreset {
        id: "flash-full-band-harmony",
        name: "Full band, melody + chords (Flash)",
        description: "Flash plays your transcribed melody and chords in the new style. Fast: about 15 s per take after transcription.",
        engine: "flash",
        plan: ScorePlan::Harmony,
        style: FLASH_FULL_BAND_STYLE,
        seed: DEFAULT_SEED,
    },
    CoverPreset {
        id: "flash-full-band-melody",
        name: "Full band, melody only (Flash)",
        description: "Flash keeps your melody and writes its own harmony around it.",
        engine: "flash",
        plan: ScorePlan::Melody,
        style: FLASH_FULL_BAND_STYLE,
        seed: DEFAULT_SEED,
    },
    CoverPreset {
        id: "yue2-full-band-melody",
        name: "Full band, melody only (YuE2)",
        description: "Keeps your melody; YuE2 writes fresh harmony and a full-band arrangement. Cleanest result.",
        engine: "yue2",
        plan: ScorePlan::Melody,
        style: FULL_BAND_STYLE,
        seed: DEFAULT_SEED,
    },
    CoverPreset {
        id: "yue2-full-band-harmony",
        name: "Full band, melody + chords (YuE2)",
        description: "Keeps your melody and transcribed chords; closer to the original, a little busier.",
        engine: "yue2",
        plan: ScorePlan::Harmony,
        style: FULL_BAND_STYLE,
        seed: DEFAULT_SEED,
    },
];

pub fn cover_preset(id: &str) -> Option<&'static CoverPreset> {
    COVER_PRESETS.iter().find(|p| p.id == id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preset_ids_are_unique_and_findable() {
        for p in &COVER_PRESETS {
            assert_eq!(cover_preset(p.id).map(|q| q.name), Some(p.name));
        }
        assert!(cover_preset("nope").is_none());
    }

    #[test]
    fn flash_is_the_default_cover_engine() {
        assert_eq!(COVER_PRESETS[0].engine, "flash");
        assert!(COVER_PRESETS.iter().any(|p| p.engine == "yue2"));
    }

    #[test]
    fn both_plans_are_offered() {
        assert!(COVER_PRESETS.iter().any(|p| p.plan == ScorePlan::Melody));
        assert!(COVER_PRESETS.iter().any(|p| p.plan == ScorePlan::Harmony));
    }
}
