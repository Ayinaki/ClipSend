/**
 * MergePlayer — Sequential multi-clip preview engine with unified scrubber.
 *
 * Owns a primary <video> element for playback, a hidden preload <video> for
 * gapless transitions, and a <canvas> for the unified timeline scrubber that
 * spans the entire merged sequence.
 */

import { toFileUrl } from './utils/file-url.js';
import { keptRangesForClip, keptDurationForClip, matchesCleanedRangeBounds } from './kept-ranges.js';

// --- Scrubber layout constants ---
const SCRUBBER_HEIGHT = 12;
const PLAYHEAD_W = 2;

// Minimum trim length when setting in/out points (seconds)
const MIN_TRIM_SECONDS = 0.5;

// Left padding of #merge-timeline-strip (matches .merge-scrubber-area padding),
// used to convert scrubber-canvas X coords to strip-relative positions.
const STRIP_PADDING_LEFT = 12;

// --- Scrubber colours ---
// Dark/light pairs: the scrubber flips with the app theme (read from
// <html data-theme>) so it doesn't read as a dark bar inside the light-mode
// chrome. The progress teal is shared — it clears both backgrounds.
const COL_DARK = {
  bg:       '#1a1a1a',
  boundary: 'rgba(255,255,255,0.3)',
  playhead: '#ffffff'
};
const COL_LIGHT = {
  bg:       '#dcdcdc',
  boundary: 'rgba(0,0,0,0.35)',
  playhead: '#1a1a1a'
};
const COL_PROGRESS = '#2ba87e'; // app accent color (teal)

export class MergePlayer {
  /**
   * @param {object} opts
   * @param {HTMLVideoElement} opts.videoElement      — primary playback element
   * @param {HTMLVideoElement} opts.preloadElement     — hidden preload element
   * @param {HTMLCanvasElement} opts.scrubberCanvas    — unified scrubber canvas
   * @param {HTMLElement}       opts.timecodeDisplay   — element to show elapsed/total
   * @param {function(boolean)} opts.onPlayStateChange — called with isPlaying
   */
  constructor({ videoElement, preloadElement, scrubberCanvas, timecodeDisplay, onPlayStateChange, onClipChange }) {
    this.video = videoElement;
    this.preload = preloadElement;
    this.canvas = scrubberCanvas;
    this.ctx = scrubberCanvas.getContext('2d');
    this.timecodeEl = timecodeDisplay;
    this.onPlayStateChange = onPlayStateChange || (() => {});
    this.onClipChange = onClipChange || (() => {});

    this.volume = 0.6;
    this.muted = false;

    // Clip state
    this.clips = [];           // ordered array of clip objects
    this.boundaries = [];      // cumulative [start, end] for each clip in global seconds
    this.totalDuration = 0;
    this.currentClipIndex = 0;
    this.isPlaying = false;
    this.loop = false;         // when true, restart the sequence on reaching the end
    this.preloadedIndex = -1;  // index of the clip currently preloaded

    // Scrubber interaction
    this._dragging = false;
    this._animFrame = null;

    // Bind video events
    this._onTimeUpdate = this._onTimeUpdate.bind(this);
    this._onEnded = this._onEnded.bind(this);
    this._onPlay = () => { this.isPlaying = true; this.onPlayStateChange(true); };
    this._onPause = () => { this.isPlaying = false; this.onPlayStateChange(false); };

    this.video.addEventListener('timeupdate', this._onTimeUpdate);
    this.video.addEventListener('ended', this._onEnded);
    this.video.addEventListener('play', this._onPlay);
    this.video.addEventListener('pause', this._onPause);

    // Scrubber sizing and events
    this._setupScrubberSize();
    this._bindScrubberEvents();
    this._drawScrubber();

    // Redraw when the app theme flips (light <-> dark changes the track
    // color) or the accessibility font changes (scrubber text redrawn).
    this._onThemeChange = () => this._drawScrubber();
    document.addEventListener('themechange', this._onThemeChange);
    document.addEventListener('fontchange', this._onThemeChange);
  }

  // =========================================================================
  // Public API
  // =========================================================================

