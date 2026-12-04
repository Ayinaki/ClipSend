const { toInt16Samples } = require('../main/pcm');

describe('toInt16Samples', () => {
  test('reads an aligned buffer without copying', () => {
    const buf = Buffer.alloc(4);
    buf.writeInt16LE(1000, 0);
    buf.writeInt16LE(-1000, 2);
    const samples = toInt16Samples(buf);
    expect(Array.from(samples)).toEqual([1000, -1000]);
  });

  test('handles an unaligned byteOffset instead of throwing', () => {
    // A one-byte slice is exactly what Buffer.concat/subarray can produce.
    const source = Buffer.alloc(6);
    source.writeInt16LE(1, 0);
    source.writeInt16LE(2, 2);
    source.writeInt16LE(3, 4);
    const unaligned = source.subarray(1, 5); // 2 samples, offset 1
    expect(() => new Int16Array(unaligned.buffer, unaligned.byteOffset, 2)).toThrow();
    expect(Array.from(toInt16Samples(unaligned))).toEqual([512, 768]);
  });

  test('ignores a trailing odd byte', () => {
    const buf = Buffer.alloc(3);
    buf.writeInt16LE(7, 0);
    buf[2] = 0xff;
    expect(Array.from(toInt16Samples(buf))).toEqual([7]);
  });

  test('returns an empty array for empty input', () => {
    expect(toInt16Samples(Buffer.alloc(0))).toHaveLength(0);
    expect(toInt16Samples(Buffer.alloc(1))).toHaveLength(0);
  });
});
