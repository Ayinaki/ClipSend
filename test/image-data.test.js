const { decodePngBase64 } = require('../main/image-data');

const PNG_HEADER = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

describe('decodePngBase64', () => {
  test('accepts a base64 PNG', () => {
    const result = decodePngBase64(PNG_HEADER.toString('base64'));
    expect(result.success).toBe(true);
    expect(result.data.equals(PNG_HEADER)).toBe(true);
  });

  test('rejects empty input and non-strings', () => {
    expect(decodePngBase64('')).toMatchObject({ success: false });
    expect(decodePngBase64(null)).toMatchObject({ success: false });
  });

  test('rejects non-PNG bytes', () => {
    const result = decodePngBase64(Buffer.from('not a png').toString('base64'));
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/PNG/);
  });

  test('rejects oversized data before decoding', () => {
    const huge = 'A'.repeat(20 * 1024 * 1024);
    const result = decodePngBase64(huge);
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/too large/i);
  });

  test('rejects a PNG over the byte cap', () => {
    const png = Buffer.concat([PNG_HEADER, Buffer.alloc(64)]);
    const result = decodePngBase64(png.toString('base64'), 32);
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/too large/i);
  });
});
