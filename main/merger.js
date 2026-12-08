const { spawn, execFile } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { buildVideoCodecArgs, audioCodecFor, isHardwareEncoder } = require('./encoder-profiles');
const {
  isSamePath,
  temporarySibling,
  promoteFile,
  attachFinishedFile,
  discardFile
} = require('./output-path');
const {
  rotationFromVideoStream,
  displayDimensions,
  normalizeSampleAspectRatio,
  normalizeColorTag,
  detectAvailableDecoders,
  assertCodecsDecodable,
  FFPROBE_TIMEOUT_MS,
  UNREADABLE_FILE_MESSAGE,
  isTimeoutError
} = require('./probe-service');
const { translateFfmpegError } = require('./encoder');
const { recordChild, forgetChild } = require('./child-registry');
const {
  STRIP_METADATA_ARGS,
  _internals: {
    planSizeLimitBudget,
    atempoFilter,
    audioFadeFilter,
    normalizeSpeed,
    ABSOLUTE_MIN_VIDEO_BITRATE_KBPS,
    minimumTargetSizeMB,
    maximumClipDurationSec,
    formatClipDuration
  },
  colorOutputArgs,
  colorRangeWarnings,
  normalizeWatermark,
  watermarkFilterParts
} = require('./export-planner');

// Windows caps one command line at about 32k characters, and a filtered join
// spends an -i plus roughly 300 characters of filter graph per input. A cleaned
// clip can now keep hundreds of spans, so a join that needs filters runs in
// chunks of this size and the chunks are joined losslessly afterwards.
const FILTER_JOIN_CHUNK = 40;

/**
 * Explain a merge conversion whose target cannot clear the video floor, using
 * the same act-on-these numbers as the trim planner's refusal.
 */
function mergeSizeLimitRefusalMessage(targetSizeMB, durationSec, totalBitrateKbps, hasAudio = true) {
  const audioKbps = hasAudio ? 192 : 0;
  const minimumMB = minimumTargetSizeMB(durationSec, audioKbps);
  const maximumSec = maximumClipDurationSec(targetSizeMB, audioKbps);
  let message =
    `A ${formatClipDuration(durationSec)} merge does not fit in ${targetSizeMB} MB: the size budget ` +
    `is only ${Math.round(totalBitrateKbps)} kbps, below the minimum of ` +
    `${ABSOLUTE_MIN_VIDEO_BITRATE_KBPS} kbps for video.`;

  message += minimumMB
    ? ` Raise the target size to at least ${minimumMB.toFixed(1)} MB`
    : ' Raise the target size';
  if (maximumSec > 0) {
    message += `, or trim the merged result to ${formatClipDuration(maximumSec)} or less`;
  }
  return `${message}.`;
}

let ffmpegPath = path.join(__dirname, '..', 'bin', 'ffmpeg.exe');
if (ffmpegPath.includes('app.asar')) {
  ffmpegPath = ffmpegPath.replace('app.asar', 'app.asar.unpacked');
}
let ffprobePath = path.join(__dirname, '..', 'bin', 'ffprobe.exe');
if (ffprobePath.includes('app.asar')) {
  ffprobePath = ffprobePath.replace('app.asar', 'app.asar.unpacked');
}

const MAX_STDERR_BYTES = 16384; // 16KB rolling window
const TIME_BUFFER_MAX = 2048;   // 2KB progress regex buffer
const PROBE_CONCURRENCY = 3;    // Bounded probing limit

const MAX_PROBE_CACHE_SIZE = 100;
const probeCache = new Map();

function setProbeCache(key, value) {
  if (probeCache.has(key)) {
    probeCache.delete(key);
  } else if (probeCache.size >= MAX_PROBE_CACHE_SIZE) {
    const firstKey = probeCache.keys().next().value;
    probeCache.delete(firstKey);
  }
  probeCache.set(key, value);
}

function getProbeCache(key) {
  if (!probeCache.has(key)) return null;
  const value = probeCache.get(key);
  probeCache.delete(key);
  probeCache.set(key, value);
  return value;
}

/**
 * Helper to run async tasks with a concurrency cap
 */
async function mapConcurrent(items, limit, fn) {
  const results = new Array(items.length);
  let index = 0;

  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (index < items.length) {
      const i = index++;
      results[i] = await fn(items[i], i);
    }
  });

  await Promise.all(workers);
  return results;
}

/**
 * Clamp an audio stream ordinal to a non-negative integer. Missing or broken
 * values fall back to the first track, which is what the merge used before
 * per-clip audio selection existed.
 */
function normalizeAudioOrdinal(value) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 ? n : 0;
}

/** The filter path pads to an explicit canvas, which yuv420p needs even. */
function evenDimension(value) {
  const n = Math.floor(Number(value));
  if (!Number.isFinite(n) || n < 2) return 2;
  return n % 2 === 0 ? n : n - 1;
}

/**
 * Find the audio track the user picked for one clip. Probes from before this
 * feature carry only the first track's fields, so ordinal 0 still works when
 * `audioTracks` is absent. A selected ordinal with no matching track means
 * the clip has no usable audio for this merge.
 */
function selectedAudioTrack(clip, ordinal) {
  const wanted = normalizeAudioOrdinal(ordinal);
  if (clip && Array.isArray(clip.audioTracks)) {
    return clip.audioTracks.find(track => normalizeAudioOrdinal(track.audioOrdinal) === wanted) || null;
  }
  if (wanted === 0 && clip && clip.audioCodec) {
    return {
      codec: clip.audioCodec,
      sampleRate: clip.audioSampleRate,
      channels: clip.audioChannels,
      channelLayout: clip.audioChannelLayout || null
    };
  }
  return null;
}

/** The fields compatibility compares, read from the selected track. */
function selectedAudioProperties(clip, ordinal) {
  const track = selectedAudioTrack(clip, ordinal);
  return {
    codec: track ? track.codec : null,
    sampleRate: track ? track.sampleRate : null,
    channels: track ? track.channels : null,
    timeBase: track ? (track.timeBase || null) : null
  };
}

/** A stream-layout key for the lossless concat demuxer. Two inputs must expose
 * the same tracks for `-c copy` to join them; the selected track alone does not
 * prove the extra tracks match. */
function audioLayoutSignature(clip) {
  const tracks = clip && Array.isArray(clip.audioTracks) ? clip.audioTracks : [];
  return tracks.map(track => [
    track.codec || '',
    track.sampleRate || '',
    track.channels || '',
    track.channelLayout || '',
    track.timeBase || ''
  ].join(':')).join('|');
}

/**
 * Build a per-clip trim plan from raw trim values.
 *
 * Pure helper (unit-testable). Returns one entry per input file with
 * normalized/clamped trim bounds, the selected audio ordinal, and an
 * `isTrimmed` flag. Trims that are within 0.05s of the full range are treated
 * as "no trim" so untouched clips keep the fast lossless path.
 *
 * @param {string[]} filePaths       Ordered clip paths
 * @param {Array<{trimIn?:number, trimOut?:number, audioOrdinal?:number}|null>|undefined} trims
 * @param {number[]} clipDurations   Probed durations aligned with filePaths
 * @returns {Array<{filePath:string, duration:number, trimIn:number, trimOut:number, trimDuration:number, audioOrdinal:number, isTrimmed:boolean}>}
 */
