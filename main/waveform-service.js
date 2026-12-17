const { spawn } = require('child_process');
const { toInt16Samples } = require('./pcm');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

let ffmpegPath = path.join(__dirname, '..', 'bin', 'ffmpeg.exe');
if (ffmpegPath.includes('app.asar')) {
  ffmpegPath = ffmpegPath.replace('app.asar', 'app.asar.unpacked');
}

/**
 * Bounded LRU Cache for Waveforms (Max 50 entries, Max 5MB total memory)
 */
const MAX_CACHE_SIZE = 50;
const MAX_CACHE_BYTES = 5 * 1024 * 1024; // 5 MB

// Display waveforms ask for 2,000 points. Dead-air analysis asks for enough
// detail to see a sub-second gap in a long recording, so allow a larger array;
// 500,000 points is about 2 MB and still fits the cache budget.
const MAX_WAVEFORM_POINTS = 500000;
const waveformCache = new Map();
let currentCacheBytes = 0;

function setCache(key, value) {
  const valueBytes = value.byteLength || (value.length * 4);

  // Reject caching single items larger than maximum cache capacity
  if (valueBytes > MAX_CACHE_BYTES) {
    if (process.env.NODE_ENV !== 'test') {
      console.warn(`[waveform-service] Waveform size (${(valueBytes / 1024 / 1024).toFixed(2)} MB) exceeds maximum cache capacity (${(MAX_CACHE_BYTES / 1024 / 1024).toFixed(2)} MB). Skipping cache.`);
    }
    return;
  }

  if (waveformCache.has(key)) {
    const oldVal = waveformCache.get(key);
    currentCacheBytes -= (oldVal.byteLength || (oldVal.length * 4));
    waveformCache.delete(key);
  }

  // Evict until under byte limit and count limit
  while (
    (waveformCache.size >= MAX_CACHE_SIZE || currentCacheBytes + valueBytes > MAX_CACHE_BYTES) &&
    waveformCache.size > 0
  ) {
    const firstKey = waveformCache.keys().next().value;
    const firstVal = waveformCache.get(firstKey);
    currentCacheBytes -= (firstVal.byteLength || (firstVal.length * 4));
    waveformCache.delete(firstKey);
  }

  currentCacheBytes = Math.max(0, currentCacheBytes);
  waveformCache.set(key, value);
  currentCacheBytes += valueBytes;
}

function getCache(key) {
  if (!waveformCache.has(key)) return null;
  const value = waveformCache.get(key);
  waveformCache.delete(key);
  waveformCache.set(key, value);
  return value;
}

// ---------------------------------------------------------------------------
// Disk tier
//
// The in-memory LRU above dies with the process, so reopening the same clip in
// a later session recomputes every peak with FFmpeg. A small JSON cache on disk
// keyed by the source file's path + mtime + size makes that instant, and any
// entry whose source changed is discarded and rebuilt. The tier is opt-in:
// until configureDiskCache() supplies a directory it is completely inert, which
// keeps unit tests hermetic.
// ---------------------------------------------------------------------------

const MAX_DISK_ENTRIES = 60;
const MAX_DISK_ENTRY_BYTES = 5 * 1024 * 1024; // 5 MB

let diskCacheDir = null;

/**
 * Point the disk tier at a directory. A falsy value disables it entirely.
 * The directory is created lazily on the first write, never here.
 */
function configureDiskCache(dir) {
  diskCacheDir = (typeof dir === 'string' && dir) ? dir : null;
}

function getDiskCacheDir() {
  return diskCacheDir;
}

/** Deterministic entry filename for a cache key. */
function diskEntryPath(key) {
  const hash = crypto.createHash('sha1').update(String(key)).digest('hex');
  return path.join(diskCacheDir, `${hash}.json`);
}

/** Delete one entry, ignoring every failure (it may already be gone). */
function deleteDiskEntry(entryPath) {
  // Returned, not fired and forgotten: readDiskCache is async, and both the
  // caller and its test treat the entry as gone once it returns. An unawaited
  // unlink left the file on disk for a moment longer, which under load and a
  // Windows virus scan widened into a window where the stale entry was still
  // there.
  return fs.promises.unlink(entryPath).catch(() => {});
}

