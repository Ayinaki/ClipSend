// Export flow helpers: converting a calculated plan into title-bar display
// values and assembling the warning list. Pure functions, no DOM, no IPC,
// so they are trivially unit-testable.

/**
 * Build the title-bar estimate display values from a calculated plan.
 *
 * @param {object} plan - Plan from calculatePlan (width, height, bitrates, etc.)
 * @param {object} options
 * @param {boolean} options.isMp3 - Audio-only export (bitrate/size only, no res)
 * @param {string} [options.outputFormat] - 'mp4' | 'webm' | 'gif' | 'mp3'
 * @param {string} [options.mode] - 'size-limit' | 'auto' | 'custom'
 * @returns {{ vbrLabel: string, vbrText: string, sizeText: string, resText: string, resVisible: boolean }}
 */
export function formatPlanDisplay(plan, { isMp3, outputFormat, mode } = {}) {
  if (!plan) {
    return { vbrLabel: '', vbrText: '', sizeText: '', resText: '', resVisible: false };
  }

  if (isMp3) {
    return {
      vbrLabel: 'Audio:',
      vbrText: `${plan.audioBitrateKbps} kbps`,
      sizeText: `${plan.estimatedSizeMB} MB`,
      resText: '',
      resVisible: false
    };
  }

  const base = {
    vbrLabel: 'Video:',
    resText: `${plan.width}x${plan.height}`,
    resVisible: true
  };

  if (outputFormat === 'gif') {
    // GIF size cannot be estimated, but the cap (or its absence) is part of
    // what the export will do. A dash read the same whether a size preset
    // applied or not, which hid the exporter's silent 10 MB fallback.
    const capMB = Number(plan.targetSizeMB) > 0 ? plan.targetSizeMB : null;
    return { ...base, vbrText: 'GIF', sizeText: capMB ? `Up to ${capMB} MB` : 'No size limit' };
  }
  if (plan.streamCopy) {
    return {
      ...base,
      vbrText: 'Stream copy',
      sizeText: plan.estimatedSizeMB > 0 ? `≈ ${plan.estimatedSizeMB} MB (source copy)` : 'Source size'
    };
  }
  if (mode === 'auto') {
    return { ...base, vbrText: `CRF ${plan.crfValue}`, sizeText: 'Variable (quality-based)' };
  }
  return { ...base, vbrText: `${plan.videoBitrateKbps} kbps`, sizeText: `${plan.estimatedSizeMB} MB` };
}

/**
 * Why Fast cut (stream copy) cannot run for the current trim setup, or '' when
 * it can. Mirrors the planner's validation so the checkbox disables with the
 * same reason the main process would report.
 */
export function fastCutBlockedReason({
  mediaInfo,
  format = 'mp4',
  presetMode = 'size-limit',
  isCustom = false,
  isMerge = false,
  isMultiTrim = false,
  resolution = 'native',
  cropEnabled = false,
  hasWatermark = false,
  playbackSpeed = 1,
  audioVolume = 1,
  audioMuted = false,
  edgeFadeSec = 0,
  selectedAudioTrackIndex = 0
} = {}) {
  if (isMerge) return 'Fast cut is available in Trim mode only.';
  if (!mediaInfo || !mediaInfo.filePath) return 'Load a clip to use Fast cut.';
  if (format !== 'mp4' && format !== 'webm') return 'Fast cut works with MP4 or WebM only.';
  if (isCustom || presetMode !== 'auto') return 'Pick Auto (Best Quality) to use Fast cut. It cannot hit a target size.';
  if (isMultiTrim) return 'Turn off Multi-Trim to use Fast cut.';
  if (resolution !== 'native') return 'Pick Native resolution to use Fast cut.';
  if (cropEnabled) return 'Turn off Crop to use Fast cut.';
  if (hasWatermark) return 'Remove the watermark to use Fast cut.';
  if (Number(playbackSpeed) !== 1) return 'Set speed to 1x to use Fast cut.';
  if (Number(edgeFadeSec) > 0) return 'Fast cut cannot add audio fades.';
  const volume = Number(audioVolume);
  const muted = audioMuted || volume === 0;
  if (!muted && volume < 1) return 'Set volume to 100% or mute the audio to use Fast cut.';

  const tracks = Array.isArray(mediaInfo.audioTracks) ? mediaInfo.audioTracks : [];
  const rawIndex = selectedAudioTrackIndex;
  const wanted = (rawIndex === '' || rawIndex == null) && tracks.length > 0
    ? tracks[0].audioOrdinal
    : rawIndex;
  const track = tracks.find(t => String(t.audioOrdinal) === String(wanted)) || null;
  const encodeAudio = tracks.length > 0 && !muted;
  if (encodeAudio && !track) return 'Pick a source audio track to use Fast cut.';
  const videoCodec = String(mediaInfo.videoCodec || '').toLowerCase();
  const audioCodec = track ? String(track.codec || '').toLowerCase() : '';
  if (format === 'mp4') {
    if (videoCodec !== 'h264' && videoCodec !== 'av1') {
      return 'Fast cut in MP4 needs H.264 or AV1 source video.';
    }
    if (encodeAudio && audioCodec !== 'aac') {
      return 'Fast cut in MP4 needs AAC source audio (or mute the audio).';
    }
  } else {
    if (videoCodec !== 'vp9' && videoCodec !== 'av1') {
      return 'Fast cut in WebM needs VP9 or AV1 source video.';
    }
    if (encodeAudio && audioCodec !== 'opus') {
      return 'Fast cut in WebM needs Opus source audio (or mute the audio).';
    }
  }
  return '';
}

