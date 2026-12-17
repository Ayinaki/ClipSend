// Export orchestration rules: mode selection, per-segment planning inputs,
// output paths, result classification and the separate-export summary.
//
// Why this module exists: these rules used to live inline in
// `executeExportWithRetry`, a 300-line function that also owns DOM, IPC and
// progress state. The rules are pure decisions, but nothing could test them
// without booting the whole app, and they have already drifted once (the
// custom target size silently fell back to 10 MB for multi-trim exports).
// The function below is still the runner; this module is only the decisions.

/**
 * Decide how a trim export is written.
 *
 * GIF always writes one file per segment because routing it through the video
 * merge path produced a broken concat. Multi-segment MP3 exports now join the
 * encoded spans back into one file (audio concat, no second lossy encode), so
 * Remove Dead Air works for podcasts. For video formats the user's Output Mode
 * applies, but "merged" only means anything with more than one segment.
 *
 * @param {object} input
 * @param {string} [input.outputFormat] - 'mp4' | 'webm' | 'gif' | 'mp3'
 * @param {boolean} input.isMultiTrim - timeline has multiple kept segments
 * @param {string} [input.selectedMode] - 'merged' | 'separate' from the UI
 * @returns {{ isMp3: boolean, isGif: boolean, exportMode: string, isMerged: boolean }}
 */
export function resolveExportMode({ outputFormat, isMultiTrim, selectedMode } = {}) {
  const isMp3 = outputFormat === 'mp3';
  const isGif = outputFormat === 'gif';
  // MP3 has no separate-file mode: once the trim has several spans, joining
  // them is the only result that matches "export this clip as audio".
  const exportMode = isGif
    ? 'separate'
    : (isMp3 ? (isMultiTrim ? 'merged' : 'separate') : (selectedMode || 'separate'));
  const isMerged = Boolean(isMultiTrim) && exportMode === 'merged' && !isGif;
  return { isMp3, isGif, exportMode, isMerged };
}

/**
 * Classify one `export:start` reply. Kept explicit so the runner's control
 * flow does not have to remember that `cancelled` and `fallbackToCpu` are
 * success-shaped objects rather than errors.
 *
 * @returns {'dismissed'|'cancelled'|'cpu-fallback'|'failed'|'success'}
 */
export function classifyExportResult(result) {
  if (!result) return 'dismissed';
  if (result.cancelled) return 'cancelled';
  if (result.fallbackToCpu) return 'cpu-fallback';
  if (!result.success) return 'failed';
  return 'success';
}

/**
 * Build the plan for one segment. A shallow copy keeps the base plan's args
 * and settings intact while moving the trim window and, on a CPU fallback,
 * the encoder name (the base plan's args still point at the failed hardware
 * encoder).
 */
export function buildSegmentPlan(basePlan, segment, encoder) {
  return { ...basePlan, trimIn: segment.in, trimOut: segment.out, encoder };
}

/**
 * Build the settings object sent to `export:calculatePlan` for a segment.
 *
 * The mode rules are the subtle part and used to be an if/else chain inside
 * the loop:
 *   - fallback rebuilds whatever mode the original plan used,
 *   - MP3 is always the 10 MB audio default,
 *   - separate exports use the picked preset (custom reads the validated
 *     value off the base plan, since the number lives in an input, not preset),
 *   - merged exports force the base plan's bitrate so all segments match.
 *
 * @param {object} input
 * @param {object} input.basePlan - plan computed for the whole selection
 * @param {object} [input.preset] - selected size/quality preset
 * @param {boolean} input.isMp3
 * @param {string} input.exportMode - 'merged' | 'separate'
 * @param {boolean} [input.fallback] - retry with CPU after a hardware failure
 * @param {object} input.context - passthrough settings (hwAccel, videoCodec,
 *   encoders, crop, manualResolution, outputFormat, maxQuality,
 *   playbackSpeed, watermark, audio, selectedAudioTrackIndex,
 *   disableAutoDownscale)
 * @returns {object} settings for calculatePlan
 * @throws {Error} when Custom is selected without a usable target size
 */
