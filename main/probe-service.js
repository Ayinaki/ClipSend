const { execFile } = require('child_process');
const path = require('path');
const fs = require('fs');
const { pathToFileURL } = require('url');

// A locked file, a disconnected network share or a drive that has gone to
// sleep can make ffprobe wait forever (the open/read never returns). Without a
// cap, Open File hangs on "Probing..." with no way out, so every probe and
// thumbnail call gets the same deadline.
const FFPROBE_TIMEOUT_MS = 30000;
// The one message a timed-out read shows. The raw ffprobe text ("spawn ...
// killed") tells the user nothing they can act on.
const UNREADABLE_FILE_MESSAGE =
  "Couldn't read this file. It may be locked or on a slow drive. Try again.";

/** True when execFile killed the child because it hit its `timeout`. */
function isTimeoutError(error) {
  return Boolean(error && (error.killed === true || error.code === 'ETIMEDOUT' || error.signal === 'SIGTERM'));
}

let ffprobePath = path.join(__dirname, '..', 'bin', 'ffprobe.exe');
if (ffprobePath.includes('app.asar')) {
  ffprobePath = ffprobePath.replace('app.asar', 'app.asar.unpacked');
}
let ffmpegPath = path.join(__dirname, '..', 'bin', 'ffmpeg.exe');
if (ffmpegPath.includes('app.asar')) {
  ffmpegPath = ffmpegPath.replace('app.asar', 'app.asar.unpacked');
}

// ffprobe reports frame rates as rationals. 0/0 and N/A are common for broken
// files, so every unusable value becomes 0 ("unknown").
function parseFrameRate(value) {
  if (typeof value !== 'string' || !value) return 0;
  const parts = value.split('/');
  if (parts.length === 2) {
    const numerator = parseFloat(parts[0]);
    const denominator = parseFloat(parts[1]);
    if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator === 0) return 0;
    const rate = numerator / denominator;
    return Number.isFinite(rate) && rate > 0 ? rate : 0;
  }
  const rate = parseFloat(value);
  return Number.isFinite(rate) && rate > 0 ? rate : 0;
}

/**
 * VFR heuristic: the average frame rate differs from the base rate by more
 * than 1%. A 23.976/24 mix is 0.1% and stays CFR; a 30fps stream whose average
 * is 24fps is VFR. Unknown values (0) never count as VFR.
 */
function isVariableFrameRate(avgValue, baseValue) {
  const avg = parseFrameRate(avgValue);
  const base = parseFrameRate(baseValue);
  if (!avg || !base) return false;
  return Math.abs(avg - base) / base > 0.01;
}

function parsePositiveNumber(value) {
  const parsed = parseFloat(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

// Display matrices are expressed in degrees and can be negative. The app lays
// out targets and watermarks from the frame the viewer sees, so normalize the
// angle to a quarter turn before swapping the coded dimensions.
function normalizeRotation(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  const quarter = Math.round(n / 90) * 90;
  return ((quarter % 360) + 360) % 360;
}

function rotationFromVideoStream(stream) {
  const sideData = stream && Array.isArray(stream.side_data_list) ? stream.side_data_list : [];
  const displayMatrix = sideData.find(entry => entry && entry.rotation != null);
  if (displayMatrix) return normalizeRotation(displayMatrix.rotation);
  return stream && stream.tags && stream.tags.rotate != null
    ? normalizeRotation(stream.tags.rotate)
    : 0;
}

function displayDimensions(width, height, rotation) {
  if (rotation !== 90 && rotation !== 270) return { width, height };
  return { width: height, height: width };
}

// ffprobe omits the sample aspect ratio for square pixels and reports 0:1 for
// unknown values. Both mean 1:1, so normalize them before comparing clips.
function normalizeSampleAspectRatio(value) {
  if (typeof value !== 'string' || !value || value === 'N/A') return '1:1';
  const parts = value.split(/[:/]/);
  if (parts.length !== 2) return '1:1';
  const numerator = Number(parts[0]);
  const denominator = Number(parts[1]);
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || numerator <= 0 || denominator <= 0) {
    return '1:1';
  }
  return `${parts[0]}:${parts[1]}`;
}

// ffprobe names the color tags in lowercase, and reports `unknown`/`reserved`
// for a stream that never declared them. Those are normalized to null so a
// caller can treat "not tagged" and "tag not understood" the same way.
function normalizeColorTag(value) {
  if (typeof value !== 'string') return null;
  const tag = value.trim().toLowerCase();
  if (!tag || tag === 'unknown' || tag === 'reserved' || tag === 'n/a') return null;
  return tag;
}

// Matroska streams routinely report duration as "N/A" but carry the real
// value in a `DURATION` tag shaped like `00:02:39.424000000`.
function parseClockDuration(value) {
  if (typeof value !== 'string') return undefined;
  const match = /^(\d+):([0-5]?\d):([0-5]?\d(?:\.\d+)?)$/.exec(value.trim());
  if (!match) return undefined;
  const seconds = Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
  return Number.isFinite(seconds) && seconds > 0 ? seconds : undefined;
}

function parseTimeBase(value) {
  if (typeof value !== 'string') return undefined;
  const parts = value.split('/');
  if (parts.length !== 2) return undefined;
  const numerator = Number(parts[0]);
  const denominator = Number(parts[1]);
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator === 0) return undefined;
  return numerator / denominator;
}

