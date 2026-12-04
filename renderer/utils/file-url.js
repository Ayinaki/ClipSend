// Build `file://` URLs for local media.
//
// Why this exists: the renderer used to assemble URLs by hand as
// `file://` + path-with-forward-slashes. That is wrong for legal Windows
// filenames — a `#` starts a fragment (so `my#1.mp4` loaded the non-existent
// `my`), a `%` is read as an escape prefix (so `100% done.mp4` decoded to a
// different name), and spaces only worked because Chromium happened to
// percent-encode them. Merge mode and the trim preview both hand arbitrary
// user file paths to a <video>, so the URL has to be built correctly rather
// than guessed.
//
// The drive-letter colon is the one character that must stay unescaped: a
// URL path segment of `C%3A` is not a drive letter to Chromium. Everything
// else is percent-encoded per segment, which is what `pathToFileURL` does on
// Node's side.

/** True for the `C:` segment of a Windows drive path. */
function isDriveSegment(segment) {
  return /^[A-Za-z]:$/.test(segment);
}

/**
 * Convert an absolute local path to a file URL.
 *
 * @param {string} filePath - Windows (`C:\a\b.mp4`), UNC (`\\srv\share\b.mp4`)
 *   or POSIX (`/home/a/b.mp4`) path. Relative paths are treated as relative
 *   to the file root, matching `file:///` semantics.
 * @returns {string} A URL safe to assign to `video.src` / `img.src`.
 */
export function toFileUrl(filePath) {
  const raw = String(filePath == null ? '' : filePath);
  if (!raw) return '';

  // Windows accepts both separators; normalize before splitting.
  let normalized = raw.replace(/\\/g, '/');
  if (!normalized.startsWith('/')) normalized = `/${normalized}`;

  const segments = normalized.split('/').map((segment, index) => {
    // index 1 is the drive on `C:/...`; on a UNC path the server/share pair
    // sits at 2/3 and needs no special casing.
    if (index === 1 && isDriveSegment(segment)) return segment;
    return encodeURIComponent(segment);
  });

  // `file://` + an already leading-slash path yields the canonical
  // `file:///C:/...` (and `file:////server/share/...` for UNC).
  return `file://${segments.join('/')}`;
}
