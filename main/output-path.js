/**
 * Output-path helpers shared by the encoder, merger and GIF exporter.
 *
 * Why this exists: every export used to write straight to the path the user
 * picked with FFmpeg's `-y`. A failed or cancelled run then had no way to tell
 * its own partial file from a file that was already there, and the cleanup
 * paths unlinked it. Writing to a sibling that keeps the container extension
 * and renaming on success means the final path is only ever replaced by a
 * complete file, and a failed run can only remove the file it created.
 *
 * The extension has to survive on the sibling because FFmpeg picks the muxer
 * from it when the plan carries no `-f`.
 */

const fs = require('fs');
const path = require('path');

/**
 * Comparison key for two paths on the current platform. Windows paths are
 * case-insensitive, so `C:\Clip.mp4` and `c:\clip.mp4` are the same file.
 */
function pathKey(filePath) {
  const resolved = path.resolve(String(filePath || ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** True when both arguments point at the same file path. */
function isSamePath(a, b) {
  if (!a || !b) return false;
  return pathKey(a) === pathKey(b);
}

/**
 * A unique sibling of `outputPath` in the same folder, with the same
 * extension. Same folder keeps two-pass pass logs on the destination drive;
 * the extension keeps the muxer inferable.
 */
function temporarySibling(outputPath, tag = 'part') {
  const resolved = path.resolve(String(outputPath));
  const dir = path.dirname(resolved);
  const ext = path.extname(resolved);
  const base = path.basename(resolved, ext);
  const unique = `${process.pid}-${Date.now()}-${Math.floor(Math.random() * 100000)}`;
  return path.join(dir, `${base}.${tag}-${unique}${ext}`);
}

/**
 * Sibling for one oversize retry. The name is unique to this run, like every
 * other temp, so a retry can never replace a file the user already had (a
 * fixed `clip.retry2.mp4` could even be the source clip). The extension stays
 * last so FFmpeg can still choose the muxer.
 */
function retrySibling(outputPath, attempt) {
  return temporarySibling(outputPath, `retry${attempt}`);
}

/** Move a finished temp file onto its final path, replacing it atomically. */
async function promoteFile(tempPath, finalPath) {
  await fs.promises.rename(tempPath, finalPath);
}

/** Remove a temp file without caring whether it was created. */
async function discardFile(filePath) {
  try {
    await fs.promises.unlink(filePath);
  } catch (e) {
    /* missing is fine */
  }
}

/**
 * Names left in an export folder by a run that was killed before its own
 * cleanup could run. Deliberately narrow: the sweep only deletes these, and
 * only after an age gate.
 */
function isExportLeftover(name) {
  return /^(ffmpeg2pass-|clipsend-pass-)/i.test(name) ||
    // A sibling created by temporarySibling(). Only a killed process leaves
    // one behind; its tag and pid-timestamp-random suffix are not a name a
    // person would choose by accident.
    /\.(encode|merge|audio|convert)-\d+-\d+-\d+\.[a-z0-9]+$/i.test(name) ||
    // GIF frame dumps and attempts carry the export's own run id. Plain
    // `*.temp.y4m` / `*.attempt1.gif` are not matched: those can be the
    // user's own files, and the sweep must never delete those.
    /\.clipsend-gif-\d+-\d+-\d+\.y4m$/i.test(name) ||
    /\.clipsend-gif-\d+-\d+-\d+\.attempt\d+\.gif$/i.test(name) ||
    // WebM conversion attempts are unique to the run for the same reason.
    /\.clipsend-attempt-\d+-\d+-\d+-\d+\.[a-z0-9]+$/i.test(name);
}

module.exports = {
  isSamePath,
  temporarySibling,
  retrySibling,
  promoteFile,
  discardFile,
  isExportLeftover
};
