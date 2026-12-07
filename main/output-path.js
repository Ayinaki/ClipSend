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
 * True when both arguments reach the same file on disk, not just the same
 * string. A directory junction or a `subst` drive gives a folder a second
 * name, so the string check alone lets an export rename over the clip it is
 * reading. The string equality above stays the fast path; the disk lookup only
 * runs when the strings differ, and a path that does not exist cannot be the
 * source, so a missing side answers false.
 */
async function isSameFile(a, b, fsImpl = fs) {
  if (!a || !b) return false;
  if (isSamePath(a, b)) return true;
  try {
    const [realA, realB] = await Promise.all([
      fsImpl.promises.realpath(a),
      fsImpl.promises.realpath(b)
    ]);
    if (isSamePath(realA, realB)) return true;
    // Hard links resolve to different names but share one file record.
    const [statsA, statsB] = await Promise.all([
      fsImpl.promises.stat(a),
      fsImpl.promises.stat(b)
    ]);
    // ino is 0 on some filesystems; a shared zero would be a false match.
    return statsA.dev === statsB.dev && statsA.ino !== 0 && statsA.ino === statsB.ino;
  } catch (e) {
    return false;
  }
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

/**
 * Move a finished sibling to a recovered name the startup leftover sweep does
 * not match. The original temp name is a fallback when the move itself fails.
 */
function preserveCompletedFile(tempPath, finalPath, fsImpl = fs) {
  const recovered = temporarySibling(finalPath, 'recovered');
  try {
    const rename = typeof fsImpl.renameSync === 'function' ? fsImpl.renameSync : fs.renameSync;
    rename.call(fsImpl, tempPath, recovered);
    return recovered;
  } catch (e) {
    return path.resolve(String(tempPath));
  }
}

/**
 * Attach a durable path to an error raised after the encode completed but
 * before its result reached the destination (for example a failed stat).
 */
function attachFinishedFile(error, tempPath, finalPath, fsImpl = fs) {
  if (!error || typeof error !== 'object') return error;
  const exists = typeof fsImpl.existsSync === 'function' ? fsImpl.existsSync : fs.existsSync;
  if (!exists(tempPath)) return error;
  const surviving = preserveCompletedFile(tempPath, finalPath, fsImpl);
  error.workPath = surviving;
  error.message = `${error.message} The finished file is still at ${surviving}.`;
  return error;
}

/**
 * The destination could not be replaced after both attempts. The finished
 * sibling is deliberately not deleted: it is the user's only complete copy.
 */
function promoteFailure(tempPath, finalPath, cause, fsImpl = fs) {
  const destination = path.resolve(String(finalPath));
  const surviving = preserveCompletedFile(tempPath, finalPath, fsImpl);
  const error = new Error(
    `ClipSend finished the export but could not replace ${destination}. ` +
    `Close that file if it is open, or clear its read-only attribute, then try again. ` +
    `The finished file is still at ${surviving}.`
  );
  error.promoteFailed = true;
  error.finalPath = destination;
  error.workPath = surviving;
  error.cause = cause;
  return error;
}

/** Move a finished temp file onto its final path, retrying once for a
 * transient lock. A persistent lock leaves the finished sibling in place.
 * Callers with an injected filesystem pass it as fsImpl. */
async function promoteFile(tempPath, finalPath, fsImpl = fs) {
  let cause;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await fsImpl.promises.rename(tempPath, finalPath);
      return;
    } catch (err) {
      cause = err;
    }
  }
  throw promoteFailure(tempPath, finalPath, cause, fsImpl);
}

/** Synchronous equivalent for the GIF exporter's attempt file. */
function promoteFileSync(tempPath, finalPath) {
  let cause;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.renameSync(tempPath, finalPath);
      return;
    } catch (err) {
      cause = err;
    }
  }
  throw promoteFailure(tempPath, finalPath, cause, fs);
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
 * Delete the empty placeholders a run that crashed left at its reserved
 * destination. Only the recorded paths are considered: looking for zero-byte
 * files in general could delete one the user owns. A recorded path that now
 * holds bytes is a finished export, so it is kept.
 *
 * @param {string[]} paths  Destination paths recorded before their placeholder
 * @returns {Promise<string[]>} the paths that were removed
 */
async function sweepEmptyReservations(paths, fsImpl = fs) {
  const removed = [];
  for (const filePath of paths) {
    try {
      const stats = await fsImpl.promises.stat(filePath);
      if (!stats.isFile() || stats.size > 0) continue;
      await fsImpl.promises.unlink(filePath);
      removed.push(filePath);
    } catch (e) {
      /* missing or locked: nothing to sweep */
    }
  }
  return removed;
}

/**
 * Names left in an export folder by a run that was killed before its own
 * cleanup could run. Deliberately narrow: the sweep only deletes these, and
 * only after an age gate.
 */
function isExportLeftover(name) {
  // Only prefixes this app writes. `ffmpeg2pass-` is deliberately absent: it is
  // FFmpeg's default name, another tool's x264 stats can carry it, and the
  // sweep must not delete files ClipSend never created.
  return /^clipsend-pass-/i.test(name) ||
    // A sibling created by temporarySibling(), including the `retry2` tag from
    // retrySibling(). Only a killed process leaves one behind; its tag and
    // pid-timestamp-random suffix are not a name a person would choose by
    // accident.
    /\.(encode|merge|audio|convert|retry\d+)-\d+-\d+-\d+\.[a-z0-9]+$/i.test(name) ||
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
  isSameFile,
  temporarySibling,
  retrySibling,
  promoteFile,
  promoteFileSync,
  preserveCompletedFile,
  attachFinishedFile,
  discardFile,
  sweepEmptyReservations,
  isExportLeftover
};
