/**
 * Merge post-convert orchestration.
 *
 * The merge:export handler used to carry this logic inline: decide whether a
 * merged file needs a container/codec/size conversion, retry conversions at
 * discounted targets, fall back from a broken hardware encoder, and (for the
 * multi-segment trim flow) verify the joined file against the size cap. None
 * of that involves Electron or IPC, so it lives here with injected
 * filesystem/merger hooks and is unit-tested in test/merge-export.test.js.
 */

const defaultFs = require('fs');
const defaultPath = require('path');
const defaultOs = require('os');

const {
  MAX_SIZE_RETRIES,
  SIZE_RETRY_FACTOR,
  sizeRetryTargets
} = require('./export-planner');
const { codecForFormat } = require('./encoder-profiles');
const { promoteFile } = require('./output-path');

/**
 * Pure decision table for one merge export.
 *
 * @param {object} options - the merge:export options object
 * @returns {{
 *   videoCodec: string,
 *   skipConvert: boolean,
 *   postFormat: 'mp4'|'webm'|'gif'|'mp3',
 *   postCodec: string,
 *   wantsAv1: boolean,
 *   postResolution: string|null,
 *   postTargetSizeMB: number|null,
 *   colorArgs: string[],
 *   sizeRetryable: boolean,
 *   isWebmRetry: boolean,
 *   needsPostConvert: boolean
 * }}
 */
function planMergePostConvert(options = {}) {
  const videoCodec = options.codec || 'h264';
  const skipConvert = options.skipConvert === true;
  const postFormat = options.format === 'gif' || options.format === 'mp3' || options.format === 'webm'
    ? options.format
    : 'mp4';
  const postCodec = codecForFormat(postFormat, videoCodec);
  const wantsAv1 = postCodec === 'av1' && !skipConvert;
  const postResolution = options.resolution && options.resolution !== 'native' ? options.resolution : null;
  const numericTarget = Number(options.targetSizeMB);
  const postTargetSizeMB = Number.isFinite(numericTarget) && numericTarget > 0 ? numericTarget : null;
  // A muted merge has no audio stream; the size budget must not reserve room
  // for one. Defaults to true for callers that do not know.
  const hasAudio = options.hasAudio !== false;
  // Explicit color tags for the converted output, worked out once by the
  // caller from the clips' own probes (see colorOutputArgs).
  const colorArgs = Array.isArray(options.colorArgs) ? options.colorArgs : [];

  // GIF/MP3 conversions are not bitrate-driven, so they never retry.
  const sizeRetryable = !!postTargetSizeMB && (postFormat === 'mp4' || postFormat === 'webm');
  // WebM retries need both a fresh input copy and a unique attempt output:
  // postConvertMerged deletes its input on success, and a failed retry must
  // not overwrite the previous good conversion.
  const isWebmRetry = sizeRetryable && postFormat === 'webm';

  // skipConvert (multi-segment trim flow) pre-encodes segments in the final
  // codec/container, so no post-conversion is scheduled there. Its size check
  // runs separately (ensureMergedFitsTarget) only when the joined file is over.
  const needsPostConvert = !skipConvert &&
    Boolean(wantsAv1 || postFormat !== 'mp4' || postResolution || postTargetSizeMB);

  return {
    videoCodec,
    skipConvert,
    postFormat,
    postCodec,
    wantsAv1,
    postResolution,
    postTargetSizeMB,
    hasAudio,
    colorArgs,
    sizeRetryable,
    isWebmRetry,
    needsPostConvert
  };
}

/**
 * Build the converter for one export. Every dependency is injectable so tests
 * can drive the retry loop with a fake merger and fake fs.
 *
 * @param {object} deps
 * @param {import('./merger').Merger} deps.merger
 * @param {Function} [deps.isHardwareEncoderFailure]
 * @param {Function} [deps.resolveCpuEncoder]
 */