/**
 * Resolve an audio stream's duration. Matroska/WebM files often omit
 * `stream.duration`; without a value the waveform cannot be placed precisely
 * and silence analysis has to fall back to the clip span, even though the
 * track is perfectly readable. Prefer exact stream metadata, then the
 * format-level duration. The container fallback is an estimate, but it keeps
 * a readable track usable.
 */
function audioDurationFor(stream, containerDuration, startSec) {
  const direct = parsePositiveNumber(stream.duration);
  if (direct) return direct;

  const ticks = parsePositiveNumber(stream.duration_ts);
  const tickSeconds = parseTimeBase(stream.time_base);
  if (ticks && tickSeconds) return ticks * tickSeconds;

  const tags = stream.tags || {};
  for (const key of Object.keys(tags)) {
    if (key.toUpperCase() !== 'DURATION') continue;
    const tagged = parseClockDuration(tags[key]);
    if (tagged) return tagged;
  }

  if (containerDuration > 0) {
    // Keep the signed start: a stream that begins before the video still runs
    // through the end of the container, so subtracting a clamped zero would
    // cut the estimated span short.
    const remaining = containerDuration - (Number(startSec) || 0);
    if (remaining > 0) return remaining;
  }

  return undefined;
}

// The slim build only decodes what scripts/build-ffmpeg.sh names. Probing the
// actual binary keeps the export preflight honest while a decoder addition is
// waiting on a rebuilt artifact.
function parseDecoderCapabilities(stdout) {
  const names = new Set();
  for (const line of String(stdout || '').split('\n')) {
    const match = line.match(/^\s*[VAS].{5}\s+([\w-]+)/);
    if (match) names.add(match[1].toLowerCase());
  }
  return names;
}

let decoderCapabilitiesPromise = null;
function detectAvailableDecoders() {
  if (decoderCapabilitiesPromise) return decoderCapabilitiesPromise;
  decoderCapabilitiesPromise = new Promise((resolve) => {
    if (!fs.existsSync(ffmpegPath)) return resolve(null);
    execFile(ffmpegPath, ['-hide_banner', '-decoders'], {
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
      timeout: FFPROBE_TIMEOUT_MS
    }, (error, stdout) => {
      resolve(error ? null : parseDecoderCapabilities(stdout));
    });
  }).then((decoders) => {
    // A locked or missing binary must not disable the gate for the whole
    // session; the next export tries the one cheap probe again. An empty parse
    // counts as unavailable too: caching it would refuse every export until
    // the app restarted, with a message blaming the source clip.
    if (!decoders || decoders.size === 0) {
      decoderCapabilitiesPromise = null;
      return null;
    }
    return decoders;
  });
  return decoderCapabilitiesPromise;
}

const DECODER_ALIASES = {
  // FFprobe names the DTS codec "dts" in some files; FFmpeg's decoder is dca.
  dts: 'dca',
  // FFmpeg exposes the version 3 Microsoft decoder as msmpeg4.
  msmpeg4v3: 'msmpeg4'
};

function decoderForCodec(codec) {
  const name = String(codec || '').toLowerCase();
  return DECODER_ALIASES[name] || name;
}

/**
 * Refuse before FFmpeg starts when a selected source codec has no decoder in
 * the running bundle. A missing decoder otherwise surfaces as a raw process
 * failure after the progress UI has already started.
 */
function assertCodecsDecodable(codecs, availableDecoders) {
  if (!availableDecoders) return;
  const available = new Set(Array.from(availableDecoders, name => String(name).toLowerCase()));
  const missing = [];
  if (codecs && codecs.video && !available.has(decoderForCodec(codecs.video))) {
    missing.push(`video "${codecs.video}"`);
  }
  if (codecs && codecs.audio && !available.has(decoderForCodec(codecs.audio))) {
    missing.push(`audio "${codecs.audio}"`);
  }
  if (missing.length === 0) return;

  const error = new Error(
    `This clip uses ${missing.join(' and ')}, which the bundled FFmpeg cannot decode. ` +
    'Remux it to H.264 video and AAC audio in another app, then try again.'
  );
  error.unsupportedCodecs = missing;
  throw error;
}

