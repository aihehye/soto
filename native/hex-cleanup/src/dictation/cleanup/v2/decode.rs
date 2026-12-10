//! Hex action types and shared span labels.

/// What happens to a word.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum Action {
    Keep,
    DeleteFiller,
    DeleteOpener,
    DeleteRestart,
    DeleteCorrection,
}

impl Action {
    pub(crate) fn is_delete(self) -> bool {
        self != Self::Keep
    }
}

/// The schema's label names, head by head, as `runtime.json` lists them.
pub(crate) const SCHEMA: [(&str, &[&str]); 4] = [
    (
        "action",
        &[
            "KEEP",
            "DELETE_FILLER",
            "DELETE_OPENER",
            "DELETE_RESTART",
            "DELETE_CORRECTION",
        ],
    ),
    (
        "punct_after",
        &[
            "NONE",
            "COMMA",
            "PERIOD",
            "QUESTION",
            "EXCLAMATION",
            "COLON",
            "NEWLINE",
            "BULLET",
        ],
    ),
    ("case", &["KEEP", "LOWER", "TITLE", "UPPER"]),
    (
        "span",
        &[
            "O", "B_NUMBER", "I_NUMBER", "B_EMAIL", "I_EMAIL", "B_URL", "I_URL", "B_CODE",
            "I_CODE", "B_UNIT", "I_UNIT",
        ],
    ),
];
