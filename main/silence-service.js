/**
 * Silence detection for the "Tighten" and "Remove Dead Air" actions.
 *
 * Gameplay clips and screen recordings usually open on a loading screen and
 * end on a menu, so the interesting part sits between a silent head and tail.
 * Tighten trims exactly those two runs in one click. Remove Dead Air goes
 * further and turns every audible span between silent runs into a segment,
 * scanning only the current In/Out range so a manual trim is not undone.
 *
 * The audio is deliberately NOT decoded here. waveform-service already turns
 * every loaded clip into a normalized max-abs envelope (and caches it), and a
 * max-abs envelope is a perfectly good silence proxy: a genuinely quiet bucket
 * sits at ~0, while speech, footsteps and music spike well above the floor.
 * Reusing those peaks means Tighten costs no extra FFmpeg pass and inherits the
 * existing worker + LRU cache for free.
 *
 * The detection half is pure computation (no I/O) so it is unit-testable with
 * a plain array, matching the module split the rest of main/ follows.
 */

const { extractWaveform, MAX_WAVEFORM_POINTS } = require('./waveform-service');

/**
 * Defaults chosen to be conservative: 0.02 of full scale (~-34 dBFS) ignores
 * room tone and controller idle hum without eating quiet dialogue, and 0.35s
 * is long enough that a natural pause between sentences is never treated as
 * dead air worth cutting.
 */
const DEFAULT_SILENCE_OPTIONS = { threshold: 0.02, minSilenceSec: 0.35 };

/**
 * Dead-air removal is deliberately more conservative than Tighten. A pause
 * between sentences can be a few hundred milliseconds, so an interior gap has
 * to last most of a second before it is worth cutting. Very short audible
 * islands between gaps are folded away too; a 0.1s scrap is not a useful
 * export segment.
 */
const DEFAULT_DEAD_AIR_OPTIONS = { threshold: 0.02, minSilenceSec: 0.8, minSegmentSec: 0.2, paddingSec: 0.08 };

/**
 * Starting points for the three everyday recordings plus an adaptive mode.
 * Natural keeps the original conservative floor; podcast tolerates a longer
 * pause but keeps more room tone; aggressive removes shorter gaps. The auto
 * preset derives its floor from the quietest part of the selected range, so a
 * quiet interview and a noisy room do not share the same fixed cutoff.
 */
const DEAD_AIR_PRESETS = {
  // Tighten keeps its original 0.35s floor under Natural: a short head/tail
  // pause is still worth trimming even when an interior pause is not. The
  // interior dead-air floor stays more conservative per preset.
  natural: { threshold: 0.02, minSilenceSec: 0.8, tightenMinSilenceSec: 0.35, paddingSec: 0.08 },
  podcast: { threshold: 0.015, minSilenceSec: 1.1, tightenMinSilenceSec: 1.1, paddingSec: 0.12 },
  aggressive: { threshold: 0.03, minSilenceSec: 0.5, tightenMinSilenceSec: 0.2, paddingSec: 0.04 },
  auto: { threshold: null, minSilenceSec: 0.8, tightenMinSilenceSec: 0.35, paddingSec: 0.08 }
};

/** Keep a little room tone around each cut instead of cutting on the sample. */
const MAX_DEAD_AIR_PADDING_SEC = 0.25;

// A 0.8s gap must span several buckets for a reliable cut boundary. At 20
// points per second a one-hour recording asks for 72k peaks, far more than the
// 2,000 used to draw the timeline but still only 288 KB.
const DEAD_AIR_POINTS_PER_SEC = 20;

/**
 * A trim that removed everything would leave nothing to export, so the head
 * and tail trims always leave this much of the clip behind.
 */
const MIN_SURVIVING_SEC = 0.5;

/** Coerce a caller-supplied option into a usable number, falling back safely. */
function numberOr(value, fallback) {
  const n = Number(value);
  return isFinite(n) ? n : fallback;
}

/** Clamp an amplitude threshold to the usable 0..1 range. */
function clampThreshold(value) {
  return Math.min(1, Math.max(0, numberOr(value, DEFAULT_DEAD_AIR_OPTIONS.threshold)));
}

function makeAbortError() {
  const err = new Error('Audio scan cancelled.');
  err.name = 'AbortError';
  err.code = 'ABORT_ERR';
  return err;
}

