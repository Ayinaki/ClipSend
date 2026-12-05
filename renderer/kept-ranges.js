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
