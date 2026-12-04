/**
 * Tests for the file URL builder (renderer/utils/file-url.js).
 *
 * Pure string logic: a local path in, a URL Chromium can load out. This is
 * the guard for the `#` / `%` filename bug the hand-built URLs had.
 */
const { toFileUrl } = require('../../renderer/utils/file-url.js');

describe('toFileUrl', () => {
  test('builds the canonical three-slash form for a Windows drive path', () => {
    expect(toFileUrl('C:\\videos\\clip.mp4')).toBe('file:///C:/videos/clip.mp4');
  });

  test('keeps the drive-letter colon unescaped', () => {
    // `C%3A` is not a drive letter to Chromium; the colon has to survive.
    expect(toFileUrl('D:\\x.mp4')).toBe('file:///D:/x.mp4');
  });

  test('encodes a # so it cannot become a URL fragment', () => {
    // The old hand-built URL turned this into a request for "my" (fragment
    // stripped), so the preview showed nothing for a perfectly legal file.
    expect(toFileUrl('C:\\videos\\my#1.mp4')).toBe('file:///C:/videos/my%231.mp4');
    expect(new URL(toFileUrl('C:\\videos\\my#1.mp4')).pathname).toBe('/C:/videos/my%231.mp4');
  });

  test('encodes a literal % so it is not read as an escape prefix', () => {
    expect(toFileUrl('C:\\videos\\100% done.mp4')).toBe('file:///C:/videos/100%25%20done.mp4');
  });

  test('encodes spaces', () => {
    expect(toFileUrl('C:\\My Videos\\a b.mp4')).toBe('file:///C:/My%20Videos/a%20b.mp4');
  });

  test('accepts forward-slash input unchanged', () => {
    expect(toFileUrl('C:/videos/clip.mp4')).toBe('file:///C:/videos/clip.mp4');
  });

  test('keeps the UNC double-slash prefix', () => {
    expect(toFileUrl('\\\\srv\\share\\a b.mp4')).toBe('file:////srv/share/a%20b.mp4');
  });

  test('handles POSIX paths', () => {
    expect(toFileUrl('/home/me/a b.mp4')).toBe('file:///home/me/a%20b.mp4');
  });

  test('round-trips through the URL parser', () => {
    const url = toFileUrl('C:\\videos\\my #1 100%.mp4');
    expect(decodeURIComponent(new URL(url).pathname)).toBe('/C:/videos/my #1 100%.mp4');
  });

  test('returns an empty string for empty input', () => {
    expect(toFileUrl('')).toBe('');
    expect(toFileUrl(null)).toBe('');
    expect(toFileUrl(undefined)).toBe('');
  });
});
