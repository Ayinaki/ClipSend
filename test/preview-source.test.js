const { needsPreviewRemux } = require('../renderer/utils/preview-source.js');

describe('needsPreviewRemux', () => {
  test('a single-audio MP4 plays as it is', () => {
    expect(needsPreviewRemux({
      filePath: 'D:\\vods\\ten hours.mp4',
      audioTracks: [{ audioOrdinal: 0 }]
    })).toBe(false);
  });

  test('an MP4 with no audio track plays as it is', () => {
    expect(needsPreviewRemux({ filePath: 'clip.mp4', audioTracks: [] })).toBe(false);
    expect(needsPreviewRemux({ filePath: 'clip.mp4' })).toBe(false);
  });

  test('WebM and .m4v are directly playable too', () => {
    expect(needsPreviewRemux({ filePath: 'clip.webm', audioTracks: [{ audioOrdinal: 0 }] })).toBe(false);
    expect(needsPreviewRemux({ filePath: 'clip.M4V', audioTracks: [{ audioOrdinal: 0 }] })).toBe(false);
  });

  test('a second audio track needs the remux, because Chromium plays only the first', () => {
    expect(needsPreviewRemux({
      filePath: 'clip.mp4',
      audioTracks: [{ audioOrdinal: 0 }, { audioOrdinal: 1 }]
    })).toBe(true);
  });

  test('a container Chromium cannot open needs the remux', () => {
    expect(needsPreviewRemux({ filePath: 'clip.mkv', audioTracks: [{ audioOrdinal: 0 }] })).toBe(true);
    expect(needsPreviewRemux({ filePath: 'clip.avi', audioTracks: [] })).toBe(true);
    expect(needsPreviewRemux({ filePath: 'no-extension', audioTracks: [] })).toBe(true);
    expect(needsPreviewRemux({})).toBe(true);
  });
});
