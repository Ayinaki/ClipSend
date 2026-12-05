/**
 * @jest-environment jsdom
 */
const { MergePlayer } = require('../../renderer/merge-player.js');

describe('MergePlayer kept ranges', () => {
  const clip = {
    mediaInfo: { duration: 10 },
    trimIn: 2,
    trimOut: 8,
    segments: [{ startSec: 2, endSec: 4 }, { startSec: 6, endSec: 8 }]
  };

  test('uses the cleaned ranges for clip duration and boundaries', () => {
    const fake = Object.assign(Object.create(MergePlayer.prototype), {
      clips: [clip],
      boundaries: [],
      totalDuration: 0
    });
    const duration = fake.getClipDuration(clip);
    expect(duration).toBe(4);
    fake._recalcBoundaries();
    expect(fake.totalDuration).toBe(4);
    expect(fake.boundaries).toEqual([{ start: 0, end: 4 }]);
    expect(MergePlayer.prototype._sourceTimeForLocal.call(fake, 0, 3)).toBe(7);
  });

  test('playback jumps out of a removed gap instead of playing it', () => {
    const fake = Object.assign(Object.create(MergePlayer.prototype), {
      clips: [clip],
      currentClipIndex: 0,
      boundaries: [{ start: 0, end: 4 }],
      totalDuration: 4,
      isPlaying: true,
      video: { currentTime: 4.5, duration: 10 },
      _updateTimecodeDisplay: jest.fn(),
      _scheduleRedraw: jest.fn(),
      _preloadNext: jest.fn(),
      _onTrimOutReached: jest.fn()
    });

    fake._onTimeUpdate();

    expect(fake.video.currentTime).toBe(6);
    expect(fake._onTrimOutReached).not.toHaveBeenCalled();
  });

  test('an ordinary trimmed clip advances at its out-point instead of rewinding', () => {
    const clip = { mediaInfo: { duration: 10 }, trimIn: 2, trimOut: 8 };
    const fake = Object.assign(Object.create(MergePlayer.prototype), {
      clips: [clip],
      currentClipIndex: 0,
      boundaries: [{ start: 0, end: 6 }],
      totalDuration: 6,
      isPlaying: true,
      video: { currentTime: 8, duration: 10 },
      _updateTimecodeDisplay: jest.fn(),
      _scheduleRedraw: jest.fn(),
      _preloadNext: jest.fn(),
      _onTrimOutReached: jest.fn()
    });

    fake._onTimeUpdate();

    expect(fake.video.currentTime).toBe(8);
    expect(fake._onTrimOutReached).toHaveBeenCalledTimes(1);
  });

  test('a new trim clears kept ranges from an earlier dead-air cleanup', () => {
    const clip = {
      mediaInfo: { duration: 10 },
      trimIn: 1,
      trimOut: 9,
      segments: [{ startSec: 2, endSec: 4 }, { startSec: 6, endSec: 8 }],
      deadAirRemoved: true
    };
    const fake = {
      clips: [clip],
      currentClipIndex: 0,
      video: { src: null },
      _recalcBoundaries: jest.fn(),
      _scheduleRedraw: jest.fn()
    };

    MergePlayer.prototype.setTrimForClip.call(fake, 0, 2, 7);

    expect(clip.trimIn).toBe(2);
    expect(clip.trimOut).toBe(7);
    expect(clip.segments).toBeUndefined();
    expect(clip.deadAirRemoved).toBeUndefined();
    expect(fake._recalcBoundaries).toHaveBeenCalled();
  });

  test('a no-op Set In or Set Out keeps the cleaned ranges', () => {
    const clip = {
      mediaInfo: { duration: 10 },
      trimIn: 2,
      trimOut: 8,
      segments: [{ startSec: 2, endSec: 4 }, { startSec: 6, endSec: 8 }],
      deadAirRemoved: true,
      deadAirPaddingSec: 0.12
    };
    const fake = {
      clips: [clip],
      currentClipIndex: 0,
      video: { src: null },
      _recalcBoundaries: jest.fn(),
      _scheduleRedraw: jest.fn()
    };

    MergePlayer.prototype.setTrimForClip.call(fake, 0, 2, 8);

    expect(clip.segments).toHaveLength(2);
    expect(clip.deadAirRemoved).toBe(true);
    expect(clip.deadAirPaddingSec).toBe(0.12);
  });

  test('Reset to the full clip clears cleaned ranges even at the same bounds', () => {
    const clip = {
      mediaInfo: { duration: 10 },
      trimIn: 0,
      trimOut: 10,
      segments: [{ startSec: 2, endSec: 4 }, { startSec: 6, endSec: 8 }],
      deadAirRemoved: true,
      deadAirPaddingSec: 0.12
    };
    const fake = {
      clips: [clip],
      currentClipIndex: 0,
      video: { src: null },
      _recalcBoundaries: jest.fn(),
      _scheduleRedraw: jest.fn()
    };

    MergePlayer.prototype.setTrimForClip.call(fake, 0, 0, 10);

    expect(clip.segments).toBeUndefined();
    expect(clip.deadAirRemoved).toBeUndefined();
    expect(clip.deadAirPaddingSec).toBeUndefined();
  });

  test('a small trim change clears a one-span cleanup', () => {
    const clip = {
      mediaInfo: { duration: 10 },
      trimIn: 2,
      trimOut: 8,
      segments: [{ startSec: 2, endSec: 8 }],
      deadAirRemoved: true,
      deadAirPaddingSec: 0.12
    };
    const fake = {
      clips: [clip],
      currentClipIndex: 0,
      video: { src: null },
      _recalcBoundaries: jest.fn(),
      _scheduleRedraw: jest.fn()
    };

    MergePlayer.prototype.setTrimForClip.call(fake, 0, 2.04, 8);

    expect(clip.segments).toBeUndefined();
    expect(clip.deadAirRemoved).toBeUndefined();
    expect(clip.deadAirPaddingSec).toBeUndefined();
  });
});