function isAbortError(err) {
  return !!(err && (err.name === 'AbortError' || err.code === 'ABORT_ERR'));
}

/**
 * Estimate a noise floor from the quiet end of the analyzed peaks.
 *
 * A max-abs waveform spends most of a recording above room tone, so a plain
 * median would treat speech as the floor. The 15th percentile of the positive
 * buckets is a better room-tone estimate; multiplying it gives enough margin
 * that a little hiss does not become an audible cut. The bounds keep a nearly
 * silent source from producing a zero cutoff and a loud source from treating
 * quiet speech as dead air.
 */
function estimateAdaptiveThreshold(peaks, firstIndex = 0, lastIndex = peaks ? peaks.length : 0) {
  if (!peaks || typeof peaks.length !== 'number' || peaks.length === 0) return DEFAULT_DEAD_AIR_OPTIONS.threshold;
  const from = Math.max(0, Math.min(peaks.length, firstIndex));
  const to = Math.max(from, Math.min(peaks.length, lastIndex));
  const positive = [];
  for (let i = from; i < to; i++) {
    const value = Number(peaks[i]);
    if (Number.isFinite(value) && value > 0.001) positive.push(value);
  }
  if (positive.length === 0) return 0.005;
  positive.sort((a, b) => a - b);
  const quiet = positive[Math.floor((positive.length - 1) * 0.15)];
  return Math.min(0.08, Math.max(0.005, quiet * 2.5));
}

/**
 * Resolve threshold, minimum gap and padding from an optional preset plus
 * explicit overrides. Explicit values always win; a missing preset keeps the
 * historical defaults so old callers do not change behavior.
 */
function resolveDeadAirOptions(options = {}, peaks = null, firstIndex = 0, lastIndex = peaks ? peaks.length : 0) {
  const preset = options.preset && DEAD_AIR_PRESETS[options.preset]
    ? DEAD_AIR_PRESETS[options.preset]
    : null;
  const adaptive = options.adaptive === true || options.preset === 'auto';
  const threshold = adaptive
    ? estimateAdaptiveThreshold(peaks, firstIndex, lastIndex)
    : clampThreshold(options.threshold !== undefined
      ? options.threshold
      : (preset && preset.threshold != null ? preset.threshold : DEFAULT_DEAD_AIR_OPTIONS.threshold));
  return {
    threshold,
    adaptive,
    minSilenceSec: Math.max(0, numberOr(
      options.minSilenceSec,
      preset ? preset.minSilenceSec : DEFAULT_DEAD_AIR_OPTIONS.minSilenceSec
    )),
    paddingSec: Math.min(MAX_DEAD_AIR_PADDING_SEC, Math.max(0, numberOr(
      options.paddingSec,
      preset ? preset.paddingSec : DEFAULT_DEAD_AIR_OPTIONS.paddingSec
    )))
  };
}

/** Expand audible spans into the surrounding room tone without crossing the scan. */
function padSegments(segments, paddingSec, scanStartSec, scanEndSec, minSegmentSec) {
  if (!(paddingSec > 0) || !Array.isArray(segments) || segments.length === 0) return segments;
  const round = (sec) => Math.round(sec * 1000) / 1000;
  const expanded = segments.map((segment) => ({
    startSec: round(Math.max(scanStartSec, segment.startSec - paddingSec)),
    endSec: round(Math.min(scanEndSec, segment.endSec + paddingSec))
  }));
  const merged = [];
  for (const segment of expanded) {
    const previous = merged[merged.length - 1];
    if (previous && segment.startSec <= previous.endSec) {
      previous.endSec = Math.max(previous.endSec, segment.endSec);
    } else {
      merged.push(segment);
    }
  }
  return merged.filter((segment) => segment.endSec - segment.startSec >= minSegmentSec);
}

/**
 * Find the leading and trailing silent runs of a clip.
 *
 * @param {ArrayLike<number>} peaks - normalized 0..1 amplitudes, evenly spaced
 *   across the whole clip (exactly what extractWaveform returns)
 * @param {number} clipDurationSec - the span those peaks cover
 * @param {Object} [options]
 * @param {number} [options.threshold=0.02] - amplitude at/below which a bucket
 *   counts as silent
 * @param {number} [options.minSilenceSec=0.35] - shortest run worth trimming
 * @returns {{startSec:number,endSec:number,leadingSilenceSec:number,trailingSilenceSec:number,trimmedSec:number,hasSilence:boolean}|null}
 *   null when there is nothing measurable to analyze (no peaks, or a duration
 *   that isn't a positive number). Callers treat that as "nothing to do".
 */