function normalizeTrimPlan(filePaths, trims, clipDurations) {
  return filePaths.map((fp, i) => {
    const duration = clipDurations && clipDurations[i] ? clipDurations[i] : 0;
    const t = trims && trims[i];
    const rawIn = t && typeof t.trimIn === 'number' ? t.trimIn : 0;
    const rawOut = t && typeof t.trimOut === 'number' ? t.trimOut : duration;
    let trimIn = Math.max(0, Math.min(rawIn, duration));
    let trimOut = Math.max(trimIn, Math.min(rawOut, duration));
    let trimDuration = trimOut - trimIn;
    let isTrimmed = trimIn > 0.05 || trimOut < duration - 0.05;

    // A clip cleaned by Remove Dead Air carries several kept ranges. Normalize
    // them once here so the merge loop, validation and progress all agree on
    // what will be encoded. Invalid ranges fall back to the ordinary trim.
    const segments = Array.isArray(t && t.segments)
      ? t.segments
        .map((segment) => {
          const normalized = {
            startSec: Math.max(0, Math.min(duration, Number(segment && (segment.startSec != null ? segment.startSec : segment.in)))),
            endSec: Math.max(0, Math.min(duration, Number(segment && (segment.endSec != null ? segment.endSec : segment.out))))
          };
          // Cleanup records the room tone available at each edge; keep it so
          // the trim filter fades silence, never the start or end of speech.
          const fadeInSec = Number(segment && segment.fadeInSec);
          const fadeOutSec = Number(segment && segment.fadeOutSec);
          if (Number.isFinite(fadeInSec)) normalized.fadeInSec = Math.max(0, fadeInSec);
          if (Number.isFinite(fadeOutSec)) normalized.fadeOutSec = Math.max(0, fadeOutSec);
          return normalized;
        })
        .filter(segment => Number.isFinite(segment.startSec) && Number.isFinite(segment.endSec) && segment.endSec - segment.startSec >= 0.2)
        .sort((a, b) => a.startSec - b.startSec)
      : [];
    if (segments.length > 0) {
      trimIn = segments[0].startSec;
      trimOut = segments[segments.length - 1].endSec;
      trimDuration = segments.reduce((total, segment) => total + (segment.endSec - segment.startSec), 0);
      isTrimmed = true;
    }

    const plan = {
      filePath: fp,
      duration,
      trimIn,
      trimOut,
      trimDuration,
      audioOrdinal: normalizeAudioOrdinal(t && t.audioOrdinal),
      isTrimmed
    };
    if (segments.length > 0) plan.segments = segments;
    return plan;
  });
}

/**
 * Merger: handles multi-clip video concatenation via FFmpeg.
 */
class Merger {
  constructor() {
    this.currentProcess = null;
    this.cancelled = false;
    this.shuttingDown = false;
    // Probe children are tracked apart from currentProcess: compatibility
    // checks spawn ffprobe before any join exists, and cancel() must reach them
    // too or a locked file keeps the merge waiting for the whole deadline.
    this.probeChildren = new Set();
    this.probeAbort = new AbortController();
  }

  /**
   * App quit: block a join that has not spawned yet, then cancel the one that
   * is running. Kept separate from cancel() because runMerge resets that flag
   * on entry, and a handler resuming from a dialog must not start a new child
   * after the app has begun quitting.
   */
  shutdown() {
    this.shuttingDown = true;
    this.cancel();
  }

  // =========================================================================
  // Public: compatibility check
  // =========================================================================

  /**
   * Probe every clip with bounded concurrency and determine compatibility.
   * @param {string[]} filePaths  Ordered list of clip paths
   * @param {number[]} [audioOrdinals]  Per-clip selected audio ordinal
   *   (0-based, default 0). Comparison uses that track, not always track 0.
   * @returns {Promise<Object>} { compatible, clips[], reason? }
   */
  async checkCompatibility(filePaths, audioOrdinals = []) {
    if (!filePaths || filePaths.length < 2) {
      throw new Error('At least 2 clips are required for merging.');
    }

    // Bounded parallel probing (concurrency limit = 3)
    const clips = await mapConcurrent(filePaths, PROBE_CONCURRENCY, async (fp, i) => {
      try {
        return await this._probeClipCached(fp);
      } catch (err) {
        throw new Error(`Failed to probe clip ${i + 1} ("${path.basename(fp)}"): ${err.message}`);
      }
    });

    // Compare all clips against the first, using the track each clip will
    // actually export. Comparing the first track would miss a game/mic swap
    // in an OBS recording with several audio streams.
    const ordinals = filePaths.map((_, i) => normalizeAudioOrdinal(audioOrdinals[i]));
    const ref = clips[0];
    const refAudio = selectedAudioProperties(ref, ordinals[0]);
    let compatible = true;
    let reason = null;

    for (let i = 1; i < clips.length; i++) {
      const c = clips[i];
      const cAudio = selectedAudioProperties(c, ordinals[i]);
      if (c.videoCodec !== ref.videoCodec) {
        compatible = false;
        reason = `Video codec mismatch: clip 1 uses ${ref.videoCodec}, clip ${i + 1} uses ${c.videoCodec}`;
        break;
      }
      if (c.formatName !== ref.formatName) {
        compatible = false;
        reason = `Container mismatch: clip 1 is ${ref.formatName || 'unknown'}, clip ${i + 1} is ${c.formatName || 'unknown'}`;
        break;
      }
      if (c.videoTimeBase !== ref.videoTimeBase) {
        compatible = false;
        reason = `Video time base mismatch: clip 1 is ${ref.videoTimeBase || 'unknown'}, clip ${i + 1} is ${c.videoTimeBase || 'unknown'}`;
        break;
      }
      if (c.rotation !== ref.rotation) {
        compatible = false;
        reason = `Rotation mismatch: clip 1 is ${ref.rotation} degrees, clip ${i + 1} is ${c.rotation} degrees`;
        break;
      }
      if (c.sampleAspectRatio !== ref.sampleAspectRatio) {
        compatible = false;
        reason = `Sample aspect ratio mismatch: clip 1 is ${ref.sampleAspectRatio}, clip ${i + 1} is ${c.sampleAspectRatio}`;
        break;
      }
      if (c.width !== ref.width || c.height !== ref.height) {
        compatible = false;
        reason = `Resolution mismatch: clip 1 is ${ref.width}x${ref.height}, clip ${i + 1} is ${c.width}x${c.height}`;
        break;
      }
      if (c.fps !== ref.fps) {
        compatible = false;
        reason = `Frame rate mismatch: clip 1 is ${ref.fps}fps, clip ${i + 1} is ${c.fps}fps`;
        break;
      }
      if (c.pixFmt !== ref.pixFmt) {
        compatible = false;
        reason = `Pixel format mismatch: clip 1 uses ${ref.pixFmt}, clip ${i + 1} uses ${c.pixFmt}`;
        break;
      }
      if (cAudio.codec !== refAudio.codec) {
        compatible = false;
        reason = `Audio codec mismatch: clip 1 uses ${refAudio.codec}, clip ${i + 1} uses ${cAudio.codec}`;
        break;
      }
      if (cAudio.sampleRate !== refAudio.sampleRate) {
        compatible = false;
        reason = `Audio sample rate mismatch: clip 1 is ${refAudio.sampleRate}Hz, clip ${i + 1} is ${cAudio.sampleRate}Hz`;
        break;
      }
      if (cAudio.channels !== refAudio.channels) {
        compatible = false;
        reason = `Audio channel count mismatch: clip 1 has ${refAudio.channels}ch, clip ${i + 1} has ${cAudio.channels}ch`;
        break;
      }
      if (cAudio.timeBase !== refAudio.timeBase) {
        compatible = false;
        reason = `Audio time base mismatch: clip 1 is ${refAudio.timeBase || 'unknown'}, clip ${i + 1} is ${cAudio.timeBase || 'unknown'}`;
        break;
      }
    }

    return { compatible, clips, reason };
  }

  // =========================================================================
  // Public: merge export
  // =========================================================================

