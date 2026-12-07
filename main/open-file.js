const fs = require('fs');
const path = require('path');

// Keep this aligned with the renderer's drop filter. Windows may launch the
// app for any file the user associates with it, so the main process validates
// the extension again before handing a path to the renderer.
const VIDEO_EXTENSIONS = Object.freeze(['mp4', 'mkv', 'mov', 'avi', 'webm']);
const VIDEO_EXTENSION_SET = new Set(VIDEO_EXTENSIONS);

// Explorer gives a multi-select one process per file, and a cold second launch
// can take well over a quarter second to reach the running app. Either the
// whole batch lands inside this window and opens as one merge, or the first
// clip opens Trim and every later launch replaces it, so the window is
// deliberately generous.
const OPEN_FILE_BATCH_DELAY_MS = 600;

/**
 * True only for an existing regular file with a supported video extension.
 * Shared by the argv path (Open With / Send To) and the IPC handlers that
 * accept a path from the renderer, so both enforce the same rule.
 *
 * @param {string} filePath
 * @param {object} [deps]
 * @param {Function} [deps.statSync]
 * @returns {boolean}
 */
function isSupportedVideoFile(filePath, deps = {}) {
  if (typeof filePath !== 'string' || filePath.length === 0) return false;
  const statSync = deps.statSync || fs.statSync;
  const ext = path.extname(filePath).slice(1).toLowerCase();
  if (!VIDEO_EXTENSION_SET.has(ext)) return false;
  try {
    return statSync(filePath).isFile();
  } catch (e) {
    return false;
  }
}

/**
 * Pull existing, supported video files out of a process argv array.
 *
 * A packaged launch starts with the exe path, while `electron .` starts with
 * the Electron binary and the app directory. Neither has a video extension, so
 * extension filtering removes both without special-casing argv positions.
 * Invalid entries are ignored instead of failing the whole launch.
 *
 * @param {string[]} argv
 * @param {object} [deps]
 * @param {string} [deps.cwd]
 * @param {Function} [deps.existsSync]
 * @param {Function} [deps.statSync]
 * @param {string} [deps.platform]
 * @returns {string[]} resolved paths, in argv order
 */
function filePathsFromArgv(argv, deps = {}) {
  const cwd = deps.cwd || process.cwd();
  const existsSync = deps.existsSync || fs.existsSync;
  const statSync = deps.statSync || fs.statSync;
  const platform = deps.platform || process.platform;
  const found = [];
  const seen = new Set();

  if (!Array.isArray(argv)) return found;

  for (const raw of argv) {
    if (typeof raw !== 'string' || raw.length === 0 || raw.startsWith('-')) continue;

    let resolved;
    try {
      resolved = path.resolve(cwd, raw);
    } catch (e) {
      continue;
    }

    const ext = path.extname(resolved).slice(1).toLowerCase();
    if (!VIDEO_EXTENSION_SET.has(ext)) continue;

    try {
      if (!existsSync(resolved)) continue;
      if (!statSync(resolved).isFile()) continue;
    } catch (e) {
      continue;
    }

    // Windows paths are case-insensitive, so `C:\Clip.MP4` and
    // `c:\clip.mp4` are the same file. Dedupe on the platform's rules.
    const key = platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (seen.has(key)) continue;
    seen.add(key);
    found.push(resolved);
  }

  return found;
}

/**
 * Hold opened paths until the renderer has finished loading, then send one
 * batch. A second-instance launch can arrive before did-finish-load, and an
 * early send would be dropped with no UI to receive it.
 *
 * @param {object} options
 * @param {function(string[]):void} options.send
 * @param {boolean|function():boolean} [options.isReady]
 * @param {number} [options.batchDelayMs]  Hold a ready batch briefly so
 *   separate Open With / Send To invocations from one Explorer selection arrive
 *   together instead of opening one Trim at a time.
 */
function createOpenFileQueue({ send, isReady = false, batchDelayMs = 0 } = {}) {
  if (typeof send !== 'function') {
    throw new TypeError('createOpenFileQueue requires a send function.');
  }

  let readiness = typeof isReady === 'function' ? isReady : null;
  let ready = readiness ? Boolean(readiness()) : Boolean(isReady);
  let pending = [];
  const pendingKeys = new Set();
  let flushTimer = null;
  const delayMs = Math.max(0, Number(batchDelayMs) || 0);

  function keyFor(filePath) {
    return process.platform === 'win32' ? filePath.toLowerCase() : filePath;
  }

  function isReadyNow() {
    return readiness ? Boolean(readiness()) : ready;
  }

  function clearFlushTimer() {
    if (!flushTimer) return;
    clearTimeout(flushTimer);
    flushTimer = null;
  }

  function flush() {
    clearFlushTimer();
    if (!isReadyNow() || pending.length === 0) return;
    const batch = pending;
    pending = [];
    pendingKeys.clear();

    let sent = false;
    try {
      // A false return means there was no live window yet. Put the paths back
      // instead of dropping a launch that landed during window teardown.
      sent = send(batch) !== false;
    } catch (error) {
      console.error('Failed to deliver opened files:', error);
    }
    if (sent) return;

    pending = batch.concat(pending);
    for (const filePath of batch) pendingKeys.add(keyFor(filePath));
  }

  function scheduleFlush() {
    if (!isReadyNow() || pending.length === 0) return;
    if (delayMs === 0) {
      flush();
      return;
    }
    // One trailing timer: every path that arrives inside the window joins the
    // same batch, and the last arrival starts the clock.
    clearFlushTimer();
    flushTimer = setTimeout(() => {
      flushTimer = null;
      flush();
    }, delayMs);
  }

  function enqueue(paths) {
    const list = Array.isArray(paths) ? paths : [paths];
    let added = 0;

    for (const filePath of list) {
      if (typeof filePath !== 'string' || filePath.length === 0) continue;
      const key = keyFor(filePath);
      if (pendingKeys.has(key)) continue;
      pendingKeys.add(key);
      pending.push(filePath);
      added++;
    }

    if (added > 0) scheduleFlush();
    return added;
  }

  function setReady(value) {
    // An explicit setReady wins over a readiness probe: the renderer's
    // did-finish-load signal is the only thing that should open the gate.
    readiness = null;
    ready = Boolean(value);
    if (ready) scheduleFlush();
    else clearFlushTimer();
  }

  return {
    enqueue,
    setReady,
    flush,
    getPending: () => pending.slice(),
    isReady: isReadyNow
  };
}

module.exports = {
  VIDEO_EXTENSIONS,
  OPEN_FILE_BATCH_DELAY_MS,
  isSupportedVideoFile,
  filePathsFromArgv,
  createOpenFileQueue
};