function detectSilenceBounds(peaks, clipDurationSec, options = {}) {
  if (!peaks || typeof peaks.length !== 'number' || peaks.length === 0) return null;
  if (typeof clipDurationSec !== 'number' || !isFinite(clipDurationSec) || clipDurationSec <= 0) {
    return null;
  }

  const preset = options.preset && DEAD_AIR_PRESETS[options.preset]
    ? DEAD_AIR_PRESETS[options.preset]
    : null;
  const threshold = (options.adaptive === true || options.preset === 'auto')
    ? estimateAdaptiveThreshold(peaks)
    : clampThreshold(options.threshold !== undefined
      ? options.threshold
      : (preset && preset.threshold != null ? preset.threshold : DEFAULT_SILENCE_OPTIONS.threshold));
  // A preset carries both the floor and the minimum run length; reading only
  // the threshold here made the podcast preset behave like natural.
  const minSilenceSec = Math.max(0, numberOr(
    options.minSilenceSec,
    preset && preset.tightenMinSilenceSec != null
      ? preset.tightenMinSilenceSec
      : DEFAULT_SILENCE_OPTIONS.minSilenceSec
  ));

  const bucketSec = clipDurationSec / peaks.length;

  // Leading run: buckets from the start that sit at/below the floor.
  let leadCount = 0;
  while (leadCount < peaks.length && peaks[leadCount] <= threshold) leadCount++;

  // Trailing run: stop where it would meet the leading run, so an all-silent
  // clip can't have the same buckets counted at both ends.
  let trailCount = 0;
  while (
    trailCount < peaks.length - leadCount &&
    peaks[peaks.length - 1 - trailCount] <= threshold
  ) {
    trailCount++;
  }

  let leadTrim = leadCount * bucketSec;
  let trailTrim = trailCount * bucketSec;

  // A blip of silence shorter than the minimum is a pause, not dead air.
  if (leadTrim < minSilenceSec) leadTrim = 0;
  if (trailTrim < minSilenceSec) trailTrim = 0;

  // Never consume the whole clip (an all-silent source lands here). Trim the
  // tail back first so a "start at the first sound" clip keeps its beginning.
  const maxTrim = Math.max(0, clipDurationSec - MIN_SURVIVING_SEC);
  if (leadTrim > maxTrim) leadTrim = maxTrim;
  if (leadTrim + trailTrim > maxTrim) trailTrim = Math.max(0, maxTrim - leadTrim);

  // Round to milliseconds: the UI shows these numbers and feeds them straight
  // back in as trim points, so sub-ms noise has no business in them.
  const round = (sec) => Math.round(sec * 1000) / 1000;
  const leadingSilenceSec = round(leadTrim);
  const trailingSilenceSec = round(trailTrim);

  return {
    startSec: round(leadTrim),
    endSec: round(clipDurationSec - trailTrim),
    leadingSilenceSec,
    trailingSilenceSec,
    trimmedSec: round(leadingSilenceSec + trailingSilenceSec),
    hasSilence: leadingSilenceSec > 0 || trailingSilenceSec > 0
  };
}

/**
 * Find every silent run worth cutting, then return the audible spans between
 * them. Remove Dead Air scans only the current In/Out range, so a manual trim
 * is preserved; Tighten remains the whole-clip head/tail action.
 *
 * Pure: no waveform extraction or file I/O here. A clip with no silence, or
 * one whose audible scraps are below minSegmentSec, returns an empty segment
 * list so the caller can leave the edit alone. An all-silent clip returns no
 * segments too; it must never consume the entire clip.
 *
 * @param {ArrayLike<number>} peaks normalized 0..1 amplitudes
 * @param {number} clipDurationSec span covered by peaks
 * @param {Object} [options]
 * @param {number} [options.threshold=0.02]
 * @param {number} [options.minSilenceSec=0.8]
 * @param {number} [options.minSegmentSec=0.2]
 * @param {number} [options.startSec=0] first second of the edit to scan
 * @param {number} [options.endSec=clipDurationSec] last second to scan
 * @returns {{segments:Array<{startSec:number,endSec:number}>,gaps:Array<{startSec:number,endSec:number}>,removedSec:number,hasSilence:boolean,allSilent:boolean}|null}
 */
