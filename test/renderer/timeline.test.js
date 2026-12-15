/**
 * @jest-environment jsdom
 *
 * Unit tests for the Timeline's zoom/view mapping: zooming narrows the visible
 * window, anchors on the cursor/playhead time, clamps to the clip, and emits
 * zoom-change callbacks (driving the % readout).
 */
const { Timeline } = require('../../renderer/timeline.js');

function makeFakeCtx() {
  return new Proxy({}, {
    get(target, prop) {
      if (prop === 'canvas') return target.canvas;
      if (typeof prop === 'string' && !(prop in target)) {
        target[prop] = () => {};
      }
      return target[prop];
    },
    set(target, prop, value) {
      target[prop] = value;
      return true;
    }
  });
}

function setup() {
  const container = document.createElement('div');
  container.style.width = '900px';
  const canvas = document.createElement('canvas');
  canvas.getBoundingClientRect = () => ({ left: 0, top: 0, width: 900, height: 76 });
  container.appendChild(canvas);
  document.body.appendChild(container);

  const onZoomChange = jest.fn();
  const timeline = new Timeline(canvas, { onZoomChange });
  timeline.setDuration(240); // 4-minute clip
  return { timeline, onZoomChange };
}

describe('Timeline waveform timing', () => {
  beforeAll(() => {
    window.HTMLCanvasElement.prototype.getContext = () => makeFakeCtx();
  });

  test('does not show a timed waveform until a duration is known', () => {
    const { timeline } = setup();
    timeline.setDuration(0);
    timeline.setWaveformData(new Float32Array(100).fill(0.5), {
      startSec: 0,
      durationSec: 5
    });
    expect(timeline.waveformPeaks).toBeNull();

    timeline.setDuration(10);
    expect(timeline.waveformPeaks[49]).toBe(0.5);
    expect(timeline.waveformPeaks[50]).toBe(0);
  });

  test('re-places a late waveform when the timeline duration changes', () => {
    const { timeline } = setup();
    timeline.setDuration(10);
    timeline.setWaveformData(new Float32Array(100).fill(0.5), {
      startSec: 2,
      durationSec: 5
    });
    expect(timeline.waveformPeaks[19]).toBe(0);
    expect(timeline.waveformPeaks[20]).toBe(0.5);
    expect(timeline.waveformPeaks[69]).toBe(0.5);
    expect(timeline.waveformPeaks[70]).toBe(0);

    timeline.setDuration(20);
    expect(timeline.waveformPeaks[9]).toBe(0);
    expect(timeline.waveformPeaks[10]).toBe(0.5);
    expect(timeline.waveformPeaks[34]).toBe(0.5);
    expect(timeline.waveformPeaks[35]).toBe(0);
  });
});

