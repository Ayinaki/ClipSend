/**
 * Put an audio-only waveform on the clip timeline for display.
 *
 * The decoder produces peaks for the selected audio stream only. A track that
 * starts late, starts before the video (negative start_time), or ends early is
 * not laid out from the first video frame, so drawing those peaks across the
 * whole clip shows sound where there is none. Keep the peaks on the audio
 * track's real span and leave the rest blank; the analyzer already cuts
 * against this same timing.
 *
 * @param {ArrayLike<number>} peaks normalized amplitudes from the audio track
 * @param {number} clipDurationSec full clip duration
 * @param {number} [audioStartSec] selected track's start on the clip timeline
 * @param {number} [audioDurationSec] selected track's encoded duration
 * @returns {ArrayLike<number>} peaks aligned to the clip, or the input when the
 *   caller has no timing (legacy callers) or the track already fills the clip
 */
export function alignWaveformToClip(peaks, clipDurationSec, audioStartSec, audioDurationSec) {
  if (!peaks || typeof peaks.length !== 'number' || peaks.length === 0) return peaks;
  if (!(clipDurationSec > 0)) return peaks;

  // Older callers only pass file + track, and have no timing to align. Keep
  // their display unchanged rather than hiding a waveform we cannot place.
  if (audioStartSec === undefined && audioDurationSec === undefined) return peaks;

  // Keep a negative start_time: the stream begins before the video, so the
  // first video frame maps partway into the decoded peaks, not to peaks[0].
  const start = Math.min(clipDurationSec, Number(audioStartSec) || 0);
  let duration = Number(audioDurationSec);
  // Some containers (notably older Matroska probes) cannot report a track
  // duration even though the audio itself decodes fine. Use the rest of the
  // clip so a late-starting track stays anchored at its real start instead of
  // disappearing or sliding back to 0:00.
  if (!Number.isFinite(duration) || duration <= 0) {
    duration = Math.max(0, clipDurationSec - start);
  }
  if (Math.abs(start) <= 0.001 && Math.abs(duration - clipDurationSec) <= 0.001) return peaks;

  const end = Math.min(clipDurationSec, start + duration);
  const aligned = new Float32Array(peaks.length);
  if (end <= start) return aligned;

  const clipBucketSec = clipDurationSec / peaks.length;
  const sourceBucketSec = duration / peaks.length;
  for (let i = 0; i < peaks.length; i++) {
    const timeSec = (i + 0.5) * clipBucketSec;
    if (timeSec < start || timeSec >= end) continue;
    const sourceIndex = Math.min(
      peaks.length - 1,
      Math.max(0, Math.floor((timeSec - start) / sourceBucketSec))
    );
    aligned[i] = peaks[sourceIndex];
  }
  return aligned;
}