function detectDeadAirSegments(peaks, clipDurationSec, options = {}) {
  if (!peaks || typeof peaks.length !== 'number' || peaks.length === 0) return null;
  if (typeof clipDurationSec !== 'number' || !isFinite(clipDurationSec) || clipDurationSec <= 0) {
    return null;
  }

  const minSegmentSec = Math.max(0, numberOr(options.minSegmentSec, DEFAULT_DEAD_AIR_OPTIONS.minSegmentSec));
  const bucketSec = clipDurationSec / peaks.length;
  const round = (sec) => Math.round(sec * 1000) / 1000;

  // The caller can scan only the current In/Out edit. Without this, clicking
  // Remove Dead Air after a manual trim would pull back content the user cut
  // away. Defaults keep the original whole-clip behavior.
  const scanStartSec = Math.min(clipDurationSec, Math.max(0, numberOr(options.startSec, 0)));
  const scanEndSec = Math.min(clipDurationSec, Math.max(scanStartSec, numberOr(options.endSec, clipDurationSec)));
  if (scanEndSec - scanStartSec < 0.01) return null;
  const firstIndex = Math.max(0, Math.floor(scanStartSec / bucketSec));
  const lastIndex = Math.min(peaks.length, Math.ceil(scanEndSec / bucketSec));
  // Resolve after the scan bounds are known: the adaptive floor looks only at
  // the part the user asked to clean, not the whole file.
  const resolved = resolveDeadAirOptions(options, peaks, firstIndex, lastIndex);
  const { threshold, minSilenceSec, paddingSec } = resolved;

  // Collect silent runs first. A run shorter than minSilenceSec is a natural
  // pause, not dead air, so it stays part of the surrounding audible span.
  const runs = [];
  let runStart = null;
  for (let i = firstIndex; i <= lastIndex; i++) {
    const silent = i < lastIndex && peaks[i] <= threshold;
    if (silent) {
      if (runStart === null) runStart = i;
      continue;
    }
    if (runStart !== null) {
      const startSec = Math.max(scanStartSec, runStart * bucketSec);
      const endSec = Math.min(scanEndSec, i * bucketSec);
      // A real pause rarely lines up with a bucket edge: its first and last
      // partial buckets can both contain enough sound to be non-silent, so a
      // 0.8s gap can leave only 15 full 0.05s buckets. Allow one bucket of
      // grid slack so the default catches it. The cut still lands on bucket
      // edges, so the extra tolerance can only include silence, never clip
      // into the audible bucket beside it.
      if (endSec - startSec >= Math.max(0, minSilenceSec - bucketSec)) {
        runs.push({ startSec, endSec });
      }
      runStart = null;
    }
  }

  let hasAudible = false;
  for (let i = firstIndex; i < lastIndex; i++) {
    if (peaks[i] > threshold) {
      hasAudible = true;
      break;
    }
  }

  if (runs.length === 0) {
    return {
      segments: [],
      gaps: [],
      removedSec: 0,
      hasSilence: false,
      allSilent: !hasAudible
    };
  }

  // Walk the gaps and keep the audible spans between them. Filtering out a
  // sub-0.2s span merges its two gaps in the output, which is fine: the tiny
  // scrap was never a usable segment.
  let segments = [];
  let cursor = scanStartSec;
  for (const gap of runs) {
    if (gap.startSec - cursor >= minSegmentSec) {
      const startSec = round(cursor);
      const endSec = round(gap.startSec);
      if (endSec - startSec >= minSegmentSec) segments.push({ startSec, endSec });
    }
    cursor = Math.max(cursor, gap.endSec);
  }
  if (scanEndSec - cursor >= minSegmentSec) {
    const startSec = round(cursor);
    const endSec = round(scanEndSec);
    if (endSec - startSec >= minSegmentSec) segments.push({ startSec, endSec });
  }

  // Keep a little of the room tone on each side of every cut. The padding can
  // only grow into a gap that was already silent, and spans that meet after
  // padding are merged back into one, so this never cuts into speech and never
  // leaves two touching segments.
  segments = padSegments(segments, paddingSec, scanStartSec, scanEndSec, minSegmentSec);

  const keptSec = segments.reduce((total, segment) => total + (segment.endSec - segment.startSec), 0);
  const removedSec = segments.length > 0 ? round(Math.max(0, (scanEndSec - scanStartSec) - keptSec)) : 0;

  return {
    segments,
    gaps: runs.map((gap) => ({ startSec: round(gap.startSec), endSec: round(gap.endSec) })),
    removedSec,
    hasSilence: removedSec > 0,
    allSilent: !hasAudible,
    paddingSec,
    threshold
  };
}

