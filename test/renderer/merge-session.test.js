const { reconcileSavedMerge } = require('../../renderer/utils/merge-session.js');

function freshClip(filePath, extra = {}) {
  return {
    filePath,
    thumbnailPath: '',
    mediaInfo: { duration: 60, width: 1920, height: 1080 },
    ...extra
  };
}

describe('reconcileSavedMerge', () => {
  test('matches saved clips to freshly probed ones and applies trims and audio', () => {
    const saved = {
      clips: [
        { filePath: 'C:\\clips\\a.mp4', trimIn: 2, trimOut: 12, audioOrdinal: 1 },
        { filePath: 'C:\\clips\\b.mp4', trimIn: 0, trimOut: 30, audioOrdinal: 0 }
      ]
    };
    const result = reconcileSavedMerge(saved, [
      freshClip('C:\\clips\\a.mp4', { mediaInfo: { duration: 60, width: 1920, height: 1080, audioTracks: [{ audioOrdinal: 0 }, { audioOrdinal: 1 }] } }),
      freshClip('C:\\clips\\b.mp4')
    ]);
    expect(result.missing).toBe(0);
    expect(result.clips.map(clip => clip.filePath)).toEqual(['C:\\clips\\a.mp4', 'C:\\clips\\b.mp4']);
    expect(result.clips[0].trimIn).toBe(2);
    expect(result.clips[0].trimOut).toBe(12);
    expect(result.clips[0].audioOrdinal).toBe(1);
    expect(result.clips[1].trimIn).toBe(0);
    expect(result.clips[1].trimOut).toBe(30);
  });

  test('leaves out missing files and counts them', () => {
    const result = reconcileSavedMerge({
      clips: [
        { filePath: 'C:\\clips\\a.mp4', trimIn: 0, trimOut: 10 },
        { filePath: 'C:\\clips\\gone.mp4', trimIn: 0, trimOut: 10 }
      ]
    }, [freshClip('C:\\clips\\a.mp4')]);
    expect(result.clips).toHaveLength(1);
    expect(result.missing).toBe(1);
  });

  test('keeps duplicates in order with their own trims', () => {
    const result = reconcileSavedMerge({
      clips: [
        { filePath: 'C:\\clips\\a.mp4', trimIn: 1, trimOut: 5 },
        { filePath: 'C:\\clips\\a.mp4', trimIn: 8, trimOut: 20 }
      ]
    }, [freshClip('C:\\clips\\a.mp4'), freshClip('C:\\clips\\a.mp4')]);
    expect(result.clips.map(clip => [clip.trimIn, clip.trimOut])).toEqual([[1, 5], [8, 20]]);
    expect(result.missing).toBe(0);
  });

  test('clamps a trim to a shorter source', () => {
    const result = reconcileSavedMerge({
      clips: [{ filePath: 'C:\\clips\\a.mp4', trimIn: 10, trimOut: 80 }]
    }, [freshClip('C:\\clips\\a.mp4', { mediaInfo: { duration: 40, width: 1920, height: 1080 } })]);
    expect(result.clips[0].trimIn).toBe(10);
    expect(result.clips[0].trimOut).toBe(40);
  });

  test('keeps cleanup ranges only while they still match the trim bounds', () => {
    const saved = {
      clips: [{
        filePath: 'C:\\clips\\a.mp4',
        trimIn: 1,
        trimOut: 20,
        audioOrdinal: 0,
        deadAirRemoved: true,
        deadAirPaddingSec: 0.08,
        segments: [
          { startSec: 1, endSec: 6, fadeInSec: 0, fadeOutSec: 0.05 },
          { startSec: 9, endSec: 20, fadeInSec: 0.05, fadeOutSec: 0 }
        ]
      }]
    };
    const kept = reconcileSavedMerge(saved, [freshClip('C:\\clips\\a.mp4')]);
    expect(kept.clips[0].deadAirRemoved).toBe(true);
    expect(kept.clips[0].deadAirPaddingSec).toBe(0.08);
    expect(kept.clips[0].segments[0]).toEqual({ startSec: 1, endSec: 6, fadeInSec: 0, fadeOutSec: 0.05 });

    // The stored trim no longer lines up with the stored segments.
    const stale = reconcileSavedMerge({
      clips: [{ ...saved.clips[0], trimIn: 3, trimOut: 20 }]
    }, [freshClip('C:\\clips\\a.mp4')]);
    expect(stale.clips[0].segments).toBeUndefined();
    expect(stale.clips[0].deadAirRemoved).toBeUndefined();
    expect(stale.clips[0].trimIn).toBe(3);
  });

  test('handles null inputs and leaves the fresh clips untouched', () => {
    expect(reconcileSavedMerge(null, null)).toEqual({ clips: [], missing: 0 });
    const fresh = freshClip('C:\\clips\\a.mp4');
    const result = reconcileSavedMerge({ clips: [{ filePath: 'C:\\clips\\a.mp4', trimIn: 1, trimOut: 5 }] }, [fresh]);
    expect(result.clips[0]).not.toBe(fresh);
    expect(fresh.trimIn).toBeUndefined();
  });
});
