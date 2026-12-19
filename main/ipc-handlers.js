const { ipcMain, BrowserWindow, app, shell, nativeImage } = require('electron');
const { spawn, execFile } = require('child_process');
const { openFileDialog, openMultipleFilesDialog, showSaveDialog, pickDirectoryDialog, openImageDialog } = require('./file-manager');
const { probeFile, extractThumbnail, getCreatedThumbnails } = require('./probe-service');
const {
  calculatePlan,
  estimateRequiredBytes,
  colorOutputArgs,
  colorRangeWarnings,
  _internals: { normalizeSpeed }
} = require('./export-planner');
const { planMergePostConvert, createMergeConverter } = require('./merge-export');
const { updateTaskbarProgress, clearTaskbarProgress, setTaskbarError, notifyExportComplete } = require('./taskbar');
const { startExportSleepBlocker, stopExportSleepBlocker } = require('./power-save');
const { Encoder } = require('./encoder');
const { Merger, normalizeTrimPlan, FILTER_JOIN_CHUNK } = require('./merger');
const { pickEncoder, isHardwareEncoder, resolveCpuEncoder, detectAvailableEncoders } = require('./encoder-profiles');
const { extractWaveform, configureDiskCache } = require('./waveform-service');
const { detectSilence, detectDeadAir } = require('./silence-service');
const { collectDiagnostics } = require('./diagnostics');
const gifExporter = require('./gif-exporter');
const { renderFilenameTemplate, buildTemplateVars } = require('./filename-template');
const {
  buildTimelapsePlan,
  buildTimelapseOutputName,
  normalizeSpeed: normalizeTimelapseSpeed
} = require('./timelapse');
const { decodePngBase64 } = require('./image-data');
const { initStores, getSettingsStore } = require('./store');
const { filePathsFromArgv, isSupportedVideoFile } = require('./open-file');
const { sanitizeMergeSession } = require('./merge-session');
const { isSameFile, isExportLeftover, sweepEmptyReservations } = require('./output-path');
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
  // Merge-clip thumbnails (clipsend-thumb-*.jpg) are tracked by probe-service; remove
  // any that the renderer didn't already clean up on clip removal.
  getCreatedThumbnails().forEach(tempPath => {
    fs.promises.unlink(tempPath).catch(() => {});
  });
});

// Orphaned temp files (clipsend-*) only get cleaned on will-quit, which a
// hard crash or Task-Manager kill skips entirely, so leftovers can pile up in
// %TEMP% forever. Sweep anything older than a day at startup; the age gate
// keeps a second running instance's live files untouched. Only the clipsend-
// prefix is swept: a generic name such as thumb-* can belong to another app,
// and deleting that is not ours to do.
const TEMP_SWEEP_MAX_AGE_MS = 24 * 60 * 60 * 1000;

