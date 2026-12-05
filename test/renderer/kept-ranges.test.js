import {
  keptRangesForClip,
  keptDurationForClip,
  matchesCleanedRangeBounds,
  cleanupSegmentsWithEdgeFades,
  cleanupEdgeFadeSec,
  cleanupSegmentEdgeFades
} from '../../renderer/kept-ranges.js';

describe('keptRangesForClip', () => {
  test('returns the single trim window when the clip was not cleaned', () => {
    const clip = { trimIn: 2, trimOut: 8, mediaInfo: { duration: 10 } };
    expect(keptRangesForClip(clip)).toEqual([{ startSec: 2, endSec: 8 }]);
    expect(keptDurationForClip(clip)).toBe(6);
  });

  test('clips cleaned ranges to the current trim and ignores empty spans', () => {
    const clip = {
      trimIn: 1,
      trimOut: 9,
      mediaInfo: { duration: 10 },
      segments: [
        { startSec: 0, endSec: 3 },
        { startSec: 4, endSec: 6 },
        { startSec: 7, endSec: 12 }
      ]
    };
    expect(keptRangesForClip(clip, 2, 8)).toEqual([
      { startSec: 2, endSec: 3 },
      { startSec: 4, endSec: 6 },
      { startSec: 7, endSec: 8 }
    ]);
    expect(keptDurationForClip(clip, 2, 8)).toBe(4);
  });

  test('falls back to the trim window when cleaning leaves one usable range', () => {
    const clip = {
      trimIn: 1,
      trimOut: 9,
      mediaInfo: { duration: 10 },
      segments: [{ startSec: 0, endSec: 3 }, { startSec: 4, endSec: 6 }]
    };
    expect(keptRangesForClip(clip, 5, 9)).toEqual([{ startSec: 5, endSec: 9 }]);
  });

  test('reversed or invalid bounds never produce a negative duration', () => {
    const clip = { trimIn: 8, trimOut: 2, mediaInfo: { duration: 10 } };
    expect(keptRangesForClip(clip)).toEqual([{ startSec: 8, endSec: 8 }]);
    expect(keptDurationForClip(clip)).toBe(0);
  });

  test('a 40 ms handle move no longer matches the cleaned bounds', () => {
    const clip = {
      segments: [{ startSec: 2, endSec: 4 }, { startSec: 6, endSec: 8 }]
    };
    expect(matchesCleanedRangeBounds(clip, 2, 8)).toBe(true);
    expect(matchesCleanedRangeBounds(clip, 2.04, 8)).toBe(false);
    expect(matchesCleanedRangeBounds(clip, 2, 7.96)).toBe(false);
  });

  test('one kept span is still invalidated by a handle move', () => {
    const clip = { segments: [{ startSec: 2, endSec: 8 }] };
    expect(matchesCleanedRangeBounds(clip, 2, 8)).toBe(true);
    expect(matchesCleanedRangeBounds(clip, 2.04, 8)).toBe(false);
  });
});

describe('cleanupSegmentsWithEdgeFades', () => {
  test('keeps the fade off an edge where speech starts at the clip boundary', () => {
    const segments = cleanupSegmentsWithEdgeFades({
      segments: [{ startSec: 0, endSec: 5.08 }],
      gaps: [{ startSec: 5, endSec: 7 }],
      paddingSec: 0.08
    });
    expect(segments).toEqual([{ startSec: 0, endSec: 5.08, fadeInSec: 0, fadeOutSec: 0.08 }]);
  });

  test('keeps the fade off a trailing edge where speech runs to the cut', () => {
    const segments = cleanupSegmentsWithEdgeFades({
      segments: [{ startSec: 1.92, endSec: 7 }],
      gaps: [{ startSec: 0, endSec: 2 }],
      paddingSec: 0.08
    });
    expect(segments).toEqual([{ startSec: 1.92, endSec: 7, fadeInSec: 0.08, fadeOutSec: 0 }]);
  });

  test('fades both edges of a span that kept room tone on both sides', () => {
    const segments = cleanupSegmentsWithEdgeFades({
      segments: [{ startSec: 1.92, endSec: 5.08 }],
      gaps: [{ startSec: 0, endSec: 2 }, { startSec: 5, endSec: 7 }],
      paddingSec: 0.08
    });
    expect(segments).toEqual([{ startSec: 1.92, endSec: 5.08, fadeInSec: 0.08, fadeOutSec: 0.08 }]);
  });

  test('leaves ranges untouched when no padding was kept', () => {
    const segments = cleanupSegmentsWithEdgeFades({
      segments: [{ startSec: 2, endSec: 5 }],
      gaps: [{ startSec: 1, endSec: 2 }, { startSec: 5, endSec: 6 }],
      paddingSec: 0
    });
    expect(segments).toEqual([{ startSec: 2, endSec: 5 }]);
  });
});

describe('cleanup edge fade lengths', () => {
  test('caps every cleanup ramp at 60 ms', () => {
    expect(cleanupEdgeFadeSec(0.08)).toBe(0.06);
    expect(cleanupEdgeFadeSec(0.25)).toBe(0.06);
    expect(cleanupEdgeFadeSec(0)).toBe(0);
    expect(cleanupEdgeFadeSec(null)).toBe(0);
  });

  test('uses each edge length but never exceeds the shared cap', () => {
    expect(cleanupSegmentEdgeFades({ fadeInSec: 0, fadeOutSec: 0.08 }, 0.08))
      .toEqual({ inSec: 0, outSec: 0.06 });
    expect(cleanupSegmentEdgeFades({ fadeInSec: 0.02, fadeOutSec: 0.25 }, 0.25))
      .toEqual({ inSec: 0.02, outSec: 0.06 });
  });

  test('falls back to both edges and ignores stale fields without padding', () => {
    expect(cleanupSegmentEdgeFades({}, 0.08)).toEqual({ inSec: 0.06, outSec: 0.06 });
    expect(cleanupSegmentEdgeFades({ fadeInSec: 0.06, fadeOutSec: 0.06 }, null))
      .toEqual({ inSec: 0, outSec: 0 });
  });
});