  /**
   * Set or update the ordered clip list. Recalculates all boundaries.
   * Tries to preserve the current global playback position if possible.
   */
  setClips(clips) {
    const prevGlobal = this.getGlobalTime();
    const wasPlaying = this.isPlaying;

    this.clips = clips;
    this._recalcBoundaries();

    if (this.clips.length === 0) {
      this.video.removeAttribute('src');
      this.video.load();
      this.currentClipIndex = 0;
      this._updateTimecodeDisplay(0);
      this._resizeCanvas();
      this._scheduleRedraw();
      return;
    }

    // Clamp previous position to new total
    const clampedGlobal = Math.min(prevGlobal, this.totalDuration - 0.01);
    if (clampedGlobal > 0 && this.clips.length > 0) {
      this._seekToGlobalInternal(Math.max(0, clampedGlobal), wasPlaying);
    } else {
      this._loadClip(0, 0, false);
    }

    this._resizeCanvas();
    this._scheduleRedraw();
  }

  /** Get the current global elapsed time across all clips. */
  getGlobalTime() {
    if (this.clips.length === 0) return 0;
    if (this.currentClipIndex >= this.boundaries.length) return this.totalDuration;
    const boundary = this.boundaries[this.currentClipIndex];
    const state = this._localStateForSource(this.currentClipIndex, this.video.currentTime || 0);
    return boundary.start + Math.max(0, state.local);
  }

  /**
   * Set per-clip trim bounds. Mutates the shared clip object and recalculates
   * the sequence boundaries/redraws, preserving the current playback position
   * within the new range when possible.
   */
  setTrimForClip(index, trimIn, trimOut) {
    const clip = this.clips[index];
    if (!clip) return;
    const full = (clip.mediaInfo && clip.mediaInfo.duration) || 0;
    const tIn = Math.max(0, Math.min(typeof trimIn === 'number' ? trimIn : 0, full));
    const minDur = Math.min(MIN_TRIM_SECONDS, Math.max(0, full - tIn));
    const tOut = Math.min(full, Math.max(typeof trimOut === 'number' ? trimOut : full, tIn + minDur));
    const resetToFull = tIn === 0 && Math.abs(tOut - full) <= 0.001;
    clip.trimIn = tIn;
    clip.trimOut = tOut;
    // A kept-ranges list belongs to the trim it was scanned from. A no-op Set
    // In/Out should leave a cleaned clip alone; any real bounds change (or
    // Reset, which returns to the full clip) invalidates the ranges, padding
    // and the cleaned badge so the export matches the visible trim. One helper
    // owns that rule so the drag path and this path cannot drift.
    if (resetToFull || !matchesCleanedRangeBounds(clip, tIn, tOut)) {
      delete clip.segments;
      delete clip.deadAirRemoved;
      delete clip.deadAirPaddingSec;
    }
    this._recalcBoundaries();
    // Keep the current frame inside the new range
    if (this.currentClipIndex === index && this.video.src) {
      const srcTime = this.video.currentTime || 0;
      if (srcTime < tIn) this.video.currentTime = tIn;
      else if (srcTime > tOut) this.video.currentTime = Math.max(tIn, tOut);
    }
    this._scheduleRedraw();
  }

  /**
   * Get the playable source-time window [trimIn, trimOut] for a clip, in the
   * clip's own seconds. Defaults to the full clip when no trims are set.
   */
  _getTrimBounds(index) {
    const clip = this.clips[index];
    if (!clip) return { trimIn: 0, trimOut: 0 };
    const full = (clip.mediaInfo && clip.mediaInfo.duration) || 0;
    const rawIn = typeof clip.trimIn === 'number' ? clip.trimIn : 0;
    const rawOut = typeof clip.trimOut === 'number' ? clip.trimOut : full;
    return {
      trimIn: Math.max(0, Math.min(rawIn, full)),
      trimOut: Math.max(0, Math.min(rawOut, full))
    };
  }

  /**
   * The playable source ranges for one clip. A clip cleaned by Remove Dead Air
   * has several kept ranges; an ordinary trim is one range. Keeping this in
   * one place lets playback, duration and the scrubber agree with the export.
   */
  _getKeptRanges(index) {
    const clip = this.clips[index];
    const bounds = this._getTrimBounds(index);
    if (!clip) return [bounds];
    return keptRangesForClip(clip, bounds.trimIn, bounds.trimOut, clip.mediaInfo && clip.mediaInfo.duration);
  }

  _clipDurationForIndex(index) {
    return this._getKeptRanges(index).reduce((sum, range) => sum + (range.endSec - range.startSec), 0);
  }