/**
 * True when a trim starting at trimIn would have zero video frames to
 * encode: the video track is meaningfully shorter than the container
 * (audio-outlasts-video shape: music videos, cover-art streams) AND the In
 * point lands at/past the track's end. The 0.5s gate keeps normal files
 * (where videoDuration ≈ container duration) from ever being flagged, even
 * when trimmed to the very end. NaN/undefined values fail safe (no flag).
 */
export function isTrimPastVideoEnd(trimIn, videoDuration, duration) {
  if (typeof trimIn !== 'number' || typeof videoDuration !== 'number' || typeof duration !== 'number') return false;
  return videoDuration < duration - 0.5 && trimIn >= videoDuration - 0.05;
}

/**
 * Assemble the full warning list shown after plan calculation:
 * plan warnings + VFR notice + GIF feasibility notice.
 *
 * @param {object} plan - Calculated plan
 * @param {object} context
 * @param {boolean} context.isVFR - Source media is variable frame rate
 * @param {string} [context.outputFormat] - 'mp4' | 'webm' | 'gif' | 'mp3'
 * @param {number} [context.trimDuration] - Trim duration in seconds
 * @param {number} [context.targetSizeMB] - Target size limit in MB
 * @param {number} [context.trimIn] - Trim In point in seconds
 * @param {number} [context.videoDuration] - Video track length in seconds
 *   (can be shorter than the container duration for audio-outlasts-video files)
 * @param {number} [context.duration] - Container duration in seconds
 * @returns {Array<{id: string, title: string, body: string}>}
 */
export function buildPlanWarnings(plan, { isVFR, outputFormat, trimDuration, targetSizeMB, trimIn, videoDuration, duration } = {}) {
  const warnings = [...((plan && plan.warnings) || [])];

  if (isVFR) {
    warnings.push({
      id: 'vfr',
      title: 'Variable Frame Rate detected',
      body: 'Source video has a Variable Frame Rate (VFR). Audio sync issues might occur in the exported clip.'
    });
  }

  if (outputFormat === 'gif' && trimDuration > 30 && targetSizeMB <= 10) {
    warnings.push({
      id: 'gif_feasibility',
      title: 'GIF Feasibility Warning',
      body: `This clip may be too long (${Math.round(trimDuration)}s) to comfortably fit within ${targetSizeMB}MB as a GIF. Consider trimming the clip shorter.`
    });
  }

  // A trim starting at/past the end of the video track encodes zero frames
  // (music videos / cover-art streams where audio outlasts the video).
  if (isTrimPastVideoEnd(trimIn, videoDuration, duration)) {
    warnings.push({
      id: 'no_video_frames',
      title: 'Trim has no video frames',
      body: 'The trim In point is past the end of the video track: this export would contain no video (audio only). Move the In point earlier or pick a shorter range.'
    });
  }

  return warnings;
}