/**
 * Place an audio-only waveform on the clip timeline.
 *
 * extractWaveform decodes just the selected audio stream, so its first peak is
 * the first audio sample, not the first video frame. A track that starts late,
 * starts before the video (negative start_time), or ends early would otherwise
 * be stretched across the whole container and a silent bucket could overlap
 * real audio. Outside the audio span we fill with 1 (audible) so Remove Dead
 * Air preserves video that has no matching audio instead of cutting it away.
 *
 * @param {ArrayLike<number>} peaks
 * @param {number} clipDurationSec
 * @param {number} [audioStartSec]
 * @param {number} [audioDurationSec]
 * @returns {ArrayLike<number>}
 */
function alignPeaksToClip(peaks, clipDurationSec, audioStartSec = 0, audioDurationSec = clipDurationSec) {
  if (!peaks || !peaks.length || !(clipDurationSec > 0)) return peaks;

  // Keep a negative start_time: the stream begins before the video, so the
  // first video frame maps partway into the decoded peaks, not to peaks[0].
  const start = Math.min(clipDurationSec, numberOr(audioStartSec, 0));
  const declaredDuration = Math.max(0, numberOr(audioDurationSec, clipDurationSec - start));
  const end = Math.min(clipDurationSec, start + declaredDuration);

  // Only skip the resample when the declared track is exactly the clip span.
  // A track longer than the clip is not full coverage: the source still has
  // more samples than fit in the clip, and using the clipped end would squeeze
  // them into the visible span.
  if (Math.abs(start) <= 0.001 && Math.abs(declaredDuration - clipDurationSec) <= 0.001) return peaks;

  const points = Math.max(1, Math.ceil(clipDurationSec * DEAD_AIR_POINTS_PER_SEC));
  const aligned = new Float32Array(points);
  aligned.fill(1);
  if (end <= start) return aligned;

  // Map by the declared track duration, not the clipped end. The decoded
  // waveform covers the whole track even when the last part sits beyond the
  // video, so every sample keeps its real time position.
  const sourceBucketSec = declaredDuration / peaks.length;
  for (let i = 0; i < points; i++) {
    const timeSec = (i + 0.5) / DEAD_AIR_POINTS_PER_SEC;
    if (timeSec < start || timeSec >= end) continue;
    const sourceIndex = Math.min(peaks.length - 1, Math.floor((timeSec - start) / sourceBucketSec));
    aligned[i] = peaks[sourceIndex];
  }
  return aligned;
}

/**
 * Place peaks extracted from a sub-range of the audio track back onto the
 * full 20 buckets/sec clip grid. Buckets outside the extracted range (or
 * outside the audio span) stay at 1 so video with no matching audio is kept.
 */
function alignRangePeaksToClip(peaks, clipDurationSec, audioStartSec, audioDurationSec, rangeStartSec, rangeDurationSec) {
  const points = Math.max(1, Math.ceil(clipDurationSec * DEAD_AIR_POINTS_PER_SEC));
  const aligned = new Float32Array(points);
  aligned.fill(1);
  if (!peaks || !peaks.length) return aligned;

  const audioStart = numberOr(audioStartSec, 0);
  const audioDuration = Math.max(0, numberOr(audioDurationSec, clipDurationSec));
  const rangeStart = Math.max(0, numberOr(rangeStartSec, 0));
  const rangeDuration = Math.max(0, numberOr(rangeDurationSec, 0));
  if (!(rangeDuration > 0)) return aligned;

  const rangeStartClip = audioStart + rangeStart;
  const rangeEndClip = Math.min(clipDurationSec, rangeStartClip + rangeDuration);
  const audioEndClip = Math.min(clipDurationSec, audioStart + audioDuration);
  const sourceBucketSec = rangeDuration / peaks.length;
  for (let i = 0; i < points; i++) {
    const timeSec = (i + 0.5) / DEAD_AIR_POINTS_PER_SEC;
    if (timeSec < rangeStartClip || timeSec >= rangeEndClip) continue;
    if (timeSec < audioStart || timeSec >= audioEndClip) continue;
    const offset = timeSec - rangeStartClip;
    if (offset < 0) continue;
    const sourceIndex = Math.min(peaks.length - 1, Math.floor(offset / sourceBucketSec));
    aligned[i] = peaks[sourceIndex];
  }
  return aligned;
}