describe('Timeline zoom', () => {
  beforeAll(() => {
    // jsdom has no rAF by default; Timeline's resize path schedules redraws.
    if (typeof window.requestAnimationFrame !== 'function') {
      window.requestAnimationFrame = (cb) => setTimeout(() => cb(Date.now()), 0);
      window.cancelAnimationFrame = (id) => clearTimeout(id);
    }
    // jsdom returns null from getContext; stub the prototype so both the
    // timeline canvas and the internal stripe-pattern canvas draw harmlessly.
    window.HTMLCanvasElement.prototype.getContext = () => makeFakeCtx();
  });

  test('starts at 100% with the whole clip mapped across the track', () => {
    const { timeline } = setup();
    expect(timeline.zoom).toBe(1);
    expect(timeline._secondsToX(0)).toBeCloseTo(timeline._trackLeft);
    expect(timeline._secondsToX(240)).toBeCloseTo(timeline._trackRight);
    expect(timeline._xToSeconds(timeline._trackLeft)).toBeCloseTo(0);
    expect(timeline._xToSeconds(timeline._trackRight)).toBeCloseTo(240);
  });

  test('zooming narrows the window and anchors on the given time', () => {
    const { timeline, onZoomChange } = setup();
    timeline.setZoom(4, 120); // 4x zoom anchored at the middle
    expect(timeline.zoom).toBe(4);
    expect(onZoomChange).toHaveBeenLastCalledWith(400);
    expect(timeline._viewSpan).toBeCloseTo(60); // 240 / 4
    // The anchor (120s) stays at the track center
    expect(timeline._secondsToX(120)).toBeCloseTo((timeline._trackLeft + timeline._trackRight) / 2);
    // Round-trip mapping is consistent
    const t = timeline._xToSeconds(timeline._trackLeft + timeline._trackWidth * 0.25);
    expect(timeline._secondsToX(t)).toBeCloseTo(timeline._trackLeft + timeline._trackWidth * 0.25, 5);
  });

  test('zoom clamps at 1x and the view never leaves the clip', () => {
    const { timeline } = setup();
    timeline.setZoom(0.5, 0); // below the floor -> clamps to 1x
    expect(timeline.zoom).toBe(1);
    timeline.setZoom(32, 239); // deep zoom anchored near the very end
    expect(timeline._viewStart).toBeGreaterThanOrEqual(0);
    expect(timeline._viewStart + timeline._viewSpan).toBeLessThanOrEqual(240);
  });

  test('resetView restores 100% and emits the readout', () => {
    const { timeline, onZoomChange } = setup();
    timeline.setZoom(8, 100);
    timeline.resetView();
    expect(timeline.zoom).toBe(1);
    expect(onZoomChange).toHaveBeenLastCalledWith(100);
  });

  test('setDuration resets zoom for a new clip', () => {
    const { timeline, onZoomChange } = setup();
    timeline.setZoom(16, 60);
    timeline.setDuration(120);
    expect(timeline.zoom).toBe(1);
    expect(timeline._viewSpan).toBeCloseTo(120);
    expect(onZoomChange).toHaveBeenLastCalledWith(100);
  });
});

