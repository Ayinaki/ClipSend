const { formatTimecode, parseTimecode } = require('../../renderer/utils/timecode.js');

describe('formatTimecode', () => {
  test('pads the frame field to the widest frame for the clip rate', () => {
    // 120 fps clips reach frame 119, so every readout carries three digits.
    expect(formatTimecode(0, 120)).toBe('00:00:00:000');
    expect(formatTimecode(0.1, 120)).toBe('00:00:00:012');
    expect(formatTimecode(0.84, 120)).toBe('00:00:00:100');
    expect(formatTimecode(0.99, 120)).toBe('00:00:00:118');
  });

  test('keeps the timecode width fixed for the whole clip at any frame rate', () => {
    const samples = [0, 0.008, 0.1, 0.5, 0.84, 0.9, 0.99, 1.2, 59.99, 3599.99];
    for (const fps of [23.976, 24, 29.97, 30, 50, 59.94, 60, 100, 120, 144, 240]) {
      const widths = samples.map(t => formatTimecode(t, fps).length);
      expect(new Set(widths).size).toBe(1);
    }
  });

  test('never prints a frame number equal to the rate', () => {
    for (const fps of [23.976, 29.97, 59.94, 120, 144, 240]) {
      for (const seconds of [0.9999, 1.9999, 59.9999, 3599.9999]) {
        const frames = Number(formatTimecode(seconds, fps).split(':')[3]);
        expect(frames).toBeLessThan(fps);
      }
    }
  });

  test('keeps the usual two-digit readout at common and low rates', () => {
    expect(formatTimecode(1.5, 30)).toBe('00:00:01:15');
    expect(formatTimecode(1.5, 60)).toBe('00:00:01:30');
    expect(formatTimecode(0, 23.976)).toBe('00:00:00:00');
    expect(formatTimecode(59.99, 60)).toBe('00:00:59:59');
    expect(formatTimecode(0.5, 1)).toBe('00:00:00:00');
    expect(formatTimecode(0.5, 5)).toBe('00:00:00:02');
    expect(formatTimecode(0.9, 10)).toBe('00:00:00:09');
  });

  test('adds the third frame digit only above 99 fps', () => {
    expect(formatTimecode(0.999, 100)).toBe('00:00:00:99');
    expect(formatTimecode(0.999, 100.5)).toBe('00:00:00:100');
    expect(formatTimecode(0, 100.5).length).toBe(12);
  });

  test('round-trips through parseTimecode', () => {
    expect(parseTimecode(formatTimecode(75.5, 30), 30)).toBeCloseTo(75.5, 5);
    expect(parseTimecode(formatTimecode(75.5, 120), 120)).toBeCloseTo(75.5, 5);
  });
});