function createMergeConverter({
  merger,
  fs = defaultFs,
  path = defaultPath,
  os = defaultOs,
  isHardwareEncoderFailure = () => false,
  resolveCpuEncoder
} = {}) {
  if (!merger) throw new Error('createMergeConverter requires a merger.');

  // Set by runConvertWithSizeRetry: true when the conversion that came back
  // was a retry, not the first attempt. attachConversion reads it so the
  // over-target warning only claims a lower-bitrate re-encode that ran. A
  // single target (the 1 MB floor makes sizeRetryTargets return one) never
  // retries, and neither does a retry that threw and left the first file.
  let lastConversionRetried = false;

  /**
   * Run the conversion, retrying at discounted size targets while the result
   * is over. Mirrors the trim encoder's retry loop.
   *
   * @returns {Promise<{path: string, sizeMB: number}|null>}
   */
  async function runConvertWithSizeRetry({
    plan,
    mergeOutputPath,
    outputPath,
    outputExt,
    encoder,
    convertLabel,
    totalDurationSec,
    onProgress
  }) {
    const { postFormat, postResolution, postTargetSizeMB, sizeRetryable, isWebmRetry } = plan;
    const targets = sizeRetryable
      ? sizeRetryTargets(postTargetSizeMB, MAX_SIZE_RETRIES, SIZE_RETRY_FACTOR)
      : [postTargetSizeMB];
    // Unique per run, so an attempt can never replace a file the user already
    // has next to the destination. The suffix keeps the container extension
    // last so the muxer stays inferable.
    const attemptTag = `${process.pid}-${Date.now()}-${Math.floor(Math.random() * 10000)}`;
    let converted = null;
    lastConversionRetried = false;

    for (let i = 0; i < targets.length; i++) {
      let attemptInput = mergeOutputPath;
      let attemptFinal = outputPath;
      let keepAttemptFinal = false;
      if (isWebmRetry) {
        attemptInput = path.join(os.tmpdir(), `clipsend-merge-src-${Date.now()}-${i}.mp4`);
        await fs.promises.copyFile(mergeOutputPath, attemptInput);
        attemptFinal = `${outputPath.slice(0, -outputExt.length)}.clipsend-attempt-${attemptTag}-${i}${outputExt}`;
      }
      try {
        // converted is assigned only after the attempt is fully promoted, so a
        // failed encode/rename leaves it pointing at the previous good file.
        const attemptResult = await merger.postConvertMerged(attemptInput, {
          format: postFormat,
          resolution: postResolution,
          targetSizeMB: targets[i],
          totalDurationSec,
          codec: plan.postCodec,
          encoder,
          hasAudio: plan.hasAudio,
          colorArgs: plan.colorArgs,
          finalPath: attemptFinal,
          // A later size attempt still needs its input. The final attempt (or
          // the only one) lets the merger drop the intermediate as usual.
          keepInput: i < targets.length - 1,
          onProgress: onProgress
            ? (pct) => onProgress(Math.round(pct), `Converting to ${convertLabel}...`)
            : undefined
        });
        if (isWebmRetry) {
          try {
            await promoteFile(attemptFinal, outputPath, fs);
          } catch (err) {
            if (err && err.promoteFailed) keepAttemptFinal = true;
            throw err;
          }
          attemptResult.path = outputPath;
        }
        converted = attemptResult;
        lastConversionRetried = i > 0;
        if (!postTargetSizeMB || converted.sizeMB <= postTargetSizeMB || i === targets.length - 1) break;
      } catch (err) {
        // A cancel aborts the loop; the last good conversion is still at
        // outputPath because attempts never wrote there directly.
        if (/cancell/i.test(String(err.message))) throw err;
        // First-attempt failures propagate; a failed retry keeps the previous
        // conversion instead of losing it.
        if (i === 0) throw err;
        break;
      } finally {
        if (isWebmRetry) {
          try { await fs.promises.unlink(attemptInput); } catch (e) { /* ignore */ }
          // A locked destination keeps the finished WebM for the user; only
          // remove the attempt after it was promoted or a real encode failed.
          if (!keepAttemptFinal) {
            try { await fs.promises.unlink(attemptFinal); } catch (e) { /* ignore */ }
          }
        }
      }
    }
    return converted;
  }

  /** Copy a successful conversion onto the merge result + strategy string. */
  function attachConversion(result, converted, plan, convertLabel, suffix = '') {
    result.filePath = converted.path;
    result.finalSizeMB = converted.sizeMB;
    result.strategy = `${result.strategy || 'Merge'} + ${convertLabel} convert${suffix}`;
    if (plan.sizeRetryable && converted.sizeMB > plan.postTargetSizeMB) {
      const over =
        `The merged export finished at ${converted.sizeMB} MB, over the ${plan.postTargetSizeMB} MB target. `;
      // Only claim a lower-bitrate re-encode when one actually completed. A
      // target at the 1 MB floor yields a single attempt, and a retry that
      // failed leaves the first file, so both would make the old text lie.
      result.warning = lastConversionRetried
        ? over + 'ClipSend re-encoded it at a lower bitrate, but it still could not fit. ' +
          'Try trimming the clips or choosing a smaller target.'
        : over + 'Try trimming the clips or choosing a smaller target.';
    }
  }

  /**
   * Apply the scheduled post-conversion to a merge result. No-op for the
   * skipConvert flow and when no conversion was requested. Retries once with
   * the CPU encoder for that codec if a hardware encoder fails to initialize.
   */
  async function applyPostConvert({
    result,
    plan,
    encoder,
    caps = {},
    convertLabel,
    mergeOutputPath,
    outputPath,
    outputExt,
    totalDurationSec,
    onProgress
  }) {
    if (plan.skipConvert) return result;
    // One source of truth with the handler, which uses plan.needsPostConvert
    // for the temp-file/disk-space decisions.
    if (!result || !result.success || !plan.needsPostConvert) return result;

    const args = {
      plan,
      mergeOutputPath,
      outputPath,
      outputExt,
      encoder,
      convertLabel,
      totalDurationSec,
      onProgress
    };

    try {
      const converted = await runConvertWithSizeRetry(args);
      attachConversion(result, converted, plan, convertLabel);
    } catch (err) {
      // Cancelled mid-conversion: the merged file still exists, so surface the
      // merge as done rather than reporting a failure.
      if (/cancell/i.test(String(err.message))) return result;
      // A hardware encoder can be listed but fail to initialize (pre-Ada GPUs,
      // older iGPUs). Fall back to the CPU encoder this build ships.
      if (resolveCpuEncoder && isHardwareEncoderFailure(encoder, err && err.ffmpegStderr)) {
        const converted = await runConvertWithSizeRetry({
          ...args,
          encoder: resolveCpuEncoder(plan.postCodec, caps)
        });
        attachConversion(result, converted, plan, convertLabel, ' (CPU)');
        return result;
      }
      throw err;
    }
    return result;
  }

  /**
   * Multi-segment trim flow: segments are pre-encoded to the target already,
   * but a concatenation of per-segment rate control can still land over the
   * cap. Stat the joined file and re-encode it once when it is more than 1%
   * over. A failed/cancelled shrink keeps the merged file and reports why.
   */
  async function ensureMergedFitsTarget({
    result,
    plan,
    encoder,
    caps = {},
    totalDurationSec,
    onProgress
  }) {
    if (!result || !result.success || !plan.postTargetSizeMB || !result.filePath) return result;
    if (plan.postFormat === 'gif' || plan.postFormat === 'mp3') return result;

    let sizeBytes;
    try {
      sizeBytes = (await fs.promises.stat(result.filePath)).size;
    } catch (e) {
      return result;
    }
    const targetBytes = plan.postTargetSizeMB * 1024 * 1024;
    if (sizeBytes <= targetBytes * 1.01) return result;

    const actualMB = parseFloat((sizeBytes / (1024 * 1024)).toFixed(2));
    // A size-limited encode is driven by bitrate = target / duration. Without
    // a duration postConvertMerged would silently fall back to a CRF encode,
    // which does not aim at the cap at all, so warn instead of pretending.
    if (!(totalDurationSec > 0)) {
      result.warning =
        `The merged file is ${actualMB} MB, over the ${plan.postTargetSizeMB} MB target. ` +
        'ClipSend could not re-encode it because the merged duration was unavailable.';
      return result;
    }
    const shrink = (shrinkEncoder) => merger.postConvertMerged(result.filePath, {
      format: plan.postFormat,
      resolution: plan.postResolution,
      targetSizeMB: plan.postTargetSizeMB,
      totalDurationSec,
      codec: plan.postCodec,
      encoder: shrinkEncoder,
      hasAudio: plan.hasAudio,
      colorArgs: plan.colorArgs,
      finalPath: result.filePath,
      onProgress: onProgress
        ? (pct) => onProgress(Math.round(pct), `Re-encoding to fit ${plan.postTargetSizeMB} MB...`)
        : undefined
    });

    let converted = null;
    let failure = null;
    try {
      converted = await shrink(encoder);
    } catch (err) {
      failure = err;
      // Same hardware-to-CPU fallback as applyPostConvert: a hardware encoder
      // can initialize for the merge but fail on a later 2-pass encode.
      if (!/cancell/i.test(String(err.message)) &&
          resolveCpuEncoder && isHardwareEncoderFailure(encoder, err && err.ffmpegStderr)) {
        try {
          converted = await shrink(resolveCpuEncoder(plan.postCodec, caps || {}));
          failure = null;
        } catch (retryErr) {
          failure = retryErr;
        }
      }
    }

    if (!converted) {
      if (/cancell/i.test(String(failure && failure.message))) {
        result.warning =
          `The merged file is ${actualMB} MB, over the ${plan.postTargetSizeMB} MB target. ` +
          'The size re-encode was cancelled, so the merged file was kept as-is.';
      } else {
        result.warning =
          `The merged file is ${actualMB} MB, over the ${plan.postTargetSizeMB} MB target, ` +
          `and re-encoding it failed: ${failure ? failure.message : 'unknown error'}`;
      }
      return result;
    }

    result.filePath = converted.path;
    result.finalSizeMB = converted.sizeMB;
    result.strategy = `${result.strategy || 'Merge'} + re-encoded to fit ${plan.postTargetSizeMB} MB`;
    if (converted.sizeMB > plan.postTargetSizeMB) {
      result.warning =
        `The merged export finished at ${converted.sizeMB} MB, over the ${plan.postTargetSizeMB} MB target. ` +
        'ClipSend re-encoded it at a lower bitrate, but it still could not fit. ' +
        'Try trimming the clips or choosing a smaller target.';
    }
    return result;
  }

  return { runConvertWithSizeRetry, applyPostConvert, ensureMergedFitsTarget };
}

module.exports = { planMergePostConvert, createMergeConverter };
