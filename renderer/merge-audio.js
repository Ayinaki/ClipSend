// Pure per-clip audio selection helpers shared by Trim and Merge. Keeping this
// out of app.js makes the ordinal rules testable without a DOM or the bridge.

/** Every usable audio track a probed clip can offer. */
export function audioTracksForClip(clip) {
  const tracks = clip && clip.mediaInfo && Array.isArray(clip.mediaInfo.audioTracks)
    ? clip.mediaInfo.audioTracks
    : [];
  return tracks.filter(track => {
    if (!track || track.audioOrdinal === null || track.audioOrdinal === undefined || track.audioOrdinal === '') return false;
    const ordinal = Number(track.audioOrdinal);
    return Number.isInteger(ordinal) && ordinal >= 0;
  });
}

/** The track this clip will export; invalid/missing state falls back to 0. */
export function normalizeClipAudioOrdinal(clip) {
  const tracks = audioTracksForClip(clip);
  const selected = Number(clip && clip.audioOrdinal);
  if (tracks.some(track => Number(track.audioOrdinal) === selected)) return selected;
  return tracks.length > 0 ? Number(tracks[0].audioOrdinal) : 0;
}

/** Shared label for the trim picker and the merge picker. */
export function audioTrackLabel(track) {
  const ordinal = Number.isInteger(Number(track.audioOrdinal)) ? Number(track.audioOrdinal) : 0;
  let label = `Track ${ordinal + 1}: ${String(track.codec || 'audio').toUpperCase()} (${track.channels}ch)`;
  if (track.language && track.language !== 'und') {
    label += ` [${track.language}]`;
  }
  if (track.title) {
    label += ` - ${track.title}`;
  }
  return label;
}