  /** Map a local sequence offset inside one clip to a source timestamp. */
  _sourceTimeForLocal(index, localTime) {
    let remaining = Math.max(0, localTime);
    const ranges = this._getKeptRanges(index);
    for (const range of ranges) {
      const length = range.endSec - range.startSec;
      if (remaining <= length) return range.startSec + remaining;
      remaining -= length;
    }
    return ranges[ranges.length - 1].endSec;
  }

  /**
   * Find the kept range under a source timestamp and the local offset there.
   * rangeIndex travels with the range because _getKeptRanges returns a fresh
   * array each call: callers must not use indexOf on the returned object.
   */
  _localStateForSource(index, sourceTime) {
    let offset = 0;
    const ranges = this._getKeptRanges(index);
    for (let rangeIndex = 0; rangeIndex < ranges.length; rangeIndex++) {
      const range = ranges[rangeIndex];
      if (sourceTime < range.startSec - 0.02) {
        return { local: offset, range, rangeIndex, gap: true };
      }
      if (sourceTime <= range.endSec + 0.02) {
        return { local: offset + Math.max(0, sourceTime - range.startSec), range, rangeIndex, gap: false };
      }
      offset += range.endSec - range.startSec;
    }
    return { local: offset, range: ranges[ranges.length - 1], rangeIndex: ranges.length - 1, gap: true };
  }

  /** Duration a clip contributes to the merged sequence (trimmed length). */
  getClipDuration(clip) {
    if (!clip) return 0;
    const full = (clip.mediaInfo && clip.mediaInfo.duration) || 0;
    const tin = typeof clip.trimIn === 'number' ? Math.max(0, Math.min(clip.trimIn, full)) : 0;
    const tout = typeof clip.trimOut === 'number' ? Math.max(tin, Math.min(clip.trimOut, full)) : full;
    return keptDurationForClip(clip, tin, tout, full);
  }

  /** Enable/disable looping the whole merged sequence. */
  setLoop(loop) {
    this.loop = Boolean(loop);
  }

  /** Toggle play/pause for the entire sequence. */
  togglePlay() {
    if (this.clips.length === 0) return;
    if (this.isPlaying) {
      this.video.pause();
    } else {
      // If at the very end of the last clip, restart from beginning
      if (this.currentClipIndex === this.clips.length - 1) {
        const ranges = this._getKeptRanges(this.currentClipIndex);
        if (this.video.currentTime >= ranges[ranges.length - 1].endSec - 0.1) {
          this._loadClip(0, 0, true);
          return;
        }
      }
      this.video.play();
    }
  }

  play() {
    if (this.clips.length === 0) return;
    this.video.play();
  }

  pause() {
    this.video.pause();
  }

  /**
   * Seek to a global timestamp across the entire merged sequence.
   * @param {number} globalSeconds — timestamp in merged-sequence seconds
   * @param {boolean} [autoplay]   — resume playback after seeking (used by
   *                                 click-to-seek while the sequence plays)
   */
  seekToGlobal(globalSeconds, autoplay = false) {
    this._seekToGlobalInternal(globalSeconds, autoplay);
  }

  /**
   * Map a viewport client X coordinate to a global timestamp across the
   * merged sequence. Uses the exact same block geometry as the scrubber, so
   * clicking a clip block and clicking the scrubber bar land on the same
   * frame: positions inside the kept (trimmed) window map proportionally,
   * and positions over trimmed-away (dimmed) regions snap to the nearest
   * kept edge. Falls back to a proportional estimate when block geometry
   * isn't available (e.g. during a strip rebuild).
   */
  globalSecondsForClientX(clientX) {
    if (this.totalDuration <= 0 || this.clips.length === 0) return 0;
    const strip = document.getElementById('merge-timeline-strip');
    if (!strip) return 0;
    const rect = strip.getBoundingClientRect();
    const x = clientX - rect.left + (strip.scrollLeft || 0) - STRIP_PADDING_LEFT;
    const vBounds = this._getVisualBoundaries();
    if (vBounds) return this._xToGlobalSeconds(x);
    const contentW = Math.max(strip.scrollWidth || 0, rect.width || 1);
    const ratio = Math.max(0, Math.min(1, x / contentW));
    return ratio * this.totalDuration;
  }