function runFfprobe(filePath) {
  return new Promise((resolve, reject) => {
    if (!fs.existsSync(ffprobePath)) {
      return reject(new Error(`ffprobe not found at ${ffprobePath}. Please ensure the bundled binaries are present.`));
    }

    const args = [
      '-v', 'quiet',
      '-print_format', 'json',
      '-show_streams',
      '-show_format',
      filePath
    ];

    execFile(ffprobePath, args, { maxBuffer: 100 * 1024 * 1024, windowsHide: true, timeout: FFPROBE_TIMEOUT_MS }, (error, stdout, stderr) => {
      if (isTimeoutError(error)) {
        return reject(new Error(UNREADABLE_FILE_MESSAGE));
      }
      if (error) {
        return reject(new Error(`ffprobe error: ${error.message}\nstderr: ${stderr}`));
      }
      try {
        const data = JSON.parse(stdout);
        resolve(data);
      } catch (parseError) {
        reject(new Error('Failed to parse ffprobe output'));
      }
    });
  });
}

async function probeFile(filePath) {
  const rawData = await runFfprobe(filePath);
  
  const format = rawData.format || {};
  const streams = Array.isArray(rawData.streams) ? rawData.streams : [];
  const videoStream = streams.find(s => s.codec_type === 'video');
  const audioStreams = streams.filter(s => s.codec_type === 'audio');

  if (!videoStream) {
    throw new Error('No video stream found in file');
  }

  // Parse duration
  let duration = parseFloat(format.duration);
  if (isNaN(duration) && videoStream.duration) {
    duration = parseFloat(videoStream.duration);
  }

  // Parse frame rate and detect VFR. Both rates are rationals (`30000/1001`),
  // and CFR files routinely report the same rate with different spellings
  // (`30/1` vs `30/1`, or `30000/1001` vs `29.97`), so a string comparison
  // flagged normal files as variable frame rate. Compare the numeric values
  // with a small tolerance instead.
  const frameRate = parseFrameRate(videoStream.r_frame_rate);
  const isVFR = isVariableFrameRate(videoStream.avg_frame_rate, videoStream.r_frame_rate);

  // Video track length, which can be shorter than the container/audio
  // duration (music files with a short cover-art video). A trim that starts
  // at or past this encodes zero frames, surfaced as an early warning.
  // Normalize to undefined when absent/unparseable ('N/A') so downstream
  // checks treat it as unknown rather than NaN.
  let videoDuration;
  if (videoStream.duration) {
    const parsed = parseFloat(videoStream.duration);
    if (!isNaN(parsed)) videoDuration = parsed;
  }

  const rotation = rotationFromVideoStream(videoStream);
  const display = displayDimensions(videoStream.width, videoStream.height, rotation);

  const mediaInfo = {
    filePath: filePath,
    duration: duration,
    videoDuration: videoDuration,
    frameRate: frameRate,
    isVFR: isVFR,
    width: display.width,
    height: display.height,
    codedWidth: videoStream.width,
    codedHeight: videoStream.height,
    rotation: rotation,
    sampleAspectRatio: normalizeSampleAspectRatio(videoStream.sample_aspect_ratio),
    formatName: format.format_name || null,
    // Transfer characteristics and primaries are what separate a PQ/HLG source
    // from an SDR one. Every export here writes 8-bit SDR yuv420p without tone
    // mapping, so the planner needs them to warn before the range is lost.
    colorTransfer: normalizeColorTag(videoStream.color_transfer),
    colorPrimaries: normalizeColorTag(videoStream.color_primaries),
    // The matrix is a separate declaration from the primaries. A Display P3
    // clip is smpte432 primaries over a bt709 matrix, so the planner must
    // never read one as the other when it tags the export.
    colorSpace: normalizeColorTag(videoStream.color_space),
    // The pixel format carries the bit depth. A 10-bit source that declares no
    // primaries or transfer leaves the export nothing to tag, so the planner
    // needs both the depth and the tags to tell that case apart.
    pixFmt: videoStream.pix_fmt || null,
    videoTimeBase: videoStream.time_base || null,
    audioTimeBase: audioStreams.length > 0 ? (audioStreams[0].time_base || null) : null,
    videoCodec: videoStream.codec_name,
    fileSize: parseInt(format.size, 10),
    audioTracks: audioStreams.map((s, index) => {
      // Waveform samples start at the audio stream, not the container. These
      // let dead-air detection place them on the video timeline instead of
      // stretching a short track across the full clip.
      const parsedStart = parseFloat(s.start_time);
      const startSec = Number.isFinite(parsedStart) ? parsedStart : 0;
      return {
        audioOrdinal: index,
        streamIndex: s.index,
        codec: s.codec_name,
        channels: s.channels,
        language: s.tags && s.tags.language ? s.tags.language : 'und',
        title: s.tags && s.tags.title ? s.tags.title : '',
        timeBase: s.time_base || null,
        startSec,
        durationSec: audioDurationFor(s, duration, startSec)
      };
    })
  };

  return mediaInfo;
}

