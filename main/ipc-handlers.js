const { ipcMain, BrowserWindow, app, shell, nativeImage } = require('electron');
const { spawn, execFile } = require('child_process');
const { openFileDialog, openMultipleFilesDialog, showSaveDialog, pickDirectoryDialog, openImageDialog } = require('./file-manager');
const { probeFile, extractThumbnail, getCreatedThumbnails } = require('./probe-service');
const {
  calculatePlan,
  estimateRequiredBytes,
  _internals: { normalizeSpeed }
} = require('./export-planner');
const { planMergePostConvert, createMergeConverter } = require('./merge-export');
const { updateTaskbarProgress, clearTaskbarProgress, setTaskbarError, notifyExportComplete } = require('./taskbar');
const { startExportSleepBlocker, stopExportSleepBlocker } = require('./power-save');
const { Encoder } = require('./encoder');
const { Merger } = require('./merger');
const { pickEncoder, isHardwareEncoder, resolveCpuEncoder, detectAvailableEncoders } = require('./encoder-profiles');
const { extractWaveform, configureDiskCache } = require('./waveform-service');
const { detectSilence, detectDeadAir } = require('./silence-service');
const { collectDiagnostics } = require('./diagnostics');
const gifExporter = require('./gif-exporter');
const { renderFilenameTemplate, buildTemplateVars } = require('./filename-template');
const { decodePngBase64 } = require('./image-data');
const { initStores, getSettingsStore } = require('./store');
const { filePathsFromArgv } = require('./open-file');
const fs = require('fs');
const os = require('os');
const path = require('path');

// Default filename templates, kept in sync with the placeholders shown in the
// Settings modal (setting-filename-template-trim / -merge). `{name}` is the
// source base name for trims and "Merged Video" for merges.
const DEFAULT_TEMPLATE_TRIM = '{name} - Trimmed';
const DEFAULT_TEMPLATE_MERGE = 'Merged Video - {date}';

/**
 * True only for a real path inside the OS temp directory. Used by
 * `util:cleanupFiles`, the one IPC channel that deletes by path, so a renderer
 * bug (or compromise) cannot unlink arbitrary user files. The temp root itself,
 * any `..` escape, and anything not named `clipsend-*` are rejected.
 */
function isSafeTempPath(filePath, tempRoot) {
  const resolved = path.resolve(String(filePath || ''));
  const relative = path.relative(path.resolve(tempRoot), resolved);
  return Boolean(relative) &&
    !relative.startsWith('..') &&
    !path.isAbsolute(relative) &&
    path.basename(resolved).startsWith('clipsend-');
}

// The store instance is created asynchronously in registerIpcHandlers (the
// ESM electron-store is loaded with a dynamic import); always read it through
// getSettingsStore() rather than caching a module-level instance.
let ffmpegPath = path.join(__dirname, '..', 'bin', 'ffmpeg.exe');
if (ffmpegPath.includes('app.asar')) {
  ffmpegPath = ffmpegPath.replace('app.asar', 'app.asar.unpacked');
}
const activePreviews = new Set();

// Last FFmpeg/gifski failure tail, captured for the diagnostics report. Raw
// stderr is the single most useful thing in a support bundle, and it is gone
// the moment the error modal closes.
let lastExportStderr = '';
function rememberExportStderr(error) {
  const text = error && (error.ffmpegStderr || error.details);
  if (text) lastExportStderr = String(text);
}

// Stderr fragments that indicate a hardware encoder failed to initialize
// (missing drivers, unsupported GPU, no VRAM, etc.). Any vendor's encoder
// (NVENC / QSV / AMF) failing like this triggers the CPU retry path.
const HW_ENCODER_FAILURE_PATTERNS = [
  'Could not open encoder',
  'Cannot load nvcuda.dll',
  'No capable devices found',
  'OpenEncodeSessionEx failed',
  'Initialize failed',
  'MFXVideoENCODE_Init',
  'Failed to initialize MFX',
  'MFX session',
  'mfx implementation',
  'libmfx',
  'AMF Error',
  'Unable to load AMF',
  'amfrt64.dll',
  'No hardware device',
  'hardware device'
];

function isHardwareEncoderFailure(encoderName, ffmpegStderr) {
  if (!isHardwareEncoder(encoderName) || !ffmpegStderr) return false;
  return HW_ENCODER_FAILURE_PATTERNS.some(p => ffmpegStderr.includes(p));
}

// Detect encoder capabilities once per session (the bundled FFmpeg's encoder
// list doesn't change at runtime) and share it between encoder:detect, the
// export fallback, and merge re-encode resolution.
let encoderCapsPromise = null;
function getEncoderCapabilities() {
  if (!encoderCapsPromise) {
    encoderCapsPromise = detectAvailableEncoders(ffmpegPath).catch(() => null);
  }
  // A failed probe (antivirus briefly locking ffmpeg.exe, a transient spawn
  // error) must not disable hardware encoding for the rest of the session:
  // drop the cached null so the next caller retries.
  return encoderCapsPromise.then((caps) => {
    if (!caps) encoderCapsPromise = null;
    return caps;
  });
}

app.on('will-quit', () => {
  activePreviews.forEach(tempPath => {
    fs.promises.unlink(tempPath).catch(() => {});
  });
  // Merge-clip thumbnails (thumb-*.jpg) are tracked by probe-service; remove
  // any that the renderer didn't already clean up on clip removal.
  getCreatedThumbnails().forEach(tempPath => {
    fs.promises.unlink(tempPath).catch(() => {});
  });
});

// Orphaned temp files (clipsend-*, thumb-*) only get cleaned on will-quit,
// which a hard crash or Task-Manager kill skips entirely — so leftovers can
// pile up in %TEMP% forever. Sweep anything older than a day at startup;
// the age gate keeps a second running instance's live files untouched.
const TEMP_SWEEP_MAX_AGE_MS = 24 * 60 * 60 * 1000;

function sweepOrphanedTempFiles() {
  const tempDir = app.getPath('temp');
  fs.readdir(tempDir, (err, entries) => {
    if (err) return;
    const now = Date.now();
    for (const entry of entries) {
      if (!/^(clipsend-|thumb-)/.test(entry)) continue;
      // Diagnostics reports are written here for the user to attach to a bug
      // report; the sweep is for leaked encode temp files, so leave them alone.
      if (entry.startsWith('clipsend-diagnostics-')) continue;
      const fullPath = path.join(tempDir, entry);
      fs.stat(fullPath, (statErr, stats) => {
        if (statErr || !stats.isFile()) return;
        if (now - stats.mtimeMs > TEMP_SWEEP_MAX_AGE_MS) {
          fs.unlink(fullPath, () => {});
        }
      });
    }
  });
}

