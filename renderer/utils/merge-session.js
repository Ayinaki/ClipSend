import { matchesCleanedRangeBounds } from '../kept-ranges.js';

/**
 * Match freshly probed clips to a saved merge session and clamp its edits to
 * the files that came back. Pure: the app passes the probe result in, so the
 * rules (missing files, duplicate paths, a shorter re-encode, a stale cleanup
 * range) can be tested without the bridge or a DOM.
 *
 * Returns { clips, missing }; missing counts saved clips that could not be
 * matched to a fresh clip.
 */
export function reconcileSavedMerge(session, freshClips) {
  const savedClips = session && Array.isArray(session.clips) ? session.clips : [];
  const fresh = Array.isArray(freshClips) ? freshClips : [];

  // One queue per path so the same file added twice restores both clips with
  // their own trims instead of giving either one the other's edit.
  const queues = new Map();
  fresh.forEach(clip => {
    if (!clip || typeof clip.filePath !== 'string') return;
    const key = clip.filePath.toLowerCase();
    if (!queues.has(key)) queues.set(key, []);
    queues.get(key).push(clip);
  });

  const clips = [];
  savedClips.forEach(savedClip => {
    if (!savedClip || typeof savedClip.filePath !== 'string') return;
    const queue = queues.get(savedClip.filePath.toLowerCase());
    if (!queue || queue.length === 0) return;
    const freshClip = { ...queue.shift() };

    const duration = Number(freshClip.mediaInfo && freshClip.mediaInfo.duration);
    const full = Number.isFinite(duration) && duration > 0 ? duration : 0;
    let trimIn = Number(savedClip.trimIn);
    let trimOut = Number(savedClip.trimOut);
    if (!Number.isFinite(trimIn) || trimIn < 0) trimIn = 0;
    if (!Number.isFinite(trimOut) || trimOut <= trimIn) trimOut = full;
    if (full > 0) {
      trimIn = Math.max(0, Math.min(trimIn, full));
      trimOut = Math.max(trimIn, Math.min(trimOut, full));
    }
    if (!(trimOut > trimIn)) {
      trimIn = 0;
      trimOut = full;
    }
    freshClip.trimIn = trimIn;
    freshClip.trimOut = trimOut;

    const ordinal = Number(savedClip.audioOrdinal);
    if (Number.isInteger(ordinal) && ordinal >= 0) freshClip.audioOrdinal = ordinal;

    const savedSegments = Array.isArray(savedClip.segments) ? savedClip.segments : [];
    if (savedClip.deadAirRemoved === true && savedSegments.length > 0) {
      const segments = savedSegments.map(segment => {
        const clean = {
          startSec: Number(segment && segment.startSec),
          endSec: Number(segment && segment.endSec)
        };
        const fadeIn = Number(segment && segment.fadeInSec);
        const fadeOut = Number(segment && segment.fadeOutSec);
        if (Number.isFinite(fadeIn) && fadeIn >= 0) clean.fadeInSec = fadeIn;
        if (Number.isFinite(fadeOut) && fadeOut >= 0) clean.fadeOutSec = fadeOut;
        return clean;
      });
      const valid = segments.every(segment =>
        Number.isFinite(segment.startSec) && Number.isFinite(segment.endSec) &&
        segment.startSec >= 0 && segment.endSec > segment.startSec &&
        (!(full > 0) || segment.endSec <= full + 0.05));
      if (valid && matchesCleanedRangeBounds({ segments }, trimIn, trimOut)) {
        freshClip.segments = segments;
        freshClip.deadAirRemoved = true;
        const padding = Number(savedClip.deadAirPaddingSec);
        if (Number.isFinite(padding) && padding >= 0 && padding <= 0.25) {
          freshClip.deadAirPaddingSec = padding;
        }
      }
    }

    clips.push(freshClip);
  });

  return { clips, missing: Math.max(0, savedClips.length - clips.length) };
}