// Thumbnail temp files created for merge-mode clips. Tracked here so the
// main process can delete them on quit (and the renderer on clip removal)
// instead of leaking a jpg in the OS temp dir for every clip ever added.
const createdThumbnails = new Set();

async function extractThumbnail(filePath, tempDir) {
  return new Promise((resolve, reject) => {
    if (!fs.existsSync(ffmpegPath)) {
      return reject(new Error(`ffmpeg not found at ${ffmpegPath}`));
    }
    
    const tempName = `clipsend-thumb-${Date.now()}-${Math.floor(Math.random() * 1000)}.jpg`;
    const outputPath = path.join(tempDir, tempName);
    
    const args = [
      '-y',
      '-ss', '00:00:01.000',
      '-i', filePath,
      '-vframes', '1',
      // 640px-wide thumbnails so they stay sharp when stretched to fill the
      // merge timeline blocks (a single frame, so cost is negligible).
      '-vf', 'scale=640:-1',
      '-q:v', '3',
      outputPath
    ];
    
    execFile(ffmpegPath, args, { maxBuffer: 10 * 1024 * 1024, windowsHide: true, timeout: FFPROBE_TIMEOUT_MS }, (error, stdout, stderr) => {
      // A timed-out extraction can leave a partial jpg behind, and retrying at
      // 0s would only spend another full deadline on the same unreadable file.
      // The clip still opens; it just has no thumbnail. Remove the partial so
      // the failure does not wait a day for the startup sweep.
      if (isTimeoutError(error)) {
        try {
          if (fs.existsSync(outputPath)) fs.unlinkSync(outputPath);
        } catch (e) { /* best effort */ }
        return resolve(null);
      }
      if (fs.existsSync(outputPath)) {
        createdThumbnails.add(outputPath);
        // pathToFileURL percent-encodes correctly; string concatenation would
        // mis-handle a `#` or `%` in the (temp) name.
        resolve({ url: pathToFileURL(outputPath).href, tempPath: outputPath });
      } else {
        const argsFallback = [
          '-y',
          '-ss', '00:00:00.000',
          '-i', filePath,
          '-vframes', '1',
          '-vf', 'scale=640:-1',
          '-q:v', '3',
          outputPath
        ];
        execFile(ffmpegPath, argsFallback, { maxBuffer: 10 * 1024 * 1024, windowsHide: true, timeout: FFPROBE_TIMEOUT_MS }, (error2) => {
          if (isTimeoutError(error2)) {
            try {
              if (fs.existsSync(outputPath)) fs.unlinkSync(outputPath);
            } catch (e) { /* best effort */ }
            return resolve(null);
          }
          if (fs.existsSync(outputPath)) {
            createdThumbnails.add(outputPath);
            resolve({ url: pathToFileURL(outputPath).href, tempPath: outputPath });
          } else {
            resolve(null);
          }
        });
      }
    });
  });
}

/** All thumbnail temp paths created this session (for quit-time cleanup). */
function getCreatedThumbnails() {
  return Array.from(createdThumbnails);
}

module.exports = {
  probeFile,
  extractThumbnail,
  getCreatedThumbnails,
  // Exported so an independent probe (the merger's) uses the same deadline
  // and the same wording when a file cannot be read.
  FFPROBE_TIMEOUT_MS,
  UNREADABLE_FILE_MESSAGE,
  isTimeoutError,
  // Exported for unit tests and the merger's independent probe.
  parseFrameRate,
  isVariableFrameRate,
  rotationFromVideoStream,
  displayDimensions,
  normalizeSampleAspectRatio,
  parseDecoderCapabilities,
  detectAvailableDecoders,
  assertCodecsDecodable,
  // Shared with the merger's own probe so both read color tags the same way.
  normalizeColorTag
};
