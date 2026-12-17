const { sanitizeMergeSession, MAX_SESSION_CLIPS } = require('../main/merge-session');

function validSession(overrides = {}) {
  return {
    clips: [
      { filePath: 'C:\\clips\\a.mp4', trimIn: 1, trimOut: 12.5, audioOrdinal: 1 },
      {
        filePath: 'C:\\clips\\b.mkv',
        trimIn: 0,
        trimOut: 30,
        audioOrdinal: 0,
        segments: [{ startSec: 0, endSec: 10, fadeOutSec: 0.05 }, { startSec: 12, endSec: 30 }],
        deadAirRemoved: true,
        deadAirPaddingSec: 0.08
      }
    ],
    currentClipIndex: 1,
    exportSettings: {
      presetId: 'discord-nitro-basic',
      format: 'webm',
      resolution: '1280x720',
      speed: 1.5,
      customSize: 25
    },
    ...overrides
  };
}

describe('sanitizeMergeSession', () => {
  test('keeps a valid session and strips unknown fields', () => {
    const session = validSession();
    session.clips[0].thumbnailPath = 'C:\\temp\\thumb.jpg';
    session.clips[0].mediaInfo = { duration: 60 };
    session.extra = 'drop me';
    session.exportSettings.unknown = true;

    const clean = sanitizeMergeSession(session);
    expect(clean).toEqual({
      version: 1,
      clips: [
        { filePath: 'C:\\clips\\a.mp4', trimIn: 1, trimOut: 12.5, audioOrdinal: 1 },
        {
          filePath: 'C:\\clips\\b.mkv',
          trimIn: 0,
          trimOut: 30,
          audioOrdinal: 0,
          segments: [{ startSec: 0, endSec: 10, fadeOutSec: 0.05 }, { startSec: 12, endSec: 30 }],
          deadAirRemoved: true,
          deadAirPaddingSec: 0.08
        }
      ],
      currentClipIndex: 1,
      exportSettings: {
        presetId: 'discord-nitro-basic',
        format: 'webm',
        resolution: '1280x720',
        speed: 1.5,
        customSize: 25
      }
    });
  });

  test('rejects a non-object, empty list, or oversized list', () => {
    expect(sanitizeMergeSession(null)).toBeNull();
    expect(sanitizeMergeSession([])).toBeNull();
    expect(sanitizeMergeSession({ clips: [] })).toBeNull();
    expect(sanitizeMergeSession({ clips: new Array(MAX_SESSION_CLIPS + 1).fill({}) })).toBeNull();
  });

  test('drops invalid clips and refuses a session with none left', () => {
    const badClips = [
      { filePath: 'relative.mp4', trimIn: 0, trimOut: 5 },
      { filePath: 'C:\\clips\\note.txt', trimIn: 0, trimOut: 5 },
      { filePath: 'C:\\clips\\a.mp4', trimIn: -1, trimOut: 5 },
      { filePath: 'C:\\clips\\a.mp4', trimIn: 6, trimOut: 5 },
      null
    ];
    expect(sanitizeMergeSession({ clips: badClips })).toBeNull();

    const mixed = sanitizeMergeSession({
      clips: [badClips[0], { filePath: 'C:\\clips\\a.mp4', trimIn: 0, trimOut: 5, audioOrdinal: 'bad' }]
    });
    expect(mixed.clips).toEqual([{ filePath: 'C:\\clips\\a.mp4', trimIn: 0, trimOut: 5, audioOrdinal: 0 }]);
  });

  test('clamps the current clip index and validates export settings', () => {
    const clean = sanitizeMergeSession({
      clips: [{ filePath: 'C:\\clips\\a.mp4', trimIn: 0, trimOut: 5 }],
      currentClipIndex: 7,
      exportSettings: { presetId: '', format: 'avi', resolution: 'wide', speed: 9, customSize: 0 }
    });
    expect(clean.currentClipIndex).toBe(0);
    expect(clean.exportSettings).toBeUndefined();
  });

  test('drops cleanup ranges that do not sit inside the trim window', () => {
    const clean = sanitizeMergeSession({
      clips: [{
        filePath: 'C:\\clips\\a.mp4',
        trimIn: 5,
        trimOut: 10,
        segments: [{ startSec: 0, endSec: 4 }, { startSec: 6, endSec: 10 }],
        deadAirRemoved: true
      }]
    });
    expect(clean.clips[0].segments).toBeUndefined();
    expect(clean.clips[0].deadAirRemoved).toBeUndefined();
  });

  test('accepts a merge longer than 100 clips inside the size cap', () => {
    const clips = Array.from({ length: 150 }, () => ({ filePath: 'C:\\clips\\a.mp4', trimIn: 0, trimOut: 5 }));
    const clean = sanitizeMergeSession({ clips });
    expect(clean.clips).toHaveLength(150);
  });

  test('caps the serialized session size', () => {
    const longPath = 'C:\\clips\\' + 'a'.repeat(4000) + '.mp4';
    const clips = Array.from({ length: 100 }, () => ({ filePath: longPath, trimIn: 0, trimOut: 5 }));
    expect(sanitizeMergeSession({ clips })).toBeNull();
  });
});
