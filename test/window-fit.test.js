const {
  DESIGN_SIZE,
  WINDOW_MARGIN,
  computeWindowFit,
  clampWindowPosition
} = require('../main/window-fit');

describe('computeWindowFit', () => {
  test('keeps the 1500x800 design at full size on a 1080p work area', () => {
    expect(computeWindowFit({ width: 1920, height: 1040 })).toEqual({
      scale: 1,
      width: 1500,
      height: 800
    });
  });

  test('shrinks to fit a 1366x768 work area with a margin', () => {
    const fit = computeWindowFit({ width: 1366, height: 728 });
    expect(fit.scale).toBeCloseTo(0.87, 3);
    expect(fit.width).toBe(1305);
    expect(fit.height).toBe(696);
    expect(fit.width).toBeLessThanOrEqual(1366 - WINDOW_MARGIN * 2 + 1);
    expect(fit.height).toBeLessThanOrEqual(728 - WINDOW_MARGIN * 2 + 1);
  });

  test('shrinks for a 150%-scaled 1080p desktop', () => {
    const fit = computeWindowFit({ width: 1280, height: 680 });
    expect(fit.scale).toBeCloseTo(0.81, 3);
    expect(fit.width).toBe(1215);
    expect(fit.height).toBe(648);
    expect(fit.width / fit.scale).toBeGreaterThanOrEqual(DESIGN_SIZE.width);
    expect(fit.height / fit.scale).toBeGreaterThanOrEqual(DESIGN_SIZE.height);
  });

  test('still fits a 200%-scaled 1080p desktop', () => {
    const fit = computeWindowFit({ width: 960, height: 520 });
    expect(fit).toEqual({ scale: 0.61, width: 915, height: 488 });
  });

  test('never scales above 1 on a large display', () => {
    const fit = computeWindowFit({ width: 3840, height: 2080 });
    expect(fit).toEqual({ scale: 1, width: 1500, height: 800 });
  });

  test('respects a custom design size and margin', () => {
    const fit = computeWindowFit({ width: 1000, height: 700 }, { width: 1000, height: 500 }, 10);
    expect(fit).toEqual({ scale: 0.98, width: 980, height: 490 });
  });

  test('falls back to the design size when work-area data is missing', () => {
    expect(computeWindowFit(null)).toEqual({ scale: 1, width: 1500, height: 800 });
  });

  test('handles a work area smaller than the design without dividing by zero', () => {
    const fit = computeWindowFit({ width: 320, height: 240 }, DESIGN_SIZE, 4);
    expect(fit.scale).toBeGreaterThan(0);
    expect(fit.width).toBeGreaterThan(0);
    expect(fit.height).toBeGreaterThan(0);
  });
});

describe('clampWindowPosition', () => {
  const primary = { x: 0, y: 0, width: 1920, height: 1040 };
  const size = { width: 1500, height: 800 };

  test('leaves an in-bounds position alone', () => {
    expect(clampWindowPosition({ x: 100, y: 80 }, size, primary)).toEqual({ x: 100, y: 80 });
  });

  test('pushes an off-screen position back inside the work area', () => {
    expect(clampWindowPosition({ x: -500, y: -200 }, size, primary)).toEqual({ x: 0, y: 0 });
    expect(clampWindowPosition({ x: 1900, y: 1000 }, size, primary)).toEqual({ x: 420, y: 240 });
  });

  test('handles a monitor to the left of the primary display', () => {
    const left = { x: -1920, y: 0, width: 1920, height: 1040 };
    expect(clampWindowPosition({ x: -2500, y: 50 }, size, left)).toEqual({ x: -1920, y: 50 });
    expect(clampWindowPosition({ x: -100, y: 50 }, size, left)).toEqual({ x: -1500, y: 50 });
  });

  test('pins to the top-left when the window is larger than the work area', () => {
    const tiny = { x: 0, y: 0, width: 800, height: 600 };
    expect(clampWindowPosition({ x: 100, y: 100 }, { width: 1500, height: 800 }, tiny)).toEqual({ x: 0, y: 0 });
  });

  test('returns an empty position for unusable input', () => {
    expect(clampWindowPosition(null, size, primary)).toEqual({});
    expect(clampWindowPosition({ x: NaN, y: 0 }, size, primary)).toEqual({});
    expect(clampWindowPosition({ x: 0, y: 0 }, size, null)).toEqual({});
  });
});