function waveformOptionsFrom(options) {
  const extractOptions = {};
  if (typeof options.onProgress === 'function') extractOptions.onProgress = options.onProgress;
  if (options.signal) extractOptions.signal = options.signal;
  return extractOptions;
}

/**
 * Detect dead air for a file by reusing its waveform envelope.
 *
 * Resolves to null when the peaks can't be produced, matching the quiet-failure
 * contract of detectSilence. Throws when track timing was supplied without a
 * usable duration, rather than guessing a span that could cut real audio.
 *
 * When the selected In/Out window covers only part of the audio track, only
 * that slice (plus one bucket on each side) is decoded, so a short trim of a
 * long recording no longer pays for the whole file.
 *
 * @param {string} filePath
 * @param {number} [audioIndex]
 * @param {number} clipDurationSec
 * @param {Object} [options] - see detectDeadAirSegments
 * @param {number} [options.audioStartSec] - selected track's start on the clip timeline
 * @param {number} [options.audioDurationSec] - selected track's encoded duration
 * @param {Function} [options.onProgress] - receives 0..100 extraction progress
 * @param {AbortSignal} [options.signal] - aborts the FFmpeg extraction
 */
async function detectDeadAir(filePath, audioIndex, clipDurationSec, options = {}) {
  if (options.signal && options.signal.aborted) throw makeAbortError();
  const hasTrackTiming = options.audioStartSec !== undefined || options.audioDurationSec !== undefined;
  const hasDuration = Number.isFinite(Number(options.audioDurationSec)) && Number(options.audioDurationSec) > 0;
  if (hasTrackTiming && !hasDuration) {
    throw new Error('The selected audio track has no readable duration, so Remove Dead Air was not applied.');
  }
  const clipDuration = Math.max(0, numberOr(clipDurationSec, 0));
  const audioStartSec = numberOr(options.audioStartSec, 0);
  const audioDurationSec = hasTrackTiming ? Number(options.audioDurationSec) : clipDuration;
  const scanStartSec = Math.max(0, Math.min(clipDuration, numberOr(options.startSec, 0)));
  const scanEndSec = Math.max(scanStartSec, Math.min(clipDuration, numberOr(options.endSec, clipDuration)));
  const visibleStartClip = Math.max(scanStartSec, Math.max(0, audioStartSec));
  const visibleEndClip = Math.min(scanEndSec, Math.min(clipDuration, audioStartSec + audioDurationSec));
  const extractOptions = waveformOptionsFrom(options);

  // No audio overlaps the selected range: nothing to decode, and no gaps.
  if (visibleEndClip - visibleStartClip <= 0) {
    const emptyPeaks = new Float32Array(Math.max(1, Math.ceil(clipDuration * DEAD_AIR_POINTS_PER_SEC)));
    emptyPeaks.fill(1);
    return detectDeadAirSegments(emptyPeaks, clipDuration, options);
  }

  const localStartSec = Math.max(0, visibleStartClip - audioStartSec);
  const localEndSec = Math.min(audioDurationSec, visibleEndClip - audioStartSec);
  const bucketSec = 1 / DEAD_AIR_POINTS_PER_SEC;
  const extractStartSec = Math.max(0, localStartSec - bucketSec);
  const extractEndSec = Math.min(audioDurationSec, localEndSec + bucketSec);
  const extractDurationSec = Math.max(0, extractEndSec - extractStartSec);
  const fullCoverage = extractStartSec <= 0.001 && extractEndSec >= audioDurationSec - 0.001;

  try {
    if (fullCoverage) {
      const points = Math.max(100, Math.min(
        MAX_WAVEFORM_POINTS,
        Math.ceil(Math.max(0, audioDurationSec) * DEAD_AIR_POINTS_PER_SEC)
      ));
      let peaks;
      if (Object.keys(extractOptions).length === 0) {
        peaks = await extractWaveform(filePath, audioIndex, points);
      } else {
        peaks = await extractWaveform(filePath, audioIndex, points, {
          ...extractOptions,
          totalDurationSec: audioDurationSec
        });
      }
      if (!peaks) return null;
      if (options.signal && options.signal.aborted) throw makeAbortError();
      return detectDeadAirSegments(
        alignPeaksToClip(peaks, clipDuration, audioStartSec, audioDurationSec),
        clipDuration,
        options
      );
    }

    if (!(extractDurationSec > 0)) return null;
    const points = Math.max(100, Math.min(
      MAX_WAVEFORM_POINTS,
      Math.ceil(extractDurationSec * DEAD_AIR_POINTS_PER_SEC)
    ));
    const peaks = await extractWaveform(filePath, audioIndex, points, {
      ...extractOptions,
      startSec: extractStartSec,
      durationSec: extractDurationSec,
      totalDurationSec: extractDurationSec
    });
    if (!peaks) return null;
    if (options.signal && options.signal.aborted) throw makeAbortError();
    return detectDeadAirSegments(
      alignRangePeaksToClip(peaks, clipDuration, audioStartSec, audioDurationSec, extractStartSec, extractDurationSec),
      clipDuration,
      options
    );
  } catch (e) {
    if (isAbortError(e) || (options.signal && options.signal.aborted)) throw e;
    return null;
  }
}

