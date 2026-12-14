const { formatClock, estimateOutputSeconds, parseSpeed } = require('../../renderer/timelapse.js');

describe('formatClock', () => {
  test('shows minutes and seconds under an hour', () => {
    expect(formatClock(0)).toBe('0:00');
    expect(formatClock(61)).toBe('1:01');
  });

  test('shows hours once the length reaches one', () => {
    expect(formatClock(3600)).toBe('1:00:00');
    expect(formatClock(3671)).toBe('1:01:11');
  });

  test('shows a ten hour recording as hours', () => {
    expect(formatClock(36000)).toBe('10:00:00');
  });

  test('treats negative and unusable values as zero', () => {
    expect(formatClock(-5)).toBe('0:00');
    expect(formatClock(NaN)).toBe('0:00');
    expect(formatClock(undefined)).toBe('0:00');
  });
});

describe('estimateOutputSeconds', () => {
  test('divides the source length by the speed', () => {
    expect(estimateOutputSeconds(36000, 60)).toBe(600);
    expect(estimateOutputSeconds(36000, 10)).toBe(3600);
  });

  test('refuses a source with no usable length', () => {
    expect(estimateOutputSeconds(0, 60)).toBeNull();
    expect(estimateOutputSeconds(-1, 60)).toBeNull();
    expect(estimateOutputSeconds(NaN, 60)).toBeNull();
  });

  test('refuses a speed below the minimum', () => {
    expect(estimateOutputSeconds(36000, 1)).toBeNull();
  });
});

describe('parseSpeed', () => {
  test('accepts whole numbers in range', () => {
    expect(parseSpeed(60)).toBe(60);
    expect(parseSpeed('30')).toBe(30);
  });

  test('rounds a fraction to the nearest whole speed', () => {
    expect(parseSpeed(2.4)).toBe(2);
  });

  test('refuses values outside the range or not a number', () => {
    expect(parseSpeed(1)).toBeNull();
    expect(parseSpeed(1001)).toBeNull();
    expect(parseSpeed('')).toBeNull();
    expect(parseSpeed('abc')).toBeNull();
  });
});
