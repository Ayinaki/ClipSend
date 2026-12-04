# AGENTS.md — ClipSend

Guidance for AI coding agents (and humans) working in this repository.

## What this project is

**ClipSend** is a Windows desktop app (Electron) for rapidly preparing and sharing video clips:
trimming single files, merging multiple clips, and exporting to size-capped targets (Discord/Slack
presets: 20 MB, 50 MB, 1 GB, 100 MB) or to GIF/MP3. Exports are hardware-accelerated when possible
(NVENC / QSV / AMF) with CPU fallback, and H.264 or AV1 codecs are supported. See `README.md`
for the full feature description.

- Repo: `Ayinaki/ClipSend` (package name: `video-compressor`); `package.json` is the
  version source of truth (currently 2.4.x — don't restate it here, it goes stale)
- **Windows-only target.** Bundled binaries are `.exe` files; CI runs on `windows-latest`.
- Plain JavaScript everywhere. **No TypeScript**, no framework, no bundler for the main process.

## Commands

```bash
npm start                 # build renderer bundle, then launch Electron
npm run build:renderer    # esbuild: renderer/app.js -> renderer/dist/app.bundle.js (ESM) + .cjs
npm test                  # build:renderer, then jest (unit tests only)
npm run build             # build:renderer, then electron-builder (--win) -> dist/
```

No linter or formatter is configured. The codebase is heavily commented — keep that style:
comments explain *why*, not *what*.

## Architecture

Three layers, strictly separated by Electron security boundaries:

```
renderer/  (ESM, browser sandbox, contextIsolation: true, nodeIntegration: false)
   |  window.clipSend.* (contextBridge API, see preload.js)
   v
preload.js (contextBridge: the ONLY bridge between renderer and main)
   |
   v
main/      (CommonJS, Node.js + Electron APIs)
```

- **Renderer** (`renderer/`): vanilla JS modules, HTML5 Canvas timeline, pure CSS.
  `app.js` is the orchestrator — mode switching, drag-and-drop, export flow (it is by far
  the largest renderer file; new pure logic belongs in a small module, not in it).
  Other modules: `timeline.js`, `control-bar.js`, `video-preview.js`, `merge-player.js`,
  `crop-manager.js`, `titlebar.js`, `settings.js`, `onboarding.js`, `export-flow.js`,
  `plan-controller.js`, `export-runner.js`, `changelog-data.js`; utilities in `renderer/utils/` (`modals.js`,
  `timecode.js`, `toast.js`, `dropdown.js`, `keymap.js`, `undo-manager.js`,
  `theme-fade.js`, `release-notes.js`, `icons.js`, `file-url.js`).
  Renderer sources are **ESM** (`import`/`export`). `renderer/index.html` loads
  `dist/app.bundle.js` (plus the plain `changelog-data.js`), so a fresh clone must run
  `npm run build:renderer` before opening the page directly; `npm start`, `npm test` and
  `npm run build` all do it for you. The bundle is gitignored — never edit it by hand.
- **Preload** (`preload.js`): exposes `window.clipSend` with one function per IPC channel.
  If you add an IPC channel, add it here AND in `main/ipc-handlers.js`. Naming convention:
  `domain:action` (e.g. `export:start`, `merge:export`, `settings:get`).
- **Main** (`main/`): all Node/FFmpeg work. Key modules:
  - `main.js` — app entry: window creation, frameless window, tray (close hides to tray),
    window-state persistence (position + maximized only; the layout is a fixed 1500×800
    design, scaled to fit the display work area), media-key disabling.
  - `window-fit.js` — pure fit math for the fixed design. `main.js` sizes the window to the
    display and applies the same factor as `webContents.setZoomFactor`, so the CSS viewport
    stays 1500×800 on 1366×768 screens and at 150% Windows scaling.
  - `store.js` — the shared `electron-store` instances (`settings` and `window-state`).
    electron-store 12 is **pure ESM**, so it is loaded with a dynamic import by
    `initStores()`, which `app.whenReady()` and `registerIpcHandlers()` await. Always read
    the stores through `getSettingsStore()` / `getWindowStateStore()`; both throw before
    init so an accidental early read fails loudly instead of creating a second store.
  - `ipc-handlers.js` — **every** `ipcMain.handle` lives here (registration is async because
    of `initStores()`). Settings keys include `hwAccel`, `videoCodec`,
    `defaultExportDirectory`, `maxQuality`.
  - `merge-export.js` — pure merge post-convert orchestration: the decision table
    (`planMergePostConvert`), size-retry loop, hardware-to-CPU retry, WebM attempt paths,
    and the final size check for multi-trim merges (`ensureMergedFitsTarget`). Uses injected
    `fs`/`path`/`os`/merger so it is unit-tested without spawning FFmpeg.
  - `image-data.js` — bounded, PNG-signature-checked base64 decoder for clipboard/temp
    images (`util:writeTempImage`); rejects oversized or non-PNG payloads.
  - `export-planner.js` — pure computation (no I/O): bitrate math, resolution downscale
    decisions, FFmpeg arg arrays. Exposes `_internals` for unit tests.
  - `encoder-profiles.js` — single source of truth for encoder names (nvenc/qsv/amf/cpu,
    h264/av1), per-encoder FFmpeg arg builders, capability detection via `ffmpeg -encoders`.
  - `encoder.js` — `Encoder` class: spawns FFmpeg for trim exports, 2-pass or single-pass.
  - `merger.js` — `Merger` class: merge exports. Lossless `concat` demuxer fast path when
    clips match codecs/res/fps; `concat` filter re-encode fallback otherwise; per-clip trim
    pre-encode; `postConvertMerged` for format/resolution/size post-processing.
  - `gif-exporter.js` — GIF path: FFmpeg y4m extraction → gifski "descension loop"
    (iteratively lowers fps/scale/quality up to 8 attempts to hit the size target).
  - `probe-service.js` — ffprobe wrapper producing `mediaInfo` (dims, fps, VFR flag,
    `videoDuration`, `audioTracks[]` with `audioOrdinal`); merge-clip thumbnails.
  - `waveform-service.js` / `waveform-worker.js` — waveform peaks via worker_threads,
    memory LRU + an opt-in on-disk cache under userData.
  - `silence-service.js` — pure leading/trailing-silence detection over the waveform
    envelope for "Tighten", plus all-gap detection for "Remove Dead Air" (no extra FFmpeg
    pass). The latter scans only the current In/Out range and returns audible spans that the
    renderer applies as multi-trim segments; it refuses past 40 segments because each one is
    a separate encode.
  - `filename-template.js` — pure `{name}/{date}/{codec}/{res}/{size}` filename rendering
    and Windows-safe sanitizing.
  - `diagnostics.js` — builds the plain-text support report (no Electron at module load).
  - `power-save.js` — reference-counted `powerSaveBlocker` hold around real exports, so a
    long merge or 4K encode cannot be suspended by Windows sleep. Lazy Electron require,
    no-op outside Electron.
  - `updater.js` — electron-updater wrapper (see its header comment: prior hand-rolled
    updater was fragile; keep electron-updater).
  - `presets.js`, `taskbar.js`, `tray.js`, `window-state.js`, `file-manager.js` — small
    support modules. `window-state.js` uses a **separate** electron-store (`window-state`)
    because conf stores clobber each other — don't merge stores.

**Bundled binaries** (`bin/`): `ffmpeg.exe`, `ffprobe.exe`, `gifski.exe` (gitignored).
Main-process modules resolve them relative to `__dirname` and swap `app.asar` →
`app.asar.unpacked` in packaged builds (electron-builder unpacks `bin/**`). Keep that
pattern in any new module that spawns FFmpeg.

## The export pipeline (the heart of the app)

1. Renderer probes the file → `probe-service` returns `mediaInfo`.
2. Renderer calls `export:calculatePlan` → `export-planner.calculatePlan(mediaInfo, trimIn,
   trimOut, settings)` returns a plan: bitrate budget (size-limit mode with dynamic safety
   margin + 1.5% muxing overhead), quality-floor resolution table, warnings, and exact
   FFmpeg arg arrays (`pass1Args`/`pass2Args` or `singlePassArgs`). In size-limit mode the
   budget is split by `planSizeLimitBudget`, which caps audio at a quarter of a tight budget
   (`AUDIO_BUDGET_SHARE`, floor `MIN_AUDIO_BITRATE_KBPS`) so a long clip keeps a usable video
   bitrate instead of the subtraction going negative; the audio rate that comes back out of
   that split is the one the plan encodes at, and the same helper drives `merger.postConvertMerged`.
   Plans that still cannot reach `ABSOLUTE_MIN_VIDEO_BITRATE_KBPS` are refused with the target
   size and trim length that would work (`minimumTargetSizeMB` / `maximumClipDurationSec`).
3. Renderer calls `export:start` → `Encoder.runEncode` spawns FFmpeg (2-pass CPU or
   single-pass hardware/GIF/MP3), parses stderr `time=` progress, cleans up pass logs and
   partial output. Every real output path adds `-map_metadata -1` and `-map_chapters -1`:
   source container tags can carry phone GPS, device names and creation timestamps, and
   chapters can name private files; none of that belongs in a shared clip. Rotation and
   display-matrix side data is deliberately preserved. Multi-segment
   trim-mode exports pre-encode each segment to
   `clipsend-seg-*` temp MP4s, then merge via `merge:export` with `skipConvert: true`.
   Because per-segment rate control can still overshoot when joined, `merge-export.js`
   stats the merged file and re-encodes it once when it is more than 1% over the target;
   a failed shrink keeps the merged file and reports a warning.
4. Hardware encoder init failures are detected from stderr patterns
   (`HW_ENCODER_FAILURE_PATTERNS` in ipc-handlers.js) → renderer retries the whole export
   with `hwAccel: 'cpu'`.

Two-pass on Windows gotcha (applies to `encoder.js` and `merger.postConvertMerged`): pass
logs must use a **relative** `-passlogfile` name with the child process `cwd` set to the
output directory — absolute Windows backslash paths break x264's pass 2. Preserve this.

## Testing

- Jest, no mocks required for pure modules. `npm test` builds the renderer bundle first.
- Main-process tests live in `test/*.test.js` (plain `require`).
- Renderer tests live in `test/renderer/*.test.js`; jest transforms renderer ESM sources to
  CJS via esbuild (`test/renderer/esbuild-transform.js`). The renderer bundle
  (`renderer/dist/`) is exercised by `smoke.bundle.test.js`.
- Pure/computable logic is deliberately isolated (e.g. `export-planner._internals`,
  `merger.normalizeTrimPlan`, `window-state.isOnAnyDisplay`) so it can be tested without
  spawning FFmpeg. Keep new testable logic pure and export internals when useful.
- Two suites run the REAL bundled binaries. `test/ffmpeg-render-graphs.test.js` renders a
  watermark and a sped-up merge, then reads the output pixels back; it is the only check
  that catches a filter graph which encodes fine but puts the logo in the wrong corner,
  drops the alpha channel, or never retimes. `test/pipeline.integration.test.js` drives
  Encoder/Merger/GifExporter end to end: portrait size-capped 2-pass trim, lossless concat,
  trim + speed retime, merge post-convert under a 1 MB target, failed-convert cleanup,
  cancel mid-2-pass, and GIF output validated through ffprobe. Both skip loudly (never
  fail) when `bin/ffmpeg.exe` / `bin/ffprobe.exe` are absent, so a fresh clone stays green;
  CI installs the binaries before `npm test`, so there they always run. Keep it that way,
  and do not move the binary install steps after the test step. The GIF case alone skips
  when `bin/gifski.exe` is missing.
- Tests must not rely on Electron APIs at runtime (modules guard for that, e.g. `updater.js`
  requires electron-updater lazily, `taskbar.js` no-ops without Electron).
- `jsdom` stays on 26.x: `jest-environment-jsdom@30.5.2` declares `jsdom ^26.1.0`, so the
  flagged jsdom 31 major is deliberately deferred until that environment supports it. The
  renderer tests run against jsdom 26 and the bundled Electron smoke test covers the rest.
- jsdom's `document.documentElement.innerHTML = html` does not run `<script src>` tags, so
  `window.changelogData` is undefined in `smoke.bundle.test.js` and `renderChangelog()` no-ops.
  The changelog timeline is never actually rendered by any test.

## Conventions & gotchas

- **Renderer ESM, main CJS.** Don't mix them. New renderer files: `import`/`export`.
  New main files: `require`/`module.exports`.
- Windows-first code: `NUL` (not `/dev/null`), `\\` path handling, `ffmpeg.exe`.
- Progress is reported as `(percent, statusString)` and throttled (encoder: ≥200 ms or ≥1%
  change; ipc-handlers wraps with `createProgressThrottler`). Negative percent = indeterminate
  taskbar state (used by the GIF descension loop).
- Cancellation: `Encoder.cancel()` / `Merger.cancel()` / `gifExporter.cancel()` set a flag and
  SIGKILL the child process. Temp files (`clipsend-*`, thumbnails, preview remuxes) are
  registered before use and cleaned up on success, failure, AND cancel — extend this pattern.
- Errors surface through the in-app error modal (`showErrorDialog`), never `window.alert()`
  (native modals wedge frameless Electron windows). FFmpeg failures attach
  `err.ffmpegStderr` + translated `details` (`translateFfmpegError` in encoder.js).
- Drag-and-drop file paths require `webUtils.getPathForFile` (via preload) — `.path` is
  stripped under contextIsolation.
- The renderer hardcodes presets to match `main/presets.js` (`SIZE_PRESETS`) — keep in sync.
- `app.js` dispatches `window.resize` on mode switch back to Trim (canvas re-measure workaround).
- `renderer/index.html` carries a CSP `<meta>` before every asset. There are no inline scripts or
  event handlers; inline `style` attributes are allowed on purpose (`style-src 'unsafe-inline'`),
  and `file:` is listed because `file://` documents do not reliably match `'self'`. `connect-src`
  is `'none'` because the renderer talks to main through preload only; adding a renderer `fetch`
  needs a deliberate CSP change.
- User-facing copy must read human, not AI-generated: no em dashes, no stock AI vocabulary,
  no filler. "De-slop" / "fix the writing" requests mean apply the `anti-slop-writing` skill.
- Open external URLs through `window.clipSend.openExternalUrl` (`shell:openExternal`), never by
  navigating the app window (an `<a href>` click or `window.location`): the frameless window
  has no back/chrome, so a navigation strands the user.
- `renderer/changelog-data.js` breaks the renderer-ESM rule: a plain `<script src>` in
  `index.html` that sets `window.changelogData` (plus a `module.exports` guard). It is not
  esbuild-bundled; validate with `node --check`, never `require` it in Node (`window` undefined).
- **Never attribute commits to Codebuff.** No `Co-Authored-By: Codebuff <noreply@codebuff.com>`
  trailer and no "Generated with Codebuff" line: GitHub resolves that email to the
  `codebuff-team` account and adds it to the repository contributor list, and undoing that
  needs a history rewrite. `.githooks/commit-msg` strips those lines (wired by
  `npm run setup:hooks`, which `prepare` also runs) and `.github/workflows/build.yml` fails
  any change whose commits still carry them.
- Untracked workspace dirs `.freebuff/`, `.agents/`, `skills-lock.json` are agent tooling,
  not app code — leave them alone.

## CI / Release

`.github/workflows/`:

- `build-ffmpeg.yml` — builds the **slim FFmpeg** (~30 MB vs ~196 MB gyan builds) and uploads
  the `ffmpeg-minimal-win64` artifact. Any FFmpeg component the app needs (encoders, muxers,
  decoders like `libdav1d` for software AV1 decode, filters like palettegen) must be enabled
  in `scripts/build-ffmpeg.sh`; the app ships a minimal build, not a full FFmpeg.
- `build.yml` — CI on push/PR to `main`: fetches the slim FFmpeg artifact (falls back to
  gyan builds), verifies `libdav1d` presence, `npm test`, `npm run build`.
- `release.yml` — on `v*` tags: same checks, then publishes the installer + `latest.yml` +
  blockmap to a GitHub Release (electron-updater source).

Releases: bump `version` in `package.json` (and the changelog in
`renderer/changelog-data.js`), tag `vX.Y.Z`. Installers are unsigned and the
auto-updater works without a signing certificate.

## Feedback service

`serverless/` contains a Cloudflare Worker (`feedback-worker.js`, `wrangler.toml`) that
proxies in-app feedback to a Discord webhook. The worker URL is hardcoded in
`ipc-handlers.js` (`FEEDBACK_PROXY_URL`); the webhook secret lives only on the worker.
Abuse protection: requests carrying an `Origin` header are rejected (the app posts from
main, so browsers never send a legitimate submission), `FEEDBACK_RATE_LIMITER` in
`wrangler.toml` allows 5 requests/minute per IP with an in-isolate fallback, and bodies
over 8 KB are refused before parsing. Redeploy the worker after changing the config.