/**
 * Read a cached peak array for key, but only when the source file is byte-for-
 * byte the one the entry was built from (same mtime + size). Returns null on
 * any mismatch, absence, or malformed entry - the caller then recomputes.
 */
async function readDiskCache(key, filePath, numPoints) {
  if (!diskCacheDir) return null;

  let stat;
  try {
    stat = await fs.promises.stat(filePath);
  } catch (e) {
    return null; // unreadable source: leave any entry for a later attempt
  }

  const entryPath = diskEntryPath(key);
  let raw;
  try {
    raw = await fs.promises.readFile(entryPath, 'utf8');
  } catch (e) {
    return null; // no entry yet
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    await deleteDiskEntry(entryPath); // corrupt: drop it and recompute
    return null;
  }

  const valid = parsed
    && parsed.key === key
    && parsed.mtimeMs === stat.mtimeMs
    && parsed.size === stat.size
    && parsed.points === numPoints
    && Array.isArray(parsed.peaks)
    && parsed.peaks.length === numPoints;

  if (!valid) {
    await deleteDiskEntry(entryPath); // stale (source changed) or wrong shape
    return null;
  }

  return new Float32Array(parsed.peaks);
}

/**
 * Keep the disk tier bounded: at most MAX_DISK_ENTRIES files, oldest first.
 * Best-effort - a failure here must never surface.
 */
async function evictDiskCache() {
  if (!diskCacheDir) return;
  let names;
  try {
    names = await fs.promises.readdir(diskCacheDir);
  } catch (e) {
    return;
  }

  const entries = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const full = path.join(diskCacheDir, name);
    try {
      const st = await fs.promises.stat(full);
      entries.push({ full, mtimeMs: st.mtimeMs });
    } catch (e) {
      /* vanished mid-scan: ignore */
    }
  }

  if (entries.length <= MAX_DISK_ENTRIES) return;
  entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
  const removeCount = entries.length - MAX_DISK_ENTRIES;
  for (let i = 0; i < removeCount; i++) {
    try {
      await fs.promises.unlink(entries[i].full);
    } catch (e) {
      /* ignore */
    }
  }
}

/**
 * Persist one entry. Fire-and-forget by design: the write is never awaited on
 * the extraction path, and every failure (including the returned promise) is
 * swallowed so a read-only or full disk can't break a waveform load.
 */
function writeDiskCache(key, filePath, numPoints, peaks) {
  if (!diskCacheDir || !peaks) return;
  Promise.resolve()
    .then(async () => {
      const stat = await fs.promises.stat(filePath);
      const payload = JSON.stringify({
        key,
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        points: numPoints,
        peaks: Array.from(peaks)
      });
      if (Buffer.byteLength(payload, 'utf8') > MAX_DISK_ENTRY_BYTES) return;
      await fs.promises.mkdir(diskCacheDir, { recursive: true });
      await fs.promises.writeFile(diskEntryPath(key), payload, 'utf8');
      await evictDiskCache();
    })
    .catch(() => {});
}

const { Worker } = require('worker_threads');

function makeAbortError() {
  const err = new Error('Waveform extraction cancelled.');
  err.name = 'AbortError';
  err.code = 'ABORT_ERR';
  return err;
}

function normalizeRangeOptions(options = {}) {
  const startRaw = Number(options.startSec);
  const durationRaw = Number(options.durationSec);
  const hasRange = options.startSec !== undefined && options.startSec !== null &&
    Number.isFinite(startRaw) && startRaw >= 0 &&
    options.durationSec !== undefined && options.durationSec !== null &&
    Number.isFinite(durationRaw) && durationRaw > 0;
  const startSec = hasRange ? Math.max(0, startRaw) : 0;
  const durationSec = hasRange ? durationRaw : 0;
  const totalRaw = Number(options.totalDurationSec);
  const totalDurationSec = Number.isFinite(totalRaw) && totalRaw > 0
    ? totalRaw
    : (hasRange ? durationSec : 0);
  return {
    hasRange,
    startSec,
    durationSec,
    totalDurationSec,
    onProgress: typeof options.onProgress === 'function' ? options.onProgress : null,
    signal: options.signal || null
  };
}

