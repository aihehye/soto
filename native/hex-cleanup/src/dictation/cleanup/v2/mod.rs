//! Standalone entry point for Hex schema-3 cleanup.

mod atoms;
mod bpe;
mod clock;
mod crf;
mod decode;
mod itn;
mod onnx;
mod post;
mod safety;
mod v3;

use std::path::Path;

use super::guard::ProtectedTerms;
use atoms::Atoms;

pub(crate) use v3::config::Asr;

/// The words of the run that warms a loaded model.
const WARM_UP: &str =
    "Um, so I was going to send the notes at two thirty, actually let's meet tomorrow.";

pub(crate) struct Runtime(v3::runtime::Runtime);

impl Runtime {
    pub(crate) fn load(folder: &Path) -> Result<Self, String> {
        v3::runtime::Runtime::load(folder).map(Self)
    }

    pub(crate) fn score(
        &self,
        text: &str,
        asr: Asr,
        casual: bool,
        protected_terms: &[String],
    ) -> Result<String, String> {
        clean(text, protected_terms, |atoms, protected| {
            let logits = self.0.score(&atoms.model_words(), asr, casual, None)?;
            v3::decode(atoms, &logits, &self.0.config, asr, protected)
                .map(|(rendered, _, _)| rendered)
        })
    }
}

/// Run the schema-3 live pipeline over each line and commit only a complete result.
fn clean(
    text: &str,
    protected_terms: &[String],
    mut render: impl FnMut(&Atoms<'_>, &ProtectedTerms) -> Result<String, String>,
) -> Result<String, String> {
    let terms = protected_terms.iter().map(String::as_str);
    let protected = ProtectedTerms::new(terms.clone());
    let compounds = post::CompoundVocabulary::new(terms);
    let lines = text
        .split('\n')
        .map(|line| {
            if line.trim().is_empty() {
                return Ok(line.to_owned());
            }
            let rendered = render(&Atoms::new(line), &protected)?;
            Ok(compounds.join(&rendered))
        })
        .collect::<Result<Vec<_>, String>>()?;
    Ok(finish(&lines.join("\n")))
}

fn finish(text: &str) -> String {
    post::normalize_developer_tokens(&post::align_email_handles(
        &post::normalize_mixed_dot_emails(text),
    ))
}