  /**
   * Run the merge.
   * @param {string[]} filePaths    Ordered clip paths
   * @param {string}   outputPath   Output file path
   * @param {Function} onProgress   (percent, statusString) => void
   * @param {Object}   [options]
   * @param {number}   [options.speed] : playback speed; retimed via setpts/atempo after the join (forces the re-encode path).
   * @param {Object}   [options.watermark] : image overlay burned into the final frame (forces the re-encode path).
   * @param {Array<{trimIn?:number, trimOut?:number, audioOrdinal?:number}|null>} [options.trims] : per-clip trim ranges aligned with filePaths.
   *   `audioOrdinal` selects the source audio stream (0-based). When any clip
   *   has a meaningful trim, that clip is first re-encoded to a uniform
   *   temporary file (frame-consistent trim) before the concat step.
   * @returns {Promise<Object>}     { success, filePath, finalSizeMB, strategy }
   */
  async runMerge(filePaths, outputPath, onProgress, options = {}) {
    if (this.shuttingDown) return { success: false, cancelled: true };
    this.cancelled = false;
    // A cancel aborted the shared controller; this run needs a live one or its
    // own probes would reject immediately.
    this.probeAbort = new AbortController();
    // FFmpeg writes to a sibling, never the user's path. A failed or
    // cancelled join can then only remove the file it created; the finished
    // sibling is renamed over the destination in one step.
    const workPath = temporarySibling(outputPath, 'merge');
    const encoder = options.encoder || 'libx264';
    const trims = options.trims || [];
    // Playback speed (setpts/atempo) and a watermark both need a re-encode:
    // the lossless -c copy concat can neither retime streams nor burn in an
    // overlay, so the concat-filter path is forced when either is set.
    const speed = normalizeSpeed(options.speed);
    const watermark = normalizeWatermark(options.watermark);
    // Export audio from the transport controls. The lossless -c copy concat can
    // no more apply gain or drop a stream than it can retime, so either setting
    // forces the re-encode path (same rule as speed and watermark).
    const audioMuted = options.muted === true || Number(options.volume) === 0;
    const audioGain = (() => {
      const n = Number(options.volume);
      if (options.volume == null || !isFinite(n)) return 1;
      return Math.min(1, Math.max(0, n));
    })();
    const audioFiltered = audioMuted || audioGain < 1;
    const audioEdgeFadeSec = Math.min(0.1, Math.max(0, Number(options.audioEdgeFadeSec) || 0));

    // Probe once with the requested tracks so compatibility describes this
    // merge, not the default track 0 comparison.
    const requestedOrdinals = filePaths.map((_, i) =>
      normalizeAudioOrdinal(trims[i] && trims[i].audioOrdinal));
    const compat = await this.checkCompatibility(filePaths, requestedOrdinals);
    // What the sources declare about their color. A lossless copy below keeps
    // the source streams untouched, so these warnings only apply to a run that
    // actually writes new pixels (see the return at the end).
    const colorWarnings = colorRangeWarnings(compat.clips);
    if (this.shuttingDown) return { success: false, cancelled: true };
    // Same shape as the shutdown check above: this runs before the try block
    // that turns a throw into a cancelled result, so a cancel that landed
    // during the probe returns here instead of reaching the trim pass.
    if (this.cancelled) return { success: false, cancelled: true };
    const trimPlan = normalizeTrimPlan(filePaths, trims, compat.clips.map(c => c.duration));
    const audioOrdinals = trimPlan.map(task => task.audioOrdinal);
    // Reject degenerate trim ranges before doing any work
    for (let i = 0; i < trimPlan.length; i++) {
      if (trimPlan[i].isTrimmed && trimPlan[i].trimDuration < 0.2) {
        throw new Error(
          `Clip ${i + 1} has an invalid trim range (${trimPlan[i].trimDuration.toFixed(2)}s). Make the selection longer.`
        );
      }
    }

    // One trim run per kept range. A clip cleaned by Remove Dead Air has
    // several ranges and therefore several temp files; an ordinary trim has
    // one. Keeping this list flat lets the concat step stay unchanged.
    const trimRuns = [];
    const trimmedPlanIndices = new Set();
    trimPlan.forEach((task, planIndex) => {
      const selectedAudio = selectedAudioProperties(compat.clips[planIndex], task.audioOrdinal);
      if (Array.isArray(task.segments) && task.segments.length > 0) {
        trimmedPlanIndices.add(planIndex);
        task.segments.forEach((segment, segmentIndex) => {
          const fadeInSec = Number(segment.fadeInSec);
          const fadeOutSec = Number(segment.fadeOutSec);
          trimRuns.push({
            task,
            planIndex,
            segmentIndex,
            segmentCount: task.segments.length,
            trimIn: segment.startSec,
            trimDuration: segment.endSec - segment.startSec,
            // A span that starts or ends on speech has no room tone to spend
            // on that edge, so its fade length is zero instead of the global
            // edge fade.
            edgeFadeInSec: Number.isFinite(fadeInSec)
              ? Math.min(audioEdgeFadeSec, Math.max(0, fadeInSec))
              : audioEdgeFadeSec,
            edgeFadeOutSec: Number.isFinite(fadeOutSec)
              ? Math.min(audioEdgeFadeSec, Math.max(0, fadeOutSec))
              : audioEdgeFadeSec,
            hasAudio: !!selectedAudio.codec
          });
        });
      } else if (task.isTrimmed) {
        trimmedPlanIndices.add(planIndex);
        trimRuns.push({
          task,
          planIndex,
          segmentIndex: 0,
          segmentCount: 1,
          trimIn: task.trimIn,
          trimDuration: task.trimDuration,
          // A hand-trimmed clip can end on speech; only the cleaned ranges
          // have padding to fade inside, so leave ordinary trims untouched.
          edgeFadeInSec: 0,
          edgeFadeOutSec: 0,
          hasAudio: !!selectedAudio.codec
        });
      }
    });

    // A trim, filter join, or re-encode has to decode every selected source.
    // A lossless concat copy does not, so only gate the paths that need it.
    const needsSourceDecode = trimRuns.length > 0 ||
      !compat.compatible ||
      speed !== 1 ||
      !!watermark ||
      audioFiltered ||
      requestedOrdinals.some(ordinal => normalizeAudioOrdinal(ordinal) > 0) ||
      new Set(compat.clips.map(audioLayoutSignature)).size > 1;
    if (needsSourceDecode) {
      const availableDecoders = await detectAvailableDecoders();
      compat.clips.forEach((clip, i) => {
        const selected = selectedAudioProperties(clip, requestedOrdinals[i]);
        assertCodecsDecodable({
          video: clip.videoCodec,
          audio: audioMuted ? null : selected.codec
        }, availableDecoders);
      });
    }

    const trimTotal = trimRuns.reduce((s, run) => s + run.trimDuration, 0);
    const outputTotal = trimPlan.reduce((s, c) => s + c.trimDuration, 0);
    const totalWork = trimTotal + outputTotal;
    const trimWeight = totalWork > 0 ? trimTotal / totalWork : 0;

    const tempFiles = [];
    const effectiveByClip = trimPlan.map(task => [task.filePath]);
    // Parallel to effectiveByClip: a trimmed temp carries only the selected
    // track, so its effective ordinal is 0; an untouched source keeps the
    // user's selection.
    const effectiveAudioByClip = audioOrdinals.map(ordinal => [ordinal]);
    let effectivePaths = filePaths.slice();
    let effectiveAudioOrdinals = audioOrdinals.slice();
    let strategy;
    let mergeFinished = false;

    try {
      // Phase 1: trim pass, re-encode each kept range to a uniform temp file
      if (trimRuns.length > 0) {
        let accumulated = 0;
        for (let i = 0; i < trimRuns.length; i++) {
          if (this.cancelled) {
            throw new Error('Merge cancelled by user.');
          }
          const run = trimRuns[i];
          const clipLabel = run.segmentCount > 1
            ? `Trimming clip ${run.planIndex + 1}/${trimPlan.length} (part ${run.segmentIndex + 1}/${run.segmentCount})...`
            : `Trimming clip ${run.planIndex + 1}/${trimPlan.length}...`;

          if (onProgress) onProgress((accumulated / totalWork) * 100, clipLabel);

          // Register the temp path BEFORE encoding so a failure/cancel still cleans it up
          const tempPath = path.join(
            os.tmpdir(),
            `clipsend-merge-trim-${Date.now()}-${Math.floor(Math.random() * 100000)}.mp4`
          );
          tempFiles.push(tempPath);
          await this._trimClipToTempFile({
            filePath: run.task.filePath,
            trimIn: run.trimIn,
            trimDuration: run.trimDuration,
            // A temp trim is written as 8-bit yuv420p, so it inherits the
            // source's tags to keep saying what those 8-bit values mean.
            colorArgs: colorOutputArgs(compat.clips[run.planIndex])
          }, tempPath, encoder, (pct) => {
            if (onProgress) {
              const done = accumulated + (pct / 100) * run.trimDuration;
              onProgress((done / totalWork) * 100, clipLabel);
            }
          }, run.hasAudio ? run.edgeFadeInSec : 0, run.hasAudio ? run.edgeFadeOutSec : 0, audioOrdinals[run.planIndex]);
          if (effectiveByClip[run.planIndex].length === 1 &&
              effectiveByClip[run.planIndex][0] === run.task.filePath) {
            effectiveByClip[run.planIndex] = [];
            effectiveAudioByClip[run.planIndex] = [];
          }
          effectiveByClip[run.planIndex].push(tempPath);
          effectiveAudioByClip[run.planIndex].push(0);
          accumulated += run.trimDuration;
        }
        effectivePaths = effectiveByClip.flat();
      }
      effectiveAudioOrdinals = effectiveAudioByClip.flat();

      // Phase 2: concat the effective file list (temps + untouched originals)
      const effCompat = await this.checkCompatibility(effectivePaths, effectiveAudioOrdinals);
      // A cancel can land while the phase-2 probe runs (it spawns one ffprobe
      // per effective input). Honor it before spending minutes on the join.
      if (this.cancelled) {
        throw new Error('Merge cancelled by user.');
      }
      const effTotalDuration = effCompat.clips.reduce((sum, c) => sum + c.duration, 0);
      const concatBase = trimWeight * 100;
      const layoutCount = new Set(effCompat.clips.map(audioLayoutSignature)).size;
      // A non-zero selection needs the concat filter, where each input can name
      // its own audio stream. The trim pass already reduced every chosen track
      // to ordinal 0, so this reads the effective list: the original selection
      // forced a filter join for a cleaned clip even when every kept span
      // carried its track first, which put one -i and one filter chain per span
      // on a single command line.
      const audioSelectionForced =
        effectiveAudioOrdinals.some(ordinal => normalizeAudioOrdinal(ordinal) > 0) || layoutCount > 1;

      if (effCompat.compatible && speed === 1 && !watermark && !audioFiltered && !audioSelectionForced) {
        strategy = 'concat_demuxer';
        await this._runConcatDemuxer(effectivePaths, workPath, effTotalDuration, (pct) => {
          if (onProgress) onProgress(concatBase + pct * (1 - trimWeight), 'Merging (lossless concat)...');
        });
      } else {
        // The suffix names WHY a compatible merge still re-encodes (speed and
        // watermark can't ride a -c copy concat); the export modal shows it.
        const forced = effCompat.compatible
          ? ' (' + [
              speed !== 1 ? 'playback speed ' + speed + 'x' : null,
              watermark ? 'watermark' : null,
              audioSelectionForced ? 'per-clip audio' : null,
              audioMuted ? 'muted audio' : null,
              (!audioMuted && audioGain < 1) ? 'volume ' + Math.round(audioGain * 100) + '%' : null
            ].filter(Boolean).join(' + ') + ')'
          : '';
        strategy = 'concat_filter' + forced;
        // The concat encode already outputs at the sped-up duration, so the
        // progress denominator follows the output clock, not the source one.
        await this._runFilteredJoin(
          effectivePaths,
          effCompat.clips,
          effectiveAudioOrdinals,
          workPath,
          effTotalDuration / speed,
          (pct) => {
            if (onProgress) onProgress(concatBase + pct * (1 - trimWeight), 'Merging (re-encoding)...');
          },
          { encoder, codec: options.codec, speed, watermark, audio: { muted: audioMuted, volume: audioGain } }
        );
      }

      if (this.cancelled) {
        throw new Error('Merge cancelled by user.');
      }

      // The join is complete. A stat or promote failure from here must not
      // delete the only finished copy.
      mergeFinished = true;
      const getStat = fs.promises?.stat ? fs.promises.stat : (p) => Promise.resolve(fs.statSync(p));
      const stats = await getStat(workPath);
      const sizeMB = stats.size / (1024 * 1024);
      await promoteFile(workPath, outputPath);

      return {
        success: true,
        filePath: outputPath,
        finalSizeMB: parseFloat(sizeMB.toFixed(2)),
        strategy,
        reason: effCompat.reason || null,
        // A lossless copy changed nothing about the sources' color. The
        // concat filter and a trimmed temp both write 8-bit yuv420p, so only
        // they can flatten an HDR source or quantize a 10-bit one.
        warnings: trimRuns.length > 0 || strategy !== 'concat_demuxer' ? colorWarnings : [],
        trimmedClips: trimmedPlanIndices.size
      };

    } catch (err) {
      // A failed promote leaves a complete merge in workPath; deleting it
      // would lose the only finished copy. Real join failures still clean up.
      if (!(err && err.promoteFailed)) {
        if (mergeFinished) attachFinishedFile(err, workPath, outputPath);
        else await discardFile(workPath);
      }

      if (this.cancelled) {
        return { success: false, cancelled: true, strategy };
      }
      throw err;
    } finally {
      // Clean up trim temp files on success, failure, and cancellation
      for (const tmp of tempFiles) {
        try {
          if (fs.promises?.unlink) await fs.promises.unlink(tmp);
          else if (fs.unlinkSync) fs.unlinkSync(tmp);
        } catch (e) {
          /* ignore missing file */
        }
      }
    }
  }