/** Cache keys for ranged extractions stay separate from whole-file entries. */
function waveformCacheKey(filePath, trackIndex, numPoints, range = null) {
  const base = `${filePath}_${trackIndex}_${numPoints}`;
  if (!range || !range.hasRange) return base;
  const startMs = Math.round(range.startSec * 1000);
  const durationMs = Math.round(range.durationSec * 1000);
  return `${base}_r${startMs}_${durationMs}`;
}

function waveformFfmpegArgs(filePath, trackIndex, range) {
  const args = ['-nostdin', '-y'];
  if (range && range.hasRange) {
    args.push('-ss', String(range.startSec));
  }
  args.push('-i', filePath);
  if (range && range.hasRange) {
    args.push('-t', String(range.durationSec));
  }
  args.push('-map', `0:a:${trackIndex}`, '-ac', '1', '-ar', '8000', '-f', 's16le', '-');
  return args;
}

function reportWaveformProgress(range, percent) {
  if (!range || !range.onProgress) return;
  const pct = Math.max(0, Math.min(100, Number(percent) || 0));
  try {
    range.onProgress(pct);
  } catch (e) {}
}

/**
 * Extract waveform peaks using a worker thread to keep the main event loop smooth.
 *
 * Checks the memory tier first, then the (optional) disk tier, and only then
 * spawns FFmpeg. Peaks that come back from FFmpeg populate both tiers.
 *
 * Options may narrow extraction to a sub-range (startSec/durationSec) and may
 * supply onProgress (0..100) and an AbortSignal for cancellation. Total
 * duration (totalDurationSec) drives progress when it differs from the range.
 *
 * @param {string} filePath Path to input media file
 * @param {number} [audioIndex=0] Audio track index
 * @param {number} [requestedPoints=2000] Target number of waveform points
 * @param {Object} [options] Optional range, progress callback and abort signal
 * @returns {Promise<Float32Array|null>} Float32Array of normalized peaks (0.0–1.0)
 */
async function extractWaveform(filePath, audioIndex, requestedPoints = 2000, options = {}) {
  const trackIndex = audioIndex !== undefined ? audioIndex : 0;
  const numPoints = Math.max(100, Math.min(MAX_WAVEFORM_POINTS, requestedPoints));
  const range = normalizeRangeOptions(options || {});
  if (range.signal && range.signal.aborted) throw makeAbortError();
  const cacheKey = waveformCacheKey(filePath, trackIndex, numPoints, range);

  const cached = getCache(cacheKey);
  if (cached) {
    return cached;
  }

  const fromDisk = await readDiskCache(cacheKey, filePath, numPoints);
  if (range.signal && range.signal.aborted) throw makeAbortError();
  if (fromDisk) {
    setCache(cacheKey, fromDisk);
    return fromDisk;
  }

  return extractWaveformUncached(filePath, trackIndex, numPoints, cacheKey, range);
}

/**
 * The original FFmpeg extraction path, split out so the caching tiers can wrap
 * it. Always called with a cache miss already established.
 */