/**
 * Detect silence for a file by reusing its waveform envelope.
 *
 * Resolves to null when the peaks can't be produced: no audio track, an
 * unreadable file, a missing FFmpeg. "Tighten" should simply do
 * nothing in those cases rather than raising an error dialog over a
 * convenience action. Throws when track timing was supplied without a usable
 * duration, rather than guessing a span that could cut real audio.
 *
 * @param {string} filePath
 * @param {number} [audioIndex]
 * @param {number} clipDurationSec
 * @param {Object} [options] - see detectSilenceBounds
 * @param {number} [options.audioStartSec] - selected track's start on the clip timeline
 * @param {number} [options.audioDurationSec] - selected track's encoded duration
 * @param {Function} [options.onProgress] - receives 0..100 extraction progress
 * @param {AbortSignal} [options.signal] - aborts the FFmpeg extraction
 */
async function detectSilence(filePath, audioIndex, clipDurationSec, options = {}) {
  if (options.signal && options.signal.aborted) throw makeAbortError();
  const hasTrackTiming = options.audioStartSec !== undefined || options.audioDurationSec !== undefined;
  const hasDuration = Number.isFinite(Number(options.audioDurationSec)) && Number(options.audioDurationSec) > 0;
  if (hasTrackTiming && !hasDuration) {
    throw new Error('The selected audio track has no readable duration, so Tighten was not applied.');
  }
  const audioStartSec = numberOr(options.audioStartSec, 0);
  const audioDurationSec = hasTrackTiming ? Number(options.audioDurationSec) : clipDurationSec;
  const extractOptions = waveformOptionsFrom(options);

  let peaks = null;
  try {
    if (Object.keys(extractOptions).length === 0) {
      peaks = await extractWaveform(filePath, audioIndex);
    } else {
      peaks = await extractWaveform(filePath, audioIndex, 2000, {
        ...extractOptions,
        totalDurationSec: audioDurationSec
      });
    }
  } catch (e) {
    if (isAbortError(e) || (options.signal && options.signal.aborted)) throw e;
    peaks = null;
  }
  if (!peaks) return null;
  if (options.signal && options.signal.aborted) throw makeAbortError();
  return detectSilenceBounds(
    alignPeaksToClip(peaks, clipDurationSec, audioStartSec, audioDurationSec),
    clipDurationSec,
    options
  );
}

module.exports = {
  DEFAULT_SILENCE_OPTIONS,
  DEFAULT_DEAD_AIR_OPTIONS,
  DEAD_AIR_PRESETS,
  MAX_DEAD_AIR_PADDING_SEC,
  DEAD_AIR_POINTS_PER_SEC,
  estimateAdaptiveThreshold,
  resolveDeadAirOptions,
  detectSilenceBounds,
  detectDeadAirSegments,
  alignPeaksToClip,
  alignRangePeaksToClip,
  detectSilence,
  detectDeadAir
};
