const {
  audioTracksForClip,
  normalizeClipAudioOrdinal,
  audioTrackLabel
} = require('../../renderer/merge-audio.js');

const clipWithTracks = (tracks, audioOrdinal) => ({
  audioOrdinal,
  mediaInfo: { audioTracks: tracks }
});

describe('merge audio helpers', () => {
  test('reads only usable audio tracks from a probed clip', () => {
    expect(audioTracksForClip(clipWithTracks([
      { audioOrdinal: 0, codec: 'aac' },
      null,
      { audioOrdinal: -1 },
      { audioOrdinal: null },
      { audioOrdinal: '' },
      { audioOrdinal: 2, codec: 'opus' }
    ]))).toEqual([
      { audioOrdinal: 0, codec: 'aac' },
      { audioOrdinal: 2, codec: 'opus' }
    ]);
    expect(audioTracksForClip({ mediaInfo: {} })).toEqual([]);
    expect(audioTracksForClip(null)).toEqual([]);
  });

  test('keeps a valid selection and falls back to the first track', () => {
    const clip = clipWithTracks([
      { audioOrdinal: 0, codec: 'aac' },
      { audioOrdinal: 1, codec: 'aac' }
    ], 1);
    expect(normalizeClipAudioOrdinal(clip)).toBe(1);

    clip.audioOrdinal = 7;
    expect(normalizeClipAudioOrdinal(clip)).toBe(0);

    clip.audioOrdinal = '1';
    expect(normalizeClipAudioOrdinal(clip)).toBe(1);

    expect(normalizeClipAudioOrdinal({ mediaInfo: { audioTracks: [] } })).toBe(0);
  });

  test('labels tracks with the same wording as the trim picker', () => {
    expect(audioTrackLabel({ audioOrdinal: 0, codec: 'aac', channels: 2 }))
      .toBe('Track 1: AAC (2ch)');
    expect(audioTrackLabel({
      audioOrdinal: 1,
      codec: 'opus',
      channels: 1,
      language: 'eng',
      title: 'Mic'
    })).toBe('Track 2: OPUS (1ch) [eng] - Mic');
    expect(audioTrackLabel({ audioOrdinal: 2, codec: 'aac', channels: 2, language: 'und' }))
      .toBe('Track 3: AAC (2ch)');
  });
});