  /**
   * Handle removal of a clip at the given index.
   * If it's the currently-playing clip, gracefully jump to the next available.
   */
  removeClipAtIndex(index) {
    if (index < 0 || index >= this.clips.length) return;

    const wasPlaying = this.isPlaying;
    const wasCurrentIndex = this.currentClipIndex;
    const localTime = this.video.currentTime || 0;

    if (index === wasCurrentIndex) {
      // Currently playing this clip — jump to next or previous
      this.video.pause();
      if (this.clips.length <= 1) {
        // About to become empty — handled by setClips caller
        this.currentClipIndex = 0;
        return;
      }
      if (index < this.clips.length - 1) {
        // Jump to next clip (which will shift down after splice)
        this.currentClipIndex = index; // will be the "next" clip after splice
      } else {
        // Was the last clip, jump to previous
        this.currentClipIndex = index - 1;
      }
    } else if (index < wasCurrentIndex) {
      // Shift current index down
      this.currentClipIndex = wasCurrentIndex - 1;
    }
    // Note: the actual splice from mergeClips happens in app.js
    // This method just adjusts the player's internal index
  }

  // =========================================================================
  // Internal — clip loading & transitions
  // =========================================================================

  _recalcBoundaries() {
    this.boundaries = [];
    let cumulative = 0;
    for (let i = 0; i < this.clips.length; i++) {
      const dur = this._clipDurationForIndex(i);
      this.boundaries.push({ start: cumulative, end: cumulative + dur });
      cumulative += dur;
    }
    this.totalDuration = cumulative;
  }

  /**
   * Load a specific clip into the video element and seek to localOffset.
   * @param {number} index      — clip index
   * @param {number} localTime  — seconds within that clip's trimmed window (0 = trimIn)
   * @param {boolean} autoplay  — whether to auto-play after loading
   */
  _loadClip(index, localTime = 0, autoplay = false) {
    if (index < 0 || index >= this.clips.length) return;

    if (this.currentClipIndex !== index) {
      this.currentClipIndex = index;
      this.onClipChange(index);
    }
    
    const clip = this.clips[index];
    const sourceTime = this._sourceTimeForLocal(index, localTime);
    // A selected non-default audio track gets a remuxed preview; the original
    // file remains the export source.
    const fileSrc = toFileUrl(clip.previewPath || clip.filePath);

    // Avoid reloading if already on this clip's source. Compare resolved URLs
    // (the element reports its own normalization) rather than decoding them:
    // decoding would conflate a literal `%23` file name with a `#` one.
    const currentSrc = this.video.src || '';
    const isSameSource = (() => {
      if (!currentSrc) return false;
      try {
        return new URL(currentSrc).href === new URL(fileSrc).href;
      } catch (e) {
        return currentSrc === fileSrc;
      }
    })();

    if (isSameSource) {
      this.video.currentTime = sourceTime;
      if (autoplay) this.video.play();
      this._drawScrubber();
      return;
    }

    this.video.src = fileSrc;
    this._applyVolume();

    const onCanPlay = () => {
      this.video.removeEventListener('canplay', onCanPlay);
      this.video.currentTime = sourceTime;
      if (autoplay) this.video.play();
      this._drawScrubber();
    };
    this.video.addEventListener('canplay', onCanPlay);
    this.video.load();
  }

  /** Preload the next clip's metadata into the hidden element. */
  _preloadNext() {
    const nextIdx = this.currentClipIndex + 1;
    if (nextIdx >= this.clips.length) return;
    if (this.preloadedIndex === nextIdx) return; // already preloading

    this.preloadedIndex = nextIdx;
    const clip = this.clips[nextIdx];
    this.preload.src = toFileUrl(clip.previewPath || clip.filePath);
    this._applyVolume();
    this.preload.load();
  }

  _seekToGlobalInternal(globalSeconds, autoplay) {
    if (this.clips.length === 0) return;
    const clamped = Math.max(0, Math.min(globalSeconds, this.totalDuration - 0.001));

    // Find which clip this falls into
    let targetIndex = 0;
    for (let i = 0; i < this.boundaries.length; i++) {
      if (clamped >= this.boundaries[i].start && clamped < this.boundaries[i].end) {
        targetIndex = i;
        break;
      }
      // If past the last boundary start, it's the last clip
      if (i === this.boundaries.length - 1) {
        targetIndex = i;
      }
    }

    const localTime = clamped - this.boundaries[targetIndex].start;
    this._loadClip(targetIndex, localTime, autoplay);
    this._updateTimecodeDisplay(clamped);
  }

  // =========================================================================
  // Volume Control
  // =========================================================================