  /**
   * Join already-encoded audio files without re-encoding. The trim export
   * writes one MP3 per audible span; this turns those spans back into one
   * file, preserving the per-segment fades and avoiding another lossy pass.
   */
  async concatAudio(filePaths, outputPath, onProgress, totalDurationSec = 0) {
    if (this.shuttingDown) return { success: false, cancelled: true };
    this.cancelled = false;
    if (!Array.isArray(filePaths) || filePaths.length === 0) {
      throw new Error('No audio segments to join.');
    }
    // Same rule as runMerge: the join writes a sibling so a failure cannot
    // remove the MP3 that was already at the destination.
    const workPath = temporarySibling(outputPath, 'audio');
    // The clipsend- prefix is what the startup sweep matches in %TEMP%.
    const listPath = path.join(os.tmpdir(), `clipsend-merge-audio-list-${Date.now()}.txt`);
    let audioFinished = false;
    try {
      const lines = filePaths.map(fp => {
        // The concat demuxer resolves relative entries from the list's own
        // directory (the temp folder), not the caller's cwd. Absolute paths
        // keep a save-dialog result and a temp segment in the same list.
        const escaped = path.resolve(fp).replace(/\\/g, '/').replace(/'/g, "'\\''");
        return `file '${escaped}'`;
      });
      await fs.promises.writeFile(listPath, lines.join('\n'), 'utf8');
      const args = [
        '-y',
        '-f', 'concat',
        '-safe', '0',
        '-i', listPath,
        '-c:a', 'copy',
        ...STRIP_METADATA_ARGS,
        workPath
      ];
      if (onProgress) onProgress(0, 'Joining audio...');
      await this._runProcess(args, totalDurationSec, (pct) => {
        if (onProgress) onProgress(pct, 'Joining audio...');
      });
      audioFinished = true;
      const stats = await fs.promises.stat(workPath);
      await promoteFile(workPath, outputPath);
      return {
        success: true,
        filePath: outputPath,
        finalSizeMB: parseFloat((stats.size / (1024 * 1024)).toFixed(2)),
        strategy: 'Audio concat',
        trimmedClips: 0
      };
    } catch (err) {
      if (!(err && err.promoteFailed)) {
        if (audioFinished) attachFinishedFile(err, workPath, outputPath);
        else await discardFile(workPath);
      }
      if (this.cancelled) return { success: false, cancelled: true };
      throw err;
    } finally {
      try { await fs.promises.unlink(listPath); } catch (e) { /* ignore */ }
    }
  }

  /**
   * Cancel the current merge process.
   */
  cancel() {
    this.cancelled = true;
    this.probeAbort.abort();
    for (const child of this.probeChildren) {
      try { child.kill('SIGKILL'); } catch (e) { /* already gone */ }
    }
    this.probeChildren.clear();
    if (this.currentProcess) {
      this.currentProcess.kill('SIGKILL');
    }
  }

  // =========================================================================
  // Private: cached clip probe
  // =========================================================================

  async _probeClipCached(filePath) {
    try {
      const stats = await fs.promises.stat(filePath);
      const cacheKey = `${filePath}_${stats.mtimeMs}_${stats.size}`;

      const cached = getProbeCache(cacheKey);
      if (cached) {
        return cached;
      }

      const result = await this._probeClip(filePath);
      setProbeCache(cacheKey, result);
      return result;
    } catch (e) {
      return await this._probeClip(filePath);
    }
  }

  _probeClip(filePath) {
    return new Promise((resolve, reject) => {
      if (!fs.existsSync(ffprobePath)) {
        return reject(new Error(`ffprobe not found at ${ffprobePath}`));
      }

      const args = [
        '-v', 'quiet',
        '-print_format', 'json',
        '-show_streams',
        '-show_format',
        filePath
      ];

      let child = null;
      let settled = false;
      child = execFile(ffprobePath, args, {
        maxBuffer: 32 * 1024 * 1024,
        windowsHide: true,
        timeout: FFPROBE_TIMEOUT_MS,
        // cancel() aborts this, so a probe stuck on a locked file or a
        // sleeping drive cannot outlive the merge. The timeout covers the
        // probe nobody cancels.
        signal: this.probeAbort.signal
      }, (error, stdout, stderr) => {
        settled = true;
        if (child) this.probeChildren.delete(child);
        if (error) {
          // A cancel is not a broken file; the caller turns it into the
          // cancelled result instead of showing it as an error.
          if (this.cancelled) return reject(new Error('Merge cancelled by user.'));
          // The same wording probe-service uses, so an unreadable clip reads
          // the same in Trim and in Merge.
          if (isTimeoutError(error)) return reject(new Error(UNREADABLE_FILE_MESSAGE));
          const errSnippet = stderr ? `: ${stderr.slice(-200)}` : '';
          return reject(new Error(`ffprobe error: ${error.message}${errSnippet}`));
        }

        try {
          const data = JSON.parse(stdout);
          const videoStream = data.streams.find(s => s.codec_type === 'video');
          const audioStreams = data.streams.filter(s => s.codec_type === 'audio');
          const audioStream = audioStreams[0];

          if (!videoStream) {
            return reject(new Error('No video stream found'));
          }

          let fps = 30;
          if (videoStream.r_frame_rate) {
            const parts = videoStream.r_frame_rate.split('/');
            if (parts.length === 2) {
              const num = parseInt(parts[0], 10);
              const den = parseInt(parts[1], 10);
              if (den > 0) fps = Math.round((num / den) * 100) / 100;
            }
          }

          const rotation = rotationFromVideoStream(videoStream);
          const display = displayDimensions(videoStream.width, videoStream.height, rotation);

          resolve({
            filePath,
            duration: parseFloat(data.format.duration) || 0,
            formatName: data.format.format_name || null,
            videoTimeBase: videoStream.time_base || null,
            audioTimeBase: audioStream ? (audioStream.time_base || null) : null,
            videoCodec: videoStream.codec_name,
            width: display.width,
            height: display.height,
            codedWidth: videoStream.width,
            codedHeight: videoStream.height,
            rotation,
            sampleAspectRatio: normalizeSampleAspectRatio(videoStream.sample_aspect_ratio),
            fps,
            pixFmt: videoStream.pix_fmt || 'yuv420p',
            // Same tags the trim probe records, so a merge warns about an HDR
            // or untagged deep-color source with the planner's own wording.
            colorTransfer: normalizeColorTag(videoStream.color_transfer),
            colorPrimaries: normalizeColorTag(videoStream.color_primaries),
            colorSpace: normalizeColorTag(videoStream.color_space),
            audioCodec: audioStream ? audioStream.codec_name : null,
            audioSampleRate: audioStream ? parseInt(audioStream.sample_rate, 10) : null,
            audioChannels: audioStream ? audioStream.channels : null,
            audioChannelLayout: audioStream ? (audioStream.channel_layout || null) : null,
            audioTracks: audioStreams.map((stream, ordinal) => ({
              audioOrdinal: ordinal,
              streamIndex: stream.index,
              codec: stream.codec_name,
              sampleRate: parseInt(stream.sample_rate, 10),
              channels: stream.channels,
              channelLayout: stream.channel_layout || null,
              timeBase: stream.time_base || null
            }))
          });

        } catch (parseError) {
          reject(new Error('Failed to parse ffprobe output'));
        }
      });
      // A test double can call back before execFile returns, so only track a
      // child that is still running.
      if (!settled) this.probeChildren.add(child);
    });
  }

  // =========================================================================
     // Private: trim pass, re-encode a clip's trim range to a uniform temp file
  // =========================================================================

  /**
   * Re-encode the trimmed portion of a clip to a temporary MP4 so the final
   * concat step sees clean, frame-consistent input with uniform codecs.
   * @param {Object} task      : { filePath, trimIn, trimDuration } from the trim plan
   * @param {string} tempPath  : pre-registered temp output path
   * @param {number} [audioOrdinal] : which source audio stream to keep
   * @returns {Promise<string>} temp file path
   */
  async _trimClipToTempFile(task, tempPath, encoder = 'libx264', onProgress, audioEdgeFadeInSec = 0, audioEdgeFadeOutSec = audioEdgeFadeInSec, audioOrdinal = 0) {
    // Temp trim files are always MP4/H.264 (they must stay stream-compatible
    // with the untouched source clips for the lossless concat step); the final
    // container/codec is applied later by postConvertMerged when needed.
    const videoCodecArgs = buildVideoCodecArgs({
      encoder,
      crfValue: 18,
      maxQuality: false,
      preset: encoder === 'libx264' ? 'fast' : undefined,
      pass: 0
    });

    const args = [
      '-y',
      '-ss', task.trimIn.toFixed(3),
      '-i', task.filePath,
      '-map', '0:v:0',
      '-map', `0:a:${normalizeAudioOrdinal(audioOrdinal)}?`,
      '-t', task.trimDuration.toFixed(3),
      ...videoCodecArgs,
      '-c:a', 'aac',
      '-b:a', '192k',
      // A cleaned clip's temp parts are joined back-to-back, so each edge gets
      // the short ramp the trim export uses. An edge with no room tone keeps
      // the global fade at 0 so the ramp cannot reach into speech.
      ...(audioEdgeFadeInSec > 0 || audioEdgeFadeOutSec > 0
        ? ['-af', audioFadeFilter(task.trimDuration, audioEdgeFadeInSec, audioEdgeFadeOutSec)]
        : []),
      '-pix_fmt', 'yuv420p',
      ...(task.colorArgs || []),
      // Keep source GPS/device metadata and chapter names out of the
      // intermediate too; the final concat also strips them, but a temp file
      // can outlive a crash.
      ...STRIP_METADATA_ARGS,
      '-movflags', '+faststart',
      tempPath
    ];

    if (onProgress) onProgress(0);

    await this._runProcess(args, task.trimDuration, onProgress);
    return tempPath;
  }

  // =========================================================================
  // Private: FAST PATH, concat demuxer (-c copy)
  // =========================================================================

  async _runConcatDemuxer(filePaths, outputPath, totalDuration, onProgress) {
    // A cancel that arrived while the caller was probing should not start the
    // join at all; the caller cannot always check between the two.
    if (this.cancelled || this.shuttingDown) throw new Error('Merge cancelled by user.');
    // The clipsend- prefix is what the startup sweep matches in %TEMP%.
    const listPath = path.join(os.tmpdir(), `clipsend-merge-list-${Date.now()}.txt`);

    try {
      const lines = filePaths.map(fp => {
        // The concat demuxer resolves relative entries from the list's own
        // directory (the temp folder), not the caller's cwd. Absolute paths
        // keep a save-dialog result and a temp segment in the same list.
        const escaped = path.resolve(fp).replace(/\\/g, '/').replace(/'/g, "'\\''");
        return `file '${escaped}'`;
      });
      await fs.promises.writeFile(listPath, lines.join('\n'), 'utf8');

      const args = [
        '-y',
        '-f', 'concat',
        '-safe', '0',
        '-i', listPath,
        // Explicit maps keep the concat output to one video stream and track
        // 0. Non-zero audio selections force the filter path above, so this
        // never discards a per-clip choice.
        '-map', '0:v:0',
        '-map', '0:a:0?',
        '-c', 'copy',
        // A lossless concat must not smuggle the first clip's container tags
        // (including phone GPS) or chapters into the merged file.
        ...STRIP_METADATA_ARGS,
        outputPath
      ];

      if (onProgress) onProgress(0, 'Merging (lossless concat)...');

      await this._runProcess(args, totalDuration, (pct) => {
        if (onProgress) onProgress(pct, 'Merging (lossless concat)...');
      });

    } finally {
      try {
        await fs.promises.unlink(listPath);
      } catch (e) {
        /* ignore missing file */
      }
    }
  }

  /**
   * Join inputs that need filters, in chunks when there are many.
   *
   * A cleaned clip can keep hundreds of spans, and every span costs an -i plus
   * its filter chain on one Windows command line (about 32k characters). Large
   * joins are therefore encoded in chunks with identical settings, then joined
   * with a lossless concat: the same single encode generation, split up so no
   * command can overflow.
   */
  async _runFilteredJoin(filePaths, clips, audioOrdinals, outputPath, totalDuration, onProgress, options = {}) {
    const filterArgs = [
      options.encoder || 'libx264',
      options.codec || 'h264',
      options.speed || 1,
      options.watermark || null,
      options.audio || null
    ];

    // Decided once for the whole merge, never per chunk: the chunk files are
    // joined with -c copy afterwards, so a chunk with an audio stream next to
    // one without would not share a layout. A merge whose clips all lack audio
    // must not invent a track (that is the all-silent case in the export
    // planner's terms), while any clip with audio keeps the per-clip
    // anullsrc padding that lines the concat filter's inputs up.
    const sourceHasAudio = clips.some(
      (clip, i) => selectedAudioProperties(clip, audioOrdinals[i]).codec !== null
    );

    if (filePaths.length <= FILTER_JOIN_CHUNK) {
      await this._runConcatFilter(
        filePaths, clips, outputPath, totalDuration, onProgress,
        ...filterArgs, audioOrdinals, null, sourceHasAudio
      );
      return;
    }

    // Every chunk scales to the whole merge's target, not to its own first
    // clip, or the chunk files would not share one stream layout.
    const target = { width: clips[0].width, height: clips[0].height, fps: clips[0].fps };
    const ext = path.extname(outputPath) || '.mp4';
    const chunkCount = Math.ceil(filePaths.length / FILTER_JOIN_CHUNK);
    const parts = [];

    try {
      for (let start = 0; start < filePaths.length; start += FILTER_JOIN_CHUNK) {
        if (this.cancelled) throw new Error('Merge cancelled by user.');
        const chunkFiles = filePaths.slice(start, start + FILTER_JOIN_CHUNK);
        const chunkClips = clips.slice(start, start + FILTER_JOIN_CHUNK);
        const chunkOrdinals = audioOrdinals.slice(start, start + FILTER_JOIN_CHUNK);
        const chunkDuration = chunkClips.reduce((sum, clip) => sum + (clip.duration || 0), 0) / (options.speed || 1);
        const chunkPath = path.join(
          os.tmpdir(),
          `clipsend-merge-part-${Date.now()}-${Math.floor(Math.random() * 100000)}${ext}`
        );
        const chunkIndex = parts.length;
        parts.push(chunkPath);

        await this._runConcatFilter(
          chunkFiles, chunkClips, chunkPath, chunkDuration, (pct) => {
            // Reserve the last tenth for the lossless join of the chunks.
            if (onProgress) onProgress(((chunkIndex + pct / 100) / chunkCount) * 90);
          }, ...filterArgs, chunkOrdinals, target, sourceHasAudio
        );
      }

      if (this.cancelled) throw new Error('Merge cancelled by user.');
      await this._runConcatDemuxer(parts, outputPath, totalDuration, (pct) => {
        if (onProgress) onProgress(90 + pct * 0.1);
      });
    } finally {
      for (const part of parts) {
        try {
          if (fs.promises?.unlink) await fs.promises.unlink(part);
          else if (fs.unlinkSync) fs.unlinkSync(part);
        } catch (e) {
          /* ignore missing file */
        }
      }
    }
  }

  // =========================================================================
  // Private: FALLBACK PATH, concat filter (re-encode)
  // =========================================================================

  async _runConcatFilter(filePaths, clips, outputPath, totalDuration, onProgress, encoder = 'libx264', codec = 'h264', speed = 1, watermark = null, audio = null, audioOrdinals = [], target = null, sourceHasAudio = true) {
    // Export audio ({ muted, volume }) from the transport controls. Muting drops
    // the audio branch from the graph entirely (concat n:v=1:a=0) rather than
    // encoding a silent track, so a muted merge really has no audio stream.
    // A merge where no clip carries audio takes the same branch: filling every
    // input with anullsrc and mapping the concat audio label used to add an
    // empty AAC track to clips that had none, which is not what the user asked
    // for.
    const audioMuted = !!(audio && audio.muted) || !sourceHasAudio;
    const audioGain = (audio && typeof audio.volume === 'number' && isFinite(audio.volume))
      ? Math.min(1, Math.max(0, audio.volume))
      : 1;
    // A batched join passes the whole merge's target so every chunk matches.
    // The pad canvas is encoded as yuv420p, so an odd source dimension must be
    // floored here even when the target came from another probe.
    const targetW = evenDimension((target || clips[0]).width);
    const targetH = evenDimension((target || clips[0]).height);
    const targetFps = (target || clips[0]).fps;
    const n = filePaths.length;
    // Every input is converted to yuv420p in the graph below, so a deep-color
    // source keeps an explicit statement of what its colors mean.
    const colorArgs = colorOutputArgs(clips);
    const ordinals = filePaths.map((_, i) => normalizeAudioOrdinal(audioOrdinals[i]));

    const inputArgs = [];
    for (const fp of filePaths) {
      inputArgs.push('-i', fp);
    }
    // The watermark still rides along as one more input (index n).
    const wm = normalizeWatermark(watermark);
    if (wm) inputArgs.push('-i', wm.path);

    const filterParts = [];
    const concatInputs = [];

    for (let i = 0; i < n; i++) {
      const selectedAudio = selectedAudioProperties(clips[i], ordinals[i]);
      const hasAudio = !audioMuted && selectedAudio.codec !== null;

      filterParts.push(
        `[${i}:v:0]` +
        `scale=${targetW}:${targetH}:force_original_aspect_ratio=decrease,` +
        `pad=${targetW}:${targetH}:(ow-iw)/2:(oh-ih)/2:color=black,` +
        `fps=${targetFps},` +
        `format=yuv420p,` +
        `setsar=1` +
        `[v${i}]`
      );

      if (hasAudio) {
        filterParts.push(
          `[${i}:a:${ordinals[i]}]` +
          `aresample=44100,` +
          `aformat=sample_fmts=fltp:channel_layouts=stereo` +
          `[a${i}]`
        );
      } else if (!audioMuted) {
        filterParts.push(
          `anullsrc=r=44100:cl=stereo:d=${clips[i].duration}[a${i}]`
        );
      }

      concatInputs.push(audioMuted ? `[v${i}]` : `[v${i}][a${i}]`);
    }

    filterParts.push(
      audioMuted
        ? `${concatInputs.join('')}concat=n=${n}:v=1:a=0[outv0]`
        : `${concatInputs.join('')}concat=n=${n}:v=1:a=1[outv0][outa0]`
    );

    // Retime and/or watermark the joined streams, in the same order as the
    // trim planner's watermark path: the overlay lands in the corner of the
    // final frame, then setpts compresses or stretches the result (overlay
    // matches frames by timestamp, so retiming first would drift the logo).
    let vLabel = 'outv0';
    let aLabel = 'outa0';
    if (wm) {
      const parts = watermarkFilterParts(wm, targetW, targetH, n);
      filterParts.push(parts.prepare);
      filterParts.push(`[${vLabel}][wm]${parts.overlay}[outvw]`);
      vLabel = 'outvw';
    }
    if (speed !== 1) {
      filterParts.push(`[${vLabel}]setpts=PTS/${speed}[outvs]`);
      vLabel = 'outvs';
    }
    // Audio retime (atempo preserves pitch) and/or export gain, as one chain.
    // Skipped entirely when muted: there is no audio label to filter.
    if (!audioMuted && (speed !== 1 || audioGain < 1)) {
      const audioChain = [];
      if (speed !== 1) audioChain.push(atempoFilter(speed));
      if (audioGain < 1) audioChain.push(`volume=${audioGain}`);
      filterParts.push(`[${aLabel}]${audioChain.join(',')}[outa]`);
      aLabel = 'outa';
    }

    const filterComplex = filterParts.join('; ');

    // The concat-filter fallback normally writes an intermediate MP4 (the
    // final container/codec is applied by postConvertMerged when a conversion
    // is scheduled), so audio follows the mp4 path. The multi-segment trim
    // flow (skipConvert) instead pre-encodes segments in the final codec and
    // skips post-conversion, so its destination can be .webm. Derive the
    // container from the output extension so the re-encode lands in the muxer
    // the output will actually use (VP9/Opus segments must not become H.264
    // into a .webm file). The video encoder itself is passed in codec-appropriate.
    const container = path.extname(outputPath).toLowerCase() === '.webm' ? 'webm' : 'mp4';
    const videoCodecArgs = buildVideoCodecArgs({
      encoder,
      crfValue: 18,
      maxQuality: false,
      preset: encoder === 'libx264' ? 'medium' : undefined,
      pass: 0
    });

    const args = [
      '-y',
      ...inputArgs,
      '-filter_complex', filterComplex,
      '-map', '[' + vLabel + ']',
      // A muted merge maps video only; -an makes the intent explicit and
      // switches off ffmpeg's automatic audio stream selection.
      ...(audioMuted ? ['-an'] : ['-map', '[' + aLabel + ']']),
      ...videoCodecArgs,
      ...(audioMuted
        ? []
        : [
            '-c:a', audioCodecFor(container),
            '-b:a', '192k'
          ]),
      // Native opus (WebM audio) is marked experimental; -strict -2 is
      // required or the encoder refuses to open.
      ...(!audioMuted && container === 'webm' ? ['-strict', '-2'] : []),
      ...(container === 'mp4' ? ['-movflags', '+faststart'] : []),
      ...STRIP_METADATA_ARGS,
      ...colorArgs,
      outputPath
    ];

    if (onProgress) onProgress(0, 'Merging (re-encoding)...');

    await this._runProcess(args, totalDuration, (pct) => {
      if (onProgress) onProgress(pct, 'Merging (re-encoding)...');
    });
  }

  // =========================================================================
  // Private: spawn FFmpeg + progress parsing
  // =========================================================================

  _runProcess(args, totalDurationSec, onProgressUpdate, cwd) {
    return new Promise((resolve, reject) => {
      if (this.shuttingDown) return reject(new Error('Merge cancelled by user.'));
      if (!fs.existsSync(ffmpegPath)) {
        return reject(new Error(`ffmpeg not found at ${ffmpegPath}. Ensure binaries are bundled.`));
      }

      this.currentProcess = spawn(ffmpegPath, args, { windowsHide: true, ...(cwd ? { cwd } : {}) });
      // Recorded before the child does any work: if this process dies hard,
      // the next launch can still find and stop it (see child-registry.js).
      const childPid = this.currentProcess.pid;
      recordChild(childPid);
      let errorOutput = '';
      let timeBuffer = '';

      this.currentProcess.stderr.on('data', (data) => {
        const text = data.toString();
        
        // 1. Rolling 16KB stderr window
        errorOutput += text;
        if (errorOutput.length > MAX_STDERR_BYTES) {
          errorOutput = errorOutput.slice(errorOutput.length - MAX_STDERR_BYTES);
        }

        // 2. Cross-chunk progress regex matching (2KB trailing buffer)
        timeBuffer += text;
        if (timeBuffer.length > TIME_BUFFER_MAX) {
          timeBuffer = timeBuffer.slice(timeBuffer.length - TIME_BUFFER_MAX);
        }

        const timeMatches = [...timeBuffer.matchAll(/time=(\d+):(\d{2}):(\d{2}\.\d{2})/g)];
        if (timeMatches.length > 0) {
          const lastMatch = timeMatches[timeMatches.length - 1];
          const h = parseInt(lastMatch[1], 10);
          const m = parseInt(lastMatch[2], 10);
          const s = parseFloat(lastMatch[3]);
          const currentSec = (h * 3600) + (m * 60) + s;

          if (totalDurationSec > 0) {
            let pct = (currentSec / totalDurationSec) * 100;
            pct = Math.min(100, Math.max(0, pct));
            if (onProgressUpdate) onProgressUpdate(pct);
          }
        }
      });

      this.currentProcess.on('close', (code) => {
        this.currentProcess = null;
        forgetChild(childPid);
        if (this.cancelled) {
          reject(new Error('Cancelled'));
        } else if (code !== 0) {
          // The same translator the trim encoder uses, so a merge failure names
          // a next step instead of a raw exit code.
          const translated = translateFfmpegError(code, errorOutput);
          const err = new Error(translated.message);
          err.ffmpegStderr = errorOutput;
          err.details = translated.details;
          reject(err);
        } else {
          resolve();
        }
      });

      this.currentProcess.on('error', (err) => {
        this.currentProcess = null;
        forgetChild(childPid);
        reject(err);
      });
    });
  }

  // =========================================================================
  // Post-merge conversion: honors shared export settings (format / resolution
  // / target size) that the fast lossless merge path can't satisfy.
  // =========================================================================

  /**
   * Re-encode the merged file when the export settings ask for something other
   * than the default MP4 + native + no-size-cap output. Returns the final path
   * and size; the intermediate MP4 is removed.
   */
  async postConvertMerged(inputPath, { format = 'mp4', resolution = null, targetSizeMB = null, totalDurationSec = 0, codec = 'h264', encoder = null, finalPath = null, hasAudio = true, keepInput = false, colorArgs = [], onProgress } = {}) {
    if (this.shuttingDown) throw new Error('Merge cancelled by user.');
    const isAv1 = codec === 'av1';
    const isVp9 = codec === 'vp9';
    // The container follows the format picker: mp4/webm for video (WebM+H.264
    // requests arrive here already remapped to VP9 by ipc-handlers via
    // codecForFormat), gif/mp3 for their own containers.
    const ext = format === 'gif' ? 'gif' : format === 'mp3' ? 'mp3' : format === 'webm' ? 'webm' : 'mp4';
    const inputDir = path.dirname(inputPath);
    const base = path.basename(inputPath, path.extname(inputPath));
    // When the merge wrote an intermediate MP4 (non-MP4 formats), the caller
    // passes the real destination so the converted file lands under the name
    // the user picked, not the temp file's base name.
    const targetPath = finalPath || path.join(inputDir, `${base}.${ext}`);
    // Always convert to a sibling, even when the target is the intermediate
    // itself. The destination is only touched by the final rename, so a failed
    // or cancelled pass leaves whatever was there intact. The sibling keeps
    // the target extension because FFmpeg picks the muxer from it.
    const dir = path.dirname(targetPath);
    const convertPath = temporarySibling(targetPath, 'convert');

    /**
     * Run a conversion step and remove its own partial output on failure.
     * convertPath is a sibling this run created, never the destination, so
     * unlinking it cannot destroy the last good file.
     */
    const convertWithCleanup = async (run) => {
      try {
        await run();
      } catch (err) {
        await discardFile(convertPath);
        throw err;
      }
    };

    // Optional scale filter for a non-native resolution.
    let scaleFilter = null;
    if (resolution) {
      const parts = String(resolution).toLowerCase().split('x');
      const w = parseInt(parts[0], 10);
      const h = parseInt(parts[1], 10);
      if (w > 0 && h > 0) {
        scaleFilter = `scale=${w}:${h}:force_original_aspect_ratio=decrease:force_divisible_by=2`;
      }
    }

    if (format === 'gif') {
      const fpsFilter = 'fps=15';
      const preFilter = scaleFilter ? `${scaleFilter},${fpsFilter}` : fpsFilter;
      const palettePath = path.join(os.tmpdir(), `clipsend-palette-${Date.now()}.png`);
      // The GIF is two FFmpeg runs. A 0-100 bar in each would restart when the
      // palette pass ends, so the palette pass owns the first 40% and the
      // palette-use pass the rest. Both get the real duration: without it the
      // bar sat at 100% "Merging..." through the whole conversion.
      const phase = (from, to) => (onProgress
        ? (pct) => onProgress(from + ((to - from) * pct) / 100)
        : null);
      try {
        // Pass 1: generate an optimized palette
        await this._runProcess(
          ['-y', '-i', inputPath, '-vf', `${preFilter},palettegen=stats_mode=diff`, palettePath],
          totalDurationSec, phase(0, 40)
        );
        // Pass 2: apply the palette with dithering. preFilter always includes
        // fps=15 (with or without a scale filter), so the output stays at the
        // intended framerate instead of inheriting the source fps.
        const lavfi = `[0:v]${preFilter}[x];[x][1:v]paletteuse=dither=bayer:bayer_scale=5`;
        await convertWithCleanup(() => this._runProcess(
          ['-y', '-i', inputPath, '-i', palettePath, '-lavfi', lavfi, ...STRIP_METADATA_ARGS, convertPath],
          totalDurationSec, phase(40, 100)
        ));
      } finally {
        try {
          if (fs.promises?.unlink) await fs.promises.unlink(palettePath);
          else if (fs.unlinkSync) fs.unlinkSync(palettePath);
        } catch (e) {
          /* ignore missing palette */
        }
      }
    } else if (format === 'mp3') {
      await convertWithCleanup(() => this._runProcess(
        ['-y', '-i', inputPath, '-vn', '-c:a', 'libmp3lame', '-q:a', '2', ...STRIP_METADATA_ARGS, convertPath],
        totalDurationSec, onProgress
      ));
    } else {
      // Video re-encode for non-native resolution, an explicit target size,
      // an AV1/VP9 codec switch, or a WebM container.
      const args = ['-y', '-i', inputPath];
      if (scaleFilter) args.push('-vf', scaleFilter);

      // ipc-handlers always passes a resolved encoder (hardware or CPU);
      // default to a CPU encoder per codec when absent. Previously the h264
      // branch hardcoded libx264, silently dropping hardware acceleration.
      const enc = encoder || (isAv1 ? 'libaom-av1' : isVp9 ? 'libvpx-vp9' : 'libx264');
      let videoBitrateKbps = null;
      let audioBitrateKbps = hasAudio ? 192 : 0;
      // A target without a duration silently fell through to a CRF encode,
      // producing a file that ignored the cap. Refuse instead of guessing.
      if (targetSizeMB && !(totalDurationSec > 0)) {
        throw new Error(
          'Cannot hit a size target without the merged duration. ' +
          'Export again, or choose a quality preset instead of a target size.'
        );
      }
      if (targetSizeMB) {
        // Same safety-margin + muxing-overhead math as the trim planner, so the
        // merged file lands *under* the cap instead of right on it. The naive
        // targetSizeMB-based bitrate has no headroom, and single-pass rate
        // control reliably overshoots it.
        //
        // The audio rate comes back out of the same split rather than being a
        // hardcoded 192k: on a long merge into a small target 192k of audio
        // plus a 64k video floor blows straight through the size cap, because
        // the budget only ever accounted for the audio on paper.
        //
        // Below the planner's absolute video floor the output would be
        // unwatchable, so refuse with the same numbers the trim planner gives
        // instead of silently encoding a 64 kbps file that busts the cap.
        // A muted merge has no audio stream to reserve space for; passing zero
        // keeps the whole budget available to video and avoids refusing a
        // target that actually fits.
        const budget = planSizeLimitBudget(targetSizeMB, totalDurationSec, hasAudio ? 192 : 0);
        if (budget.videoBitrateKbps < ABSOLUTE_MIN_VIDEO_BITRATE_KBPS) {
          throw new Error(mergeSizeLimitRefusalMessage(
            targetSizeMB,
            totalDurationSec,
            budget.totalBitrateKbps,
            hasAudio
          ));
        }
        videoBitrateKbps = Math.round(budget.videoBitrateKbps);
        audioBitrateKbps = hasAudio ? Math.max(32, Math.round(budget.audioBitrateKbps)) : 0;
      }

      if (videoBitrateKbps) {
        // CPU encoders get a proper 2-pass encode so the size target is hit
        // accurately (same as the trim export path); hardware encoders can't
        // do 2-pass, so they stay single-pass VBR (still margin-buffered).
        if (!isHardwareEncoder(enc)) {
          // The x264-on-Windows backslash bug strikes again: the passlog
          // filename must be RELATIVE and the process cwd set to the output
          // directory (the same workaround encoder.js uses), or pass 2 fails
          // to find the stats file written by pass 1.
          const passLogName = `clipsend-pass-${Date.now()}`;
          const nullOutput = process.platform === 'win32' ? 'NUL' : '/dev/null';
          // Both passes share one cleanup wrapper: a pass-2 failure or cancel
          // otherwise leaves the half-written `.convert.*` next to the real
          // file, which matters most for ensureMergedFitsTarget (in-place).
          await convertWithCleanup(async () => {
          try {
            // Pass 1: analysis only: no audio, discard the output.
            const pass1Args = ['-y', '-i', inputPath];
            if (scaleFilter) pass1Args.push('-vf', scaleFilter);
            pass1Args.push(
              ...buildVideoCodecArgs({ encoder: enc, videoBitrateKbps, maxQuality: false, pass: 1 }),
              '-an', '-f', 'null', '-passlogfile', passLogName, nullOutput
            );
            await this._runProcess(pass1Args, totalDurationSec, null, dir);

            // Pass 2: real encode with audio + faststart (MP4 only).
            const pass2Args = ['-y', '-i', inputPath];
            if (scaleFilter) pass2Args.push('-vf', scaleFilter);
            pass2Args.push(
              ...buildVideoCodecArgs({ encoder: enc, videoBitrateKbps, maxQuality: false, pass: 2 }),
              '-pix_fmt', 'yuv420p',
              ...colorArgs,
              ...(hasAudio
                ? ['-c:a', audioCodecFor(ext), '-b:a', `${audioBitrateKbps}k`]
                : ['-an']),
              ...STRIP_METADATA_ARGS
            );
            // Native opus (WebM audio) is marked experimental; -strict -2 is
            // required or the encoder refuses to open.
            if (hasAudio && ext === 'webm') pass2Args.push('-strict', '-2');
            if (ext === 'mp4') pass2Args.push('-movflags', '+faststart');
            pass2Args.push('-passlogfile', passLogName, convertPath);
            await this._runProcess(pass2Args, totalDurationSec, onProgress, dir);
          } finally {
            await this._cleanupPassLogs(dir, passLogName);
          }
          });
        } else {
          args.push(...buildVideoCodecArgs({ encoder: enc, videoBitrateKbps, maxQuality: false, pass: 0 }));
          args.push(
            '-pix_fmt', 'yuv420p',
            ...colorArgs,
            ...(hasAudio
              ? ['-c:a', audioCodecFor(ext), '-b:a', `${audioBitrateKbps}k`]
              : ['-an']),
            ...STRIP_METADATA_ARGS
          );
          // Native opus (WebM audio) is marked experimental; -strict -2 is
          // required or the encoder refuses to open.
          if (hasAudio && ext === 'webm') args.push('-strict', '-2');
          // MP4 (H.264/AV1) benefits from faststart for fast playback.
          if (ext === 'mp4') args.push('-movflags', '+faststart');
          args.push(convertPath);
          await convertWithCleanup(() => this._runProcess(args, totalDurationSec, onProgress));
        }
      } else {
        args.push(...buildVideoCodecArgs({
          encoder: enc,
          crfValue: isAv1 ? 35 : isVp9 ? 32 : 23,
          maxQuality: false,
          preset: enc === 'libx264' ? 'medium' : undefined,
          pass: 0
        }));
        args.push(
          '-pix_fmt', 'yuv420p',
          ...colorArgs,
          ...(hasAudio
            ? ['-c:a', audioCodecFor(ext), '-b:a', `${audioBitrateKbps}k`]
            : ['-an']),
          ...STRIP_METADATA_ARGS
        );
        // Native opus (WebM audio) is marked experimental; -strict -2 is
        // required or the encoder refuses to open.
        if (hasAudio && ext === 'webm') args.push('-strict', '-2');
        // MP4 (H.264/AV1) benefits from faststart for fast playback.
        if (ext === 'mp4') args.push('-movflags', '+faststart');
        args.push(convertPath);
        await convertWithCleanup(() => this._runProcess(args, totalDurationSec, onProgress));
      }
    }

    // Read the size before promotion. If this fails, the destination is still
    // untouched and convertPath is preserved rather than deleted.
    let stats;
    try {
      stats = await fs.promises.stat(convertPath);
    } catch (err) {
      attachFinishedFile(err, convertPath, targetPath);
      throw err;
    }

    // Finalize: the destination is only replaced by a complete conversion.
    // promoteFile keeps convertPath on failure so a locked destination does
    // not destroy the finished conversion.
    await promoteFile(convertPath, targetPath);
    // Drop the merge intermediate once its replacement is in place. When the
    // conversion was in place, the rename above already replaced it. A caller
    // that will retry at a lower target keeps the input for the next attempt.
    if (!keepInput && !isSamePath(inputPath, targetPath)) {
      await discardFile(inputPath);
    }

    return {
      path: targetPath,
      sizeMB: parseFloat((stats.size / (1024 * 1024)).toFixed(2))
    };
  }

  /**
   * Remove every file x264 left behind for one pass-log prefix, including the
   * `.log.temp` / `.mbtree.temp` files a killed pass never renames. A single
   * export owns its timestamped prefix, so removing the whole set is safe.
   */
  async _cleanupPassLogs(dir, prefix) {
    let names;
    try {
      names = await fs.promises.readdir(dir);
    } catch (e) {
      return;
    }
    await Promise.all(names
      .filter(name => name.startsWith(prefix))
      .map(name => fs.promises.unlink(path.join(dir, name)).catch(() => {})));
  }
}

module.exports = { Merger, normalizeTrimPlan, FILTER_JOIN_CHUNK };
