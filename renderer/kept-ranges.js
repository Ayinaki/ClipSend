// Kept source ranges for a clip, shared by the merge timeline, playback and
// export math. A clip cleaned by Remove Dead Air has several kept ranges; an
// ordinary trim is one range. Keeping the clamping and fallback rule in one
// module stops the block label, the player and the export from disagreeing
// about what a cleaned clip actually contains.

function finiteNumber(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

/**
 * The source ranges a clip exports, inside its current trim window.
 *
 * @param {object} clip - merge clip ({ segments, trimIn, trimOut, mediaInfo })
 * @param {number} [trimIn] - clamped In point (defaults to clip.trimIn)
 * @param {number} [trimOut] - clamped Out point (defaults to clip.trimOut/duration)
 * @param {number} [fullDuration] - source duration (defaults to clip.mediaInfo.duration)
 * @returns {Array<{startSec:number,endSec:number}>}
 */
export function keptRangesForClip(clip, trimIn, trimOut, fullDuration) {
  const full = finiteNumber(fullDuration, finiteNumber(clip && clip.mediaInfo && clip.mediaInfo.duration, 0));
  const rawIn = finiteNumber(trimIn, finiteNumber(clip && clip.trimIn, 0));
  const rawOut = finiteNumber(trimOut, finiteNumber(clip && clip.trimOut, full));
  const tin = Math.max(0, Math.min(rawIn, full));
  const tout = Math.max(tin, Math.min(rawOut, full));

  if (clip && Array.isArray(clip.segments) && clip.segments.length > 1) {
    const ranges = clip.segments
      .map(segment => ({
        startSec: Math.max(tin, Math.min(tout, finiteNumber(segment && segment.startSec, tin))),
        endSec: Math.max(tin, Math.min(tout, finiteNumber(segment && segment.endSec, tin)))
      }))
      .filter(range => range.endSec > range.startSec)
      .sort((a, b) => a.startSec - b.startSec);
    if (ranges.length > 1) return ranges;
  }

  return [{ startSec: tin, endSec: tout }];
}

/** Total playable length a clip contributes after cleaning and trimming. */
export function keptDurationForClip(clip, trimIn, trimOut, fullDuration) {
  return keptRangesForClip(clip, trimIn, trimOut, fullDuration)
    .reduce((sum, range) => sum + (range.endSec - range.startSec), 0);
}

/**
 * Whether the current trim still matches the bounds the cleanup was applied
 * to. A handle drag can move a bound by only a few milliseconds, so the
 * comparison stays tight; anything real must invalidate the kept ranges or
 * the export would ignore the visible trim.
 */
export function matchesCleanedRangeBounds(clip, trimIn, trimOut, toleranceSec = 0.001) {
  if (!clip || !Array.isArray(clip.segments) || clip.segments.length === 0) return true;
  const first = clip.segments[0];
  const last = clip.segments[clip.segments.length - 1];
  const tolerance = Math.max(0, Number(toleranceSec) || 0);
  return Math.abs(Number(trimIn) - Number(first.startSec)) <= tolerance &&
    Math.abs(Number(trimOut) - Number(last.endSec)) <= tolerance;
}

/**
 * Attach the room tone actually available at each segment edge. The detector
 * pads every kept range into the adjacent gap, but a range that already
touches the scan boundary has no gap to pad into. Exporting a fade there
would soften speech instead of silence, so the fade length is measured from
where the padded range sits inside its neighbouring gap.
 */
export function cleanupSegmentsWithEdgeFades(result) {
  const segments = Array.isArray(result && result.segments) ? result.segments : [];
  const paddingSec = Math.max(0, Number(result && result.paddingSec) || 0);
  if (!(paddingSec > 0)) return segments.map(segment => ({ ...segment }));

  const gaps = Array.isArray(result && result.gaps) ? result.gaps : [];
  const insideGap = (gap, sec) => {
    const start = Number(gap && gap.startSec);
    const end = Number(gap && gap.endSec);
    return Number.isFinite(start) && Number.isFinite(end) &&
      sec >= start - 0.002 && sec <= end + 0.002;
  };

  return segments.map((segment) => {
    const startSec = Number(segment.startSec);
    const endSec = Number(segment.endSec);
    const startGap = gaps.find(gap => insideGap(gap, startSec));
    const endGap = gaps.find(gap => insideGap(gap, endSec));
    const fadeInSec = startGap
      ? Math.min(paddingSec, Math.max(0, Number(startGap.endSec) - startSec))
      : 0;
    const fadeOutSec = endGap
      ? Math.min(paddingSec, Math.max(0, endSec - Number(endGap.startSec)))
      : 0;
    return { ...segment, fadeInSec, fadeOutSec };
  });
}

/** The short ramp both export paths use for cleanup edges, capped at 60 ms. */
export function cleanupEdgeFadeSec(paddingSec) {
  const padding = Number(paddingSec);
  if (!Number.isFinite(padding) || padding <= 0) return 0;
  return Math.min(0.06, padding);
}

/**
 * Per-edge fade lengths for one cleanup range, capped to the shared 60 ms
 * limit. A range without fade metadata falls back to fading both edges; a
 * zero at one edge means no room tone was kept there, so it stays zero.
 */
export function cleanupSegmentEdgeFades(segment, paddingSec) {
  const cap = cleanupEdgeFadeSec(paddingSec);
  const edge = (value) => {
    if (!(cap > 0) || value == null) return cap;
    const number = Number(value);
    return Number.isFinite(number) ? Math.min(cap, Math.max(0, number)) : cap;
  };
  return {
    inSec: edge(segment && segment.fadeInSec),
    outSec: edge(segment && segment.fadeOutSec)
  };
}
