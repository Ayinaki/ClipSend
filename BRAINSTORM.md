> **Current menu:** The sections below are historical. The current ranked list is [Post-v2.5.1 follow-up menu](#post-v251-follow-up-menu) at the bottom of this file. Some features listed as open in the old sections have shipped.

# ClipSend — Feature Brainstorm

*Generated August 12, 2026 · grounded in a code audit of the v2.1.1 tree (`main/`, `renderer/`, `scripts/build-ffmpeg.sh`, tests, changelog).*

---

## Project brief

**ClipSend** is a Windows-only Electron desktop app for rapidly preparing and sharing video clips: trim a single file (with multi-segment trims, cropping, audio-track selection), merge multiple clips (with per-clip trims), and export to a size-capped target (Discord 10/50/500 MB or custom) as MP4 (H.264 or AV1), GIF, or MP3. Exports are hardware-accelerated (NVENC/QSV/AMF with automatic CPU retry) via a slim ~30 MB custom FFmpeg build. The renderer is vanilla ESM on a canvas timeline; the main process is CJS with strict context-isolated IPC; `export-planner.js` is deliberately pure and heavily unit-tested.

**Gaps and weak spots noticed during the audit:**

1. **Format/codec picker is narrow.** Only MP4/GIF/MP3. `encoder-profiles.js` already carries a `webm → libopus` branch explicitly "for completeness/future use", but the slim FFmpeg ships **no VP8/VP9, HEVC, or WebP encoder** — so those formats would each need a `build-ffmpeg.sh` change first. HEVC decode *is* shipped, and the README advertises H.264/AV1 as the whole codec story.
2. **Presets are Discord-only** (10/50/500 MB + custom) even though the README/AGENTS claims "Discord/Slack presets". Slack, Telegram, WhatsApp, X, and vertical-video (Shorts/TikTok) targets are absent.
3. **No batch/queue, no session persistence, no undo.** Multi-segment "separate" exports run sequentially with no visible queue; a merge session (clip list + trims + settings) is lost on close; destructive ops (reset trim, delete clip) have no undo.
4. **Clip-prep staples missing.** No speed control (despite `setpts` being bundled), no watermark (despite `overlay` + PNG decoder being bundled), no subtitle burn-in, no loudness normalization (despite `volume` support).
5. **Hardcoded strings & filenames.** Export names are hardcoded (`"X - Trimmed"`, `"Merged Video - YYYY-MM-DD"`), shortcuts are a static modal, UI is dark-only and en-US-only.
6. **Temp-file hygiene & diagnostics are partial.** Cleanup happens on `will-quit` only (crashes leak `clipsend-*` files in `%TEMP%`); disk-space preflight exists for GIF only; there's no way to export a diagnostics bundle for support.
7. **Test suite never spawns FFmpeg** (by design) — encoder arg regressions are only caught by CI packaging, not tests; `crop-manager.js` has no test file at all.

---

## Full idea menu

### User-facing features

**1. Image watermark / logo overlay**
- **What:** Add a PNG logo overlay with position (corners), opacity, and size controls in the trim/merge export.
- **Where:** New collapsible panel next to Cropping; `buildPassArgs` filter chain in `export-planner.js` already builds `-vf` — add `overlay=W:H:...` + `format=rgba`. **Zero FFmpeg build changes needed**: the slim build already ships `overlay` and `png` decode.
- **Effort:** S · **Impact:** Med-High
- **Why now:** The single most-requested "prepare clip for sharing" feature; every filter it needs is already bundled.

**2. Playback speed control (0.5×–3×)**
- **What:** Speed up or slow down a clip (or the whole merge) before export; preview plays at the chosen speed.
- **Where:** `setpts` filter is **already bundled** (video-only speed ships today); audio needs `atempo` added to `--enable-filter` in `scripts/build-ffmpeg.sh` (+ CI assertion). Planner gains a `speed` setting; preview uses `video.playbackRate`.
- **Effort:** S (video-only) → M (full, needs next FFmpeg build) · **Impact:** High
- **Why now:** "Rapidly preparing clips" — speed is the classic clip-prep tool this app doesn't have; the video half is free.

**3. Platform size presets (Slack / Telegram / WhatsApp / X / Shorts)**
- **What:** Presets beyond Discord: Slack (1 GB), Telegram (2 GB), WhatsApp (2 GB), X (512 MB), plus vertical-video bundles (9:16 crop + size).
- **Where:** `main/presets.js` `SIZE_PRESETS` + the hardcoded renderer mirror (AGENTS.md: keep in sync). Vertical presets can preset the aspect ratio in `crop-manager.js` (9:16/1:1 already exist).
- **Effort:** S · **Impact:** Med
- **Why now:** README claims "Discord/Slack presets" but Slack is missing; Discord-only presets underserve the sharing use case the app is built for.

**4. WebM export (VP9/VP8)** — ✅ **SHIPPED**
- **What:** Add WebM to the format picker for Discord-unsupported-but-web-friendly sharing (Slack, HTML5 embeds, OpenToonz-adjacent tools).
- **Where:** `encoder-profiles.js` (`codecForFormat` remaps H.264→VP9 for WebM, `libvpx-vp9` profile, native `opus` audio), `build-ffmpeg.sh` (`BUILD_VPX`), the renderer `format-select` (`index.html`), planner container handling, and merge post-convert. AV1-in-WebM is also supported (keeps the hardware AV1 encoders).
- **Effort:** M (build + CI + UI) · **Impact:** Med
- **Why now:** The hook literally existed; the slim build just never got the encoder.

**5. HEVC/H.265 codec option**
- **What:** Third codec in Settings alongside H.264/AV1 — smaller than H.264, plays on far more devices than AV1.
- **Where:** `renderer/settings.js` `setting-video-codec`; new `hevc` profiles in `encoder-profiles.js` (`libx265` CPU + `hevc_nvenc/qsv/amf`); requires adding those encoders to `build-ffmpeg.sh` (HEVC decode is already shipped).
- **Effort:** M · **Impact:** High
- **Why now:** Quality-per-MB ladder is H.264 → AV1 with nothing between; HEVC is the compatibility sweet spot and hardware encoders are cheap wins.

**6. Per-clip audio-track selection in Merge Mode**
- **What:** Pick which audio stream each merge clip uses (or mute per clip), mirroring Trim Mode's `audio-track-select`.
- **Where:** Merge clip list items (`app.js` merge-sidebar) + `merger.js` trim-pre-encode args (it already re-encodes trimmed clips per source).
- **Effort:** S-M · **Impact:** Med
- **Why now:** Trim Mode has track selection; multi-track files in a merge silently default to track 0 (`0:a:0`).

**7. Undo / redo**
- **What:** Undo/redo for trims, crop box moves, segment add/delete, clip reorder/removal.
- **Where:** New small history module in `renderer/utils/`; snapshot the relevant state objects (trim ranges, crop rect, clip order) — all already held in JS state.
- **Effort:** M · **Impact:** Med
- **Why now:** Destructive ops exist (Reset Trim, delete clip, reset crop) with no recovery; the state model is already JS-object-shaped for easy snapshotting.

### Power-user features

**8. Batch export queue**
- **What:** Queue multiple exports (e.g. multi-segment "separate" mode, or several loaded files) with per-job progress and cancel, reusing the existing throttled progress + taskbar machinery.
- **Where:** `ipc-handlers.js` `export:start` / `merge:export` already serialize jobs today (`encoder`/`merger` singletons, `clipsend-seg-*` intermediate temp segments). A queue manager wraps them.
- **Effort:** L · **Impact:** High
- **Why now:** The sequential multi-segment path already exists and begs for a visible queue; bulk clip-prep for Discord is the core use case.

**9. Filename templates**
- **What:** Configurable export names: `{name} - Trimmed` today is hardcoded in `ipc-handlers.js`; allow tokens like `{date}`, `{codec}`, `{res}`, `{size}` with a template setting.
- **Where:** `ipc-handlers.js` `export:start` / `merge:resolveDestination` (hardcoded `standardizedName`); persisted via existing `electron-store` (`defaultExportDirectory` pattern).
- **Effort:** S · **Impact:** Med
- **Why now:** `getUniqueFilePath` collision handling already exists; naming is the only hardcoded string left in the export flow.

**10. Session / project save (`.clipsend` files)**
- **What:** Save a working session — merge clip list + per-clip trims + export settings — to a JSON project file and reopen to resume.
- **Where:** The merge state is plain JS objects in `app.js`; persist via an IPC handler + the existing `electron-store`/`file-manager` patterns (window-state.js shows the store discipline).
- **Effort:** M · **Impact:** Med-High
- **Why now:** Nothing survives a close today; a session file turns one-off merges into repeatable, tweakable projects.

**11. Custom keyboard shortcuts**
- **What:** Remap transport/shortcut keys from Settings instead of the static modal (`index.html` shortcuts list).
- **Where:** New keymap stored via `electron-store`; the shortcut modal becomes data-driven; keydown dispatch in `app.js`/`control-bar.js` reads the map.
- **Effort:** M · **Impact:** Med
- **Why now:** Shortcuts (I/O/Home/End/`[`/`]`) are hardcoded and the modal is static — a natural power-user upgrade.

**12. Headless CLI mode**
- **What:** `video-compressor.exe --input clip.mkv --trim 1:00-2:30 --size 10 --out clip.mp4` runs the pipeline without UI.
- **Where:** `export-planner.js` is already pure and `encoder.js` is decoupled from IPC — a small CLI entry in `main/main.js` (detect argv) reuses both.
- **Effort:** L · **Impact:** Med (niche: automation, scripting, power users)
- **Why now:** The planning engine is the most tested code in the app and has zero non-IPC surface.

### Developer experience & reliability

**13. Startup sweep of orphaned temp files**
- **What:** On launch, delete `clipsend-*` files in `%TEMP%` older than ~24 h.
- **Where:** `ipc-handlers.js` `will-quit` cleanup exists; add a startup sweep (pattern: `activePreviews`/`getCreatedThumbnails` registration).
- **Effort:** S · **Impact:** Med
- **Why now:** Crashes and forced kills leak temp files today; the prefix-based cleanup pattern is already established.

**14. Disk-space preflight for all exports**
- **What:** Generalize the GIF-only free-space check (changelog Phase 10) to video/MP3 exports.
- **Where:** `encoder.js` / `merger.js` run start, reusing the GIF check's logic from `gif-exporter.js`.
- **Effort:** S · **Impact:** Med
- **Why now:** The check exists but only guards the GIF path; 2-pass + temp segments can exhaust small drives silently.

**15. Integration tests against the real bundled FFmpeg**
- **What:** A golden-arg test suite that runs the actual `bin/ffmpeg.exe` (2-pass libx264, nvenc VBR, AV1, GIF y4m) to catch encoder/arg regressions.
- **Where:** `test/` currently never spawns FFmpeg by design; gate new tests on `bin/` presence and run them in CI where the slim build artifact is fetched (`build.yml`).
- **Effort:** M · **Impact:** High
- **Why now:** Every recent changelog entry is FFmpeg-component fixes; CI fetches the artifact but tests never exercise it.

**16. Renderer tests for `crop-manager.js` (and more)**
- **What:** Unit tests for crop-box math, aspect-ratio locking, and re-center — jsdom-testable like `settings.test.js`/`timeline.test.js`.
- **Where:** `test/renderer/` + `renderer/crop-manager.js`.
- **Effort:** S · **Impact:** Med
- **Why now:** It's the only feature module with zero test coverage.

**17. Diagnostics bundle**
- **What:** One-click "Export diagnostics" producing a zip: app version, settings, updater log, FFmpeg version/encoders, last export stderr.
- **Where:** New IPC handler; `updater.log` and `translateFfmpegError` already collect most of this.
- **Effort:** S · **Impact:** Med
- **Why now:** The feedback dialog exists but users can't attach logs; this would cut support round-trips.

### Integrations

**18. Auto-file GitHub issues from in-app feedback**
- **What:** The feedback dialog's "Create GitHub Issue" currently opens the browser; route submissions through the existing Cloudflare Worker proxy to file an issue directly (worker holds the token).
- **Where:** `serverless/feedback-worker.js` + `submit-feedback` in `ipc-handlers.js`.
- **Effort:** M · **Impact:** Low-Med
- **Why now:** The proxy pattern and the button both exist; the missing link is a worker-side GitHub API call.

**19. Shareable "clip recipes" (export presets as URLs/JSON)**
- **What:** Export a recipe — target platform + codec + crop + speed + watermark + size — as a JSON/URL that anyone can drop in to apply the same settings.
- **Where:** The plan settings object in `app.js` is already serializable; add a copy/apply affordance near Export Settings.
- **Effort:** M-L · **Impact:** High
- **Why now:** Teams and creators share "how to export for X" knowledge constantly; this makes it one click.

### Accessibility & i18n

**20. Light theme**
- **What:** A light mode toggle, persisted in `electron-store`.
- **Where:** Every style already uses CSS variables (`--bg-primary`, `--panel-border`, `--text-muted` in `index.html`/`styles/`); add a `[data-theme="light"]` variable set.
- **Effort:** S · **Impact:** Med
- **Why now:** The theming system is already variable-driven; dark-only is a choice, not a constraint.

**21. i18n foundation**
- **What:** Extract user-facing strings and enable languages beyond `en-US` (`electronLanguages` in package.json).
- **Where:** All renderer strings are hardcoded; `onboarding.js`/`changelog-data.js` are the biggest blocks.
- **Effort:** L · **Impact:** Med
- **Why now:** `electronLanguages: ["en-US"]` is explicit; the app is otherwise locale-ready (no RTL-specific layout).

### Moonshots

**22. Real-time filter preview**
- **What:** Preview speed/crop/watermark applied live (WebCodecs/WebGL on the canvas timeline) before committing to an export.
- **Where:** Today `preview:remux` is a `-c copy` remux — filters are only visible in output. Replacing the `<video>` path for filtered previews is the ambitious version.
- **Effort:** L · **Impact:** High
- **Why now:** The app's preview is deliberately zero-filter today; this is the "wow" upgrade that makes it feel like a real editor.

**23. Import from URL (YouTube/Twitch/Discord clips)**
- **What:** Paste a link to pull a clip directly into Trim/Merge (via yt-dlp or similar), respecting each platform's terms.
- **Where:** New "Import from link" entry alongside `dialog:openFile`; probe flow stays identical once downloaded.
- **Effort:** L · **Impact:** Med (legal/ToS caveats)
- **Why now:** The entire pipeline is file-based and URL import would slot in before probing — but platform terms make this a careful call.

---

## Prioritized shortlist

### Quick wins (small effort, ship soon)

| # | Idea | Effort | Impact | Smallest first slice |
|---|------|--------|--------|----------------------|
| 3 | Platform presets (Slack/Telegram/WhatsApp/X) | S | Med | Add Slack 1 GB preset to `presets.js` + renderer mirror |
| 1 | Image watermark overlay | S | Med-High | Fixed-corner PNG overlay in Trim Mode export (`overlay` filter) |
| 9 | Filename templates | S | Med | `{date}` token in `Merged Video - YYYY-MM-DD` |
| 13 | Startup temp-file sweep | S | Med | Delete `clipsend-*` older than 24 h in `%TEMP%` on launch |
| 14 | Disk-space preflight for all exports | S | Med | Reuse GIF check before `encoder.runEncode` |
| 20 | Light theme | S | Med | `[data-theme="light"]` variable overrides + Settings toggle |
| 16 | `crop-manager.js` tests | S | Med | Aspect-lock + re-center unit tests |
| 2 | Speed control | S→M | High | Ship video-only speed today (`setpts`), add `atempo` next build |

### Strategic bets (bigger, higher impact)

| # | Idea | Effort | Impact |
|---|------|--------|--------|
| 8 | Batch export queue | L | High |
| 10 | Session/project files | M | Med-High |
| 5 | HEVC/H.265 codec option | M | High |
| 4 | WebM export | M | Med |
| 15 | Integration tests vs. real FFmpeg | M | High |
| 19 | Shareable clip recipes | M-L | High |
| 22 | Real-time filter preview | L | High |

### Nice-to-haves (polish & quality)

| # | Idea | Effort | Impact |
|---|------|--------|--------|
| 7 | Undo/redo | M | Med |
| 11 | Custom keyboard shortcuts | M | Med |
| 6 | Per-clip audio-track select in Merge | S-M | Med |
| 17 | Diagnostics bundle | S | Med |
| 18 | Auto-file GitHub issues | M | Low-Med |
| 21 | i18n foundation | L | Med |
| 12 | Headless CLI | L | Med |
| 23 | Import from URL | L | Med |

---

## Notes on constraints

- **Every format/codec/filter idea beyond the current set is gated by `scripts/build-ffmpeg.sh`**: the slim build ships only the encoders/filters listed there, and CI asserts their presence. Watermark (overlay/png) and video-only speed (setpts) work **today** with zero build changes. WebM/HEVC/WebP/subtitles/loudnorm all need a build + CI update first.
- **Windows-only** is a hard constraint (Electron frameless window, PowerShell clipboard, tray). Ideas like a headless CLI or i18n don't change that.
- The project is privacy-minded (feedback goes through a proxy that hides the webhook; no analytics anywhere). Ideas that add telemetry were excluded on purpose.

---

## Update — August 13, 2026 (re-audit of the current tree)

*Re-audited the tree a day after the original brainstorm. Several of the "Quick wins" below have **already shipped**, and the session in between added new surface area (custom dropdowns, themes, undo, speed, filename templates, an a11y font). Status of the original list, then a fresh idea menu grounded in the current code.*

### Status of the August 12 list

| # | Idea | Status | Where it landed |
|---|------|--------|-----------------|
| 2 | Playback speed (0.5×–3×) | ✅ Shipped | `setpts` + `atempo` (atempo added to `scripts/build-ffmpeg.sh`), runtime-gated via the capability map; transport-bar dropdown; plan math in `export-planner.js` |
| 7 | Undo / redo | ✅ Shipped | `renderer/utils/undo-manager.js` (50-step), wired to trims, multi-trim segments, crop, merge ops; `Ctrl+Z`/`Ctrl+Y` in the shortcuts modal |
| 9 | Filename templates | ✅ Shipped | `main/filename-template.js` + tokens in the Settings → Filenames section |
| 13 | Startup temp-file sweep | ✅ Shipped | `sweepOrphanedTempFiles()` in `ipc-handlers.js` (24 h age gate) |
| 20 | Light theme | ✅ Shipped | `:root[data-theme="light"]` variable set + theme dropdown; `theme-fade.js` crossfade |
| 3 | Platform presets (Slack/Telegram/…) | ❌ Open | `presets.js` is still Discord-only |
| 1 | Watermark overlay | ❌ Open | `overlay`/`png` filters still bundled but unused |
| 14 | Disk-space preflight (all exports) | ❌ Open | Still GIF-only (`gif-exporter.js`) |
| 16 | `crop-manager.js` tests | ❌ Open | Still the only feature module with no test file |
| 8 | Batch export queue | ❌ Open | — |
| 10 | Session/project files | ❌ Open | — |
| 5 | HEVC / 4 | WebM | ❌ Open | Gated on `build-ffmpeg.sh` additions |
| 15 | FFmpeg integration tests | ❌ Open | — |
| 19 | Clip recipes | ❌ Open | — |
| 22 | Real-time filter preview | ❌ Open | — |

*Also shipped since:* custom dropdowns everywhere (`renderer/utils/dropdown.js`), OpenDyslexic accessibility font (Settings → Appearance), and the settings modal restructured into labeled sections.

### Fresh gaps found in this re-audit

1. **Merge exports ignore playback speed.** The knob lives in the trim transport only — `app.js` line ~2357 explicitly comments "merge EXPORTS stay at normal speed". `setpts`/`atempo` are already bundled and the planner already computes speed-adjusted budgets for trim.
2. **No recent-files.** Nothing remembers what you opened; every session starts from Browse… or drag-drop.
3. **Waveform cache is memory-only.** `waveform-service.js` has a bounded LRU (50 entries / 5 MB) — reopening the same file recomputes peaks every session.
4. **Merge has no copy-to-clipboard.** `clipboard:copyFile` (PowerShell `Set-Clipboard`) exists and the README advertises it for Trim Mode only.
5. **Dev preview pages are broken.** `transport-preview.html`, `settings-preview.html`, `select-preview.html`, `theme-fade-preview.html` all `<link>` to `renderer/styles/index.css`, which 404s on the preview server (root-files-only) — they render unstyled.
6. **Shortcuts modal is still static** (custom keymap open); **crop-manager untested**; **disk preflight GIF-only** (unchanged from Aug 12).

### Fresh idea menu

**1. Recent files**
- **What:** "Open recent" list in the Trim sidebar (and Add Clips in Merge) showing the last ~10 opened files with full paths.
- **Where:** The custom dropdown (`dropdown.js`) is a ready-made picker; store paths via `electron-store` (`defaultExportDirectory` pattern); loading a path reuses the existing `dialog:openFile` probe flow.
- **Effort:** S · **Impact:** Med — the highest-frequency action in the app is re-opening the file you just had.

**2. Watermark / logo overlay** *(carried from Aug 12, still open)*
- **What:** PNG overlay with corner position, opacity, size, in trim + merge exports.
- **Where:** `export-planner.js` `buildPassArgs` `-vf` chain (`overlay=…:format=rgba`); `overlay` + `png` decode are already in the slim build. **Zero FFmpeg build changes.**
- **Effort:** S · **Impact:** Med-High.

**3. Merge export speed**
- **What:** Let the existing speed knob apply to merge exports too (it already affects merge *preview* via `playbackRate`).
- **Where:** `merger.js` concat/re-encode fallback + trim pre-encode args gain the same `setpts`/`atempo` treatment `export-planner.js` already computes for trim; gate on the same runtime `atempo` capability check.
- **Effort:** S-M · **Impact:** Med — closes a silent inconsistency (knob says 2×, merged file comes out 1×).

**4. Copy merged file to clipboard**
- **What:** After a merge export, offer the same "Copy to Clipboard" the trim flow has.
- **Where:** Reuse `clipboard:copyFile` IPC + the trim `export-flow.js` copy button pattern.
- **Effort:** S · **Impact:** Med.

**5. Platform presets** *(carried, still open)*
- **What:** Slack (1 GB), Telegram (2 GB), WhatsApp (2 GB), X (512 MB) + vertical bundles (9:16 + size) in `presets.js` + renderer mirror.
- **Effort:** S · **Impact:** Med.

**6. Persistent waveform cache**
- **What:** Cache waveform peaks on disk (userData) keyed by path + size + mtime, so reopening a file is instant instead of recomputing.
- **Where:** `waveform-service.js` LRU (memory) + `waveform-worker.js`; the LRU keying (`filePath_trackIndex_numPoints`) extends naturally to a disk tier.
- **Effort:** M · **Impact:** Med-High — the biggest repeated-cost in the app's startup/load path.

**7. Clip recipes / export presets** *(carried, still open)*
- **What:** Save a named preset — platform + codec + crop + speed + format + size — and apply/share as JSON.
- **Where:** Settings modal now has labeled sections (natural home for "Presets"); the plan settings object in `app.js` is already serializable.
- **Effort:** M · **Impact:** High.

**8. Session / project files** *(carried, still open)*
- **What:** Save/load a `.clipsend` session (merge clip list + per-clip trims + export settings).
- **Where:** `captureTrimState`/`captureMergeState` already snapshot exactly this for undo — reuse them for serialization.
- **Effort:** M · **Impact:** Med-High.

**9. High-contrast theme**
- **What:** A third theme (dark/light/high-contrast) for visibility; themes are already pure `[data-theme]` variable sets, and the CSS already handles `prefers-reduced-transparency`.
- **Effort:** S · **Impact:** Med — continues the a11y thread (OpenDyslexic) with minimal machinery.

**10. Auto "best settings" recommendation**
- **What:** After probing, recommend codec/res/size from content analysis (resolution, duration, motion proxies) and prefill the plan, with an inline "why".
- **Where:** `probe-service.js` mediaInfo + `export-planner.js` decision logic (already deterministic) + the existing plan warnings UI.
- **Effort:** M · **Impact:** Med-High — turns expert bitrate knowledge into a one-click default.

**11. Disk-space preflight for all exports** *(carried)* — generalize the GIF-only check to video/MP3 (2-pass + temp segments can exhaust a small drive). **S / Med.**

**12. `crop-manager.js` tests** *(carried)* — aspect-lock + re-center unit tests; the only untested feature module. **S / Med.**

**13. FFmpeg integration tests** *(carried)* — golden-arg runs against the real `bin/ffmpeg.exe` in CI. **M / High.**

**14. Fix the dev preview pages**
- **What:** Make `transport-preview.html` / `settings-preview.html` / `select-preview.html` / `theme-fade-preview.html` self-contained (inline the app CSS or copy it next to them) so the Preview tab shows the real styling.
- **Where:** Root-level dev files; the preview server only serves root files.
- **Effort:** S · **Impact:** Low-Med (DX) — I hit this repeatedly during the transport/settings/dropdown work.

**15. Batch export queue** *(carried)* — L / High. **16. Custom shortcuts** *(carried)* — M / Med. **17. Diagnostics bundle** *(carried)* — S / Med. **18. Auto-file GitHub issues** *(carried)* — M / Low-Med. **19. i18n** *(carried)* — L / Med. **20. Headless CLI** *(carried)* — L / Med. **21. Import from URL** *(carried, ToS caveats)* — L / Med. **22. Real-time filter preview** *(carried)* — L / High.

### Updated shortlist

**Quick wins (ship this week)**

| # | Idea | Effort | Impact | Smallest first slice |
|---|------|--------|--------|----------------------|
| 1 | Recent files | S | Med | Persist last file path; "Reopen" button in Trim sidebar |
| 2 | Watermark overlay | S | Med-High | Fixed-corner PNG in trim export (`overlay` filter) |
| 3 | Merge export speed | S-M | Med | Apply speed filters in merge re-encode path |
| 4 | Copy merged file to clipboard | S | Med | Reuse `clipboard:copyFile` after merge success |
| 5 | Platform presets | S | Med | Add Slack 1 GB to `presets.js` + mirror |
| 9 | High-contrast theme | S | Med | `[data-theme="hc"]` variable set + dropdown entry |
| 11 | Disk preflight (all exports) | S | Med | Reuse GIF check before `encoder.runEncode` |
| 12 | `crop-manager.js` tests | S | Med | Aspect-lock + re-center unit tests |
| 14 | Fix dev preview pages | S | Low-Med | Inline app CSS into the four preview pages |

**Strategic bets**

| # | Idea | Effort | Impact |
|---|------|--------|--------|
| 6 | Persistent waveform cache | M | Med-High |
| 7 | Clip recipes / export presets | M | High |
| 8 | Session/project files | M | Med-High |
| 10 | Auto best-settings recommendation | M | Med-High |
| 13 | FFmpeg integration tests | M | High |
| 15 | Batch export queue | L | High |
| 22 | Real-time filter preview | L | High |

**Nice-to-haves**

| # | Idea | Effort | Impact |
|---|------|--------|--------|
| 16 | Custom keyboard shortcuts | M | Med |
| 17 | Diagnostics bundle | S | Med |
| 18 | Auto-file GitHub issues | M | Low-Med |
| 19 | i18n foundation | L | Med |
| 20 | Headless CLI | L | Med |
| 21 | Import from URL | L | Med |

### Constraints (unchanged)

- Format/codec/filter ideas beyond the current set are gated by `scripts/build-ffmpeg.sh` (slim build + CI assertions). Watermark, merge-speed, recent-files, and the themes work **today** with zero build changes.
- Windows-only is a hard constraint; no telemetry ideas (privacy-minded, proxy-backed feedback).

---

# Post-#29 follow-up menu

*December 4, 2026. Grounded in the code after PR #29 merged (`50ce312`). The older menu above is kept for history; some of its entries have since shipped (watermark, speed, recent files, undo, WebM, platform presets).*

## Project brief, refreshed

ClipSend is still a Windows Electron app for trimming, merging, and size-capping clips for Discord and similar targets. The renderer is vanilla ESM on a canvas timeline; the main process is CJS over IPC; the slim FFmpeg build is a deliberate constraint. PR #29 added Remove Dead Air, display fitting, metadata stripping, and the power-save hold. The review pass also made audio timing real for Remove Dead Air and Tighten, raised dead-air analysis to 20 points per second, and closed the export/undo races.

The remaining weak spots worth attacking:

1. Remove Dead Air still applies immediately. The user sees a toast after their trim has been replaced, not a review of the gaps first.
2. The detector uses one fixed floor (0.02) and one fixed gap length (0.8s). Quiet recordings, noisy rooms, and fast conversation all get the same answer.
3. Cuts land on 50ms analysis buckets with no padding or fade. A cut can sit right against a consonant or produce a hard audio edge.
4. A track whose stream duration is missing makes both audio actions refuse. The decoded waveform already contains enough information to recover that duration.
5. Remove Dead Air is unavailable for MP3 and merge-mode clips, two places where podcast-style cleanup is most useful.
6. CI still downloads the FFmpeg/Gifski binaries on a cold cache; the last Windows run failed in that download step before tests started.

## New ideas, ranked by value

### 1. Review gaps before applying (S-M, High)
- **What:** After the scan, dim the proposed gaps on the timeline and show `N gaps, X seconds` with Apply and Cancel. Applying is still one click, but it is an informed click.
- **Where:** `renderer/app.js` Remove Dead Air handler, `renderer/timeline.js` overlay drawing, existing modal/toast utilities.
- **Why:** The current action replaces the trim immediately. A preview turns a trust-sensitive destructive edit into a reviewable one, and gives the timeline a useful job beyond drawing the trim.
- **Smallest slice:** Draw the gaps, show a toast-style confirm bar with Apply and Cancel; no new modal.

### 2. Pad cuts and add short audio fades (S-M, High)
- **What:** Keep 50-100ms of room tone around each gap and fade audio over roughly 10ms at segment edges. The exported joins stop sounding clipped.
- **Where:** `main/silence-service.js` segment boundaries, plus a short `afade`/volume ramp in `main/export-planner.js` argument building if the fade is baked in.
- **Why:** Bucket-edge cuts are exact but not musical. Padding is a small change with an audible quality win, especially on speech.
- **Smallest slice:** Add a `paddingSec` option to `detectDeadAirSegments`; leave fades for a second slice.

### 3. Adaptive noise floor and threshold presets (M, High)
- **What:** Estimate the room tone from the quietest part of the waveform and offer presets such as Natural pauses, Podcast, and Aggressive. Expose the 0.8s minimum as a setting.
- **Where:** `main/silence-service.js` pure detector, settings persistence in `main/store.js`, audio panel in `renderer/index.html`.
- **Why:** A fixed -34 dBFS floor works for close-mic recordings and fails for quiet interviews or rooms with fan noise. This is the difference between a demo and a tool people trust on their own files.
- **Smallest slice:** Percentile-based threshold with the existing fixed default; presets after the behavior is measurable.

### 4. Per-clip dead air in Merge Mode (L, High)
- **What:** Offer Remove Dead Air on each merge clip, not only on a single trim, and keep the merged output as one file.
- **Where:** Merge clip list in `renderer/app.js`, per-clip trims passed to `main/merger.js`, and the existing multi-trim segment application.
- **Why:** A podcast or stream-highlight merge is the natural next user after single-clip cleanup, and every clip currently needs manual trimming.

### 5. One-file MP3 after dead-air removal (M-L, High)
- **What:** Add an audio concat path so MP3 exports can remove gaps and still produce one file instead of one MP3 per surviving segment.
- **Where:** `main/merger.js` already concatenates video; a small audio-only concat path can reuse the segment temp files, or the planner can emit a single filter graph with `aselect`/`atrim`.
- **Why:** Remove Dead Air is disabled for MP3 today because the export mode is always separate. Podcast users are the obvious audience for silence removal.

### 6. Derive missing stream duration from the waveform (M, Med-High)
- **What:** When ffprobe omits `duration`, use the decoded sample count to recover it instead of refusing Remove Dead Air and Tighten.
- **Where:** `main/waveform-service.js` / `main/waveform-worker.js` return duration metadata alongside peaks, then `main/silence-service.js` uses it when the probe field is absent.
- **Why:** Safe refusal was the right review fix, but it makes the feature unavailable for otherwise playable files. The decoder already knows the answer.

### 7. Analyze only the selected In/Out range (M, Med)
- **What:** Extract and analyze the current trim window at the fixed 20 points per second instead of decoding the whole file and sampling the range from it.
- **Where:** `main/waveform-service.js` extraction args, `main/silence-service.js` `detectDeadAir`, and the worker cache key.
- **Why:** A 20-second selection inside a two-hour recording currently pays for the whole track and can hit the 500k point cap. The selected range is the only part that matters.

### 8. Real delayed-audio regression test (S-M, Med-High)
- **What:** In CI, generate a short clip whose audio starts late and whose waveform has a known silent lead, run the real probe and detector, and assert that the first audible sample survives.
- **Where:** `test/pipeline.integration.test.js` or a new integration suite; skip loudly when bundled binaries are absent, matching the existing policy.
- **Why:** The unit tests mock the waveform and probe. This is the exact class of bug that reached review, and only a real fixture proves the plumbing end to end.

### 9. Waveform display alignment (S, Med, implemented)
- **What:** Draw the selected track at its real start and duration instead of stretching it across the clip.
- **Where:** `renderer/utils/waveform.js`, `renderer/app.js` `loadWaveform`, timeline peak drawing.
- **Why:** The cuts are now timing-correct, but a late track still looked full-length on the timeline. The display should not contradict the edit.

### 10. CI binary cache (S, Med, implemented)
- **What:** Cache `bin/` for the slim FFmpeg and Gifski download steps in both CI and release workflows, keyed by the exact FFmpeg artifact id and the pinned Gifski version.
- **Where:** `.github/workflows/build.yml`, `.github/workflows/release.yml`.
- **Why:** The last Windows run failed in the download step before tests started. A cache removes a network dependency from every normal run.

### 11. Scan progress and cancel (S-M, Med)
- **What:** Show progress while a long waveform is decoded and let the user cancel without waiting for the button to come back.
- **Where:** `main/waveform-worker.js` progress messages, `main/ipc-handlers.js` `trim:detectDeadAir`, renderer button state.
- **Why:** A long recording currently looks frozen; the action is already a background job, so exposing its state is mostly plumbing.

### 12. One-click undo in the result toast (S, Low-Med)
- **What:** Add an Undo action to the toast after Remove Dead Air or Tighten.
- **Where:** `renderer/utils/toast.js` is text-only today, so this needs either an action API or a small confirm bar; the edit handlers already push snapshots.
- **Why:** Ctrl+Z works, but the moment after a destructive edit is exactly when a visible recovery affordance matters.

### 13. Remember the last dead-air settings (S, Low-Med)
- **What:** Persist threshold, padding, and minimum gap once those settings exist.
- **Where:** `electron-store` settings and the audio panel.
- **Why:** Users who tune the detector should not retune it on every launch.

### 14. Batch cleanup across loaded clips (L, Med)
- **What:** Run Remove Dead Air on every clip in a merge or a queued batch and report per-clip savings.
- **Where:** Merge queue and the existing per-clip trim model.
- **Why:** The natural extension of per-clip dead air once the single-clip workflow is reviewable.

### 15. Loudness leveling for exports (M, Med)
- **What:** Normalize speech to a target LUFS before export, with a simple on/off setting.
- **Where:** `main/export-planner.js` audio filter chain; the slim FFmpeg build needs the required filter enabled and asserted.
- **Why:** Removing silence changes the average level of a clip; leveling makes the result sound intentional across sources. This is a separate quality feature, not part of gap detection.

## Ranking at a glance

| Rank | Follow-up | Effort | Impact | Status |
|------|-----------|--------|--------|--------|
| 1 | Review gaps before applying | S-M | High | Next |
| 2 | Pad cuts and add short fades | S-M | High | Next |
| 3 | Adaptive floor and threshold presets | M | High | Next |
| 4 | Per-clip dead air in Merge Mode | L | High | Later |
| 5 | One-file MP3 after dead-air removal | M-L | High | Later |
| 6 | Missing-duration fallback from waveform | M | Med-High | Next |
| 7 | Analyze only the selected range | M | Med | Later |
| 8 | Real delayed-audio regression test | S-M | Med-High | Next |
| 9 | Waveform display alignment | S | Med | Implemented |
| 10 | CI binary cache | S | Med | Implemented |
| 11 | Scan progress and cancel | S-M | Med | Later |
| 12 | Undo action in the result toast | S | Low-Med | Later |
| 13 | Remember dead-air settings | S | Low-Med | After settings exist |
| 14 | Batch cleanup across clips | L | Med | Later |
| 15 | Loudness leveling | M | Med | Later |

## Why this pass started at #9 and #10

The merge itself was the gate. After that, waveform alignment and the CI cache were the two contained fixes with an immediate, verifiable payoff: one removes a false timeline picture, the other removes a network flake from every run. Reviewing gaps (#1) changes a destructive editing flow and needs its own interaction pass; padding (#2) changes detector output and deserves its own tests. They are next, not skipped by accident.

## Pick for the next slice

Review gaps before applying is the highest-value next move. It makes the feature trustworthy before adding more aggressive detection, and it gives the timeline a place to show what the analyzer found. Cut padding is the best companion because it improves the result of every removal without changing the review UI.

---
# Post-v2.5.1 follow-up menu

*December 5, 2026. Grounded in the v2.5.1 tree at `6772cac` and the release audit. This section keeps the older menus for history. It does not repeat ideas that already shipped: platform presets, image watermark, playback speed, recent files, undo/redo, WebM, dead-air review and padding, persistent waveform cache, disk-space preflight, and single-file MP3 joins are in the app.*

## Where the product is now

ClipSend already does the core job well: load a clip, set In and Out, pick a size target, export, and paste the file into Discord. The last two releases fixed audio timing, waveform alignment, dead-air handling, and the transport layout. The next work should protect the quality of the output and remove the friction that remains around the edit.

Five gaps stand out in the current tree:

1. **HDR and 10-bit media are not understood.** `probe-service.js` reads codec, size, and frame rate, but not color transfer, primaries, or bit depth. `export-planner.js` always writes `-pix_fmt yuv420p`, and the merge path does the same. A phone or console HDR clip can therefore come out washed out or clipped without any warning.
2. **Merge has no audio track picker.** The trimmed and re-encoded paths force `0:a:0?` and `[i:a:0]`; the lossless concat path uses FFmpeg's default selection and does not choose a track explicitly. In an OBS recording with game audio on one track and the microphone on another, the track the user wanted can be the one that is dropped.
3. **The last mile stops at Copy.** The export modal offers Copy to Clipboard and Open Folder, but the finished file cannot be dragged into Discord or Explorer. Electron already has the native drag API.
4. **Merge sessions are not persisted.** A single trim is remembered through Open Recent, but a merge clip list and its trims disappear on Quit or a crash. Closing the window hides to the tray, so an ordinary close is safe; the loss happens when the app really exits.
5. **Every trim re-encodes.** The merge path has a lossless stream-copy fast path. Trim mode does not. A quick cut of an already-small clip still pays the encode time and a generation of quality loss.

## How this list is ranked

Ranked by user impact first, then by how often the moment occurs, then by fit with ClipSend's promise of a share-ready file. Uncertain payoffs sit lower even when their upside is high. Effort is listed but does not move an item up the list. **New** means the idea was not in the earlier menus. **Carried** means it was discussed before and is still open.

## Ranked at a glance

| Rank | Follow-up | Status | Effort | Impact | Build gate | One-line pitch |
|---|---|---|---|---|---|---|
| 1 | HDR detection and tone mapping | New | M-L | High | Yes | Stop HDR clips from exporting with flat or clipped colors. |
| 2 | Per-clip audio track picker in Merge | Carried | S-M | High | No | Choose the game or mic track for each clip instead of relying on track 0. |
| 3 | Drag the finished clip into Discord | New | S-M | Med-High | No | Move the exported file straight into chat or Explorer. |
| 4 | Merge session autosave and recovery | Carried | M-L | Med-High | No | Restore a multi-clip edit after Quit or a crash. |
| 5 | One trim, several size targets | New | S-M | Med-High | No | Re-export the same edit at another size without redoing the trim. |
| 6 | Open with ClipSend, Send To, and paste | New | S-M | Med | No | Start from the file in Windows instead of Browse. |
| 7 | Batch export queue | Carried | L | High for bulk | No | Queue many files or jobs and walk away. |
| 8 | Installer and update smoke test | New | M / L | Med-High | No | Install and update the shipped build before users do. |
| 9 | Audio-only input | New | M | Med-High | No | Trim and clean MP3, M4A, or WAV with the same tools. |
| 10 | HEVC export option | Carried | M | Med-High | Yes | Smaller files than H.264 with wider playback than AV1, if the target supports it. |
| 11 | OBS replay buffer handoff | New | L | High for streamers | No | Load the newest replay without hunting for the file. |
| 12 | Fast lossless trim | New | M | Med | No | Cut at keyframes with no re-encode when the clip already fits. |
| 13 | Loudness matching for merges | Carried | M | Med | No | Stop volume jumps between joined clips. |
| 14 | Curated release notes automation | New | S | Med | No | Keep GitHub release notes as useful as the in-app changelog. |
| 15 | Auto-highlight scan | New | L | High but uncertain | Partial | Propose the best moments from a long recording. |
| 16 | Text watermark | New | S-M | Med | No | Put a handle on a clip without a logo file. |
| 17 | Clip recipes | Carried | M | Med | No | Save and share a full export style. |
| 18 | Long-scan progress and range analysis | Carried | S-M / M | Med | No | Keep long recordings responsive and analyze only the selected range. |

*Build gate: Yes means the full idea needs a new FFmpeg build. Partial means part of it can ship with the current build, but the rest cannot.*

## Ranked follow-ups

### 1. HDR detection and tone mapping

- **Status:** New
- **What:** Detect HDR10, HLG, and Dolby Vision sources. Tone-map HDR10 and HLG to SDR Rec.709 by default. Treat Dolby Vision separately: profile 5 needs a dedicated conversion, so start with a clear warning rather than pretending a generic tone-map is enough.
- **Where:** `main/probe-service.js` needs `color_transfer`, `color_primaries`, `color_space`, and bit depth. `main/export-planner.js` and `main/merger.js` need a color-management branch before the `yuv420p` conversion. `scripts/build-ffmpeg.sh` needs `zscale`, `tonemap`, and the libzimg dependency for the HDR10/HLG fix. The warning belongs in `renderer/export-flow.js`.
- **Effort:** M-L
- **Impact:** High
- **Why now:** HDR capture is normal on phones and current consoles. The app promises a file that looks right when it is posted. A successful encode with wrong colors breaks that promise more badly than a failed encode, because the user only finds out after uploading.
- **Smallest first slice:** Detect HDR10, HLG, and Dolby Vision and add a warning that names the source and explains what the export will do. That ships without a new FFmpeg build.
- **Full slice:** Tone-map HDR10 and HLG, keep Dolby Vision on the warning path until a dedicated conversion exists, and add a pixel-level test against a small HDR fixture.
- **Watch out for:** HDR to SDR is not a simple `format` change. Test skin tones, highlights, and a known color chart, not just whether FFmpeg exits zero.

### 2. Per-clip audio track picker in Merge

- **Status:** Carried from the earlier menu, still open
- **What:** Give every merge clip its own audio track dropdown, plus a per-clip mute. Default to track 0 so existing projects behave the same.
- **Where:** The merge clip list in `renderer/app.js`, the clip probe in `merger.js` (it currently keeps only the first audio stream's codec and sample rate), `_trimClipToTempFile` (`0:a:0?`), and `_runConcatFilter` (`[i:a:0]`). The lossless concat path, `_runConcatDemuxer`, has no explicit audio map at all, so it follows FFmpeg's default. The compatibility check must compare the chosen track, not always track 0.
- **Effort:** S-M
- **Impact:** High
- **Why now:** Multi-track recordings are common in OBS workflows. A clip with game audio on track 1 and voice on track 2 currently merges with the wrong one, or with silence, and the only workaround is an external remux.
- **Smallest first slice:** One dropdown per clip that maps the chosen ordinal through the trim and concat paths. Keep the value in the undo snapshot and the future session file.
- **Later:** A small mixer for game plus mic, with separate levels. That needs an `amix` filter that the slim build does not ship today.

### 3. Drag the finished clip into Discord

- **Status:** New
- **What:** Make the exported file draggable from the Export Complete modal straight into Discord, Slack, or Explorer. Keep Copy to Clipboard as the keyboard-friendly option.
- **Where:** `renderer/index.html` export modal, `preload.js`, a new `shell:startDrag` handler in `main/ipc-handlers.js`, and `webContents.startDrag({ file, icon })` in the main process. The app icon is enough for the drag image; a thumbnail can come later.
- **Effort:** S-M
- **Impact:** Med-High
- **Why now:** Copy and paste is the current last mile. Native drag removes a step, works with apps that ignore the clipboard file format, and matches how people move files in Windows.
- **Smallest first slice:** A draggable file chip in the modal, using the app icon. Do not change the existing Copy button.
- **Watch out for:** The drag has to start from a real user gesture. Do not build it as a click that begins a drag after an IPC round trip.

### 4. Merge session autosave and recovery

- **Status:** Carried, with a smaller first slice
- **What:** Save the merge clip list, per-clip trims, kept ranges, selected audio, and export settings after each change. On launch, offer to restore the last merge after a Quit or a crash.
- **Where:** `captureMergeState` in `renderer/app.js` currently captures only `clips`, `currentClipIndex`, and `watermark`. It is the starting point, not the finished snapshot: export settings, format, resolution, preset, speed, volume, and any future per-clip audio selection all need to be added. Crop is trim-only and is not part of the merge snapshot. Store the result under `userData` through `electron-store` or a small JSON file. Re-probe the clip paths on restore and drop missing files with a plain message. A full `.clipsend` project file can wait.
- **Effort:** M-L for a complete restore
- **Impact:** Med-High
- **Why now:** Setting up a multi-clip merge takes real time. Quit from the tray, Windows shutdown, or a crash currently loses all of it. Single-file state already survives through Open Recent, so merge state is the odd one out.
- **Smallest first slice:** Autosave the clip list and trims, then offer a "Restore last merge" prompt. Add the rest of the settings once the recovery path is proven.

### 5. One trim, several size targets

- **Status:** New
- **What:** After a successful export, offer "Export another size" without losing the trim. The next step is a short target list for the current trim, so one edit can produce 20 MB and 50 MB versions without a second setup.
- **Where:** The Export Complete modal in `renderer/app.js`, the export loop in `renderer/export-runner.js`, and a small queue around the existing `encoder` and `merger` singletons in `main/ipc-handlers.js`. The planner is already pure, so each target is just another plan.
- **Effort:** S-M for the first slice, M for the queue
- **Impact:** Med-High
- **Why now:** The same clip often goes to a free server, a boosted server, and a friend's Nitro DM. Today that means closing the modal, changing the preset, and exporting again. The app already remembers the edit, so the repeat work is pure friction.
- **Smallest first slice:** A button on the completion modal that reopens target selection with the current trim and settings intact.
- **Boundary with #7:** This idea owns the one-click repeat for the current trim. The multi-file and multi-job queue belongs to the batch queue.

### 6. Open with ClipSend, Send To, and paste a file

- **Status:** New
- **What:** Make ClipSend a normal Windows destination: register common video extensions, handle a file path passed on launch, route a second launch into the existing window, and accept Ctrl+V when Explorer has a file on the clipboard.
- **Where:** `build.fileAssociations` in `package.json`, `process.argv` and `second-instance` in `main/main.js`, a renderer event that loads the incoming path, and a clipboard file reader that reuses the PowerShell approach already used by `clipboard:copyFile`.
- **Effort:** S-M
- **Impact:** Med
- **Why now:** The app already enforces a single instance, but the second launch only focuses the window and ignores the file. There are no file associations. Opening a clip still starts with Browse or drag, even when Windows already knows which file the user means.
- **Smallest first slice:** Open with for MP4, MKV, MOV, AVI, and WebM, plus routing the path from a second instance.
- **Watch out for:** File associations are a per-user install choice. Do not make ClipSend the default handler silently.

### 7. Batch export queue

- **Status:** Carried, still open
- **What:** Queue several files or several jobs, show per-job progress, allow cancel, and keep working in the tray while the queue runs.
- **Where:** A small queue manager around the `encoder` and `merger` singletons in `main/ipc-handlers.js`. Reuse the existing throttled progress, taskbar, notification, and power-save helpers. The renderer needs a compact queue panel rather than a second export screen.
- **Effort:** L
- **Impact:** High for bulk users
- **Why now:** Multi-segment exports already run sequentially, and the app already survives in the tray. A visible queue turns a one-clip tool into a batch prep tool without changing the encode pipeline.
- **Boundary with #5:** This owns multiple files and a general job queue. The current-trim target list belongs to #5.
- **Smallest first slice:** Queue multiple jobs for the current clip once the one-click repeat exists.

### 8. Installer and update smoke test

- **Status:** New
- **What:** In CI, install the built app silently, launch it, check the version, and run one tiny real export. Add a second job that installs the previous release, updates to the new one, and verifies the relaunch.
- **Where:** `.github/workflows/release.yml`, a new PowerShell script, and the existing FFmpeg fetch action. The sample clip can be generated in the job, so no fixture has to be checked in.
- **Effort:** M for install, launch, and version check; L for the full update and relaunch test
- **Impact:** Med-High
- **Why now:** The release workflow builds and uploads the installer, but never installs it. v2.5.1 shipped without the packaged app or the live update path being exercised. Packaging, `app.asar` binary paths, and update metadata are exactly the failures that unit tests cannot see.
- **Smallest first slice:** Silent install, launch, and version check. Add the tiny export once the launch check is stable.

### 9. Audio-only input

- **Status:** New
- **What:** Accept MP3, M4A, WAV, and OGG files in Trim Mode. Show a waveform instead of video, keep Tighten and Remove Dead Air, and export MP3. Merge can follow later through the existing audio concat path.
- **Where:** `main/probe-service.js` currently throws `No video stream found`. It needs an audio-only media shape with duration and tracks. `main/file-manager.js` needs audio extensions. The preview path needs a branch too: `preview:remux` in `main/ipc-handlers.js` maps `0:v:0` today, and `loadPreviewRemux` in `renderer/app.js` expects that file. `merger.concatAudio` already joins encoded MP3 spans.
- **Effort:** M
- **Impact:** Med-High for podcast and streamer users
- **Why now:** The app already has the hard parts: waveform analysis, dead-air detection, MP3 export, and single-file MP3 joins. The only thing stopping an audio clip is the video guard at the front door.
- **Smallest first slice:** One audio file, trim and dead-air cleanup, MP3 export. No merge, no thumbnails.
- **Watch out for:** The timeline, crop, resolution, and video estimate paths all assume a video stream. Hide them rather than feeding them zero dimensions.

### 10. HEVC export option

- **Status:** Carried from the earlier menu, still open
- **What:** Add H.265/HEVC as a third codec option alongside H.264 and AV1. It sits between them on quality per MB and plays on more devices than AV1, but platform playback is the gate, not the encoder.
- **Where:** `main/encoder-profiles.js` needs `libx265`, `hevc_nvenc`, `hevc_qsv`, and `hevc_amf` profiles. `scripts/build-ffmpeg.sh` needs those encoders in `ENCODERS` and the matching capability assertions. The renderer codec picker and `main/export-planner.js` container rules need the new value. HEVC decode is already in the build.
- **Effort:** M
- **Impact:** Med-High, with playback risk
- **Why now:** The app currently jumps from H.264 to AV1. HEVC is the middle rung for smaller files on hardware that supports it, and the build already decodes HEVC sources.
- **Smallest first slice:** CPU `libx265` in MP4 only, with a clear compatibility warning. Add hardware encoders after the output is verified in Discord and the other presets.
- **Watch out for:** Discord and browser playback of HEVC is inconsistent. Do not make it the default or promise universal playback. Test the actual share targets before shipping it.

### 11. OBS replay buffer handoff

- **Status:** New, strategic bet
- **What:** Point ClipSend at the OBS replay buffer folder, or connect to OBS over its local WebSocket, and load the newest replay automatically when it appears. An optional global hotkey can trigger the replay save and open the clip.
- **Where:** A new main-process watcher or local WebSocket client, a Settings section, and the existing `dialog:openSpecificFile` load path. The core editor does not need to change.
- **Effort:** L
- **Impact:** High for streamers
- **Why now:** A common ClipSend workflow captures gameplay in OBS. Finding the replay file is the step before every trim. Removing that step is a bigger workflow win than another export option.
- **Smallest first slice:** Watch folder plus "load newest clip" prompt. No OBS connection, no hotkey.
- **Watch out for:** Keep it local and optional. Wait for the new file's size and timestamp to settle before probing, or a partial replay can be loaded. Do not add a cloud dependency or an OBS requirement.

### 12. Fast lossless trim

- **Status:** New
- **What:** Add a "Fast cut" mode that stream-copies video and audio at keyframes instead of re-encoding. Label the tradeoff: the cut lands on the nearest keyframe, not the exact frame. Disable it when a filter, crop, watermark, speed change, or size target needs a real encode, and only allow stream copy when the source codec is legal in the chosen container (H.264/AAC or AV1/AAC in MP4, AV1/Opus or VP9/Opus in WebM).
- **Where:** A new mode in `main/export-planner.js` and a stream-copy branch in `main/encoder.js`. The merge path already uses `-c copy`; this is the trim equivalent.
- **Effort:** M
- **Impact:** Med
- **Why now:** Every trim currently re-encodes. For a clip that already fits, that costs time and a generation of quality for no size benefit. Keep the size-capped path as the default; offer this as an advanced choice.
- **Smallest first slice:** Copy video and audio with a clear keyframe-accuracy warning. No exact-cut emulation.

### 13. Loudness matching for merges

- **Status:** Carried, narrower framing
- **What:** Measure each merge clip's level and apply a gain so the joined clips do not jump in volume. Start with one common target, with an on/off setting. Attenuate only, or cap any boost and check peaks; the slim build has no limiter.
- **Where:** `main/merger.js` already re-encodes trimmed clips and can apply the existing `volume` filter. Decode a short PCM sample with FFmpeg through the same `s16le` pipe the waveform worker uses, or extend the waveform payload to return RMS. The slim build has no `volumedetect` or `loudnorm` filter, so a full LUFS target can wait for a build change.
- **Effort:** M
- **Impact:** Med
- **Why now:** Merges combine clips from different games, mics, and recording sessions. Per-clip trims are already re-encoded, so this is the natural place to even out the result.
- **Smallest first slice:** Peak or RMS matching on the clips that are already being re-encoded.

### 14. Curated release notes automation

- **Status:** New
- **What:** Generate the GitHub release body from the latest `renderer/changelog-data.js` entry, or from a small release-notes file, instead of relying on auto-generated PR titles.
- **Where:** `.github/workflows/release.yml` currently sets `generate_release_notes: true`. Add a script that extracts the latest entry and pass it through `body_path`.
- **Effort:** S
- **Impact:** Med
- **Why now:** The v2.5.1 release body had to be fixed by hand after publication. Without this, the next release returns to a bare PR title while the in-app changelog says something useful.

## Later and optional

These are worth keeping on the list, but they are below the first release-sized slice.

- **15. Auto-highlight scan (New, L, High but uncertain).** Scan a long recording for loud moments or scene changes and propose 20 to 40 second candidates on the timeline. The first version can rank audio peaks with no machine learning; scene detection needs the `select` filter in the slim build. Start with the top five audio peaks as markers, and let the user pick one rather than auto-exporting.
- **16. Text watermark (New, S-M, Med).** Add a typed handle or channel name as a watermark. Render the text to a transparent PNG on a canvas and send it through the existing `util:writeTempImage` path. That reuses the current `overlay` filter and avoids adding `drawtext` to the slim FFmpeg build.
- **17. Clip recipes (Carried, M, Med).** Save a named recipe for target size, codec, resolution, crop, speed, watermark, and format. The plan settings object is already serializable; the export panel needs a picker and a small save dialog. A shared recipe that includes a watermark needs the image embedded or excluded, because a local path will not travel.
- **18. Long-scan progress and range analysis (Carried, S-M / M, Med).** Show progress and allow cancel while a long waveform or dead-air scan runs, and extract only the selected In/Out range instead of decoding the whole file. This matters more if OBS or auto-highlight brings longer recordings into the app. Start with progress and cancel in `waveform-worker.js` and `trim:detectDeadAir`, then narrow the extraction range.
- **Also still open, not ranked:** one-click Undo in the result toast, remembering the last dead-air settings, and batch cleanup across merge clips. They are useful polish but below the items above.

## Recommended next slice

Ship **HDR detection and merge audio selection** first, with HDR starting as detection and warning before tone mapping. Add **drag to Discord** as the small convenience, and treat **OBS replay handoff** as the next strategic bet.

## Constraints carried forward

- Windows only. No cross-platform work.
- Local processing only. No uploads, accounts, telemetry, or cloud dependency.
- The slim FFmpeg build gates every new filter. HDR10/HLG tone mapping and scene detection need `build-ffmpeg.sh` changes and CI assertions. Text watermark can avoid that by rendering to PNG in the renderer.
- The fixed 1500x800 workbench is tight. New panels should collapse or replace existing controls, not add another permanent column.
- Accessibility is not ranked here. The app already ships the OpenDyslexic font, visible focus rings, and reduced-motion handling; a full audit of canvas timeline semantics and high-contrast support is a separate quality track.
- Code signing was considered and left out. The repository dropped the earlier SignPath plan, and signing remains a large first-run trust cost, but it is an identity and procurement task rather than a code feature in this menu.
- User-facing copy follows the existing plain, human voice. No em dashes, no hype, no fake numbers.
