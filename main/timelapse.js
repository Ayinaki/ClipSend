/**
 * Timelapse: one long recording in, one short file out.
 *
 * The whole source is retimed with FFmpeg's setpts filter (timestamps divided
 * by the speed) and then the fps filter (the now-duplicate frames dropped down
 * to a constant OUTPUT_FPS). The order matters: setpts alone makes the file
 * play fast for a player that trusts timestamps, and fps alone would only
 * resample. Together they produce a normal-playing file that is `speed` times
 * shorter.
 *
 * FFmpeg streams this. Every source frame is decoded, one in
 * OUTPUT_FPS * speed source frames is encoded, and nothing is buffered, so the
 * memory cost is flat whether the source is ten minutes or ten hours.
 *
 * Pure computation: no I/O, no spawning. The speed maths and the output name
 * are unit-tested without FFmpeg, and main builds the plan from a probe it
 * runs itself (the renderer never supplies FFmpeg arguments).
 */

const path = require('path');
const { buildVideoCodecArgs } = require('./encoder-profiles');
const { renderFilenameTemplate } = require('./filename-template');

/** The speeds offered as buttons. The number field accepts anything legal. */
const SPEED_PRESETS = Object.freeze([10, 30, 60, 120]);

// Below 2x this is a speed change, not a timelapse, and above 1000x a two hour
// recording becomes seven seconds of noise. Both ends are refused rather than
// clamped so a typo is visible instead of silently producing something else.
const MIN_SPEED = 2;
const MAX_SPEED = 1000;
const DEFAULT_SPEED = 60;

// Constant output frame rate. After setpts the source's own rate says nothing
// about the output, and 30 fps is smooth for a sped-up recap.
const OUTPUT_FPS = 30;

const AUDIO_BITRATE_KBPS = 128;

/**
 * A whole-number speed inside the allowed range, or null. Null is the signal
 * that the value cannot be used, so callers fail loudly instead of encoding at
 * a surprise speed.
 *
 * @param {*} value
 * @returns {number|null}
 */
function normalizeSpeed(value) {
  const speed = Number(value);
  if (!Number.isFinite(speed)) return null;
  const rounded = Math.round(speed);
  if (rounded < MIN_SPEED || rounded > MAX_SPEED) return null;
  return rounded;
}

/**
 * Length of the timelapse: the source duration divided by the speed. This is
 * the number the UI shows before the run starts and the value progress is
 * measured against.
 *
 * @param {number} sourceDurationSec
 * @param {number} speed
 * @returns {number|null} seconds, or null when either input is unusable
 */
function outputDurationSec(sourceDurationSec, speed) {
  const duration = Number(sourceDurationSec);
  const rate = normalizeSpeed(speed);
  if (!(duration > 0) || !rate) return null;
  return duration / rate;
}

/**
 * atempo takes at most 2x per instance, so a high speed is a chain of them.
 * The factors are multiplied out evenly (four 1.778x steps for 10x) so no
 * single step is pushed past 2 and FFmpeg never refuses the chain.
 *
 * @param {number} speed
 * @returns {string} e.g. "atempo=1.7783,atempo=1.7783,atempo=1.7783,atempo=1.7783"
 */
function atempoChain(speed) {
  const rate = normalizeSpeed(speed) || DEFAULT_SPEED;
  const steps = Math.max(1, Math.ceil(Math.log2(rate)));
  const factor = Math.pow(rate, 1 / steps).toFixed(4);
  return Array.from({ length: steps }, () => `atempo=${factor}`).join(',');
}

/**
 * The rectangle to cut before retiming, in source pixels, or null.
 *
 * Trim's crop box is the only producer of these numbers, so the same settings
 * shape arrives here. Main is still the trust boundary: the values are clamped
 * to the frame and forced even, because a rectangle outside the frame makes
 * FFmpeg fail after the decode has already run, and yuv420p cannot hold an odd
 * width or height.
 *
 * @param {{enable?: boolean, x?: number, y?: number, w?: number, h?: number}} [crop]
 * @param {number} width source width in pixels
 * @param {number} height source height in pixels
 * @returns {{x: number, y: number, w: number, h: number}|null}
 */
