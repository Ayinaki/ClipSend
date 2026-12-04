const { parseFrameRate, isVariableFrameRate } = require('../main/probe-service');

describe('parseFrameRate', () => {
  test('parses rational rates', () => {
    expect(parseFrameRate('30/1')).toBe(30);
    expect(parseFrameRate('30000/1001')).toBeCloseTo(29.97, 2);
  });

  test('parses decimal rates', () => {
    expect(parseFrameRate('29.97')).toBeCloseTo(29.97, 2);
  });

  test('treats broken values as unknown', () => {
    expect(parseFrameRate('0/0')).toBe(0);
    expect(parseFrameRate('N/A')).toBe(0);
    expect(parseFrameRate('')).toBe(0);
    expect(parseFrameRate(undefined)).toBe(0);
    expect(parseFrameRate('30/0')).toBe(0);
  });
});

describe('isVariableFrameRate', () => {
  test('same rate spelled differently is CFR', () => {
    expect(isVariableFrameRate('30/1', '30/1')).toBe(false);
    expect(isVariableFrameRate('30000/1001', '30000/1001')).toBe(false);
    // The old string comparison flagged this pair; numerically they are equal.
    expect(isVariableFrameRate('29.97', '2997/100')).toBe(false);
  });

  test('a negligible difference is CFR', () => {
    expect(isVariableFrameRate('23976/1000', '24/1')).toBe(false);
  });

  test('a real average/base mismatch is VFR', () => {
    expect(isVariableFrameRate('24/1', '30/1')).toBe(true);
    expect(isVariableFrameRate('60/1', '30/1')).toBe(true);
  });

  test('unknown rates never flag VFR', () => {
    expect(isVariableFrameRate('0/0', '30/1')).toBe(false);
    expect(isVariableFrameRate(undefined, '30/1')).toBe(false);
    expect(isVariableFrameRate('30/1', '0/0')).toBe(false);
  });
});