  setVolume(vol) {
    this.volume = Math.max(0, Math.min(1, vol));
    this._applyVolume();
  }

  setMuted(m) {
    this.muted = Boolean(m);
    this._applyVolume();
  }

  _applyVolume() {
    const effectiveVolume = this.muted ? 0 : this.volume;
    if (this.video) {
      this.video.volume = effectiveVolume;
      this.video.muted = this.muted;
    }
    if (this.preload) {
      this.preload.volume = effectiveVolume;
      this.preload.muted = this.muted;
    }
  }

  // =========================================================================
  // Video event handlers
  // =========================================================================

  _onTimeUpdate() {
    const global = this.getGlobalTime();
    this._updateTimecodeDisplay(global);
    this._scheduleRedraw();

    const ranges = this._getKeptRanges(this.currentClipIndex);
    const videoDur = this.video.duration || 0;
    const currentTime = this.video.currentTime || 0;
    const state = this._localStateForSource(this.currentClipIndex, currentTime);

    // Playback may land in a removed gap after a native seek or a frame step.
    // Jump to the next kept range instead of playing audio that will not be
    // in the export.
    if (state.gap) {
      const nextRange = ranges.find(range => range.startSec > currentTime + 0.02);
      if (nextRange) {
        this.video.currentTime = nextRange.startSec;
        this._updateTimecodeDisplay(this.getGlobalTime());
        this._scheduleRedraw();
      } else if (state.range.endSec < videoDur - 0.05) {
        this._onTrimOutReached();
      }
      return;
    }

    // Reached this range's out-point. Jump to the next kept range in the same
    // clip, or advance clips once the last range is done. A fully untouched
    // final clip still falls through to the native 'ended' event.
    if (this.isPlaying && currentTime >= state.range.endSec - 0.02) {
      const nextRange = ranges[state.rangeIndex + 1];
      if (nextRange) {
        this.video.currentTime = nextRange.startSec;
        this._updateTimecodeDisplay(this.getGlobalTime());
        this._scheduleRedraw();
        return;
      }
      if (state.range.endSec < videoDur - 0.05) {
        this._onTrimOutReached();
        return;
      }
    }

    // Preload the next clip when approaching the final kept range (< 1.5s
    // remaining). Intermediate ranges do not need another clip yet.
    if (this.isPlaying && videoDur) {
      const lastRange = ranges[ranges.length - 1];
      const remaining = lastRange.endSec - currentTime;
      if (remaining < 1.5 && currentTime >= lastRange.startSec) {
        this._preloadNext();
      }
    }
  }

  /** Playback hit a clip's trim out-point: advance to the next clip or finish. */
  _onTrimOutReached() {
    const nextIdx = this.currentClipIndex + 1;
    if (nextIdx < this.clips.length) {
      // Advance to next clip and continue playing
      this._loadClip(nextIdx, 0, true);
    } else if (this.loop) {
      // Loop enabled — restart the whole sequence from the first clip
      this._loadClip(0, 0, true);
    } else {
      // End of sequence — park the video at the final kept out-point (it is
      // mid-file here, so it would otherwise keep playing removed audio).
      const ranges = this._getKeptRanges(this.currentClipIndex);
      this.video.pause();
      this.video.currentTime = Math.min(this.video.currentTime, ranges[ranges.length - 1].endSec);
      this.isPlaying = false;
      this.onPlayStateChange(false);
      this._updateTimecodeDisplay(this.totalDuration);
      this._drawScrubber();
    }
  }

  _onEnded() {
    const nextIdx = this.currentClipIndex + 1;
    if (nextIdx < this.clips.length) {
      // Advance to next clip and continue playing
      this._loadClip(nextIdx, 0, true);
    } else if (this.loop) {
      // Loop enabled — restart the whole sequence from the first clip
      this._loadClip(0, 0, true);
    } else {
      // End of sequence — stay on last frame, paused
      this.isPlaying = false;
      this.onPlayStateChange(false);
      this._updateTimecodeDisplay(this.totalDuration);
      this._drawScrubber();
    }
  }

  // =========================================================================
  // Timecode display
  // =========================================================================