export function buildSegmentSettings({ basePlan, preset, isMp3, exportMode, fallback, context } = {}) {
  const settings = { ...(context || {}) };
  const selected = preset || {};

  if (fallback) {
    // Rebuild the original plan's mode from the plan itself.
    if (basePlan.crfValue !== undefined) {
      settings.mode = 'auto';
      settings.crfValue = basePlan.crfValue;
    } else if (isMp3) {
      settings.mode = 'size-limit';
      settings.targetSizeMB = 10;
    } else if (basePlan.targetSizeMB !== undefined) {
      settings.mode = 'size-limit';
      settings.targetSizeMB = basePlan.targetSizeMB;
    } else {
      settings.mode = 'custom';
      settings.customBitrateKbps = basePlan.videoBitrateKbps;
      settings.audioBitrateKbps = basePlan.audioBitrateKbps;
    }
    return settings;
  }

  if (isMp3) {
    // MP3 is audio-only: target size / bitrate split doesn't apply.
    settings.mode = 'size-limit';
    settings.targetSizeMB = 10;
    return settings;
  }

  if (exportMode === 'separate') {
    settings.mode = selected.mode || 'size-limit';
    // The custom size lives in its input, not the preset; basePlan already
    // carries the validated value.
    const targetMB = selected.isCustom ? basePlan.targetSizeMB : selected.sizeMB;
    if (selected.isCustom && !(targetMB > 0)) {
      throw new Error('Enter a valid target size in MB before exporting.');
    }
    settings.targetSizeMB = targetMB;
    settings.crfValue = selected.crfValue;
    return settings;
  }

  // Merged: force the base plan's bitrate so every segment has one budget.
  if (basePlan.targetSizeMB === undefined) {
    settings.mode = 'auto';
    settings.crfValue = basePlan.crfValue;
  } else {
    settings.mode = 'custom';
    settings.customBitrateKbps = basePlan.videoBitrateKbps;
    settings.audioBitrateKbps = basePlan.audioBitrateKbps;
  }
  return settings;
}

/**
 * Temp path for one pre-encoded segment. The extension has to follow the
 * format: FFmpeg picks the muxer from the extension, and VP9/Opus cannot be
 * written into an .mp4 name.
 */
export function segmentOutputPath({ tempDir, index, outputFormat, timestamp = Date.now() } = {}) {
  const ext = outputFormat === 'webm' ? 'webm' : outputFormat === 'mp3' ? 'mp3' : 'mp4';
  return `${tempDir}\\clipsend-seg-${timestamp}-${index}.${ext}`;
}

/**
 * Filename-template variables for the merged destination. The source clip
 * names the file ({name}), not "Merged Video"; the extension follows the
 * picked container so the concat muxer matches the segments.
 */
export function buildMergeDestination({ mediaInfo, plan } = {}) {
  const sourceName = mediaInfo && typeof mediaInfo.filePath === 'string'
    ? mediaInfo.filePath.split('\\').pop().split('/').pop().replace(/\.[^.]+$/, '')
    : '';
  return {
    name: sourceName || 'Merged Video',
    codec: plan && plan.codec,
    res: plan && plan.width && plan.height ? `${plan.width}x${plan.height}` : null,
    sizeMB: plan && (plan.targetSizeMB != null ? plan.targetSizeMB : plan.estimatedSizeMB),
    format: plan && plan.outputFormat
  };
}

/**
 * Per-clip trims for the merge. Cleanup can leave one kept span when the
 * detector only removes a leading or trailing run, so length one must travel
 * too; otherwise the merger treats it as a hand trim and drops its fade.
 */
export function buildMergeTrims(clips = []) {
  return clips.map(clip => {
    const audioOrdinal = Number(clip.audioOrdinal);
    return {
      trimIn: typeof clip.trimIn === 'number' ? clip.trimIn : 0,
      trimOut: typeof clip.trimOut === 'number'
        ? clip.trimOut
        : (clip.mediaInfo && clip.mediaInfo.duration) || 0,
      ...(Number.isInteger(audioOrdinal) && audioOrdinal >= 0
        ? { audioOrdinal }
        : {}),
      ...(Array.isArray(clip.segments) && clip.segments.length > 0
        ? { segments: clip.segments.map(segment => ({ ...segment })) }
        : {})
    };
  });
}

/**
 * Options for an interactive merge export (not the pre-encoded segment join).
 * The Merge button and the queue share this shape so a queued merge keeps the
 * exact format, resolution, target, speed, watermark, and audio settings it
 * was added with. GIF has no size target, so its cap is dropped here.
 */
export function buildMergeModeOptions({
  outputFormat,
  resolution,
  targetSizeMB,
  totalDurationSec,
  speed,
  watermark,
  muted,
  volume,
  audioEdgeFadeSec
} = {}) {
  const format = outputFormat === 'webm' || outputFormat === 'gif' || outputFormat === 'mp3' ? outputFormat : 'mp4';
  const target = Number(targetSizeMB);
  return {
    format,
    resolution: resolution || 'native',
    targetSizeMB: format === 'gif' ? null : (Number.isFinite(target) && target > 0 ? target : null),
    totalDurationSec: Number(totalDurationSec) > 0 ? Number(totalDurationSec) : null,
    speed: Number.isFinite(Number(speed)) && Number(speed) > 0 ? Number(speed) : 1,
    watermark: watermark || null,
    muted: muted === true,
    volume: typeof volume === 'number' && Number.isFinite(volume) ? volume : 1,
    audioEdgeFadeSec: Number.isFinite(Number(audioEdgeFadeSec)) ? Number(audioEdgeFadeSec) : 0
  };
}