async function getUniqueFilePath(basePath) {
  try {
    await fs.promises.access(basePath);
  } catch (e) {
    return basePath;
  }

  const parsed = path.parse(basePath);
  let counter = 1;
  while (true) {
    const candidatePath = path.join(parsed.dir, `${parsed.name} (${counter})${parsed.ext}`);
    try {
      await fs.promises.access(candidatePath);
      counter++;
    } catch (e) {
      return candidatePath;
    }
  }
}

// --- Recent files ---
// Last opened files (trim loads and merge clip adds), newest first. Paths
// only: nothing about the media is stored, and entries disappear the moment
// their file does (readRecentFiles prunes missing paths on every read).
const RECENT_FILES_MAX = 10;

function recordRecentFile(filePath) {
  if (typeof filePath !== 'string' || !filePath) return;
  const current = getSettingsStore().get('recentFiles') || [];
  // Re-recording a known file must not wipe the resume state attached to it:
  // reopening the same clip has to keep the trim you left on it.
  const existing = current.find(e => e && e.path === filePath);
  const list = current.filter(e => e && e.path !== filePath);
  list.unshift({
    path: filePath,
    name: path.basename(filePath),
    openedAt: Date.now(),
    state: (existing && existing.state) || null
  });
  getSettingsStore().set('recentFiles', list.slice(0, RECENT_FILES_MAX));
}

/**
 * Attach "resume where you left off" state (trim points, preset, format,
 * resolution, speed) to an existing recent entry. Only ever updates an entry
 * that is already in the list, so this cannot grow the store.
 */
function saveRecentState(filePath, state) {
  if (typeof filePath !== 'string' || !filePath) return false;
  if (!state || typeof state !== 'object') return false;
  const list = getSettingsStore().get('recentFiles') || [];
  const entry = list.find(e => e && e.path === filePath);
  if (!entry) return false;
  entry.state = state;
  getSettingsStore().set('recentFiles', list);
  return true;
}

function readRecentFiles() {
  const list = (getSettingsStore().get('recentFiles') || []).filter(e => e && typeof e.path === 'string');
  const kept = list.filter(e => fs.existsSync(e.path));
  if (kept.length !== list.length) getSettingsStore().set('recentFiles', kept);
  return kept;
}

// --- Disk-space preflight ---
// An export can need several times its final size on the target drive (GIF
// extraction writes raw frames, 2-pass writes stats logs, a merge keeps its
// intermediate beside the final file). Check up front so the export fails
// with one clear message instead of dying mid-write on a full drive.
function formatMB(bytes) {
  return Math.round(bytes / (1024 * 1024)).toLocaleString('en-US');
}

async function assertDiskSpaceFor(targetDir, estimateBytes) {
  if (typeof fs.promises.statfs !== 'function') return; // too old: skip the check
  let freeBytes;
  try {
    const stats = await fs.promises.statfs(targetDir);
    freeBytes = Number(stats.bavail) * Number(stats.bsize);
  } catch (e) {
    return; // unreadable drive info must not block the export
  }
  if (!isFinite(freeBytes)) return;
  if (freeBytes < estimateBytes) {
    throw new Error(
      'Not enough free space in ' + targetDir + '. ' +
      'This export needs about ' + formatMB(estimateBytes) + ' MB free, ' +
      formatMB(freeBytes) + ' MB available. Free up some space or pick a different export folder.'
    );
  }
}

const encoder = new Encoder();
const merger = new Merger();

// Files this process finished exporting. The completion panel may delete only
// these: the path crosses the IPC boundary, so main keeps its own list instead
// of trusting whatever path the renderer sends.
const deletableExports = new Set();
const DELETABLE_EXPORT_LIMIT = 20;

function rememberDeletableExport(filePath) {
  if (typeof filePath !== 'string' || !filePath) return;
  const resolved = path.resolve(filePath);
  deletableExports.add(resolved);
  if (deletableExports.size > DELETABLE_EXPORT_LIMIT) {
    deletableExports.delete(deletableExports.values().next().value);
  }
}

function createProgressThrottler(sendFn, minIntervalMs = 100) {
  let lastTime = 0;
  let lastPercent = -1;
  return (percent, status) => {
    const now = Date.now();
    if (now - lastTime >= minIntervalMs || Math.abs(percent - lastPercent) >= 1.0 || percent >= 100) {
      lastTime = now;
      lastPercent = percent;
      sendFn(percent, status);
    }
  };
}

function finishExport(win, result, label, opts = {}) {
  if (!result || !result.success) {
    // A user-cancelled export isn't an error worth a red taskbar.
    if (result && result.cancelled) {
      clearTaskbarProgress(win);
      return;
    }
    setTaskbarError(win);
    return;
  }
  clearTaskbarProgress(win);
  // The completion panel can offer to delete this file, and only files recorded
  // here are deletable over IPC.
  rememberDeletableExport(result.filePath);
  // Multi-segment merged exports encode each segment to a temp file first
  // (clipsend-seg-*); only the final merged output deserves a toast, so the
  // renderer suppresses notifications for those intermediate steps.
  if (opts.notify !== false) {
    notifyExportComplete({ win, filePath: result.filePath, finalSizeMB: result.finalSizeMB, label });
  }
}

async function limitConcurrentSettled(items, concurrencyLimit, fn) {
  const results = new Array(items.length);
  let currentIndex = 0;

  async function worker() {
    while (currentIndex < items.length) {
      const index = currentIndex++;
      try {
        const value = await fn(items[index], index);
        results[index] = { status: 'fulfilled', value };
      } catch (reason) {
        results[index] = { status: 'rejected', reason };
      }
    }
  }

  const workers = Array.from({ length: Math.min(concurrencyLimit, items.length) }, () => worker());
  await Promise.all(workers);
  return results;
}

/**
 * Turn a failed unlink into a sentence the export panel can show. Windows
 * reports a file another app still has open as EBUSY or EPERM depending on how
 * it was opened, and both need their own guidance instead of a raw code.
 */
function describeDeleteFailure(error) {
  switch (error && error.code) {
    case 'ENOENT':
      return 'The file is already gone.';
    case 'EBUSY':
      return 'The file is open in another app. Close it, then try again.';
    case 'EPERM':
    case 'EACCES':
      return 'Windows did not allow the delete. Close any app using the file, or check the folder permissions.';
    case 'EISDIR':
    case 'ENOTEMPTY':
      return 'That path is a folder, not a file.';
    default:
      return (error && error.message) || 'The file could not be deleted.';
  }
}

