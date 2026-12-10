mod guard;
mod v2;

pub(crate) use v2::{Asr, Runtime};

/// Whether the tagger reads a dictation in `language`. Only English: "auto"
/// says nothing about the language, so it stays as heard, like every other
/// language.
pub(crate) fn applies_to(language: &str) -> bool {
    let primary = language.trim().split(['-', '_']).next().unwrap_or_default();
    primary.eq_ignore_ascii_case("en")
}