function normalizeCrop(crop, width, height) {
  if (!crop || crop.enable !== true) return null;
  const sourceWidth = Math.floor(Number(width));
  const sourceHeight = Math.floor(Number(height));
  if (!(sourceWidth >= 2) || !(sourceHeight >= 2)) return null;

  let w = Math.floor(Number(crop.w) / 2) * 2;
  let h = Math.floor(Number(crop.h) / 2) * 2;
  if (!(w >= 2) || !(h >= 2)) return null;
  // The even-size ceiling of the frame: an odd source edge cannot be kept.
  w = Math.min(w, sourceWidth - (sourceWidth % 2));
  h = Math.min(h, sourceHeight - (sourceHeight % 2));

  const x = Math.max(0, Math.min(Math.round(Number(crop.x) || 0), sourceWidth - w));
  const y = Math.max(0, Math.min(Math.round(Number(crop.y) || 0), sourceHeight - h));
  return { x, y, w, h };
}

/**
 * Output name: the source base name with the speed appended, then sanitized
 * through the same template renderer every other export uses (illegal Windows
 * characters, trailing dots, MAX_PATH headroom).
 *
 * @param {string} sourcePath
 * @param {number} speed
 * @returns {string} base name without extension, e.g. "my vod - 60x"
 */
function buildTimelapseOutputName(sourcePath, speed) {
  const rate = normalizeSpeed(speed) || DEFAULT_SPEED;
  const name = path.parse(String(sourcePath || '')).name || 'clip';
  return renderFilenameTemplate('{name} - {speed}x', { name, speed: String(rate) });
}

/**
 * The FFmpeg argument list (input to filters to encoder args, no output path:
 * the Encoder appends its temp sibling).
 *
 * @param {object} opts
 * @param {string} opts.inputPath
 * @param {number} opts.speed
 * @param {boolean} [opts.keepAudio] - keep the sped-up track (off by default)
 * @param {string} [opts.encoder='libx264']
 * @param {boolean} [opts.maxQuality] - the app's Max Quality setting
 * @param {string[]} [opts.colorArgs] - color tags from the planner
 * @param {object} [opts.crop] - Trim-style crop settings (enable/x/y/w/h)
 * @param {number} [opts.sourceWidth] - source width, for the crop clamp
 * @param {number} [opts.sourceHeight] - source height, for the crop clamp
 * @returns {string[]}
 */
function buildTimelapseArgs({
  inputPath,
  speed,
  keepAudio = false,
  encoder = 'libx264',
  maxQuality = false,
  colorArgs = [],
  crop = null,
  sourceWidth = 0,
  sourceHeight = 0
} = {}) {
  const rate = normalizeSpeed(speed) || DEFAULT_SPEED;
  // Crop first: it is the only filter that changes the frame size, so setpts
  // and fps then work on the frames that are actually kept, and the output
  // file is the cropped size. The trailing scale rounds an odd width or height
  // down to an even one (yuv420p cannot hold odd dimensions and libx264
  // refuses them); after a crop it covers an odd crop rectangle.
  const filters = [];
  const cut = normalizeCrop(crop, sourceWidth, sourceHeight);
  if (cut) filters.push(`crop=${cut.w}:${cut.h}:${cut.x}:${cut.y}`);
  filters.push(`setpts=PTS/${rate}`, `fps=${OUTPUT_FPS}`, 'scale=trunc(iw/2)*2:trunc(ih/2)*2');

  const args = [
    '-i', String(inputPath),
    // One decode pass, one encode pass, no intermediate file.
    '-vf', filters.join(',')
  ];

  if (keepAudio) {
    args.push('-af', atempoChain(rate), '-c:a', 'aac', '-b:a', `${AUDIO_BITRATE_KBPS}k`);
  } else {
    // Sped-up speech is noise at these speeds, so the audio stream is gone
    // unless the user ticks the box.
    args.push('-an');
  }

  args.push(...buildVideoCodecArgs({
    encoder,
    // The app's Max Quality setting picks the CRF and the preset. Both presets
    // stay fast: a long job is decode-bound, so a slower encoder preset buys
    // little and costs minutes per hour of source.
    crfValue: maxQuality ? 20 : 23,
    maxQuality: false,
    preset: encoder === 'libx264' ? (maxQuality ? 'fast' : 'veryfast') : undefined,
    pass: 0
  }));

  args.push(
    '-pix_fmt', 'yuv420p',
    ...colorArgs,
    // faststart so the file is seekable the moment it is shared.
    '-movflags', '+faststart',
    // Same privacy rule as every other output path: source tags can carry
    // phone GPS, device names and creation timestamps.
    '-map_metadata', '-1',
    '-map_chapters', '-1'
  );

  return args;
}