async function registerIpcHandlers() {
  await initStores();
  sweepOrphanedTempFiles();

  // Waveform peaks persist across sessions under userData, so reopening a clip
  // is instant instead of re-running an FFmpeg decode. Kept out of %TEMP% (the
  // startup sweep owns that dir and would eat it).
  try {
    configureDiskCache(path.join(app.getPath('userData'), 'waveform-cache'));
  } catch (e) { /* a missing userData path must not stop startup */ }

  ipcMain.handle('dialog:openFile', async () => {
    const filePath = await openFileDialog();
    if (!filePath) return null;
    
    try {
      const mediaInfo = await probeFile(filePath);
      recordRecentFile(filePath);
      return { success: true, filePath, mediaInfo };
    } catch (error) {
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle('dialog:openSpecificFile', async (event, filePath) => {
    if (!filePath) return null;
    try {
      const mediaInfo = await probeFile(filePath);
      recordRecentFile(filePath);
      return { success: true, filePath, mediaInfo };
    } catch (error) {
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle('dialog:openSpecificMultipleFiles', async (event, filePaths) => {
    if (!filePaths || filePaths.length === 0) return null;
    
    try {
      const tempDir = app.getPath('temp');
      const settled = await limitConcurrentSettled(filePaths, 3, async (filePath) => {
        const mediaInfo = await probeFile(filePath);
        const thumb = await extractThumbnail(filePath, tempDir);
        
        return {
          filePath,
          mediaInfo,
          thumbnailPath: thumb ? thumb.url : null,
          thumbnailTempPath: thumb ? thumb.tempPath : null,
          id: `clip-${Date.now()}-${Math.floor(Math.random() * 10000)}`
        };
      });

      const clips = settled
        .filter(res => res.status === 'fulfilled' && res.value)
        .map(res => res.value);

      if (clips.length === 0) {
        const firstErr = settled.find(r => r.status === 'rejected')?.reason?.message || 'Failed to open files.';
        return { success: false, error: firstErr };
      }

      clips.forEach(c => recordRecentFile(c.filePath));
      return { success: true, clips };
    } catch (error) {
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle('dialog:openMultipleFiles', async () => {
    const filePaths = await openMultipleFilesDialog();
    if (!filePaths || filePaths.length === 0) return null;
    
    try {
      const tempDir = app.getPath('temp');
      const settled = await limitConcurrentSettled(filePaths, 3, async (filePath) => {
        const mediaInfo = await probeFile(filePath);
        const thumb = await extractThumbnail(filePath, tempDir);
        
        return {
          filePath,
          mediaInfo,
          thumbnailPath: thumb ? thumb.url : null,
          thumbnailTempPath: thumb ? thumb.tempPath : null,
          id: `clip-${Date.now()}-${Math.floor(Math.random() * 10000)}`
        };
      });

      const clips = settled
        .filter(res => res.status === 'fulfilled' && res.value)
        .map(res => res.value);

      if (clips.length === 0) {
        const firstErr = settled.find(r => r.status === 'rejected')?.reason?.message || 'Failed to open files.';
        return { success: false, error: firstErr };
      }

      clips.forEach(c => recordRecentFile(c.filePath));
      return { success: true, clips };
    } catch (error) {
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle('preview:remux', (event, { inputPath, audioOrdinal }) => {
    return new Promise((resolve) => {
      const tempDir = app.getPath('temp');
      const sourceExt = path.extname(String(inputPath || '')).toLowerCase();

      // MP4 is the most widely playable preview container, but a WebM source
      // must stay WebM and an MKV may carry codecs MP4 cannot hold. Try MP4
      // first for MKV (the OBS H.264/AAC case), then fall back to Matroska.
      const attempt = (ext) => new Promise((finish) => {
        const tempName = `clipsend-preview-${Date.now()}-${Math.floor(Math.random() * 1000)}${ext}`;
        const tempPath = path.join(tempDir, tempName);
        const args = [
          '-y',
          '-i', inputPath,
          '-map', '0:v:0',
          '-map', `0:a:${audioOrdinal}`,
          '-c', 'copy',
          tempPath
        ];

        const ffmpeg = spawn(ffmpegPath, args);

        // A failed remux can leave a partial file next to every other preview
        // temp; remove it so a broken source cannot slowly fill %TEMP%.
        const discardPartial = () => {
          fs.promises.unlink(tempPath).catch(() => {});
        };

        ffmpeg.on('close', (code) => {
          if (code === 0) {
            activePreviews.add(tempPath);
            finish({ success: true, tempPath });
          } else {
            discardPartial();
            finish({ success: false, error: `FFmpeg exited with code ${code}` });
          }
        });

        ffmpeg.on('error', (err) => {
          discardPartial();
          finish({ success: false, error: err.message });
        });
      });

      (async () => {
        let result = await attempt(sourceExt === '.webm' ? '.webm' : '.mp4');
        if (!result.success && sourceExt === '.mkv') {
          result = await attempt('.mkv');
        }
        resolve(result);
      })().catch((err) => resolve({ success: false, error: err.message }));
    });
  });

  ipcMain.handle('preview:cleanup', (event, tempPath) => {
    if (tempPath && activePreviews.has(tempPath)) {
      try {
        if (fs.existsSync(tempPath)) {
          fs.unlinkSync(tempPath);
        }
        activePreviews.delete(tempPath);
      } catch (err) {
        console.error('Failed to cleanup temp preview:', err);
      }
    }
  });

  ipcMain.handle('util:getTempPath', () => app.getPath('temp'));

  // Deletes renderer-supplied temp files (intermediate merge segments).
  // Confined to the OS temp directory on purpose: this is the one IPC channel
  // that removes files by path, and without the guard a bug (or a compromised
  // renderer) could unlink anything the user can write. Every legitimate
  // caller passes clipsend-* files created in app.getPath('temp').
  ipcMain.handle('util:cleanupFiles', (event, filePaths) => {
    if (!Array.isArray(filePaths)) return;
    const tempRoot = path.resolve(app.getPath('temp'));
    for (const p of filePaths) {
      try {
        const resolved = path.resolve(String(p || ''));
        if (!isSafeTempPath(resolved, tempRoot)) {
          console.warn('[cleanupFiles] Refusing to delete outside the temp directory:', resolved);
          continue;
        }
        if (fs.existsSync(resolved)) fs.unlinkSync(resolved);
      } catch (err) {
        console.error('Failed to cleanup file:', p, err);
      }
    }
  });

  // --- Waveform ---
  ipcMain.handle('waveform:get', async (event, { filePath, audioIndex }) => {
    try {
      return await extractWaveform(filePath, audioIndex);
    } catch (err) {
      console.error('Waveform extraction failed:', err);
      return null;
    }
  });

  // --- Tighten (silence auto-trim) ---
  // Reuses the waveform extraction's PCM analysis, so finding the first and
  // last audible moment costs no extra FFmpeg pass and shares the peaks cache.
  // `bounds` is null when there is nothing worth trimming.
  ipcMain.handle('trim:detectSilence', async (event, { filePath, audioIndex, clipDuration, audioStartSec, audioDurationSec, threshold, minSilenceSec, preset, adaptive }) => {
    try {
      const options = {};
      if (Number.isFinite(audioStartSec)) options.audioStartSec = audioStartSec;
      if (Number.isFinite(audioDurationSec) && audioDurationSec > 0) options.audioDurationSec = audioDurationSec;
      if (Number.isFinite(threshold)) options.threshold = threshold;
      if (Number.isFinite(minSilenceSec)) options.minSilenceSec = minSilenceSec;
      if (typeof preset === 'string' && preset) options.preset = preset;
      if (adaptive === true) options.adaptive = true;
      const bounds = await detectSilence(filePath, audioIndex, clipDuration, options);
      if (!bounds || !bounds.hasSilence) return { success: true, bounds: null };
      return { success: true, bounds };
    } catch (error) {
      return { success: false, error: error.message };
    }
  });

  // Remove Dead Air: finds every silent run in the current In/Out range and
  // returns the audible spans between them, so the renderer can replace that
  // trim with multi-trim segments. The 0.8s floor keeps natural pauses between
  // sentences from being treated as dead air.
  ipcMain.handle('trim:detectDeadAir', async (event, { filePath, audioIndex, clipDuration, startSec, endSec, audioStartSec, audioDurationSec, threshold, minSilenceSec, paddingSec, preset, adaptive }) => {
    try {
      // Optional In/Out range keeps the scan inside the current edit. Older
      // callers that omit it still get a whole-clip scan. Presets and explicit
      // values are resolved in silence-service so Trim and Merge share one
      // contract.
      const options = {};
      if (Number.isFinite(startSec)) options.startSec = startSec;
      if (Number.isFinite(endSec)) options.endSec = endSec;
      if (Number.isFinite(audioStartSec)) options.audioStartSec = audioStartSec;
      if (Number.isFinite(audioDurationSec) && audioDurationSec > 0) options.audioDurationSec = audioDurationSec;
      if (Number.isFinite(threshold)) options.threshold = threshold;
      if (Number.isFinite(minSilenceSec)) options.minSilenceSec = minSilenceSec;
      if (Number.isFinite(paddingSec)) options.paddingSec = paddingSec;
      if (typeof preset === 'string' && preset) options.preset = preset;
      if (adaptive === true) options.adaptive = true;
      const result = await detectDeadAir(filePath, audioIndex, clipDuration, options);
      return { success: true, result };
    } catch (error) {
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle('export:calculatePlan', (event, { mediaInfo, trimIn, trimOut, settings }) => {
    try {
      const plan = calculatePlan(mediaInfo, trimIn, trimOut, settings);
      return { success: true, plan };
    } catch (error) {
      // planFix carries the structured "what would work" numbers (longest clip
      // that fits, smallest target that fits) so the renderer can offer a
      // one-click trim instead of making the user read prose and guess.
      return { success: false, error: error.message, planFix: error.planFix || null };
    }
  });

  ipcMain.handle('export:start', async (event, { plan, inputFilePath, outputPath }) => {
    if (!outputPath) {
      const parsedInput = path.parse(inputFilePath);
      const isGif = plan.outputFormat === 'gif';
      const isMp3 = plan.outputFormat === 'mp3';
      const isWebm = plan.outputFormat === 'webm';
      // The container always follows the format picker: mp4/webm for video
      // (H.264/AV1 and VP9/AV1 respectively), gif/mp3 for their own formats.
      const ext = isGif ? '.gif' : isMp3 ? '.mp3' : isWebm ? '.webm' : '.mp4';
      // User-configurable filename template (Settings -> Filename Templates).
      // The plan carries codec/resolution/size, so all tokens are available
      // at naming time — even when the save dialog is bypassed by a default
      // export directory.
      const template = getSettingsStore().get('filenameTemplateTrim') || DEFAULT_TEMPLATE_TRIM;
      const vars = buildTemplateVars({
        name: parsedInput.name,
        codec: plan.codec,
        res: plan.width && plan.height ? `${plan.width}x${plan.height}` : null,
        sizeMB: plan.targetSizeMB != null ? plan.targetSizeMB : plan.estimatedSizeMB
      });
      const standardizedName = `${renderFilenameTemplate(template, vars)}${ext}`;
      const defaultExportDir = getSettingsStore().get('defaultExportDirectory');

      if (defaultExportDir && fs.existsSync(defaultExportDir)) {
        const targetPath = path.join(defaultExportDir, standardizedName);
        outputPath = await getUniqueFilePath(targetPath);
      } else {
        outputPath = await showSaveDialog(standardizedName);
        if (!outputPath) return null; // Cancelled
      }
    }

    let sleepBlockerStarted = false;
    try {
      // Disk-space preflight: refuse before FFmpeg spawns rather than filling
      // the drive mid-encode (GIF extraction and 2-pass logs can dwarf the
      // final file). The catch below surfaces the message unchanged.
      await assertDiskSpaceFor(path.dirname(outputPath), estimateRequiredBytes({
        estimatedSizeMB: plan.estimatedSizeMB,
        targetSizeMB: plan.targetSizeMB,
        twoPass: !plan.isSinglePass,
        outputFormat: plan.outputFormat,
        width: plan.width,
        height: plan.height,
        clipDuration: plan.clipDuration
      }));

      const win = BrowserWindow.fromWebContents(event.sender);
      const throttledSend = createProgressThrottler((percent, status) => {
        if (!event.sender.isDestroyed()) {
          event.sender.send('export:progress', { percent, status });
        }
        updateTaskbarProgress(win, percent);
      });

      // Intermediate temp segments (multi-segment merged exports) must not
      // fire completion toasts — the final merged file is what matters.
      const isTempSegment = !!outputPath && path.basename(outputPath).startsWith('clipsend-seg-');

      // The actual encode is about to start. Keep the machine awake until the
      // handler returns, including GIF/MP3 and size-retry passes.
      startExportSleepBlocker();
      sleepBlockerStarted = true;

      if (plan.outputFormat === 'gif') {
        const result = await gifExporter.runEncode(plan, outputPath, throttledSend);
        finishExport(win, result, 'GIF', { notify: !isTempSegment });
        return result;
      } else {
        // Size-capped video exports get a post-encode size check + bitrate
        // retry loop (see Encoder.runEncodeWithSizeRetry). Intermediate
        // multi-segment files (clipsend-seg-*) carry no targetSizeMB, so they
        // naturally skip it.
        const result = await encoder.runEncodeWithSizeRetry(plan, outputPath, throttledSend);
        finishExport(win, result, plan.outputFormat === 'mp3' ? 'MP3' : 'Trimmed clip', { notify: !isTempSegment });
        return result;
      }
    } catch (error) {
      if (isHardwareEncoderFailure(plan.encoder, error && error.ffmpegStderr)) {
        return { success: false, fallbackToCpu: true };
      }
      const win = BrowserWindow.fromWebContents(event.sender);
      // The GIF exporter surfaces a user cancel by throwing 'Export cancelled
      // by user' (unlike the encoder, which returns a cancelled result).
      // Normalize it so a cancel clears the taskbar instead of painting the
      // red error state, and the renderer's graceful cancel path runs instead
      // of showing a failure alert.
      if (/cancell/i.test(String(error && error.message))) {
        clearTaskbarProgress(win);
        return { success: false, cancelled: true };
      }
      setTaskbarError(win);
      rememberExportStderr(error);
      return { success: false, error: error.message, details: error.details };
    } finally {
      if (sleepBlockerStarted) stopExportSleepBlocker();
    }
  });

  ipcMain.handle('settings:get', (event, key) => getSettingsStore().get(key));

  // --- Merge handlers ---

  ipcMain.handle('merge:checkCompat', async (event, { filePaths, audioOrdinals = [] }) => {
    try {
      const result = await merger.checkCompatibility(filePaths, audioOrdinals);
      return {
        success: true,
        compatible: result.compatible,
        reason: result.reason || null,
        clipCount: result.clips.length,
        totalDuration: result.clips.reduce((sum, c) => sum + c.duration, 0)
      };
    } catch (error) {
      return { success: false, error: error.message };
    }
  });

  // The renderer passes the trim-mode source name so the trim filename
  // template applies to the merged multi-segment output too ({name} is the
  // source clip, not "Merged Video"), plus the picked format so the
  // extension matches (segments are pre-encoded in the final container).
  ipcMain.handle('merge:resolveDestination', async (event, vars = {}) => {
    const template = getSettingsStore().get('filenameTemplateTrim') || DEFAULT_TEMPLATE_TRIM;
    const base = renderFilenameTemplate(template, buildTemplateVars(vars));
    const fmt = vars.format === 'webm' ? 'webm' : vars.format === 'gif' ? 'gif' : vars.format === 'mp3' ? 'mp3' : 'mp4';
    const defaultName = `${base}.${fmt}`;
    const defaultExportDir = getSettingsStore().get('defaultExportDirectory');

    if (defaultExportDir && fs.existsSync(defaultExportDir)) {
      const targetPath = path.join(defaultExportDir, defaultName);
      return await getUniqueFilePath(targetPath);
    } else {
      return await showSaveDialog(defaultName);
    }
  });

  ipcMain.handle('merge:export', async (event, { filePaths, outputPath, trims, options = {} }) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const sendMergeProgress = (percent, status) => {
      if (!event.sender.isDestroyed()) {
        event.sender.send('merge:progress', { percent, status });
      }
      updateTaskbarProgress(win, percent);
    };

    // Video codec: an explicit options.codec wins (the trim-mode multi-segment
    // path pre-encodes each segment in the final codec and only needs a pure
    // concat), otherwise the persisted setting applies. WebM cannot carry
    // H.264, so an H.264 request is remapped to VP9 for the final encode.
    const videoCodec = options.codec || getSettingsStore().get('videoCodec') || 'h264';

    // Shared export settings: format (mp4/webm/gif/mp3), non-native
    // resolution, and an explicit target size. The fast lossless merge path
    // is preserved unless one of these asks for a post-conversion. AV1 still
    // forces a post-conversion, but the container always follows the format
    // picker — AV1 muxes into MP4 (AAC) or WebM (Opus) as chosen.
    const mergeHasAudio = options.hasAudio !== undefined
      ? options.hasAudio !== false
      : (options.skipConvert ? true : (options.muted !== true && options.volume !== 0));
    const plan = planMergePostConvert({ ...options, codec: videoCodec, hasAudio: mergeHasAudio });
    const {
      postFormat,
      postCodec,
      wantsAv1,
      postTargetSizeMB,
      isWebmRetry,
      needsPostConvert
    } = plan;

    // Playback speed: the merge retimes the joined output (setpts/atempo) and
    // every duration below moves to the OUTPUT clock once speed is not 1. The
    // multi-segment trim flow (skipConvert) applied speed and any watermark
    // per segment already, so both stay off here.
    const mergeSpeed = normalizeSpeed(options.skipConvert ? 1 : options.speed);
    const mergeWatermark = options.skipConvert ? null : (options.watermark || null);
    // Export audio (transport volume slider / mute). The multi-segment trim
    // flow (skipConvert) already applied both per segment, so the merge step
    // must not apply them a second time.
    const mergeVolume = typeof options.volume === 'number' ? options.volume : 1;
    const mergeAudio = options.skipConvert
      ? { muted: false, volume: 1 }
      : {
          // At zero volume the track is silent, so drop it instead of paying
          // for an audio stream that contributes nothing to the file.
          muted: options.muted === true || mergeVolume === 0,
          volume: mergeVolume
        };

    // Resolve the concrete encoders for the merge re-encode paths. The
    // intermediate merged MP4 always uses the H.264 family (fast, container-
    // consistent); the final container is produced by the post-convert step
    // with the codec-aware encoder (VP9 for WebM+H.264, AV1 when selected).
    const hwAccel = getSettingsStore().get('hwAccel') || 'auto';
    const caps = (await getEncoderCapabilities()) || {};
    const encoder = pickEncoder({ hwAccel, videoCodec: postCodec, encoders: caps });
    const mergeEncoder = pickEncoder({ hwAccel, videoCodec: 'h264', encoders: caps });
    const convertLabel = wantsAv1 ? `AV1 (${postFormat.toUpperCase()})` : postFormat.toUpperCase();

    // Resolve the output destination BEFORE anything reads outputPath
    // (path.extname below): merge mode passes outputPath=undefined and picks
    // the destination here, via save dialog or the default export dir.
    if (!outputPath) {
      const mergeTemplate = getSettingsStore().get('filenameTemplateMerge') || DEFAULT_TEMPLATE_MERGE;
      const mergeVars = buildTemplateVars({
        name: options.name || 'Merged Video',
        codec: postCodec,
        res: options.resolution && options.resolution !== 'native' ? options.resolution : null,
        sizeMB: options.targetSizeMB || null
      });
      const defaultName = `${renderFilenameTemplate(mergeTemplate, mergeVars)}.${postFormat}`;
      const defaultExportDir = getSettingsStore().get('defaultExportDirectory');
      if (defaultExportDir && fs.existsSync(defaultExportDir)) {
        const targetPath = path.join(defaultExportDir, defaultName);
        outputPath = await getUniqueFilePath(targetPath);
      } else {
        outputPath = await showSaveDialog(defaultName);
        if (!outputPath) return null; // Cancelled
      }
    }

    const outputExt = path.extname(outputPath);
    const mergeConverter = createMergeConverter({
      merger,
      fs,
      path,
      os,
      isHardwareEncoderFailure,
      resolveCpuEncoder
    });

    // Disk-space preflight (merge): the intermediate merge output and the
    // final converted file coexist while post-converting (WebM retries keep a
    // fresh copy of the intermediate per attempt), so budget for the worst
    // combination on the destination drive.
    let sourceBytes = 0;
    for (const fp of filePaths) {
      try { sourceBytes += (await fs.promises.stat(fp)).size; } catch (e) { /* ignore */ }
    }
    const sourceMB = sourceBytes / (1024 * 1024);
    try {
      await assertDiskSpaceFor(path.dirname(outputPath), estimateRequiredBytes({
        estimatedSizeMB: postTargetSizeMB || sourceMB,
        mergeIntermediateMB: (needsPostConvert ? sourceMB : 0) + (isWebmRetry ? sourceMB : 0)
      }));
    } catch (e) {
      setTaskbarError(win);
      return { success: false, error: e.message };
    }
    let mergeOutputPath = outputPath;
    let mergeTempFile = null;
    if (needsPostConvert && postFormat !== 'mp4') {
      mergeTempFile = path.join(os.tmpdir(), `clipsend-merge-${Date.now()}.mp4`);
      mergeOutputPath = mergeTempFile;
    }

    // On success postConvertMerged renames the intermediate into place; on
    // failure it may still exist, so drop it. One exception: a CANCEL mid-
    // conversion surfaces the merge as done — the merged content is complete
    // and deleting it would leave the modal pointing at nothing. Keep it, but
    // as an honest MP4 next to the destination: the intermediate is always
    // H.264/AAC, and renaming it to the picked .webm/.gif/.mp3 name would
    // mislabel the file.
    const cleanupMergeTemp = async (result) => {
      if (!mergeTempFile || !fs.existsSync(mergeTempFile)) return result;
      if (result && result.filePath === mergeTempFile) {
        try {
          const dir = path.dirname(outputPath);
          const base = path.basename(outputPath, path.extname(outputPath));
          const preservedPath = await getUniqueFilePath(path.join(dir, `${base}.mp4`));
          fs.renameSync(mergeTempFile, preservedPath);
          result.filePath = preservedPath;
          result.strategy = `${result.strategy || 'Merge'} + conversion cancelled (saved as MP4)`;
        } catch (e) { /* ignore */ }
      } else {
        try { fs.unlinkSync(mergeTempFile); } catch (e) { /* ignore */ }
      }
      return result;
    };

    // skipConvert (multi-segment trim flow): segments are already in the
    // final codec, so the merge re-encodes (concat-filter fallback) with that
    // codec's encoder and reports it as the merge codec. Otherwise the
    // intermediate MP4 stays H.264 and the post-convert step applies the codec.
    const mergeEncoderFor = options.skipConvert ? encoder : mergeEncoder;
    const mergeCodec = options.skipConvert ? postCodec : 'h264';

    let sleepBlockerStarted = false;
    try {
      // The merge, any post-convert and the hardware-to-CPU retry all run
      // inside this try; the finally releases one hold after the last of them.
      startExportSleepBlocker();
      sleepBlockerStarted = true;
      // Multi-segment MP3 exports arrive as one already-encoded MP3 per
      // audible span. Joining them with the audio concat demuxer avoids a
      // second lossy encode and matches the single-file promise.
      if (options.audioOnly === true || (options.skipConvert === true && options.format === 'mp3')) {
        const audioResult = await merger.concatAudio(
          filePaths,
          outputPath,
          sendMergeProgress,
          options.totalDurationSec || 0
        );
        finishExport(win, audioResult, 'MP3');
        return audioResult;
      }
      const result = await merger.runMerge(filePaths, mergeOutputPath, sendMergeProgress, { encoder: mergeEncoderFor, trims, codec: mergeCodec, speed: mergeSpeed, watermark: mergeWatermark, muted: mergeAudio.muted, volume: mergeAudio.volume, audioEdgeFadeSec: options.audioEdgeFadeSec });
      const final = await cleanupMergeTemp(await mergeConverter.applyPostConvert({
        result,
        plan,
        encoder,
        caps,
        convertLabel,
        mergeOutputPath,
        outputPath,
        outputExt,
        totalDurationSec: (options.totalDurationSec || 0) / mergeSpeed,
        onProgress: sendMergeProgress
      }));
      // The multi-segment trim flow pre-encoded each segment to the target, but
      // a concatenation can still finish over it. Check the joined file once.
      if (options.skipConvert) {
        await mergeConverter.ensureMergedFitsTarget({
          result: final,
          plan,
          encoder: mergeEncoderFor,
          caps,
          totalDurationSec: options.totalDurationSec || 0,
          onProgress: sendMergeProgress
        });
      }
      finishExport(win, final, 'Merged video');
      return final;
    } catch (error) {
      // If a hardware encoder failed during merge re-encode, retry with CPU
      if (isHardwareEncoderFailure(mergeEncoderFor, error && error.ffmpegStderr)) {
        try {
          const retryResult = await merger.runMerge(filePaths, mergeOutputPath, sendMergeProgress, { encoder: options.skipConvert ? resolveCpuEncoder(postCodec, caps) : 'libx264', trims, codec: mergeCodec, speed: mergeSpeed, watermark: mergeWatermark, muted: mergeAudio.muted, volume: mergeAudio.volume, audioEdgeFadeSec: options.audioEdgeFadeSec });
          const retryFinal = await cleanupMergeTemp(await mergeConverter.applyPostConvert({
            result: retryResult,
            plan,
            encoder,
            caps,
            convertLabel,
            mergeOutputPath,
            outputPath,
            outputExt,
            totalDurationSec: (options.totalDurationSec || 0) / mergeSpeed,
            onProgress: sendMergeProgress
          }));
          if (options.skipConvert) {
            await mergeConverter.ensureMergedFitsTarget({
              result: retryFinal,
              plan,
              encoder: options.skipConvert ? resolveCpuEncoder(postCodec, caps) : mergeEncoderFor,
              caps,
              totalDurationSec: options.totalDurationSec || 0,
              onProgress: sendMergeProgress
            });
          }
          finishExport(win, retryFinal, 'Merged video');
          return retryFinal;
        } catch (retryError) {
          await cleanupMergeTemp(null);
          setTaskbarError(win);
          rememberExportStderr(retryError);
          return { success: false, error: retryError.message, details: retryError.details };
        }
      }
      await cleanupMergeTemp(null);
      setTaskbarError(win);
      rememberExportStderr(error);
      return { success: false, error: error.message, details: error.details };
    } finally {
      if (sleepBlockerStarted) stopExportSleepBlocker();
    }
  });

  ipcMain.handle('merge:cancel', (event) => {
    merger.cancel();
    clearTaskbarProgress(BrowserWindow.fromWebContents(event.sender));
  });
  
  ipcMain.handle('settings:set', (event, key, value) => {
    getSettingsStore().set(key, value);
    return true;
  });
  
  ipcMain.handle('settings:getAll', () => getSettingsStore().store);

  // --- Recent files ---
  ipcMain.handle('recent:list', () => readRecentFiles());

  ipcMain.handle('recent:record', (event, filePath) => {
    recordRecentFile(filePath);
    return true;
  });

  ipcMain.handle('recent:remove', (event, filePath) => {
    getSettingsStore().set('recentFiles', (getSettingsStore().get('recentFiles') || []).filter(e => e && e.path !== filePath));
    return true;
  });

  ipcMain.handle('recent:saveState', (event, { filePath, state } = {}) => {
    return saveRecentState(filePath, state);
  });

  ipcMain.handle('recent:clear', () => {
    getSettingsStore().set('recentFiles', []);
    return true;
  });

  // Watermark image picker (PNG/JPG; the slim FFmpeg decodes both).
  ipcMain.handle('dialog:openImage', async () => {
    return await openImageDialog();
  });

  // Writes the renderer's baked watermark PNG (opacity pre-applied on a canvas)
  // to a clipsend-* temp file so FFmpeg can read it by path. The startup sweep
  // owns the lifecycle: baked files are disposable by design.
  ipcMain.handle('util:writeTempImage', async (event, base64Png) => {
    // Bounded + signature-checked before anything is allocated or written:
    // this channel takes a renderer-supplied string and creates a file.
    const decoded = decodePngBase64(base64Png);
    if (!decoded.success) return decoded;
    try {
      const filePath = path.join(
        app.getPath('temp'),
        'clipsend-wm-' + Date.now() + '-' + Math.floor(Math.random() * 10000) + '.png'
      );
      await fs.promises.writeFile(filePath, decoded.data);
      return { success: true, filePath };
    } catch (error) {
      return { success: false, error: error.message };
    }
  });
  
  // Reads a picked image back to the renderer as a data URL. The renderer
  // needs the pixels (not just the path): the preview overlay and the opacity
  // bake both run on a canvas, and a file:// <img> would taint that canvas.
  ipcMain.handle('util:readImage', async (event, filePath) => {
    try {
      if (typeof filePath !== 'string' || !filePath) return { success: false, error: 'No file path' };
      const stats = await fs.promises.stat(filePath);
      // A watermark is a logo, not a photo library: refuse anything huge
      // rather than pushing a 200 MB buffer through IPC.
      const MAX_IMAGE_BYTES = 25 * 1024 * 1024;
      if (stats.size > MAX_IMAGE_BYTES) {
        return { success: false, error: 'Image is too large (max 25 MB)' };
      }
      const data = await fs.promises.readFile(filePath);
      const ext = path.extname(filePath).toLowerCase();
      const mime = (ext === '.jpg' || ext === '.jpeg') ? 'image/jpeg' : 'image/png';
      return { success: true, dataUrl: 'data:' + mime + ';base64,' + data.toString('base64') };
    } catch (error) {
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle('dialog:pickDirectory', async () => {
    return await pickDirectoryDialog();
  });

  ipcMain.handle('encoder:detect', async () => {
    console.log('[Encoder Detect] Probing bundled FFmpeg for hardware/AV1 encoders...');
    const caps = await getEncoderCapabilities();
    console.log('[Encoder Detect] Capabilities:', JSON.stringify(caps || {}));
    return caps || {
      nvenc: { h264: false, av1: false },
      qsv: { h264: false, av1: false },
      amf: { h264: false, av1: false },
      svtav1: false,
      libaom: false,
      libx264: false,
      vpx9: false,
      atempo: false,
      overlay: false,
      volume: false
    };
  });

  ipcMain.handle('export:cancel', (event) => {
    encoder.cancel();
    gifExporter.cancel();
    clearTaskbarProgress(BrowserWindow.fromWebContents(event.sender));
  });

  ipcMain.handle('shell:showItemInFolder', (event, filePath) => {
    shell.showItemInFolder(filePath);
  });

  // Delete the exported file the complete panel points at. Only that exact
  // path is unlinked: no directory, no siblings, and never the loaded source
  // (the renderer refuses that case). The reply carries the reason instead of
  // throwing, because "it is open in Discord" has to read as words.
  ipcMain.handle('export:deleteFile', async (event, filePath) => {
    if (typeof filePath !== 'string' || !filePath.trim()) {
      return { success: false, error: 'No file path was given.' };
    }
    const resolvedPath = path.resolve(filePath);
    if (!deletableExports.has(resolvedPath)) {
      return { success: false, error: 'ClipSend can only delete a file it just exported.' };
    }
    try {
      const stats = await fs.promises.lstat(resolvedPath);
      if (!stats.isFile()) {
        return { success: false, error: 'That path is not a file, so nothing was deleted.' };
      }
      await fs.promises.unlink(resolvedPath);
      deletableExports.delete(resolvedPath);
      return { success: true };
    } catch (error) {
      return { success: false, error: describeDeleteFailure(error), code: error.code || null };
    }
  });

  // Native file drag for the export-complete modal. The renderer prevents the
  // HTML5 drag and sends the path here; startDrag hands the real file to the
  // OS, so Discord, Slack, Explorer, and folders all receive a file drop.
  // Deliberately not a handle channel: startDrag is a synchronous OS gesture
  // and has no useful return value.
  ipcMain.on('export:startDrag', (event, filePath) => {
    try {
      const resolvedPath = path.resolve(String(filePath || ''));
      if (!fs.existsSync(resolvedPath) || !fs.statSync(resolvedPath).isFile()) return;
      if (!event.sender || typeof event.sender.startDrag !== 'function') return;

      // electron-builder treats build/ as build resources and excludes it from
      // app.asar, so the packaged icon is copied through extraResources instead.
      // Use the source path in development and the resources copy when packaged.
      const iconCandidates = app.isPackaged
        ? [path.join(process.resourcesPath, 'icon.png'), path.join(process.resourcesPath, 'icon.ico')]
        : [path.join(__dirname, '..', 'build', 'icon.png'), path.join(__dirname, '..', 'build', 'icon.ico')];
      let icon = nativeImage.createFromPath(iconCandidates[0]);
      for (let i = 1; icon.isEmpty() && i < iconCandidates.length; i++) {
        icon = nativeImage.createFromPath(iconCandidates[i]);
      }
      // Electron needs a real image for the drag cursor. Bail rather than
      // starting an invisible drag when a build is missing both.
      if (icon.isEmpty()) return;
      icon = icon.resize({ width: 64, height: 64 });

      event.sender.startDrag({ file: resolvedPath, icon });
    } catch (error) {
      console.error('Failed to start file drag:', error);
    }
  });

  // Explorer copies files as CF_HDROP, which Electron's clipboard module does
  // not expose. Windows PowerShell can read that format, so paste falls back
  // here when the renderer's File objects have no path. Keeping this in main
  // also means the renderer never needs broad clipboard permissions.
  ipcMain.handle('clipboard:readFiles', async () => {
    if (process.platform !== 'win32') return { success: true, filePaths: [] };
    try {
      const stdout = await new Promise((resolve, reject) => {
        execFile(
          'powershell.exe',
          [
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; Get-Clipboard -Format FileDropList | ForEach-Object { $_.FullName }'
          ],
          { windowsHide: true, timeout: 3000, maxBuffer: 1024 * 1024 },
          (error, output) => (error ? reject(error) : resolve(output))
        );
      });
      const filePaths = filePathsFromArgv(String(stdout || '').split(/\r?\n/));
      return { success: true, filePaths };
    } catch (error) {
      // A non-file clipboard (text, image) is the normal case for this error.
      return { success: false, filePaths: [], error: error.message };
    }
  });

  ipcMain.handle('clipboard:copyFile', async (event, filePath) => {
    try {
      const resolvedPath = path.resolve(String(filePath || ''));

      // Windows stores a copied file as CF_HDROP, which Electron's clipboard
      // API cannot write, so PowerShell does it. Pass the path through the
      // environment and execFile instead of interpolating it into a
      // "powershell -command" string: no shell parses the path at all, so a
      // quote/ampersand/backtick in a file name can never become PowerShell
      // syntax.
      await new Promise((resolve, reject) => {
        execFile(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-Command', 'Set-Clipboard -LiteralPath $env:CLIPSEND_CLIP_PATH'],
          { env: { ...process.env, CLIPSEND_CLIP_PATH: resolvedPath }, windowsHide: true },
          (error) => (error ? reject(error) : resolve())
        );
      });

      return { success: true };
    } catch (error) {
      console.error('Failed to copy file to clipboard:', error);
      return { success: false, error: error.message };
    }
  });

  // --- Feedback ---
  // Feedback is POSTed to a Cloudflare Worker proxy (serverless/feedback-
  // worker.js). The Discord webhook URL is a secret on the worker only — it
  // must never be baked into the installer. Replace the placeholder below
  // with the deployed worker URL (see serverless/README.md).
  const FEEDBACK_PROXY_URL = 'https://clipsend-feedback.ayinakidev.workers.dev';

  ipcMain.handle('submit-feedback', async (event, payload) => {
    try {
      if (FEEDBACK_PROXY_URL.includes('YOUR_WORKER_SUBDOMAIN')) {
        throw new Error('Feedback service is not configured yet.');
      }

      let { type, message, contact } = payload || {};

      if (!message || message.trim().length < 10) {
        throw new Error('Message too short — please add more detail.');
      }

      const response = await fetch(FEEDBACK_PROXY_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          type: type || 'general',
          message: String(message).substring(0, 1000),
          contact: contact ? String(contact).substring(0, 100) : '',
          version: app.getVersion() || 'Unknown'
        })
      });

      if (!response.ok) {
        let detail = '';
        try {
          const body = await response.json();
          detail = body.error || '';
        } catch (e) { /* non-JSON error body */ }
        throw new Error(detail || `Feedback service returned ${response.status}`);
      }

      return { success: true };
    } catch (error) {
      console.error('Feedback submission failed:', error);
      return { success: false, error: error.message };
    }
  });

  // --- Diagnostics ---
  // One readable text report (no new dependency, no archive) covering what a
  // support round-trip needs: versions, detected encoders, settings, the
  // updater log, and the last export's stderr. The updater log lives in
  // userData (see updater.js), not %TEMP%.
  ipcMain.handle('diagnostics:export', async () => {
    const logPath = path.join(app.getPath('userData'), 'updater.log');
    const caps = await getEncoderCapabilities().catch(() => null);
    return await collectDiagnostics({
      ffmpegPath,
      store: getSettingsStore(),
      app,
      logPath,
      encoderCaps: caps,
      lastExportStderr
    });
  });

  ipcMain.handle('window:minimize', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win) win.minimize();
  });

  ipcMain.handle('window:maximize', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win) {
      if (win.isMaximized()) {
        win.unmaximize();
      } else {
        win.maximize();
      }
    }
  });

  ipcMain.handle('window:close', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win) win.close();
  });

  ipcMain.handle('app:getVersion', () => {
    return app.getVersion();
  });

  ipcMain.handle('shell:openExternal', (event, url) => {
    if (url && (url.startsWith('https://') || url.startsWith('http://'))) {
      shell.openExternal(url);
    }
  });
}

module.exports = { registerIpcHandlers, _internals: { isSafeTempPath, rememberDeletableExport } };
