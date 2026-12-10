use std::{
    io::{self, BufRead, Write},
    panic::{AssertUnwindSafe, catch_unwind},
    time::Instant,
};

use serde::Deserialize;
use serde_json::{Value, json};

use crate::dictation::cleanup::{Asr, applies_to};

#[derive(Deserialize)]
#[serde(tag = "cmd", rename_all = "lowercase")]
enum Request {
    Ping { id: u64 },
    Cleanup(CleanupRequest),
    Shutdown,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CleanupRequest {
    id: u64,
    pub text: String,
    #[serde(default)]
    pub asr_family: Asr,
    #[serde(default)]
    pub style: Style,
    #[serde(default = "english")]
    language: String,
    #[serde(default)]
    pub protected_terms: Vec<String>,
    #[serde(default)]
    verbatim: bool,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Style {
    #[default]
    Prose,
    Casual,
}

impl Style {
    pub(crate) fn is_casual(&self) -> bool {
        matches!(self, Self::Casual)
    }
}

fn english() -> String {
    "en".into()
}

pub(crate) fn write_line(output: &mut impl Write, value: &Value) -> io::Result<()> {
    serde_json::to_writer(&mut *output, value)?;
    output.write_all(b"\n")?;
    output.flush()
}

pub(crate) fn serve(
    mut input: impl BufRead,
    output: &mut impl Write,
    mut cleanup: impl FnMut(&CleanupRequest) -> Result<String, String>,
) -> io::Result<()> {
    let mut line = Vec::new();
    loop {
        if input.read_until(b'\n', &mut line)? == 0 {
            return Ok(());
        }
        let Some(response) = dispatch(&line, &mut cleanup) else {
            return Ok(());
        };
        write_line(output, &response)?;
        line.clear();
    }
}

fn failure(id: Option<u64>, error: impl ToString, original: &str) -> Value {
    json!({"id": id, "ok": false, "error": error.to_string(), "text": original})
}

fn dispatch(
    line: &[u8],
    cleanup: &mut impl FnMut(&CleanupRequest) -> Result<String, String>,
) -> Option<Value> {
    let value: Value = match serde_json::from_slice(line) {
        Ok(value) => value,
        Err(error) => return Some(failure(None, error, "")),
    };
    let request = match Request::deserialize(&value) {
        Ok(request) => request,
        Err(error) => {
            return Some(failure(
                value.get("id").and_then(Value::as_u64),
                error,
                value.get("text").and_then(Value::as_str).unwrap_or_default(),
            ));
        }
    };

    match request {
        Request::Shutdown => None,
        Request::Ping { id } => Some(json!({"id": id, "ok": true, "pong": true})),
        Request::Cleanup(request) => Some(cleanup_response(&request, cleanup)),
    }
}

fn cleanup_response(
    request: &CleanupRequest,
    cleanup: &mut impl FnMut(&CleanupRequest) -> Result<String, String>,
) -> Value {
    let started = Instant::now();
    let skipped_reason = if request.verbatim {
        Some("verbatim")
    } else if !applies_to(&request.language) {
        Some("unsupported-language")
    } else if request.text.trim().is_empty() {
        Some("empty-text")
    } else {
        None
    };

    let text = if skipped_reason.is_some() {
        request.text.clone()
    } else {
        match catch_unwind(AssertUnwindSafe(|| cleanup(request))) {
            Ok(Ok(text)) => text,
            Ok(Err(error)) => return failure(Some(request.id), error, &request.text),
            Err(_) => return failure(Some(request.id), "cleanup failed unexpectedly", &request.text),
        }
    };

    json!({
        "id": request.id,
        "ok": true,
        "text": text,
        "changed": text != request.text,
        "elapsedMs": started.elapsed().as_millis() as u64,
        "skippedReason": skipped_reason,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn exchange(
        input: &str,
        cleanup: impl FnMut(&CleanupRequest) -> Result<String, String>,
    ) -> Vec<Value> {
        let mut output = Vec::new();
        serve(input.as_bytes(), &mut output, cleanup).unwrap();
        String::from_utf8(output)
            .unwrap()
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect()
    }

    #[test]
    fn ping_defaults_and_shutdown_follow_the_json_lines_contract() {
        let responses = exchange(
            concat!(
                "{\"id\":1,\"cmd\":\"ping\"}\r\n",
                "{\"id\":2,\"cmd\":\"cleanup\",\"text\":\"Um, ship it.\\nThanks.\"}\n",
                "{\"cmd\":\"shutdown\"}\n",
                "{\"id\":3,\"cmd\":\"ping\"}\n",
            ),
            |request| {
                assert_eq!(request.asr_family.name(), "qwen3");
                assert!(!request.style.is_casual());
                assert_eq!(request.language, "en");
                assert!(request.protected_terms.is_empty());
                assert!(!request.verbatim);
                assert_eq!(request.text, "Um, ship it.\nThanks.");
                Ok("Ship it.\nThanks.".into())
            },
        );

        assert_eq!(responses.len(), 2);
        assert_eq!(responses[0], json!({"id": 1, "ok": true, "pong": true}));
        assert!(responses[1]["elapsedMs"].as_u64().is_some());
        let mut cleanup = responses[1].clone();
        cleanup.as_object_mut().unwrap().remove("elapsedMs");
        assert_eq!(
            cleanup,
            json!({
                "id": 2, "ok": true, "text": "Ship it.\nThanks.",
                "changed": true, "skippedReason": null,
            })
        );
    }

    #[test]
    fn skips_keep_exact_text_and_do_not_invoke_the_model() {
        let responses = exchange(
            concat!(
                "{\"id\":1,\"cmd\":\"cleanup\",\"text\":\" um\\tship \",\"verbatim\":true}\n",
                "{\"id\":2,\"cmd\":\"cleanup\",\"text\":\"No lo borres.\",\"language\":\"es\"}\n",
                "{\"id\":3,\"cmd\":\"cleanup\",\"text\":\" \\n \"}",
            ),
            |_| panic!("a skipped request must not invoke cleanup"),
        );
        assert_eq!(responses.len(), 3);
        for (response, (reason, text)) in responses.iter().zip([
            ("verbatim", " um\tship "),
            ("unsupported-language", "No lo borres."),
            ("empty-text", " \n "),
        ]) {
            assert_eq!(response["ok"], true);
            assert_eq!(response["changed"], false);
            assert_eq!(response["skippedReason"], reason);
            assert_eq!(response["text"], text);
        }
    }

    #[test]
    fn bad_and_failed_requests_leave_the_worker_available() {
        let responses = exchange(
            concat!(
                "{\"cmd\":\n",
                "{\"id\":1,\"cmd\":\"unknown\",\"text\":\"Keep me.\"}\n",
                "{\"id\":2,\"cmd\":\"cleanup\",\"text\":\"Keep this.\",\"style\":false}\n",
                "{\"id\":3,\"cmd\":\"cleanup\",\"text\":\"Keep this too.\",",
                "\"asrFamily\":\"parakeet\",\"style\":\"casual\",\"language\":\"en_GB\",",
                "\"protectedTerms\":[\"CrispASR\"]}\n",
                "{\"id\":4,\"cmd\":\"cleanup\",\"text\":\"Keep me after a panic.\"}\n",
                "{\"id\":5,\"cmd\":\"ping\"}\n",
            ),
            |request| {
                if request.id == 4 {
                    panic!("simulated cleanup panic");
                }
                assert_eq!(request.asr_family.name(), "parakeet");
                assert!(request.style.is_casual());
                assert_eq!(request.protected_terms, ["CrispASR"]);
                Err("model failed".into())
            },
        );
        assert_eq!(responses.len(), 6);
        for (response, (id, text)) in responses.iter().zip([
            (None, ""),
            (Some(1), "Keep me."),
            (Some(2), "Keep this."),
            (Some(3), "Keep this too."),
            (Some(4), "Keep me after a panic."),
        ]) {
            assert_eq!(response["id"], json!(id));
            assert_eq!(response["ok"], false);
            assert_eq!(response["text"], text);
            assert!(response["error"].is_string());
        }
        assert_eq!(responses[5], json!({"id": 5, "ok": true, "pong": true}));
    }

    #[test]
    fn accepts_english_display_name() {
        assert!(applies_to("English"));
        assert!(applies_to("en"));
        assert!(applies_to("en-US"));
        assert!(!applies_to("auto"));
        assert!(!applies_to("Spanish"));
    }
}