/**
 * A plan for Encoder.runEncode: one pass, output-clock duration, and the
 * source codec so the encoder's decode check runs before the job starts.
 *
 * @param {object} opts
 * @param {object} opts.mediaInfo - probe result (filePath, duration, codecs)
 * @param {number} opts.speed
 * @param {boolean} [opts.keepAudio]
 * @param {string} [opts.encoder]
 * @param {boolean} [opts.maxQuality]
 * @param {string[]} [opts.colorArgs]
 * @param {object} [opts.crop]
 * @returns {object}
 * @throws {Error} when the speed, the duration or the crop cannot be used
 */
function buildTimelapsePlan({ mediaInfo, speed, keepAudio, encoder, maxQuality, colorArgs, crop = null } = {}) {
  const rate = normalizeSpeed(speed);
  if (!rate) throw new Error('Pick a timelapse speed between 2x and 1000x.');

  const outDuration = outputDurationSec(mediaInfo && mediaInfo.duration, rate);
  if (!outDuration) {
    throw new Error('ClipSend could not read this file\'s length, so it cannot plan a timelapse.');
  }
  // At 1000x a one-minute clip is a single frame. Refuse rather than write an
  // empty file.
  if (outDuration < 1 / OUTPUT_FPS) {
    throw new Error('Pick a lower speed: at this one the whole clip becomes less than a frame.');
  }

  // A requested crop that cannot be clamped is a broken request, not a
  // reason to quietly export the full frame.
  if (crop && crop.enable === true && !normalizeCrop(crop, mediaInfo.width, mediaInfo.height)) {
    throw new Error('The crop area does not fit this video. Turn cropping off or pick a preset again.');
  }

  const firstAudio = Array.isArray(mediaInfo.audioTracks) ? mediaInfo.audioTracks[0] : null;

  return {
    isSinglePass: true,
    singlePassArgs: buildTimelapseArgs({
      inputPath: mediaInfo.filePath,
      speed: rate,
      keepAudio,
      encoder,
      maxQuality,
      colorArgs,
      crop,
      sourceWidth: mediaInfo.width,
      sourceHeight: mediaInfo.height
    }),
    // FFmpeg prints time= on the output clock, so progress is measured against
    // the shortened length, not the source.
    clipDuration: outDuration,
    outputFormat: 'mp4',
    sourceVideoCodec: mediaInfo.videoCodec || null,
    sourceAudioCodec: firstAudio ? firstAudio.codec : null,
    audioBitrateKbps: keepAudio ? AUDIO_BITRATE_KBPS : 0
  };
}

module.exports = {
  SPEED_PRESETS,
  MIN_SPEED,
  MAX_SPEED,
  DEFAULT_SPEED,
  OUTPUT_FPS,
  normalizeSpeed,
  normalizeCrop,
  outputDurationSec,
  atempoChain,
  buildTimelapseOutputName,
  buildTimelapseArgs,
  buildTimelapsePlan
};
