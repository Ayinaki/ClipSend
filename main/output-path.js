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
 * Sibling for one oversize retry. Unlike `temporarySibling`, the name is
 * deterministic: the retry loop needs a stable attempt path to promote.
 * The extension is preserved so FFmpeg can still choose the muxer.
 */
function retrySibling(outputPath, attempt) {
  const ext = path.extname(outputPath);
  return `${outputPath.slice(0, outputPath.length - ext.length)}.retry${attempt}${ext}`;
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
    /\.temp\.y4m$/i.test(name) ||
    /\.attempt\d+\.gif$/i.test(name) ||
    // A sibling created by temporarySibling(). Only a killed process leaves
    // one behind; its tag and pid-timestamp-random suffix are not a name a
    // person would choose by accident.
    /\.(encode|merge|audio|convert)-\d+-\d+-\d+\.[a-z0-9]+$/i.test(name);
}

module.exports = {
  isSamePath,
  temporarySibling,
  retrySibling,
  promoteFile,
  discardFile,
  isExportLeftover
};