/** Options for the merge: segments are already final, so never reconvert. */
export function buildMergeOptions({ outputFormat, codec, targetSizeMB, totalDurationSec, hasAudio } = {}) {
  return {
    skipConvert: true,
    audioOnly: outputFormat === 'mp3',
    format: outputFormat,
    codec,
    // Segments are already encoded; whether any of them carry audio decides
    // whether a final size re-encode reserves audio bitrate.
    hasAudio: hasAudio !== false,
    // Carried through so main can verify the joined file against the cap the
    // segments were planned for. The duration travels with it because a
    // target-size re-encode needs a duration to derive a bitrate.
    targetSizeMB: targetSizeMB || null,
    totalDurationSec: totalDurationSec > 0 ? totalDurationSec : null
  };
}

/**
 * Fold per-segment results into the values the export modal needs.
 * `lastFileSizeMB` is the last file's own size (the modal points at one file);
 * `totalFinalSizeMB` is the sum, used only in the separate-export note.
 */
export function summarizeResults(results = []) {
  let totalFinalSizeMB = 0;
  const warnings = [];
  for (const result of results) {
    totalFinalSizeMB += parseFloat(result && result.finalSizeMB) || 0;
    if (result && result.warning) warnings.push(result.warning);
  }
  const last = results.length > 0 ? results[results.length - 1] : null;
  return {
    finalFilePath: last ? last.filePath : null,
    lastFileSizeMB: last ? (parseFloat(last.finalSizeMB) || 0) : 0,
    totalFinalSizeMB,
    warnings
  };
}

/**
 * Human label for a merge strategy string. Base strategies are the merger's
 * machine names; the ` + ...` suffix is appended by a conversion or by the
 * final-size re-encode, and must not make the modal claim a format mismatch.
 */
export function describeMergeStrategy(strategy) {
  if (typeof strategy !== 'string' || !strategy) return null;
  const match = /^(concat_demuxer|concat_filter)(.*)$/.exec(strategy);
  if (!match) return strategy;

  // The filter path also handles speed, a watermark, and per-clip audio, so
  // naming only a format mismatch was wrong for every one of those exports.
  const label = match[1] === 'concat_demuxer'
    ? 'Lossless fast merge'
    : 'Re-encoded';
  const rest = match[2].trim();
  if (!rest) return label;

  // `concat_filter (playback speed 2x)` folds the extra detail into the
  // existing parenthesis; `concat_demuxer + re-encoded...` appends a suffix.
  if (rest.startsWith('(') && rest.endsWith(')') && label.endsWith(')')) {
    return label.replace(/\)$/, `, ${rest.slice(1, -1)})`);
  }
  if (rest.startsWith('(')) return `${label} ${rest}`;
  if (rest.startsWith('+')) return `${label} (${rest.slice(1).trim()})`;
  return `${label} ${rest}`;
}

/**
 * Trim window to plan for the preview estimate.
 *
 * Merged video and MP3 plan the whole selection because their spans are joined
 * into one file. Separate video and GIF exports write one file per segment, so
 * planning the full span overstates the duration and can fail a GIF on its
 * frame-dump limit even though each real segment fits. The longest segment is
 * the honest single-file estimate and the best worst case.
 */
export function trimPlanWindow({ segments = [], selectedMode, outputFormat, trimIn, trimOut, totalDuration } = {}) {
  const isMultiTrim = segments.length > 1;
  if (!isMultiTrim) return { trimIn, trimOut };

  const { exportMode } = resolveExportMode({ outputFormat, isMultiTrim, selectedMode });
  if (exportMode === 'merged') return { trimIn: 0, trimOut: totalDuration };

  const longest = segments.reduce((best, segment) => {
    const duration = segment.out - segment.in;
    const bestDuration = best.out - best.in;
    return duration > bestDuration ? segment : best;
  });
  return { trimIn: longest.in, trimOut: longest.out };
}

/** Modal note for a separate multi-segment export. */
export function separateExportNote({ count, totalFinalSizeMB } = {}) {
  return `Exported ${count} separate clips (${(totalFinalSizeMB || 0).toFixed(2)} MB total).`;
}
