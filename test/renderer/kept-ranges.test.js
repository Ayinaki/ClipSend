import { keptRangesForClip, keptDurationForClip, matchesCleanedRangeBounds } from '../../renderer/kept-ranges.js';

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