  _updateTimecodeDisplay(globalSeconds) {
    if (!this.timecodeEl) return;
    // Pick the hour width from the whole sequence, not from each value: an
    // hour-long merge would otherwise widen only the elapsed side at 60:00
    // and shove the whole transport row sideways mid-playback.
    const totalSeconds = this.totalDuration || 0;
    const totalHours = Math.floor(totalSeconds / 3600);
    const hourDigits = totalHours > 0 ? String(totalHours).length : 0;
    // Clamp the elapsed side to the sequence so a slightly past-the-end tick
    // cannot drop its hour and read as a smaller MM:SS under an hour total.
    const elapsedSeconds = Math.min(globalSeconds, totalSeconds);
    const elapsed = this._formatMmSs(elapsedSeconds, hourDigits);
    const total = this._formatMmSs(totalSeconds, hourDigits);
    this.timecodeEl.textContent = `${elapsed} / ${total}`;
  }

  _formatMmSs(seconds, hourDigits = 0) {
    if (isNaN(seconds) || seconds < 0) seconds = 0;
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60).toString().padStart(2, '0');
    const s = Math.floor(seconds % 60).toString().padStart(2, '0');
    if (hourDigits > 0) {
      return `${h.toString().padStart(hourDigits, '0')}:${m}:${s}`;
    }
    return `${m}:${s}`;
  }

  // =========================================================================
  // Scrubber — sizing
  // =========================================================================

  _setupScrubberSize() {
    const resize = () => {
      this._resizeCanvas();
      this._drawScrubber();
    };
    resize();
    this._resizeHandler = resize;
    window.addEventListener('resize', resize);

    // Keep the scrubber area scrolled in lockstep with the clip strip so the
    // playhead/progress stay aligned with the blocks when the timeline scrolls.
    const strip = document.getElementById('merge-timeline-strip');
    const area = this.canvas.parentElement;
    if (strip && area) {
      // Keep the scrubber area and the clip strip scrolled in lockstep so the
      // playhead/progress stay aligned with the blocks in both directions.
      this._scrollSync = () => { area.scrollLeft = strip.scrollLeft; };
      this._scrollSyncReverse = () => { strip.scrollLeft = area.scrollLeft; };
      strip.addEventListener('scroll', this._scrollSync);
      area.addEventListener('scroll', this._scrollSyncReverse);
    }
  }

  /** Size the scrubber canvas to the clip strip's full content width. */
  _resizeCanvas() {
    const strip = document.getElementById('merge-timeline-strip');
    const area = this.canvas.parentElement;
    const clientW = area ? area.clientWidth : 0;
    const contentW = strip ? Math.max(strip.scrollWidth, clientW) : clientW;
    this.canvas.style.width = contentW + 'px';
    this.canvas.width = contentW;
    this.canvas.height = SCRUBBER_HEIGHT;
    this.canvas.style.height = SCRUBBER_HEIGHT + 'px';
    if (strip && area) area.scrollLeft = strip.scrollLeft;
  }

  // =========================================================================
  // Scrubber — drawing
  // =========================================================================

  /** True when the app is in light theme (the scrubber flips with it). */
  _isLight() {
    return document.documentElement.dataset.theme === 'light';
  }

  /** Theme-resolved scrubber color for a COL_DARK/COL_LIGHT key. */
  _themeColor(key) {
    const set = this._isLight() ? COL_LIGHT : COL_DARK;
    return set[key] || COL_DARK[key];
  }

  _scheduleRedraw() {
    if (this._animFrame) return;
    this._animFrame = requestAnimationFrame(() => {
      this._animFrame = null;
      this._drawScrubber();
    });
  }

  _getVisualBoundaries() {
    const strip = document.getElementById('merge-timeline-strip');
    if (!strip) return null;
    const blocks = strip.querySelectorAll('.merge-timeline-block');
    if (blocks.length !== this.clips.length || blocks.length === 0) return null;

    const boundaries = [];
    for (let i = 0; i < blocks.length; i++) {
      const block = blocks[i];
      // block.offsetLeft is relative to the #merge-timeline-strip container
      // (it is position:relative). Since #merge-timeline-strip padding-left
      // matches .merge-scrubber-area padding-left, canvas X=0 corresponds to
      // block.offsetLeft = STRIP_PADDING_LEFT.
      const x = block.offsetLeft - STRIP_PADDING_LEFT;
      const w = block.offsetWidth;
      // Blocks span each clip's FULL source duration (so trims never shift the
      // layout), but playback only covers the kept (trimmed) window. Map the
      // scrubber to the kept sub-range so progress/fill and clicks align with
      // the non-dimmed part of the block; dimmed regions behave as gaps.
      const ranges = this._getKeptRanges(i);
      const full = (this.clips[i].mediaInfo && this.clips[i].mediaInfo.duration) || 0;
      let localStart = this.boundaries[i].start;
      for (const range of ranges) {
        const inFrac = full > 0 ? Math.max(0, Math.min(range.startSec / full, 1)) : 0;
        const outFrac = full > 0 ? Math.max(0, Math.min(range.endSec / full, 1)) : 1;
        const duration = range.endSec - range.startSec;
        boundaries.push({
          startX: x + inFrac * w,
          endX: x + outFrac * w,
          startSec: localStart,
          endSec: localStart + duration
        });
        localStart += duration;
      }
    }
    return boundaries;
  }

  _drawScrubber() {
    const ctx = this.ctx;
    const W = this.canvas.width;
    const H = SCRUBBER_HEIGHT;

    // Background (unfilled track)
    ctx.fillStyle = this._themeColor('bg');
    ctx.fillRect(0, 0, W, H);

    if (this.totalDuration <= 0 || this.clips.length === 0) {
      this._updatePlayheadOverlay();
      return;
    }

    const vBounds = this._getVisualBoundaries();
    const secondsToX = (s) => {
      if (vBounds) {
        for (let i = 0; i < vBounds.length; i++) {
          const b = vBounds[i];
          if (s >= b.startSec && s <= b.endSec) {
            const ratio = (b.endSec - b.startSec) === 0 ? 0 : (s - b.startSec) / (b.endSec - b.startSec);
            return b.startX + ratio * (b.endX - b.startX);
          }
        }
        return vBounds[vBounds.length - 1].endX;
      }
      return (s / this.totalDuration) * W;
    };

    // Draw filled progress — only over each clip's kept (non-dimmed) range, so
    // the fill stops at a clip's trim out-point and resumes at the next clip's
    // trim in-point, matching the playhead instead of painting through the
    // trimmed-away (dimmed) sections.
    const globalTime = this.getGlobalTime();
    ctx.fillStyle = COL_PROGRESS;
    if (vBounds) {
      for (let i = 0; i < vBounds.length; i++) {
        const b = vBounds[i];
        const range = b.endSec - b.startSec;
        if (range <= 0 || globalTime < b.startSec) continue;
        const consumed = Math.min(1, (globalTime - b.startSec) / range);
        ctx.fillRect(b.startX, 0, consumed * (b.endX - b.startX), H);
      }
    } else {
      const elapsedX = (globalTime / this.totalDuration) * W;
      ctx.fillRect(0, 0, elapsedX, H);
    }

    // Draw clip boundary tick marks
    for (let i = 1; i < this.boundaries.length; i++) {
      const x = secondsToX(this.boundaries[i].start);
      ctx.fillStyle = this._themeColor('boundary');
      ctx.fillRect(x - 0.5, 0, 1, H);
    }

    // Draw playhead
    const elapsedX = secondsToX(globalTime);
    ctx.fillStyle = this._themeColor('playhead');
    ctx.fillRect(elapsedX - PLAYHEAD_W / 2, 0, PLAYHEAD_W, H);

    // Mirror the playhead on the clip blocks row so the current position is
    // visible right on the timeline, next to the trim handles.
    this._updatePlayheadOverlay(elapsedX);
  }

  /**
   * Position the playhead overlay div inside #merge-timeline-strip.
   * canvasX is the playhead X in scrubber-canvas coordinates; pass
   * null/undefined (or no clips) to hide the overlay.
   */
  _updatePlayheadOverlay(canvasX) {
    const strip = document.getElementById('merge-timeline-strip');
    if (!strip) return;
    let ph = this._playheadEl;
    if (ph && !ph.isConnected) ph = null; // strip was rebuilt (innerHTML='')
    if (!ph) ph = strip.querySelector('.merge-timeline-playhead');
    if (canvasX == null || this.clips.length === 0) {
      if (ph) ph.style.display = 'none';
      this._playheadEl = ph;
      return;
    }
    if (!ph) {
      ph = document.createElement('div');
      ph.className = 'merge-timeline-playhead';
      strip.appendChild(ph);
    }
    this._playheadEl = ph;
    ph.style.display = 'block';
    const leftPx = canvasX + STRIP_PADDING_LEFT;
    ph.style.left = `${leftPx}px`;

    // Keep the playhead in view during playback: scroll the strip when it
    // leaves the visible window (the strip 'scroll' event syncs the scrubber).
    const tol = 32;
    if (typeof strip.scrollTo === 'function') {
      if (leftPx < strip.scrollLeft + tol) {
        strip.scrollTo({ left: Math.max(0, leftPx - tol), behavior: 'smooth' });
      } else if (leftPx > strip.scrollLeft + strip.clientWidth - tol) {
        strip.scrollTo({ left: Math.max(0, leftPx - strip.clientWidth + tol), behavior: 'smooth' });
      }
    }
  }

  // =========================================================================
  // Scrubber — interaction
  // =========================================================================

  _bindScrubberEvents() {
    this.canvas.addEventListener('mousedown', (e) => this._onScrubberDown(e));
    this._onScrubberMoveRef = (e) => this._onScrubberMove(e);
    this._onScrubberUpRef = () => this._onScrubberUp();
    window.addEventListener('mousemove', this._onScrubberMoveRef);
    window.addEventListener('mouseup', this._onScrubberUpRef);

    // Cursor
    this.canvas.style.cursor = 'pointer';
  }

  _canvasX(e) {
    const rect = this.canvas.getBoundingClientRect();
    // The canvas is content-wide inside a scrollable area, so map the click to
    // content coordinates (matching _getVisualBoundaries' offsetLeft coords).
    const scrollLeft = this.canvas.parentElement ? this.canvas.parentElement.scrollLeft : 0;
    return e.clientX - rect.left + scrollLeft;
  }

  _xToGlobalSeconds(x) {
    if (this.totalDuration <= 0) return 0;
    
    const vBounds = this._getVisualBoundaries();
    if (vBounds) {
      for (let i = 0; i < vBounds.length; i++) {
        const b = vBounds[i];
        if (x >= b.startX && x <= b.endX) {
          const ratio = (b.endX - b.startX) === 0 ? 0 : (x - b.startX) / (b.endX - b.startX);
          return b.startSec + ratio * (b.endSec - b.startSec);
        }
      }
      
      if (vBounds.length > 0) {
        if (x < vBounds[0].startX) return 0;
        if (x > vBounds[vBounds.length - 1].endX) return this.totalDuration;
        
        for (let i = 0; i < vBounds.length - 1; i++) {
          if (x > vBounds[i].endX && x < vBounds[i+1].startX) {
            return vBounds[i].endSec;
          }
        }
      }
    }
    
    // Fallback if blocks not found
    const ratio = x / this.canvas.width;
    return Math.max(0, Math.min(this.totalDuration, ratio * this.totalDuration));
  }

  _onScrubberDown(e) {
    if (this.totalDuration <= 0) return;
    this._dragging = true;
    this._wasPausedBeforeScrub = !this.isPlaying;
    if (this.isPlaying) this.video.pause();

    const globalSec = this._xToGlobalSeconds(this._canvasX(e));
    this._seekToGlobalInternal(globalSec, false);
    e.preventDefault();
  }

  _onScrubberMove(e) {
    if (!this._dragging) return;
    const globalSec = this._xToGlobalSeconds(this._canvasX(e));
    this._seekToGlobalInternal(globalSec, false);
  }

  _onScrubberUp() {
    if (!this._dragging) return;
    this._dragging = false;
    if (!this._wasPausedBeforeScrub) {
      this.video.play();
    }
  }

  // =========================================================================
  // Cleanup
  // =========================================================================

  destroy() {
    this.video.removeEventListener('timeupdate', this._onTimeUpdate);
    this.video.removeEventListener('ended', this._onEnded);
    this.video.removeEventListener('play', this._onPlay);
    this.video.removeEventListener('pause', this._onPause);
    if (this._onThemeChange) {
      document.removeEventListener('themechange', this._onThemeChange);
      document.removeEventListener('fontchange', this._onThemeChange);
    }
    window.removeEventListener('mousemove', this._onScrubberMoveRef);
    window.removeEventListener('mouseup', this._onScrubberUpRef);
    if (this._resizeHandler) window.removeEventListener('resize', this._resizeHandler);
    if (this._scrollSync) {
      const strip = document.getElementById('merge-timeline-strip');
      const area = this.canvas.parentElement;
      if (strip) strip.removeEventListener('scroll', this._scrollSync);
      if (area) area.removeEventListener('scroll', this._scrollSyncReverse);
    }
  }
}