describe('Timeline segments from ranges', () => {
  beforeAll(() => {
    if (typeof window.requestAnimationFrame !== 'function') {
      window.requestAnimationFrame = (cb) => setTimeout(() => cb(Date.now()), 0);
      window.cancelAnimationFrame = (id) => clearTimeout(id);
    }
    window.HTMLCanvasElement.prototype.getContext = () => makeFakeCtx();
  });

  test('replaces the edit with sorted, uniquely identified multi-trim segments', () => {
    const { timeline } = setup();
    const applied = timeline.setSegmentsFromRanges([
      { startSec: 30, endSec: 40 },
      { startSec: 10, endSec: 20 }
    ]);

    expect(applied).toBe(true);
    expect(timeline.isMultiTrim).toBe(true);
    expect(timeline.getSegments()).toEqual([
      { id: expect.any(Number), in: 10, out: 20, color: '#2ba87e' },
      { id: expect.any(Number), in: 30, out: 40, color: '#8fe0bf' }
    ]);
    expect(timeline.getSegments()[0].id).not.toBe(timeline.getSegments()[1].id);
    expect(timeline.activeSegmentId).toBe(timeline.getSegments()[0].id);
    expect(timeline.playhead).toBe(10);
  });

  test('keeps the per-edge cleanup fades with the segment', () => {
    const { timeline } = setup();
    timeline.setSegmentsFromRanges([
      { startSec: 1.92, endSec: 5.08, fadeInSec: 0.08, fadeOutSec: 0.08 }
    ], 0.08);

    expect(timeline.getSegments()).toEqual([
      expect.objectContaining({ in: 1.92, out: 5.08, fadeInSec: 0.08, fadeOutSec: 0.08 })
    ]);
  });

  test('drops stale edge fades when a handle move invalidates cleanup', () => {
    const { timeline } = setup();
    timeline.setSegmentsFromRanges([
      { startSec: 1.92, endSec: 5.08, fadeInSec: 0.08, fadeOutSec: 0.08 }
    ], 0.08);

    timeline.setTrimIn(2);
    const [segment] = timeline.getSegments();
    expect(timeline.deadAirPaddingSec).toBeNull();
    expect(segment).not.toHaveProperty('fadeInSec');
    expect(segment).not.toHaveProperty('fadeOutSec');
  });

  test('drops edge fades when multi-trim is turned off or undo has no padding', () => {
    const { timeline } = setup();
    timeline.setSegmentsFromRanges([
      { startSec: 1.92, endSec: 5.08, fadeInSec: 0.08, fadeOutSec: 0.08 }
    ], 0.08);
    timeline.setMultiTrim(false);
    expect(timeline.getSegments()[0]).not.toHaveProperty('fadeInSec');

    timeline.setSegmentsFromRanges([
      { startSec: 1.92, endSec: 5.08, fadeInSec: 0.08, fadeOutSec: 0.08 }
    ], 0.08);
    timeline.restoreState({ segments: timeline.getSegments(), multiTrim: true, deadAirPaddingSec: null });
    expect(timeline.deadAirPaddingSec).toBeNull();
    expect(timeline.getSegments()[0]).not.toHaveProperty('fadeOutSec');
  });

  test('remembers the padding that shaped the ranges and restores it with undo', () => {
    const { timeline } = setup();
    timeline.setSegmentsFromRanges([{ startSec: 2, endSec: 5 }, { startSec: 7, endSec: 9 }], 0.12);
    expect(timeline.deadAirPaddingSec).toBe(0.12);

    const segments = timeline.getSegments();
    timeline.restoreState({ segments, multiTrim: true, deadAirPaddingSec: 0.08 });
    expect(timeline.deadAirPaddingSec).toBe(0.08);

    timeline.setMultiTrim(false);
    expect(timeline.deadAirPaddingSec).toBeNull();
  });

  test('a manual trim change drops the cleanup padding', () => {
    const { timeline } = setup();
    timeline.setSegmentsFromRanges([{ startSec: 2, endSec: 5 }, { startSec: 7, endSec: 9 }], 0.12);
    timeline.setTrimIn(3);
    expect(timeline.deadAirPaddingSec).toBeNull();

    timeline.setSegmentsFromRanges([{ startSec: 2, endSec: 5 }, { startSec: 7, endSec: 9 }], 0.12);
    timeline.setTrimOut(8);
    expect(timeline.deadAirPaddingSec).toBeNull();
  });

  test('clamps ranges to the clip and rejects empty or sub-0.2s spans', () => {
    const { timeline } = setup();

    expect(timeline.setSegmentsFromRanges([])).toBe(false);
    expect(timeline.setSegmentsFromRanges([{ startSec: 5, endSec: 5.1 }])).toBe(false);
    expect(timeline.isMultiTrim).toBe(false);

    const applied = timeline.setSegmentsFromRanges([
      { startSec: -10, endSec: 2 },
      { startSec: 239, endSec: 999 }
    ]);
    expect(applied).toBe(true);
    expect(timeline.getSegments().map(s => [s.in, s.out])).toEqual([[0, 2], [239, 240]]);
  });
});

