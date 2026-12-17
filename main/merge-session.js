const path = require('path');
const { VIDEO_EXTENSIONS } = require('./open-file');

// A saved merge session is a small JSON shape (clip paths, trims, audio pick,
// a few export settings) that the renderer can ask to store or restore. Main
// validates it on both sides of the disk write: a renderer bug or a corrupt
// config must never turn into a restore of paths or ranges the app would not
// have accepted from the picker.

const MAX_SESSION_CLIPS = 100;
const MAX_SEGMENTS_PER_CLIP = 500;
const MAX_SESSION_BYTES = 256 * 1024;
const EXPORT_FORMATS = new Set(['mp4', 'webm', 'gif', 'mp3']);
const VIDEO_EXTENSION_SET = new Set(VIDEO_EXTENSIONS);
const RESOLUTION_PATTERN = /^\d{2,5}x\d{2,5}$/;

function finiteNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function sanitizeSegments(raw) {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_SEGMENTS_PER_CLIP) return null;
  const segments = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') return null;
    const startSec = finiteNumber(entry.startSec);
    const endSec = finiteNumber(entry.endSec);
    if (startSec === null || endSec === null || startSec < 0 || endSec <= startSec) return null;
    const segment = { startSec, endSec };
    const fadeInSec = finiteNumber(entry.fadeInSec);
    const fadeOutSec = finiteNumber(entry.fadeOutSec);
    if (fadeInSec !== null && fadeInSec >= 0 && fadeInSec <= 1) segment.fadeInSec = fadeInSec;
    if (fadeOutSec !== null && fadeOutSec >= 0 && fadeOutSec <= 1) segment.fadeOutSec = fadeOutSec;
    segments.push(segment);
  }
  return segments;
}

function sanitizeClip(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const filePath = raw.filePath;
  if (typeof filePath !== 'string' || !filePath || filePath.length > 4096) return null;
  if (!path.isAbsolute(filePath)) return null;
  if (!VIDEO_EXTENSION_SET.has(path.extname(filePath).slice(1).toLowerCase())) return null;

  const trimIn = finiteNumber(raw.trimIn);
  const trimOut = finiteNumber(raw.trimOut);
  if (trimIn === null || trimOut === null || trimIn < 0 || trimOut <= trimIn) return null;

  const rawOrdinal = Number(raw.audioOrdinal);
  const clip = {
    filePath,
    trimIn,
    trimOut,
    audioOrdinal: Number.isInteger(rawOrdinal) && rawOrdinal >= 0 && rawOrdinal <= 99 ? rawOrdinal : 0
  };

  const segments = sanitizeSegments(raw.segments);
  if (segments) {
    // Only keep cleanup ranges that sit inside the saved trim window, so a
    // restored clip cannot export ranges its visible trim does not cover.
    const first = segments[0];
    const last = segments[segments.length - 1];
    if (first.startSec >= trimIn - 0.05 && last.endSec <= trimOut + 0.05) {
      clip.segments = segments;
      if (raw.deadAirRemoved === true) {
        clip.deadAirRemoved = true;
        const padding = finiteNumber(raw.deadAirPaddingSec);
        if (padding !== null && padding >= 0 && padding <= 0.25) clip.deadAirPaddingSec = padding;
      }
    }
  }
  return clip;
}

function sanitizeExportSettings(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const settings = {};
  if (typeof raw.presetId === 'string' && raw.presetId.length > 0 && raw.presetId.length <= 64) {
    settings.presetId = raw.presetId;
  }
  if (EXPORT_FORMATS.has(raw.format)) settings.format = raw.format;
  if (raw.resolution === 'native' || (typeof raw.resolution === 'string' && RESOLUTION_PATTERN.test(raw.resolution))) {
    settings.resolution = raw.resolution;
  }
  const speed = finiteNumber(raw.speed);
  if (speed !== null && speed >= 0.25 && speed <= 4) settings.speed = speed;
  const customSize = finiteNumber(raw.customSize);
  if (customSize !== null && customSize >= 1 && customSize <= 5000) settings.customSize = customSize;
  return Object.keys(settings).length > 0 ? settings : null;
}

/**
 * Validate and shape a saved merge session. Returns null when nothing usable
 * is left, so the caller clears the stored value instead of restoring junk.
 */
function sanitizeMergeSession(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (!Array.isArray(raw.clips) || raw.clips.length === 0 || raw.clips.length > MAX_SESSION_CLIPS) return null;

  const clips = [];
  for (const entry of raw.clips) {
    const clip = sanitizeClip(entry);
    if (clip) clips.push(clip);
  }
  if (clips.length === 0) return null;

  const rawIndex = Number(raw.currentClipIndex);
  const session = {
    version: 1,
    clips,
    currentClipIndex: Number.isInteger(rawIndex)
      ? Math.min(clips.length - 1, Math.max(0, rawIndex))
      : 0
  };
  const exportSettings = sanitizeExportSettings(raw.exportSettings);
  if (exportSettings) session.exportSettings = exportSettings;
  if (JSON.stringify(session).length > MAX_SESSION_BYTES) return null;
  return session;
}

module.exports = { sanitizeMergeSession, MAX_SESSION_CLIPS, MAX_SESSION_BYTES };