function extractWaveformUncached(filePath, trackIndex, numPoints, cacheKey, range = normalizeRangeOptions({})) {
  return new Promise((resolve, reject) => {
    if (!fs.existsSync(ffmpegPath)) {
      return reject(new Error(`ffmpeg not found at ${ffmpegPath}`));
    }
    if (range.signal && range.signal.aborted) return reject(makeAbortError());

    // Populate both tiers once peaks are computed. A null result (no peaks)
    // is cached nowhere: there is nothing worth remembering.
    const finishExtraction = (peaks) => {
      if (!peaks) return;
      setCache(cacheKey, peaks);
      writeDiskCache(cacheKey, filePath, numPoints, peaks);
    };

    const workerPath = path.join(__dirname, 'waveform-worker.js');

    if (Worker && fs.existsSync(workerPath)) {
      const worker = new Worker(workerPath, {
        workerData: {
          ffmpegPath,
          filePath,
          trackIndex,
          numPoints,
          startSec: range.hasRange ? range.startSec : null,
          durationSec: range.hasRange ? range.durationSec : null,
          totalDurationSec: range.totalDurationSec
        }
      });
      let settled = false;
      let abortTimer = null;
      let abortListener = null;

      const cleanupWorker = () => {
        if (abortTimer) {
          clearTimeout(abortTimer);
          abortTimer = null;
        }
        if (range.signal && abortListener) {
          range.signal.removeEventListener('abort', abortListener);
          abortListener = null;
        }
        try {
          worker.terminate();
        } catch (e) {}
      };

      const rejectOnce = (err) => {
        if (settled) return;
        settled = true;
        cleanupWorker();
        reject(err);
      };

      const settlePeaks = (peaks) => {
        if (settled) return;
        if (range.signal && range.signal.aborted) {
          rejectOnce(makeAbortError());
          return;
        }
        settled = true;
        cleanupWorker();
        if (!peaks) {
          resolve(null);
          return;
        }
        finishExtraction(peaks);
        resolve(peaks);
      };

      const settleNull = () => {
        if (settled) return;
        if (range.signal && range.signal.aborted) {
          rejectOnce(makeAbortError());
          return;
        }
        settled = true;
        cleanupWorker();
        resolve(null);
      };

      if (range.signal) {
        abortListener = () => {
          if (settled) return;
          try {
            worker.postMessage({ type: 'cancel' });
          } catch (e) {}
          if (!abortTimer) {
            abortTimer = setTimeout(() => rejectOnce(makeAbortError()), 2000);
            if (abortTimer.unref) abortTimer.unref();
          }
        };
        if (range.signal.aborted) abortListener();
        else range.signal.addEventListener('abort', abortListener, { once: true });
      }

      worker.on('message', (msg) => {
        if (!msg || settled) return;
        if (msg.progress !== undefined && msg.progress !== null) {
          reportWaveformProgress(range, msg.progress);
          return;
        }
        if (msg.cancelled) {
          rejectOnce(makeAbortError());
        } else if (msg.error) {
          const errMsg = typeof msg.error === 'string' ? msg.error : (msg.error.message || 'Worker extraction failed');
          const err = new Error(errMsg);
          if (typeof msg.error === 'object') {
            err.code = msg.error.code;
            err.stderrTail = msg.error.stderrTail;
          }
          rejectOnce(err);
        } else if (msg.peaksBuffer) {
          settlePeaks(new Float32Array(msg.peaksBuffer));
        } else if (msg.peaks) {
          settlePeaks(new Float32Array(msg.peaks));
        } else {
          settleNull();
        }
      });

      worker.on('error', () => {
        if (range.signal && range.signal.aborted) rejectOnce(makeAbortError());
        else settleNull();
      });

      worker.on('exit', (code) => {
        if (range.signal && range.signal.aborted) rejectOnce(makeAbortError());
        else if (code !== 0) settleNull();
      });
      return;
    }

    // Fallback inline extraction (for mock or restricted thread environments)
    const args = waveformFfmpegArgs(filePath, trackIndex, range);

    const child = spawn(ffmpegPath, args, { windowsHide: true });
    const CHUNK_BUCKET_SIZE = 500; // 5x larger bucket for fast inline fallback
    const intermediatePeaks = [];
    let leftoverBuffer = null;
    let currentBucketMax = 0;
    let currentBucketSamples = 0;
    let totalSamplesRead = 0;
    let lastProgressAt = 0;
    let lastProgressPct = -1;
    let settled = false;
    let abortTimer = null;
    let abortListener = null;

    const cleanup = () => {
      if (abortTimer) {
        clearTimeout(abortTimer);
        abortTimer = null;
      }
      if (range.signal && abortListener) {
        range.signal.removeEventListener('abort', abortListener);
        abortListener = null;
      }
    };

    const settle = (peaks, err) => {
      if (settled) return;
      if (range.signal && range.signal.aborted) err = makeAbortError();
      settled = true;
      cleanup();
      if (err) {
        reject(err);
        return;
      }
      if (peaks) finishExtraction(peaks);
      resolve(peaks);
    };

    if (range.signal) {
      abortListener = () => {
        if (settled) return;
        try {
          child.kill('SIGKILL');
        } catch (e) {}
        if (!abortTimer) {
          abortTimer = setTimeout(() => settle(null, makeAbortError()), 2000);
          if (abortTimer.unref) abortTimer.unref();
        }
      };
      if (range.signal.aborted) abortListener();
      else range.signal.addEventListener('abort', abortListener, { once: true });
    }

    child.stdout.on('data', (chunk) => {
      let data = chunk;
      if (leftoverBuffer) {
        data = Buffer.concat([leftoverBuffer, chunk]);
        leftoverBuffer = null;
      }

      const remainder = data.length % 2;

      if (remainder > 0) {
        leftoverBuffer = data.subarray(data.length - remainder);
      }

      // Shared helper keeps the fast zero-copy view and the rare unaligned
      // copy path identical to the worker thread's.
      const samples = toInt16Samples(data);
      totalSamplesRead += samples.length;

      for (let i = 0; i < samples.length; i++) {
        const val = Math.abs(samples[i]);
        if (val > currentBucketMax) {
          currentBucketMax = val;
        }
        currentBucketSamples++;

        if (currentBucketSamples >= CHUNK_BUCKET_SIZE) {
          intermediatePeaks.push(currentBucketMax / 32768.0);
          currentBucketMax = 0;
          currentBucketSamples = 0;
        }
      }

      if (range.totalDurationSec > 0) {
        const secondsRead = totalSamplesRead / 8000;
        const pct = Math.max(0, Math.min(100, (secondsRead / range.totalDurationSec) * 100));
        const now = Date.now();
        if (pct >= 100 || now - lastProgressAt >= 200 || pct - lastProgressPct >= 1) {
          lastProgressAt = now;
          lastProgressPct = pct;
          reportWaveformProgress(range, pct);
        }
      }
    });

    child.stderr.on('data', () => {});

    child.on('close', () => {
      if (currentBucketSamples > 0) {
        intermediatePeaks.push(currentBucketMax / 32768.0);
      }

      if (intermediatePeaks.length === 0) {
        settle(null);
        return;
      }

      const peaks = new Float32Array(numPoints);
      const step = intermediatePeaks.length / numPoints;

      for (let i = 0; i < numPoints; i++) {
        const start = Math.floor(i * step);
        const end = Math.min(Math.floor((i + 1) * step), intermediatePeaks.length);
        let max = 0;
        for (let j = start; j < Math.max(start + 1, end); j++) {
          if (intermediatePeaks[j] > max) {
            max = intermediatePeaks[j];
          }
        }
        peaks[i] = max;
      }

      if (range.totalDurationSec > 0) reportWaveformProgress(range, 100);
      settle(peaks);
    });

    child.on('error', () => {
      settle(null);
    });
  });
}

function clearCache() {
  waveformCache.clear();
  currentCacheBytes = 0;
}

function getCacheSize() {
  return waveformCache.size;
}

function getCacheBytes() {
  return currentCacheBytes;
}

module.exports = {
  MAX_WAVEFORM_POINTS,
  extractWaveform,
  clearCache,
  getCacheSize,
  getCacheBytes,
  setCache,
  configureDiskCache,
  getDiskCacheDir,
  // Exported for testing internals (mirrors export-planner._internals).
  _internals: {
    readDiskCache,
    writeDiskCache,
    evictDiskCache,
    diskEntryPath,
    deleteDiskEntry,
    MAX_DISK_ENTRIES,
    MAX_DISK_ENTRY_BYTES,
    normalizeRangeOptions,
    waveformCacheKey,
    waveformFfmpegArgs,
    makeAbortError
  }
};
