---
name: soto-feedback
description: Log direct AI-agent feedback comparing voice-transcribed prompts against actual user intent for Soto (local voice typing), and run stage-by-stage transcription evaluations (ASR vs dictionary/regex rules vs local LLM) to improve the app. Use whenever (1) a user's voice-dictated prompt has clear transcription, phonetic, dictionary-replacement, or cleanup errors worth logging, (2) the user asks to log/rate transcription feedback or compare intent vs transcription, or (3) the user asks to review Soto transcription evals, find broken dictionary rules, replay pipeline changes, or improve Soto accuracy from agent feedback.
---

# Soto Agent Transcription Feedback & Evals

Soto (`C:\Users\Manit\projects\wisper-flow`) records every dictation's full 4-stage pipeline trace (`asrRaw -> llmInput -> llmOutput -> finalPasted`) in its local userData folder (`%APPDATA%\soto\`).
The `soto-feedback` CLI lets any AI agent (T3 Code, Claude Code, Codex, Gemini/Antigravity, or any terminal CLI) log **what arrived (`pasted`) vs what the user actually meant (`intended`)**, automatically links it to Soto's exact dictation trace, computes per-stage WER/CER, and attributes every error to the exact pipeline stage that caused it:

- `asr_error` — ASR misheard it and downstream didn't fix it
- `pipeline_rule_bug` — ASR got it RIGHT, then a dictionary/phonetic/regex rule corrupted it
- `llm_regression` — `llmInput` was right (or cleaner), then the local LLM broke it or added a stutter
- `llm_missed_cleanup` — spoken filler or stutter survived unchanged through the LLM
- `post_format_issue` — `llmOutput` was right, then final formatting changed it

---

## Mode 1: Logging Feedback on a Dictated Prompt

### When to log
- **Explicit request**: User asks to log feedback, rate transcription quality, or capture a clean baseline.
- **Passive high-signal capture**: The user's message clearly came from voice dictation AND contains a real transcription/cleanup error (misheard proper noun or tech term like `"astra"` for `"actual"`, `"sol"` -> `"soul"`, garbled phrase, bad auto-replacement, or heavy leftover stutter/filler).
- **Skip** normal typed prompts or near-perfect messages (unless the user asked to log clean baselines).

### Rules for great feedback
1. **Never derail the user's main task.** One quick `soto-feedback log --stdin --json` call (<100ms), then continue answering their real request. Don't dump a verbose feedback summary unless they asked for it (a brief one-line note is fine when a major typo was caught).
2. **Copy `pasted` verbatim** from the user's message — do not edit or summarize it, so `soto-feedback` accurately matches the `historyId` in `flow.sqlite` + `llm-eval.jsonl`.
3. **Write `intended` faithfully** — what the user actually meant to say, in their own voice/phrasing, with misheard words, bad auto-replacements, and stutters fixed. Do not rewrite it into a formal essay.
4. **Always pipe JSON via `--stdin`** so quotes, apostrophes, and newlines never break PowerShell or Bash escaping.

### Commands

**Windows PowerShell 5.1 / pwsh (use single-quoted here-string `@' ... '@`):**
```powershell
@'
{
  "pasted": "<verbatim user message>",
  "intended": "<what the user actually meant>",
  "fixes": ["astra=>actual", "sol=>Sol"],
  "tags": ["dict-false-positive", "stutter"],
  "notes": "One-line diagnosis of what went wrong"
}
'@ | soto-feedback log --stdin --json
```

**Bash / zsh / Git Bash:**
```bash
soto-feedback log --stdin --json <<'EOF'
{
  "pasted": "<verbatim user message>",
  "intended": "<what the user actually meant>",
  "fixes": ["astra=>actual", "sol=>Sol"],
  "tags": ["dict-false-positive", "stutter"],
  "notes": "One-line diagnosis of what went wrong"
}
EOF
```

Optional JSON fields:
- `"agent"`: `"t3-code" | "claude-code" | "codex" | "gemini" | ...` (auto-detected if omitted)
- `"historyId"`: explicit Soto history UUID if known (run `soto-feedback recent --limit 5 --json` to inspect recent dictations)
- `"severity"`: `"clean" | "minor" | "moderate" | "broken"` (auto-inferred from WER if omitted)
- `"rating"`: `1` to `5` (optional)
- `"project"`: repo/workspace name (defaults to current folder basename)
- `"sessionId"`: optional thread/conversation id

---

## Mode 2: Running Evals & Improving Soto

When the user asks how Soto is performing, wants transcription evals, or wants to improve Soto from collected feedback:

1. **Inspect the aggregated eval report:**
   ```bash
   soto-feedback report --days 14
   # or machine-readable:
   soto-feedback report --days 14 --json
   ```
   Check these sections in order of highest leverage:
   - **Stage-by-Stage WER (`ASR -> Rules -> LLM -> Final`)**: Are dictionary rules or the local LLM reducing WER or increasing it?
   - **Suspected Bad Dictionary / Pipeline Rules (`pipeline_rule_bug`)**: Exact dictionary entries (`phrase -> replacement`) that corrupted words ASR got right.
   - **Worst Pipeline Regressions**: Full 4-stage diffs (`ASR`, `RULES`, `LLM`, `PASTED`, `INTENT`) to identify `textPipeline.ts` phonetic-matching bugs or `qwenCorrector.ts` prompt/few-shot weaknesses.
   - **Missing Vocabulary Candidates**: Repeated `asr_error` terms not yet in Soto's dictionary.

2. **Test deterministic pipeline fixes against real historical dictations:**
   After editing `src/main/pipeline/textPipeline.ts` or Soto's dictionary/regex rules, rebuild (`npm run build:cli` in `wisper-flow`) and run:
   ```bash
   soto-feedback replay
   ```
   Verify `avgNewRulesWer < avgOldRulesWer` and `regressed === 0`.

3. **Export golden eval benchmark dataset:**
   ```bash
   soto-feedback export-eval --out evals/golden-dictations.jsonl
   ```

4. **Sync verified intent back to Soto's LoRA training corpus (explicit opt-in only):**
   Only run when the user asks to update training labels:
   ```bash
   soto-feedback apply-corpus --dry-run
   soto-feedback apply-corpus
   ```
   This populates `history.corrected_text` in `flow.sqlite` (without overwriting existing manual edits unless `--overwrite` is passed) so Soto's Colab LoRA exporter trains on clean ground truth.

---

## Storage & Safety

- Agent feedback is appended to `<userData>/agent-feedback.jsonl` (typically `%APPDATA%\soto\agent-feedback.jsonl` on Windows, `~/.config/soto/agent-feedback.jsonl` on Linux).
- `soto-feedback log`, `recent`, `report`, `replay`, and `export-eval` open `flow.sqlite` **read-only** and never mutate Soto's live database or dictionary.
- Override data directory for testing with `--user-data <dir>` or `SOTO_USER_DATA_DIR=<dir>`.