function sweepOrphanedTempFiles() {
  const tempDir = app.getPath('temp');
  fs.readdir(tempDir, (err, entries) => {
    if (err) return;
    const now = Date.now();
    for (const entry of entries) {
      if (!/^clipsend-/.test(entry)) continue;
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

// Names this session holds by creating them. The export itself writes to a
// sibling and promotes it, so a placeholder is never written to: it becomes the
// finished file when the promote replaces it, or is removed when the export
// does not finish.
const reservedOutputPaths = new Map();

// The same reservations, written down: the placeholder is created before the
// export starts, so a hard kill leaves no settleReservation to remove it. The
// next startup sweeps exactly these paths, and only while they are still
// empty. A general zero-byte sweep is deliberately not done: one of those can
// be the user's own file.
const PENDING_RESERVATIONS_KEY = 'pendingOutputReservations';

function reservedPathKey(filePath) {
  return path.resolve(filePath);
}

function readPendingReservations() {
  try {
    const list = getSettingsStore().get(PENDING_RESERVATIONS_KEY);
    return Array.isArray(list) ? list.filter(entry => typeof entry === 'string' && entry !== '') : [];
  } catch (e) {
    return [];
  }
}

function writePendingReservations(list) {
  try {
    getSettingsStore().set(PENDING_RESERVATIONS_KEY, list);
  } catch (e) {
    /* a missing store must not block the export */
  }
}

function rememberPendingReservation(filePath) {
  const key = reservedPathKey(filePath);
  const pending = readPendingReservations();
  if (pending.some(entry => reservedPathKey(entry) === key)) return;
  writePendingReservations([...pending, key]);
}

function forgetPendingReservation(filePath) {
  const key = reservedPathKey(filePath);
  const pending = readPendingReservations();
  const next = pending.filter(entry => reservedPathKey(entry) !== key);
  if (next.length !== pending.length) writePendingReservations(next);
}

/**
 * Startup: remove the placeholders a previous run reserved and never filled.
 */
async function sweepPendingReservations() {
  const pending = readPendingReservations();
  if (pending.length === 0) return [];
  const removed = await sweepEmptyReservations(pending);
  // Every recorded path is settled either way: a removed placeholder is gone,
  // and a path with bytes is a finished export the user now owns.
  writePendingReservations([]);
  return removed;
}

/**
 * Hold a name by creating it exclusively. Checking with `access` only asked
 * whether the name was free: another app could create it while a long encode
 * ran, and the promoted export then replaced that file with no prompt. The
 * create is atomic, so of two exports racing for the same name the second gets
 * EEXIST and takes the next one. Returns false when the name is taken.
 */
async function reserveUniquePath(candidatePath) {
  // Record before the placeholder exists: a crash between the two would leave
  // an empty file that no later run knows about.
  rememberPendingReservation(candidatePath);
  try {
    const handle = await fs.promises.open(candidatePath, 'wx');
    await handle.close();
  } catch (error) {
    forgetPendingReservation(candidatePath);
    if (error && error.code === 'EEXIST') return false;
    throw error;
  }
  reservedOutputPaths.set(reservedPathKey(candidatePath), candidatePath);
  return true;
}

async function getUniqueFilePath(basePath) {
  if (await reserveUniquePath(basePath)) return basePath;

  const parsed = path.parse(basePath);
  let counter = 1;
  while (true) {
    const candidatePath = path.join(parsed.dir, `${parsed.name} (${counter})${parsed.ext}`);
    if (await reserveUniquePath(candidatePath)) return candidatePath;
    counter++;
  }
}

/**
 * Close out a reservation once its export is over. A promoted export left real
 * bytes at the path, so the entry is only forgotten; an aborted one left the
 * empty placeholder this session created, so it is removed instead of being
 * left behind in the user's folder. A path ClipSend never reserved (a
 * dialog-confirmed file, or one of the user's own) is ignored.
 */
async function settleReservation(filePath) {
  if (typeof filePath !== 'string' || filePath === '') return false;
  const key = reservedPathKey(filePath);
  const reserved = reservedOutputPaths.get(key);
  if (reserved === undefined) return false;
  reservedOutputPaths.delete(key);
  forgetPendingReservation(reserved);
  try {
    const stats = await fs.promises.stat(reserved);
    if (!stats.isFile() || stats.size > 0) return false;
    await fs.promises.unlink(reserved);
    return true;
  } catch (e) {
    // Already gone: nothing to remove, and the name is no longer held.
    return false;
  }
}

// --- Recent files ---
// Last opened files (trim loads and merge clip adds), newest first. Only the
// path, a size + mtime identity, and the saved edit are stored; the media
// itself is never touched. A missing path is hidden on read without being
// dropped, so reconnecting a drive brings the row back.
const RECENT_FILES_MAX = 10;

// The stored list is assumed to be an array. A corrupted or hand-edited value
// is reset once instead of making every Open File fail with a TypeError.
function readRecentList() {
  const store = getSettingsStore();
  const value = store.get('recentFiles');
  if (Array.isArray(value)) return value;
  if (value !== undefined && value !== null) store.set('recentFiles', []);
  return [];
}

function recentPathKey(filePath) {
  const resolved = path.resolve(String(filePath));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * Size + mtime is the cheap identity of "this exact file content". A path that
 * now holds a re-encode, a different recording, or a trimmed copy must not
 * resume the trim and preset saved for what used to be there.
 */
function fileIdentity(filePath) {
  try {
    const stats = fs.statSync(filePath);
    return { size: stats.size, mtimeMs: stats.mtimeMs };
  } catch (e) {
    return null; // unreadable right now: record the entry without an identity
  }
}

/**
 * Whether a stored entry still describes the file on disk. Entries written
 * before the identity was stored carry none, so they keep their resume state
 * instead of losing it on the next read; only a contradiction drops it.
 */
function recentIdentityMatches(entry, identity) {
  const known = typeof entry.size === 'number' && typeof entry.mtimeMs === 'number';
  if (!known) return true;
  return entry.size === identity.size && entry.mtimeMs === identity.mtimeMs;
}

function recordRecentFile(filePath) {
  if (typeof filePath !== 'string' || !filePath) return;
  const current = readRecentList();
  const key = recentPathKey(filePath);
  const identity = fileIdentity(filePath);
  // Re-recording a known file must not wipe the resume state attached to it:
  // reopening the same clip has to keep the trim you left on it. State saved
  // for a different version of that file is dropped rather than restored.
  const existing = current.find(e => e && typeof e.path === 'string' && recentPathKey(e.path) === key);
  const list = current.filter(e => e && (!e.path || recentPathKey(e.path) !== key));
  const entry = {
    path: filePath,
    name: path.basename(filePath),
    openedAt: Date.now(),
    state: existing && identity && recentIdentityMatches(existing, identity) ? (existing.state || null) : null
  };
  if (identity) {
    entry.size = identity.size;
    entry.mtimeMs = identity.mtimeMs;
  }
  list.unshift(entry);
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
  const key = recentPathKey(filePath);
  const list = readRecentList();
  const entry = list.find(e => e && typeof e.path === 'string' && recentPathKey(e.path) === key);
  if (!entry) return false;
  entry.state = state;
  getSettingsStore().set('recentFiles', list);
  return true;
}

/**
 * Display list, newest first. Entries whose file is temporarily unavailable
 * (an unplugged drive, an offline share) are hidden for this read but stay in
 * the store, so reconnecting the drive brings the row and its saved edit back.
 */
async function readRecentFiles() {
  const list = readRecentList().filter(e => e && typeof e.path === 'string');
  const checked = await Promise.all(list.map(async (entry) => {
    try {
      const stats = await fs.promises.stat(entry.path);
      if (!stats.isFile()) return null;
      // A path that now points at different content keeps its row (the user
      // did work with this path) but not the edit saved for the old file.
      const identity = { size: stats.size, mtimeMs: stats.mtimeMs };
      return recentIdentityMatches(entry, identity) ? entry : { ...entry, state: null };
    } catch (e) {
      return null;
    }
  }));
  return checked.filter(Boolean);
}

// --- Merge session ---
// The last merge clip list and trims, saved by the renderer after each edit so
// a real exit, Windows shutdown or crash does not lose the setup. Main
// validates on both sides; a corrupt value is cleared instead of restored.
const MERGE_SESSION_KEY = 'mergeSession';

function readMergeSession() {
  const store = getSettingsStore();
  const raw = store.get(MERGE_SESSION_KEY);
  if (raw === undefined || raw === null) return null;
  const clean = sanitizeMergeSession(raw);
  if (!clean) {
    try { store.delete(MERGE_SESSION_KEY); } catch (e) { /* ignore */ }
    return null;
  }
  return clean;
}

function saveMergeSession(session) {
  const clean = sanitizeMergeSession(session);
  if (!clean) return false;
  getSettingsStore().set(MERGE_SESSION_KEY, { ...clean, savedAt: Date.now() });
  return true;
}

function clearMergeSession() {
  try { getSettingsStore().delete(MERGE_SESSION_KEY); } catch (e) { /* ignore */ }
  return true;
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

/**
 * Route Cancel to whichever job is running. Each cancel() only sets a flag and
 * kills the child that job owns, and every job clears its flag on the next
 * run, so cancelling all three is safe and makes the channel the renderer
 * happened to pick irrelevant to whether Cancel lands.
 */
function cancelActiveJob() {
  encoder.cancel();
  gifExporter.cancel();
  merger.cancel();
}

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

// User destinations main itself handed out (save dialog, unique-name picker).
// `merge:export` accepts a path from the renderer only when it is in here, so a
// renderer bug cannot turn the merge into a write anywhere it likes.
const issuedOutputPaths = new Set();
const ISSUED_OUTPUT_LIMIT = 50;

function rememberIssuedOutputPath(filePath) {
  if (typeof filePath !== 'string' || !filePath) return;
  const resolved = path.resolve(filePath);
  issuedOutputPaths.add(resolved);
  if (issuedOutputPaths.size > ISSUED_OUTPUT_LIMIT) {
    issuedOutputPaths.delete(issuedOutputPaths.values().next().value);
  }
}

// Message frames picked through the native dialog. `util:readImage` returns
// file bytes as base64, so it accepts only the paths that dialog produced.
const allowedImagePaths = new Set();
const ALLOWED_IMAGE_LIMIT = 20;

function rememberAllowedImagePath(filePath) {
  if (typeof filePath !== 'string' || !filePath) return;
  const resolved = path.resolve(filePath);
  allowedImagePaths.add(resolved);
  if (allowedImagePaths.size > ALLOWED_IMAGE_LIMIT) {
    allowedImagePaths.delete(allowedImagePaths.values().next().value);
  }
}

// Export handlers still running. `before-quit` cancels them and waits for
// their own cleanup so FFmpeg cannot outlive the window.
const activeExportPromises = new Set();
// Long audio scans (waveform, Tighten, Remove Dead Air) keyed by sender + scanId.
const activeAudioScans = new Map();
let handlersShuttingDown = false;

function trackExport(promise) {
  activeExportPromises.add(promise);
  const settle = () => activeExportPromises.delete(promise);
  promise.then(settle, settle);
  return promise;
}

// One export job at a time, enforced in main. The renderer's own guard covers
// its buttons, but not a second window, an Open With batch, or a retry that
// starts before the previous reply lands. Encoder and Merger are singletons
// with one currentProcess each, so a second job would SIGKILL the first child
// or adopt its progress.
let activeExportJob = null;
// A cancel that lands while a timelapse is still probing or resolving its
// destination. Encoder.runEncode clears its own flag on entry, so this one has
// to survive until the job is handed over.
let timelapseCancelRequested = false;
const BUSY_EXPORT_MESSAGE = 'Wait for the current export to finish before starting another.';

/**
 * Claim the session for one job; refuse the next one while it runs. The claim
 * and the check happen in the same tick, so two IPC calls cannot both pass.
 */
async function withExportJob(kind, run) {
  if (activeExportJob) return { success: false, error: BUSY_EXPORT_MESSAGE };
  activeExportJob = kind;
  try {
    return await run();
  } finally {
    activeExportJob = null;
  }
}

function hasActiveExports() {
  return activeExportPromises.size > 0;
}

async function cancelActiveExports() {
  handlersShuttingDown = true;
  const pendingScans = [];
  for (const scan of activeAudioScans.values()) {
    try {
      scan.controller.abort();
    } catch (e) {}
    pendingScans.push(scan.done);
  }
  // shutdown(), not cancel(): a handler still waiting on a save dialog or a
  // disk check would clear a plain cancel when it reaches the encoder. The
  // shutdown flag survives that handoff and stops the new child at the door.
  if (typeof encoder.shutdown === 'function') encoder.shutdown(); else encoder.cancel();
  if (typeof merger.shutdown === 'function') merger.shutdown(); else merger.cancel();
  if (typeof gifExporter.shutdown === 'function') gifExporter.shutdown(); else gifExporter.cancel();
  const pending = Array.from(activeExportPromises).concat(pendingScans);
  if (pending.length === 0) return;
  // A child that ignores SIGKILL must not hold the quit forever.
  await Promise.race([
    Promise.allSettled(pending),
    new Promise(resolve => setTimeout(resolve, 5000))
  ]);
}

// Settings the renderer is allowed to write. Anything else stays main-owned
// (`recentFiles`, `lastExportDirectory`, window state).
const SETTING_RULES = {
  playbackVolume: (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1,
  playbackMuted: (v) => typeof v === 'boolean',
  hwAccel: (v) => ['auto', 'cpu', 'nvenc', 'qsv', 'amf'].includes(v),
  videoCodec: (v) => v === 'h264' || v === 'av1',
  maxQuality: (v) => typeof v === 'boolean',
  loudnessMatch: (v) => typeof v === 'boolean',
  disableAutoDownscale: (v) => typeof v === 'boolean',
  showWaveform: (v) => typeof v === 'boolean',
  theme: (v) => ['auto', 'light', 'dark'].includes(v),
  fontFamily: (v) => v === 'default' || v === 'opendyslexic',
  filenameTemplateTrim: (v) => typeof v === 'string' && v.length <= 200,
  filenameTemplateMerge: (v) => typeof v === 'string' && v.length <= 200,
  defaultExportDirectory: (v) => typeof v === 'string' && v.length <= 4096,
  shortcuts: (v) => v && typeof v === 'object' && !Array.isArray(v) &&
    Object.keys(v).length <= 100 &&
    Object.values(v).every((value) => typeof value === 'string' && value.length <= 80),
  hasSeenOnboarding: (v) => typeof v === 'boolean',
  timelapseSpeed: (v) => Number.isInteger(v) && v >= 2 && v <= 1000,
  timelapseKeepAudio: (v) => typeof v === 'boolean',
  silencePreset: (v) => ['natural', 'podcast', 'aggressive', 'auto'].includes(v),
  silencePaddingSec: (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 0.25
};

/**
 * Fill main-owned export settings into a renderer plan request. Match loudness
 * is read from the store here rather than sent by the renderer, so every trim
 * export (single, multi-range segment, queued job) follows the one switch the
 * user set, and no caller can be missed. Off unless the user turned it on.
 */
function withStoredExportSettings(settings) {
  if (!settings || typeof settings !== 'object') return settings;
  return { ...settings, loudnessMatch: getSettingsStore().get('loudnessMatch') === true };
}

function isValidSetting(key, value) {
  // hasOwnProperty, not a bare lookup: `constructor` and `toString` exist on
  // Object.prototype, and a bare lookup would treat them as real rules.
  if (typeof key !== 'string' || !Object.prototype.hasOwnProperty.call(SETTING_RULES, key)) {
    return false;
  }
  return SETTING_RULES[key](value);
}

/**
 * Export audio for the merge intermediate. MP3 is audio-only, so the mute
 * button must not remove the stream that the MP3 pass then tries to encode;
 * the trim path already ignores mute for MP3 for the same reason.
 */
function resolveMergeAudio({ skipConvert, postFormat, muted, volume } = {}) {
  if (skipConvert || postFormat === 'mp3') return { muted: false, volume: 1 };
  const gain = typeof volume === 'number' ? volume : 1;
  return { muted: muted === true || gain === 0, volume: gain };
}

/** Whether the intermediate carries audio, for the size budget decision. */
function resolveMergeHasAudio({ skipConvert, postFormat, hasAudio, muted, volume } = {}) {
  if (postFormat === 'mp3') return true;
  if (hasAudio !== undefined) return hasAudio !== false;
  return skipConvert ? true : (muted !== true && volume !== 0);
}

/**
 * A supplied export destination is only trusted when it is one of the
 * pre-encoded segment files the renderer creates in the temp directory. User
 * destinations are always resolved in main.
 */
function isSegmentOutputPath(filePath, plan) {
  if (typeof filePath !== 'string' || !filePath) return false;
  const tempRoot = path.resolve(app.getPath('temp'));
  const resolved = path.resolve(filePath);
  const relative = path.relative(tempRoot, resolved);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return false;
  if (!path.basename(resolved).startsWith('clipsend-seg-')) return false;
  const format = plan && plan.outputFormat;
  const expected = format === 'gif' ? '.gif' : format === 'mp3' ? '.mp3' : format === 'webm' ? '.webm' : '.mp4';
  return path.extname(resolved).toLowerCase() === expected;
}

/**
 * True when the destination reaches any of the inputs. Awaiting the alias
 * check needs a loop: Array.prototype.some cannot await.
 */
async function isAnySameFile(target, candidates) {
  for (const candidate of candidates) {
    if (await isSameFile(target, candidate)) return true;
  }
  return false;
}

/** Remember where the last export landed, for the startup leftover sweep. */
function rememberLastExportDirectory(outputPath) {
  try {
    getSettingsStore().set('lastExportDirectory', path.dirname(path.resolve(outputPath)));
  } catch (e) {
    /* a missing store must not block the export */
  }
}

/**
 * A killed export can leave x264 stats, a raw GIF frame dump or a partial
 * attempt in the folder it was writing to. The folder is remembered in
 * settings, and only names this app creates are removed, so one age gate fits
 * them all: none of these names can belong to another application.
 */
const EXPORT_LEFTOVER_MAX_AGE_MS = 60 * 60 * 1000;

async function sweepExportFolderLeftovers() {
  let dir;
  try {
    dir = getSettingsStore().get('lastExportDirectory');
  } catch (e) {
    return;
  }
  if (typeof dir !== 'string' || !dir) return;
  let entries;
  try {
    entries = await fs.promises.readdir(dir);
  } catch (e) {
    return;
  }
  const now = Date.now();
  await Promise.all(entries.map(async (entry) => {
    if (!isExportLeftover(entry)) return;
    const fullPath = path.join(dir, entry);
    try {
      const stats = await fs.promises.stat(fullPath);
      if (!stats.isFile() || now - stats.mtimeMs <= EXPORT_LEFTOVER_MAX_AGE_MS) return;
      await fs.promises.unlink(fullPath);
    } catch (e) {
      /* best effort */
    }
  }));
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
  sweepExportFolderLeftovers().catch(() => {});
  sweepPendingReservations().catch(() => {});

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
    if (!isSupportedVideoFile(filePath)) {
      return { success: false, error: 'That file is not a supported video.' };
    }
    try {
      const mediaInfo = await probeFile(filePath);
      recordRecentFile(filePath);
      return { success: true, filePath, mediaInfo };
    } catch (error) {
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle('dialog:openSpecificMultipleFiles', async (event, filePaths) => {
    if (!Array.isArray(filePaths) || filePaths.length === 0) return null;
    const supported = filePaths.filter((filePath) => isSupportedVideoFile(filePath));
    if (supported.length === 0) {
      return { success: false, error: 'Those files are not supported videos.' };
    }

    try {
      const tempDir = app.getPath('temp');
      const settled = await limitConcurrentSettled(supported, 3, async (filePath) => {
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
          '-map', '0:v:0'
        ];
        // The timelapse fallback asks for a playable copy without picking a
        // track, and a silent source has none to pick. Mapping `0:a:null`
        // failed those files instead of giving them a preview.
        if (audioOrdinal !== null && audioOrdinal !== undefined && Number.isInteger(Number(audioOrdinal))) {
          args.push('-map', `0:a:${audioOrdinal}`);
        }
        args.push('-c', 'copy', tempPath);

        const ffmpeg = spawn(ffmpegPath, args, { windowsHide: true });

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

  // --- Waveform and audio scans ---
  // A scanId from the renderer enables progress events from main
  // (audio:scanProgress) and cancellation through audio:cancelScan. Callers
  // that omit scanId keep the original quiet request/response behavior.
  const audioScanKey = (event, scanId) => {
    const senderId = event && event.sender && event.sender.id !== undefined && event.sender.id !== null
      ? event.sender.id
      : 'local';
    return `${senderId}:${scanId}`;
  };

  async function runAudioScan(event, scanId, run) {
    const validId = typeof scanId === 'string' && scanId.length > 0 && scanId.length <= 200;
    if (!validId) return { cancelled: false, value: await run(null) };
    const controller = new AbortController();
    const key = audioScanKey(event, scanId);
    const previous = activeAudioScans.get(key);
    if (previous) previous.controller.abort();
    let settleScan;
    const done = new Promise((resolve) => { settleScan = resolve; });
    activeAudioScans.set(key, { controller, done });
    const scanOptions = { signal: controller.signal };
    const sender = event && event.sender;
    if (sender && typeof sender.send === 'function') {
      scanOptions.onProgress = (percent) => {
        try {
          if (typeof sender.isDestroyed !== 'function' || !sender.isDestroyed()) {
            sender.send('audio:scanProgress', { scanId, percent });
          }
        } catch (e) { /* window closed mid-scan */ }
      };
    }
    try {
      const value = await run(scanOptions);
      if (controller.signal.aborted) return { cancelled: true, value: null };
      return { cancelled: false, value };
    } catch (error) {
      if ((error && (error.name === 'AbortError' || error.code === 'ABORT_ERR')) || controller.signal.aborted) {
        return { cancelled: true, value: null };
      }
      throw error;
    } finally {
      if (activeAudioScans.get(key) && activeAudioScans.get(key).controller === controller) {
        activeAudioScans.delete(key);
      }
      settleScan();
    }
  }

  ipcMain.handle('audio:cancelScan', (event, payload = {}) => {
    const scanId = payload && payload.scanId;
    if (typeof scanId !== 'string' || !scanId) return false;
    const key = audioScanKey(event, scanId);
    const scan = activeAudioScans.get(key);
    if (!scan) return false;
    scan.controller.abort();
    return true;
  });

  ipcMain.handle('waveform:get', async (event, { filePath, audioIndex, scanId, durationSec } = {}) => {
    try {
      const { cancelled, value } = await runAudioScan(event, scanId, async (scanOptions) => {
        if (!scanOptions) return extractWaveform(filePath, audioIndex);
        const options = { ...scanOptions };
        const total = Number(durationSec);
        if (Number.isFinite(total) && total > 0) options.totalDurationSec = total;
        return extractWaveform(filePath, audioIndex, 2000, options);
      });
      if (cancelled) return null;
      return value;
    } catch (err) {
      console.error('Waveform extraction failed:', err);
      return null;
    }
  });

  // --- Tighten (silence auto-trim) ---
  // Reuses the waveform extraction's PCM analysis, so finding the first and
  // last audible moment costs no extra FFmpeg pass and shares the peaks cache.
  // `bounds` is null when there is nothing worth trimming.
  ipcMain.handle('trim:detectSilence', async (event, { filePath, audioIndex, clipDuration, audioStartSec, audioDurationSec, threshold, minSilenceSec, preset, adaptive, scanId }) => {
    try {
      const options = {};
      if (Number.isFinite(audioStartSec)) options.audioStartSec = audioStartSec;
      if (Number.isFinite(audioDurationSec) && audioDurationSec > 0) options.audioDurationSec = audioDurationSec;
      if (Number.isFinite(threshold)) options.threshold = threshold;
      if (Number.isFinite(minSilenceSec)) options.minSilenceSec = minSilenceSec;
      if (typeof preset === 'string' && preset) options.preset = preset;
      if (adaptive === true) options.adaptive = true;
      const { cancelled, value: bounds } = await runAudioScan(event, scanId, (scanOptions) =>
        detectSilence(filePath, audioIndex, clipDuration, scanOptions ? { ...options, ...scanOptions } : options)
      );
      if (cancelled) return { success: false, cancelled: true };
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
  ipcMain.handle('trim:detectDeadAir', async (event, { filePath, audioIndex, clipDuration, startSec, endSec, audioStartSec, audioDurationSec, threshold, minSilenceSec, paddingSec, preset, adaptive, scanId }) => {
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
      const { cancelled, value: result } = await runAudioScan(event, scanId, (scanOptions) =>
        detectDeadAir(filePath, audioIndex, clipDuration, scanOptions ? { ...options, ...scanOptions } : options)
      );
      if (cancelled) return { success: false, cancelled: true };
      return { success: true, result };
    } catch (error) {
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle('export:calculatePlan', (event, { mediaInfo, trimIn, trimOut, settings }) => {
    try {
      const plan = calculatePlan(mediaInfo, trimIn, trimOut, withStoredExportSettings(settings));
      return { success: true, plan };
    } catch (error) {
      // planFix carries the structured "what would work" numbers (longest clip
      // that fits, smallest target that fits) so the renderer can offer a
      // one-click trim instead of making the user read prose and guess.
      return { success: false, error: error.message, planFix: error.planFix || null };
    }
  });

  async function runExportStart(event, { mediaInfo, trimIn, trimOut, settings, outputPath } = {}) {
    if (handlersShuttingDown) return { success: false, cancelled: true };
    // The renderer sends the inputs, never the argv array. Recomputing the plan
    // here means a compromised renderer cannot choose FFmpeg's arguments, and
    // the free-space estimate comes from main's own arithmetic.
    let plan;
    try {
      plan = calculatePlan(mediaInfo, trimIn, trimOut, withStoredExportSettings(settings));
    } catch (error) {
      return { success: false, error: error.message, planFix: error.planFix || null };
    }

    const inputFilePath = mediaInfo && mediaInfo.filePath;
    if (typeof inputFilePath !== 'string' || !inputFilePath) {
      return { success: false, error: 'No video is loaded for this export.' };
    }

    if (outputPath) {
      // The only destination the renderer may name is one of the segment temps
      // it created; every user-facing destination is resolved in main below.
      if (!isSegmentOutputPath(outputPath, plan)) {
        return { success: false, error: 'ClipSend could not use that export path.' };
      }
    } else {
      const parsedInput = path.parse(inputFilePath);
      const isGif = plan.outputFormat === 'gif';
      const isMp3 = plan.outputFormat === 'mp3';
      const isWebm = plan.outputFormat === 'webm';
      // The container always follows the format picker: mp4/webm for video
      // (H.264/AV1 and VP9/AV1 respectively), gif/mp3 for their own formats.
      const ext = isGif ? '.gif' : isMp3 ? '.mp3' : isWebm ? '.webm' : '.mp4';
      // User-configurable filename template (Settings -> Filename Templates).
      // The plan carries codec/resolution/size, so all tokens are available
      // at naming time, even when the save dialog is bypassed by a default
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
      rememberIssuedOutputPath(outputPath);
    }

    // Resolves a junction or subst alias too: the same folder under a second
    // name must not let the promote rename over the clip being read.
    if (await isSameFile(outputPath, inputFilePath)) {
      await settleReservation(outputPath);
      return {
        success: false,
        error: 'Choose a different file name. The export cannot replace the video you are working on.'
      };
    }
    rememberLastExportDirectory(outputPath);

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
      // fire completion toasts: the final merged file is what matters.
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
      // The reserved name is either the finished file or an empty placeholder
      // from an export that did not finish.
      await settleReservation(outputPath);
    }
  }

  ipcMain.handle('export:start', (event, args) => trackExport(withExportJob('trim', () => runExportStart(event, args || {}))));

  /**
   * Timelapse: probe one source, resolve the destination, run one streaming
   * encode through the shared Encoder. The renderer sends a path and a speed,
   * never FFmpeg arguments, and main reads the quality setting itself.
   */
  async function runTimelapseStart(event, { filePath, speed, keepAudio, crop } = {}) {
    if (handlersShuttingDown) return { success: false, cancelled: true };
    timelapseCancelRequested = false;

    const rate = normalizeTimelapseSpeed(speed);
    if (!rate) return { success: false, error: 'Pick a timelapse speed between 2x and 1000x.' };
    if (typeof filePath !== 'string' || !filePath.trim()) {
      return { success: false, error: 'Choose a video to timelapse.' };
    }

    let mediaInfo;
    try {
      mediaInfo = await probeFile(filePath);
    } catch (error) {
      return { success: false, error: error.message };
    }
    // The probe can take a moment on a network drive, and Cancel is clickable
    // the whole time.
    if (timelapseCancelRequested) return { success: false, cancelled: true };

    const defaultName = `${buildTimelapseOutputName(filePath, rate)}.mp4`;
    const defaultExportDir = getSettingsStore().get('defaultExportDirectory');
    let outputPath;
    if (defaultExportDir && fs.existsSync(defaultExportDir)) {
      outputPath = await getUniqueFilePath(path.join(defaultExportDir, defaultName));
    } else {
      outputPath = await showSaveDialog(defaultName);
      if (!outputPath) return null; // Cancelled
    }
    rememberIssuedOutputPath(outputPath);

    if (await isSameFile(outputPath, filePath)) {
      await settleReservation(outputPath);
      return {
        success: false,
        error: 'Choose a different file name. A timelapse cannot replace the video it is reading.'
      };
    }
    rememberLastExportDirectory(outputPath);

    let plan;
    try {
      plan = buildTimelapsePlan({
        mediaInfo,
        speed: rate,
        keepAudio: keepAudio === true,
        // CPU H.264 on purpose: the job decodes every source frame, so the
        // encoder is never the bottleneck, and a hardware encoder would add
        // an init-failure path to a run that can last half an hour.
        encoder: 'libx264',
        maxQuality: getSettingsStore().get('maxQuality') !== false,
        colorArgs: colorOutputArgs([mediaInfo]),
        // Trim's crop settings, clamped to the probed frame in the planner.
        crop
      });
    } catch (error) {
      await settleReservation(outputPath);
      return { success: false, error: error.message };
    }

    const win = BrowserWindow.fromWebContents(event.sender);
    const sendProgress = createProgressThrottler((percent, status) => {
      if (!event.sender.isDestroyed()) {
        event.sender.send('timelapse:progress', { percent, status });
      }
      updateTaskbarProgress(win, percent);
    });

    // A recording at a low speed still writes a full-resolution MP4, and the
    // encoder writes its temp sibling beside it. The source size divided by
    // the speed, doubled for headroom, is the honest upper bound.
    try {
      const sourceMB = Number(mediaInfo.fileSize) > 0 ? mediaInfo.fileSize / (1024 * 1024) : 0;
      await assertDiskSpaceFor(path.dirname(outputPath), estimateRequiredBytes({
        estimatedSizeMB: Math.max(50, (sourceMB / rate) * 2),
        twoPass: false,
        outputFormat: 'mp4',
        width: mediaInfo.width,
        height: mediaInfo.height,
        clipDuration: plan.clipDuration
      }));
    } catch (error) {
      await settleReservation(outputPath);
      return { success: false, error: error.message };
    }

    // A cancel can land between the probe and this point (the save dialog, the
    // free-space check). runEncode would clear the encoder's own flag.
    if (timelapseCancelRequested) {
      await settleReservation(outputPath);
      return { success: false, cancelled: true };
    }

    let sleepBlockerStarted = false;
    try {
      // A ten hour decode is exactly the job Windows must not suspend for.
      startExportSleepBlocker();
      sleepBlockerStarted = true;

      const result = await encoder.runEncode(plan, outputPath, sendProgress);

      if (result && result.success) {
        // The real output length, not the pre-run estimate: the probe and the
        // encode can disagree by a frame. A failed probe leaves it unknown
        // rather than reporting a zero-length file.
        try {
          const produced = await probeFile(outputPath);
          result.outputDurationSec = produced.duration;
        } catch (error) {
          result.outputDurationSec = null;
        }
        // Same color honesty as trim and merge: an HDR source is flattened to
        // 8-bit SDR here, and the completion panel says so.
        const colorWarnings = colorRangeWarnings([mediaInfo])
          .map((w) => `${w.title}. ${w.body}`);
        if (colorWarnings.length > 0) result.warnings = colorWarnings;
      }

      finishExport(win, result, 'Timelapse');
      return result;
    } catch (error) {
      if (/cancell/i.test(String(error && error.message))) {
        clearTaskbarProgress(win);
        return { success: false, cancelled: true };
      }
      setTaskbarError(win);
      rememberExportStderr(error);
      return { success: false, error: error.message, details: error.details };
    } finally {
      if (sleepBlockerStarted) stopExportSleepBlocker();
      await settleReservation(outputPath);
    }
  }

  ipcMain.handle('timelapse:start', (event, args) => trackExport(withExportJob('timelapse', () => runTimelapseStart(event, args || {}))));

  ipcMain.handle('timelapse:cancel', (event) => {
    timelapseCancelRequested = true;
    cancelActiveJob();
    clearTaskbarProgress(BrowserWindow.fromWebContents(event.sender));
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
      const resolved = await getUniqueFilePath(targetPath);
      rememberIssuedOutputPath(resolved);
      return resolved;
    } else {
      const picked = await showSaveDialog(defaultName);
      if (picked) rememberIssuedOutputPath(picked);
      return picked;
    }
  });

  async function runMergeExport(event, { filePaths, outputPath, trims, options = {} } = {}) {
    if (handlersShuttingDown) return { success: false, cancelled: true };
    if (!Array.isArray(filePaths) || filePaths.length === 0) {
      return { success: false, error: 'Add at least one clip to merge.' };
    }
    if (outputPath) {
      // Only a destination main handed out in this session is accepted, and a
      // merge can never write over one of its own inputs.
      if (!issuedOutputPaths.has(path.resolve(outputPath))) {
        return { success: false, error: 'ClipSend could not use that export path.' };
      }
      if (await isAnySameFile(outputPath, filePaths)) {
        return { success: false, error: 'Choose a different name. A merge cannot write over one of its own clips.' };
      }
    }

    const win = BrowserWindow.fromWebContents(event.sender);
    // Same throttle as the trim export: a join emits a time= line per FFmpeg
    // progress block, and each one is an IPC round trip plus a taskbar repaint.
    const sendMergeProgress = createProgressThrottler((percent, status) => {
      if (!event.sender.isDestroyed()) {
        event.sender.send('merge:progress', { percent, status });
      }
      updateTaskbarProgress(win, percent);
    });

    // Video codec: an explicit options.codec wins (the trim-mode multi-segment
    // path pre-encodes each segment in the final codec and only needs a pure
    // concat), otherwise the persisted setting applies. WebM cannot carry
    // H.264, so an H.264 request is remapped to VP9 for the final encode.
    const videoCodec = options.codec || getSettingsStore().get('videoCodec') || 'h264';

    // Shared export settings: format (mp4/webm/gif/mp3), non-native
    // resolution, and an explicit target size. The fast lossless merge path
    // is preserved unless one of these asks for a post-conversion. AV1 still
    // forces a post-conversion, but the container always follows the format
    // picker: AV1 muxes into MP4 (AAC) or WebM (Opus) as chosen.
    const requestedFormat = options.format === 'gif' || options.format === 'mp3' || options.format === 'webm'
      ? options.format
      : 'mp4';

    // Probe once here for two decisions that must happen before the save
    // dialog: the MP3 audio check and whether the merge will write temp files
    // (which need free space on the temp drive). runMerge probes the same
    // files again, but the merger's probe cache is keyed by path + size +
    // mtime, so the second pass costs no extra FFmpeg run.
    const requestedOrdinals = Array.isArray(trims) ? trims.map((trim) => trim && trim.audioOrdinal) : [];
    let mergeClips = [];
    try {
      const compat = await merger.checkCompatibility(filePaths, requestedOrdinals);
      mergeClips = compat && Array.isArray(compat.clips) ? compat.clips : [];
    } catch (e) {
      // An unreadable clip is the merge's own error to report (after the
      // dialog, where the user expects it). Neither decision below can claim
      // anything without a probe, so both stay off.
      mergeClips = [];
    }

    // MP3 is an audio file, so a merge of clips that carry no audio cannot
    // produce anything worth keeping. The trim planner refuses the same case;
    // without this, the exact same source exports as a silent MP3 through the
    // merge path. The multi-segment flow arrives with MP3 spans that are
    // already encoded, so it is skipped.
    if (requestedFormat === 'mp3' && options.skipConvert !== true && options.audioOnly !== true) {
      const clips = mergeClips;
      const hasAudibleTrack = clips.some((clip, index) => {
        const tracks = Array.isArray(clip.audioTracks) ? clip.audioTracks : [];
        const wanted = Number(requestedOrdinals[index]);
        const ordinal = Number.isInteger(wanted) && wanted >= 0 ? wanted : 0;
        return tracks.some((track) => {
          const trackOrdinal = Number(track && track.audioOrdinal);
          return (Number.isInteger(trackOrdinal) ? trackOrdinal : 0) === ordinal && !!(track && track.codec);
        });
      });
      if (clips.length > 0 && !hasAudibleTrack) {
        return {
          success: false,
          error: 'Cannot export MP3: these clips have no audio tracks. Pick a video format or add a clip with audio.'
        };
      }
    }
    const mergeHasAudio = resolveMergeHasAudio({
      skipConvert: options.skipConvert === true,
      postFormat: requestedFormat,
      hasAudio: options.hasAudio,
      muted: options.muted,
      volume: options.volume
    });
    // Same color tags the trim path writes, from the clips probed above: a
    // deep-color source that declares its color keeps that meaning through the
    // merge re-encode.
    const mergeColorArgs = colorOutputArgs(mergeClips);
    const plan = planMergePostConvert({
      ...options,
      codec: videoCodec,
      hasAudio: mergeHasAudio,
      colorArgs: mergeColorArgs
    });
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
    // At zero volume the track is silent, so drop it instead of paying for an
    // audio stream that contributes nothing. MP3 is the exception: it is the
    // audio file, so the mute state must not remove the stream it converts.
    const mergeAudio = resolveMergeAudio({
      skipConvert: options.skipConvert === true,
      postFormat,
      muted: options.muted,
      volume: options.volume
    });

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

    if (await isAnySameFile(outputPath, filePaths)) {
      await settleReservation(outputPath);
      return { success: false, error: 'Choose a different name. A merge cannot write over one of its own clips.' };
    }
    rememberIssuedOutputPath(outputPath);
    rememberLastExportDirectory(outputPath);

    const outputExt = path.extname(outputPath);
    const mergeConverter = createMergeConverter({
      merger,
      fs,
      path,
      os,
      isHardwareEncoderFailure,
      resolveCpuEncoder
    });

    let mergeOutputPath = outputPath;
    let mergeTempFile = null;
    if (needsPostConvert) {
      // A post-conversion is part of the export, so even an MP4 target joins
      // into a temp first. runMerge would otherwise replace the destination
      // before the conversion (AV1, a resize or a size cap) has succeeded.
      mergeTempFile = path.join(
        os.tmpdir(),
        `clipsend-merge-${Date.now()}-${Math.floor(Math.random() * 10000)}.mp4`
      );
      mergeOutputPath = mergeTempFile;
    }

    // Disk-space preflight (merge): the intermediate merge output and the
    // final converted file coexist while post-converting (WebM retries keep a
    // fresh copy of the intermediate per attempt), so budget for the worst
    // combination on the destination drive. The intermediate itself goes to
    // the temp drive, which gets its own check so a full system drive cannot
    // pass this gate and fail halfway through the join.
    let sourceBytes = 0;
    for (const fp of filePaths) {
      try { sourceBytes += (await fs.promises.stat(fp)).size; } catch (e) { /* ignore */ }
    }
    const sourceMB = sourceBytes / (1024 * 1024);
    // Trimmed clips and large joins write their intermediates to the OS temp
    // folder, not next to the destination. The post-convert intermediate is
    // already checked below; this covers the case where the merge itself is
    // the only temp writer, so a full system drive cannot pass this gate and
    // then fail halfway through the join. normalizeTrimPlan is the merger's own
    // definition of "this clip needs a trimmed temp", so a trim that only cuts
    // the tail counts too; guessing from trimIn alone would miss it.
    const plansTempWork = !mergeTempFile && (
      filePaths.length > FILTER_JOIN_CHUNK ||
      (mergeClips.length > 0 &&
        normalizeTrimPlan(filePaths, trims, mergeClips.map((clip) => clip.duration))
          .some((task) => task.isTrimmed))
    );
    try {
      await assertDiskSpaceFor(path.dirname(outputPath), estimateRequiredBytes({
        estimatedSizeMB: postTargetSizeMB || sourceMB,
        mergeIntermediateMB: (needsPostConvert ? sourceMB : 0) + (isWebmRetry ? sourceMB : 0)
      }));
      if (mergeTempFile) {
        await assertDiskSpaceFor(path.dirname(mergeTempFile), estimateRequiredBytes({
          mergeIntermediateMB: sourceMB
        }));
      } else if (plansTempWork) {
        await assertDiskSpaceFor(os.tmpdir(), estimateRequiredBytes({
          mergeIntermediateMB: sourceMB
        }));
      }
    } catch (e) {
      setTaskbarError(win);
      await settleReservation(outputPath);
      return { success: false, error: e.message };
    }

    // On success postConvertMerged renames the intermediate into place; on
    // failure it may still exist, so drop it. One exception: a CANCEL mid-
    // conversion surfaces the merge as done. The merged content is complete
    // and deleting it would leave the modal pointing at nothing. Keep it, but
    // as an honest MP4 next to the destination: the intermediate is always
    // H.264/AAC, and renaming it to the picked .webm/.gif/.mp3 name would
    // mislabel the file.
    const cleanupMergeTemp = async (result) => {
      if (!mergeTempFile || !fs.existsSync(mergeTempFile)) return result;
      if (result && result.filePath === mergeTempFile) {
        let preservedPath = null;
        try {
          const dir = path.dirname(outputPath);
          const base = path.basename(outputPath, path.extname(outputPath));
          preservedPath = await getUniqueFilePath(path.join(dir, `${base}.mp4`));
          try {
            fs.renameSync(mergeTempFile, preservedPath);
          } catch (renameError) {
            // The temp folder and the destination can be on different drives,
            // where a rename always fails with EXDEV. Copy the finished merge
            // next to the destination instead of dropping it.
            fs.copyFileSync(mergeTempFile, preservedPath);
            fs.unlinkSync(mergeTempFile);
          }
          result.filePath = preservedPath;
          result.strategy = `${result.strategy || 'Merge'} + conversion cancelled (saved as MP4)`;
        } catch (e) {
          // Nothing could be saved by the destination: keep pointing at the
          // finished merge instead of reporting a path that does not hold it.
          result.filePath = mergeTempFile;
          result.warning =
            `The conversion was cancelled and the merged file could not be copied next to the destination: ${e.message} ` +
            `It is still at ${mergeTempFile}.`;
        } finally {
          // A reserved fallback name that never received the file is still an
          // empty placeholder; settleReservation removes it.
          if (preservedPath) await settleReservation(preservedPath);
        }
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
      await settleReservation(outputPath);
    }
  }

  ipcMain.handle('merge:export', (event, args) => trackExport(withExportJob('merge', () => runMergeExport(event, args || {}))));

  // The multi-segment flow resolves its merged destination before the segments
  // encode, so main holds that name for the whole run. If the user cancels a
  // segment the merge never starts, and the renderer hands the destination back
  // here: only ClipSend's own still-empty placeholder is ever removed.
  ipcMain.handle('merge:releaseDestination', (event, filePath) => settleReservation(filePath));

  ipcMain.handle('merge:cancel', (event) => {
    cancelActiveJob();
    clearTaskbarProgress(BrowserWindow.fromWebContents(event.sender));
  });
  
  ipcMain.handle('settings:set', (event, key, value) => {
    // The renderer writes preferences, not arbitrary store keys. A wrong type
    // here would otherwise reach FFmpeg or the window sizing code later.
    if (!isValidSetting(key, value)) {
      console.warn('[settings] Refused unknown or invalid setting:', String(key));
      return false;
    }
    getSettingsStore().set(key, value);
    return true;
  });
  
  ipcMain.handle('settings:getAll', () => getSettingsStore().store);

  // --- Recent files ---
  ipcMain.handle('recent:list', () => readRecentFiles());

  ipcMain.handle('recent:record', (event, filePath) => {
    if (!isSupportedVideoFile(filePath)) return false;
    recordRecentFile(filePath);
    return true;
  });

  ipcMain.handle('recent:remove', (event, filePath) => {
    if (typeof filePath !== 'string' || !filePath) return false;
    const key = recentPathKey(filePath);
    getSettingsStore().set('recentFiles', readRecentList().filter(
      e => !e || typeof e.path !== 'string' || recentPathKey(e.path) !== key
    ));
    return true;
  });

  ipcMain.handle('recent:saveState', (event, { filePath, state } = {}) => {
    return saveRecentState(filePath, state);
  });

  ipcMain.handle('recent:clear', () => {
    getSettingsStore().set('recentFiles', []);
    return true;
  });

  // --- Merge session ---
  ipcMain.handle('merge:loadSession', () => readMergeSession());
  ipcMain.handle('merge:saveSession', (event, session) => saveMergeSession(session));
  ipcMain.handle('merge:clearSession', () => clearMergeSession());

  // Watermark image picker (PNG/JPG; the slim FFmpeg decodes both). The picked
  // path is remembered so `util:readImage` can tell it apart from any other
  // path a renderer might name.
  ipcMain.handle('dialog:openImage', async () => {
    const filePath = await openImageDialog();
    if (filePath) rememberAllowedImagePath(filePath);
    return filePath;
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
      const resolved = path.resolve(filePath);
      if (!allowedImagePaths.has(resolved)) {
        return { success: false, error: 'Pick the image again from the dialog.' };
      }
      const stats = await fs.promises.stat(resolved);
      // A watermark is a logo, not a photo library: refuse anything huge
      // rather than pushing a 200 MB buffer through IPC.
      const MAX_IMAGE_BYTES = 25 * 1024 * 1024;
      if (stats.size > MAX_IMAGE_BYTES) {
        return { success: false, error: 'Image is too large (max 25 MB)' };
      }
      const data = await fs.promises.readFile(resolved);
      const ext = path.extname(resolved).toLowerCase();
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
    cancelActiveJob();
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
  // worker.js). The Discord webhook URL is a secret on the worker only. It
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
        throw new Error('Message too short: please add more detail.');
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

module.exports = {
  registerIpcHandlers,
  cancelActiveExports,
  hasActiveExports,
  _internals: {
    isSafeTempPath,
    rememberDeletableExport,
    isValidSetting,
    resolveMergeAudio,
    resolveMergeHasAudio,
    isSegmentOutputPath,
    readRecentFiles,
    sweepExportFolderLeftovers,
    sweepPendingReservations,
    getUniqueFilePath
  }
};