describe('Timeline theme awareness', () => {
  test('resolves light/dark colors and maps the segment palette at draw time', () => {
    const { timeline } = setup();
    // Default (no data-theme): the dark palette.
    expect(timeline._themeColor('bg')).toBe('#1a1a1a');
    expect(timeline._segmentColor('#8fe0bf')).toBe('#8fe0bf');

    document.documentElement.dataset.theme = 'light';
    expect(timeline._themeColor('bg')).toBe('#ececec');
    expect(timeline._themeColor('playhead')).toBe('#1a1a1a');
    expect(timeline._themeColor('waveformDim')).toBe('rgba(255, 255, 255, 0.72)');
    expect(timeline._themeColor('waveformBright')).toBe('rgba(0, 0, 0, 0.85)');
    expect(timeline._themeColor('deadAirFill')).toBe('rgba(211, 47, 47, 0.32)');
    expect(timeline._themeColor('deadAirStroke')).toBe('#b71c1c');
    // Light-mint palette entries swap for deeper teals on the light track.
    expect(timeline._segmentColor('#8fe0bf')).toBe('#2ba87e');
    expect(timeline._segmentColor('#c4f2e0')).toBe('#3aa67f');
    // Unknown colors pass through untouched.
    expect(timeline._segmentColor('#123456')).toBe('#123456');

    document.documentElement.dataset.theme = 'dark';
    expect(timeline._themeColor('bg')).toBe('#1a1a1a');
    document.documentElement.dataset.theme = '';
  });

  test('preview gaps are validated, cleared by a new edit, and never left on the canvas', () => {
    const { timeline } = setup();
    timeline.setPreviewGaps([
      { startSec: 2, endSec: 5 },
      { startSec: 'x', endSec: 9 },
      { startSec: 8, endSec: 7 }
    ]);
    expect(timeline.previewGaps).toEqual([{ startSec: 2, endSec: 5 }]);

    timeline.setSegmentsFromRanges([{ startSec: 4, endSec: 8 }]);
    expect(timeline.previewGaps).toEqual([]);
    timeline.setPreviewGaps([{ startSec: 1, endSec: 2 }]);
    timeline.setDuration(100);
    expect(timeline.previewGaps).toEqual([]);
  });

  test('draws review gaps over the kept segment fill, not behind it', () => {
    const { timeline } = setup();
    const calls = [];
    timeline.ctx.fillRect = (x, y, width, height) => {
      calls.push({ style: timeline.ctx.fillStyle, width });
    };
    timeline.setPreviewGaps([{ startSec: 2, endSec: 5 }]);

    const segmentFill = calls.findIndex(c => c.width > 0 && c.style !== 'rgba(248, 113, 113, 0.32)');
    const redFill = calls.findIndex(c => c.style === 'rgba(248, 113, 113, 0.32)');
    expect(segmentFill).toBeGreaterThanOrEqual(0);
    expect(redFill).toBeGreaterThan(segmentFill);
  });

  test('redraws when the app theme changes', () => {
    const { timeline } = setup();
    const spy = jest.spyOn(timeline, '_scheduleRedraw');
    document.documentElement.dataset.theme = 'light';
    document.dispatchEvent(new window.Event('themechange'));
    expect(spy).toHaveBeenCalled();
    document.documentElement.dataset.theme = '';
  });

  test('dark theme keeps its original waveform and dead-air values', () => {
    document.documentElement.dataset.theme = '';
    const { timeline } = setup();
    expect(timeline._themeColor('waveformDim')).toBe('rgba(255, 255, 255, 0.2)');
    expect(timeline._themeColor('waveformBright')).toBe('rgba(255, 255, 255, 0.8)');
    expect(timeline._themeColor('deadAirFill')).toBe('rgba(248, 113, 113, 0.32)');
    expect(timeline._themeColor('deadAirStroke')).toBe('rgba(248, 113, 113, 0.9)');
  });

  test('light handles use ink on both fills while dark handles keep the segment colour', () => {
    const { timeline } = setup();
    const styles = [];
    const recordCtx = {
      fillStyle: '',
      globalAlpha: 1,
      fillRect() { styles.push(this.fillStyle); }
    };

    document.documentElement.dataset.theme = 'light';
    timeline._drawHandle(recordCtx, 50, '#2ba87e', 'in', true, 1);
    expect(styles).toContain('#ffffff');
    expect(styles).toContain('#1c1c1c');
    expect(styles).toContain('rgba(255, 255, 255, 0.88)');
    expect(timeline._waveformInk('#2ba87e')).toBe('rgba(0, 0, 0, 0.85)');
    expect(timeline._waveformInk('#0a5a44')).toBe('rgba(255, 255, 255, 0.92)');
    expect(timeline._waveformInk('#0f6e54')).toBe('rgba(255, 255, 255, 0.92)');

    styles.length = 0;
    timeline._hoverHandle = { type: 'in', id: 1 };
    timeline._drawHandle(recordCtx, 50, '#2ba87e', 'in', true, 1);
    expect(styles).toContain('#000000');

    styles.length = 0;
    document.documentElement.dataset.theme = '';
    timeline._hoverHandle = null;
    timeline._drawHandle(recordCtx, 50, '#2ba87e', 'in', true, 1);
    expect(styles).toContain('#2ba87e');
    expect(styles).toContain('rgba(255, 255, 255, 0.9)');
  });
});
