<img src="assets/icons/app.png" width="72" alt="" />

# Soto

Soto types what you say into the active app on Windows and Linux. Speech recognition runs on your device with **`Cohere Transcribe 2 Nano` (Q5_K GGUF via CrispASR, ~380 MB peak RAM, 0 MB VRAM)** or **`Reson8/Rumble-2-Flash` (via Vulkan `llama-server`)**.

Made by **Hemanth**.

## Features

- **Dual Local ASR Backends (100% On-Device)**:
  - **Cohere Transcribe 2 Nano (Q5_K GGUF via CrispASR v0.8.57+)**: 323 MB on disk, **~380–400 MB peak RAM**, **0 MB GPU VRAM** on CPU (or CUDA/Vulkan GPU), ~220–380 ms warm CPU latency on short dictation clips, 14 languages + `auto`, native `clean` vs `verbatim` transcript modes.
  - **Reson8/Rumble-2-Flash (Q8_0 GGUF via Vulkan `llama-server`)**: optional GPU backend supporting 45 languages + auto-detect, native punctuation, casing, digit formatting (`<digits>`), filler removal (`<nofiller>`), verbatim toggle (`<verbatim>`), automatic long-recording pause splitting (`>28s`), and Dictionary context hints.
- **Floating dictation bar**: non-focus-stealing, always-on-top, multi-monitor cursor-aware pill dockable to `bottom`, `left`, or `right`, with all visual states (`hidden`, `resting` 40x8px, `ready` 50x30px + hover tooltip & right-click quick menu, `active_ptt` 73x30px 10-bar live waveform, `active_popo` 102.5x30px Cancel/Stop hands-free bar, `processing` 98x30px, `error` 91x30px + toast, and gold-accented Audio File mode).
- **Global Hotkeys, Audio File Path Mode & Safety Guards**:
  - Windows defaults: Hold `Ctrl + Win` (or `Caps Lock` with LED suppression / `Mouse4` / `Mouse5`) for Push-to-Talk, `Ctrl + Win + Space` or double-tap PTT for Hands-Free, bare `Enter` to stop Hands-Free (`Shift+Enter` and `Ctrl+Enter` still pass through), `Esc` to Cancel, `Alt + Shift + Z` to Paste Last, `Alt + Shift + X` to Copy Last.
  - **Audio File Path bypass**: Hold `Win + Alt` (Linux `Alt + Shift + P`) or tap `Win + Alt + Space` (Linux `Alt + Shift + A`) to record a raw `.wav` clip (auto-pruned at 30 files / 250 MB) and paste its file path straight into the active app without running ASR/LLM. Press `Alt + Shift + W` anytime to re-paste the last recording path.
  - Omarchy / Linux defaults: Hold `Right Alt` (`Alt_R`) for Push-to-Talk, tap `Alt + Space` for Hands-Free (avoiding Omarchy's reserved `Super + Space` / `Super + C/V/X` keys).
  - 500 ms accidental quick-tap debounce, AltGr synthetic-Ctrl guard, and silent `OtherShortcut` abort (so `Ctrl + Win + D` or `Win + Alt + R` Game Bar shortcuts never misfire).
- **4-Stage Cleanup Pipeline (Deterministic + Optional Local AI)**:
  - Dictionary vocabulary hints, exact spoken replacements, and phonetic fuzzy matching (applied before neural cleanup)
  - Optional local neural cleanup: **Qwen3.5-2B** (local `llama-server`) with **Hex CleanupTaggerV3.1** (Rust/ONNX sidecar) fallback
  - Snippets (full-utterance match + inline trigger expansion), Ordered Custom Regex Rules (`g`/`i`/`m`/`u`, capture groups, `\n`/`\t`), and deterministic cleanup (extra fillers, stutter loop collapse, spoken formatting, per-app lowercase)
  - **Agent Feedback & Replay Evals (`soto-feedback`)**: records 4-stage pipeline traces and lets AI agents log intent vs pasted text, attribute errors by stage, and test pipeline fixes with `npm run feedback:report` and `npm run feedback:replay`.
- **8 Notification Sound Cues + Custom Sound Folder**: ships with 8 synthesized WAV cues (`start`, `stop`, `popoLock`, `paste`, `error`, `alert`, `success`, `achievement`) plus a Settings folder picker supporting flat or nested `notifv1/` / `v12/` WAV packs.
- **Smart Auto-Paste & Audio Muting**: snapshots & restores your clipboard, excludes dictations from Windows `Win + V` Clipboard History, detects terminals for `Ctrl+Shift+V` / `Shift+Insert`, and mutes other active audio sessions (Spotify/YouTube/Chrome) while keeping our chimes audible.

---

## Windows Quick Start

1. Install dependencies and build:
   ```powershell
   npm install
   npm run generate:assets
   npm run build:win-helper
   npm run build
   ```
2. Set up an ASR backend:
   - **Cohere Transcribe 2 Nano (recommended, < 400 MB RAM, CPU):** place `crispasr.exe` (`v0.8.57+`) in `resources/runtime/crispasr/` and `cohere-transcribe-2-nano-q5_k.gguf` (from `cstr/cohere-transcribe-2.0-nano-GGUF`) in `resources/models/cohere-transcribe-2-nano/`, then pick **crispASR** in **Settings → Model & GPU**.
   - **Rumble-2-Flash (Vulkan GPU):** download the Vulkan runtime and `Rumble-2-Flash-Q8_0` GGUF (~560 MB + 39 MB runtime):
     ```powershell
     npm run download:model
     ```
3. Run the RTX / Vulkan GPU smoke test:
   ```powershell
   npm run smoke:gpu
   ```
4. Launch the app:
   ```powershell
   npx electron .
   ```

---

## Linux & Omarchy (v3 `.conf` & v4 `.lua`) Quick Start

Omarchy uses Wayland + Hyprland + PipeWire. Soto integrates cleanly without root privileges or keyloggers:

- **Hold-to-Talk**: Hyprland `bind`/`bindr` invokes the tiny C socket trigger `soto-ctl` (`<2 ms`) talking to `$XDG_RUNTIME_DIR/soto.sock`.
- **Floating Pill**: Hyprland window rules enforce `float`, `pin`, `no_initial_focus`, `no_shadow`, `no_blur`, and bottom-center placement (without disabling clicks on Hands-Free buttons).
- **Auto-Paste**: Uses `wl-copy` + `hyprctl dispatch sendshortcut` (`CTRL SHIFT, v` in terminals like `foot`/`ghostty`/`alacritty`/`kitty`, `CTRL, v` in GUI apps), with `wtype` / `ydotool` / `xdotool` fallbacks.
- **Live Omarchy Theme Sync**: Watches `~/.config/omarchy/current/theme/colors.toml` (and `~/.local/state/omarchy/current/theme/colors.toml`) + installs a `theme-set` hook.

### One-Command Omarchy Install
```bash
chmod +x linux/install-omarchy.sh
./linux/install-omarchy.sh
```

Or configure Hyprland bindings & rules from the CLI at any time:
```bash
soto --setup-omarchy
```

Or build an Arch package from `linux/PKGBUILD`:
```bash
cd linux && makepkg -si
```

---

## Testing

```powershell
npm run typecheck
npm test
```
