/**
 * Which sources the trim preview can play as they are.
 *
 * Chromium decodes MP4 and WebM natively but plays only the first audio
 * stream, and it cannot open Matroska at all. The preview remux exists for
 * those two cases. Running it for a plain single-audio MP4 used to copy the
 * whole file into %TEMP% first, so a long VOD showed an empty stage for
 * minutes and stayed blank when the copy did not fit on the drive.
 */

const DIRECT_PLAYBACK_EXTENSIONS = ['.mp4', '.m4v', '.webm'];

/**
 * @param {object} source
 * @param {string} source.filePath
 * @param {Array} [source.audioTracks]
 * @returns {boolean} true when the preview needs the temporary remux
 */
export function needsPreviewRemux({ filePath, audioTracks } = {}) {
  const match = String(filePath || '').toLowerCase().match(/\.[^./\\]+$/);
  if (!match || !DIRECT_PLAYBACK_EXTENSIONS.includes(match[0])) return true;
  const tracks = Array.isArray(audioTracks) ? audioTracks : [];
  return tracks.length > 1;
}
