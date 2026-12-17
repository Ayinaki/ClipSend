const { normalizeWatermarkText, wrapWatermarkText } = require('../../renderer/utils/watermark-text.js');

describe('text watermark helpers', () => {
  test('normalizes whitespace and rejects blank input', () => {
    expect(normalizeWatermarkText('  @clip   send  ')).toBe('@clip send');
    expect(normalizeWatermarkText('')).toBeNull();
    expect(normalizeWatermarkText('   \t\n ')).toBeNull();
    expect(normalizeWatermarkText(null)).toBeNull();
    expect(normalizeWatermarkText(42)).toBeNull();
  });

  test('caps the handle at 40 characters', () => {
    expect(normalizeWatermarkText('a'.repeat(60))).toBe('a'.repeat(40));
  });

  test('wraps at words and hard-splits a long token', () => {
    expect(wrapWatermarkText('@handle')).toEqual(['@handle']);
    expect(wrapWatermarkText('my long channel name')).toEqual(['my long channel', 'name']);
    expect(wrapWatermarkText('abcdefghijklmnopqrstuvwxyz', 10)).toEqual(['abcdefghij', 'klmnopqrst', 'uvwxyz']);
    expect(wrapWatermarkText('')).toEqual([]);
  });

  test('keeps every character when a 40-character handle runs past three lines', () => {
    const handle = normalizeWatermarkText('abcdefghijklmnopqrst uvwxyzabcdefghijklm');
    expect(handle).toHaveLength(40);
    const lines = wrapWatermarkText(handle);
    expect(lines.length).toBeLessThanOrEqual(3);
    expect(lines.join('').replace(/\s/g, '')).toBe(handle.replace(/\s/g, ''));
  });
});
