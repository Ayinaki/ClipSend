// The waveform envelope is another module's concern (and is exercised by
// waveform-service.test.js), so it is mocked here: these tests are about the
// silence math and the "fail quietly" contract of detectSilence.
jest.mock('../main/waveform-service', () => ({
  extractWaveform: jest.fn(),
  MAX_WAVEFORM_POINTS: 500000
}));

const { extractWaveform } = require('../main/waveform-service');
const {
  DEFAULT_SILENCE_OPTIONS,
  DEFAULT_DEAD_AIR_OPTIONS,
  DEAD_AIR_PRESETS,
  estimateAdaptiveThreshold,
  resolveDeadAirOptions,
  DEAD_AIR_POINTS_PER_SEC,
  detectSilenceBounds,
  detectDeadAirSegments,
  alignPeaksToClip,
  alignRangePeaksToClip,
  detectSilence,
  detectDeadAir
} = require('../main/silence-service');

describe('silence-service detection', () => {
  beforeEach(() => {
    extractWaveform.mockReset();
  });

  test('exposes conservative defaults', () => {
    expect(DEFAULT_SILENCE_OPTIONS).toEqual({ threshold: 0.02, minSilenceSec: 0.35 });
  });

  test('podcast preset changes the floor, gap length, and padding together', () => {
    const resolved = resolveDeadAirOptions({ preset: 'podcast' });
    expect(resolved).toMatchObject({
      threshold: DEAD_AIR_PRESETS.podcast.threshold,
      minSilenceSec: 1.1,
      paddingSec: 0.12,
      adaptive: false
    });
  });

  test('explicit values override a preset', () => {
    expect(resolveDeadAirOptions({
      preset: 'aggressive',
      threshold: 0.07,
      minSilenceSec: 2,
      paddingSec: 0.2
    })).toMatchObject({ threshold: 0.07, minSilenceSec: 2, paddingSec: 0.2 });
  });

  test('auto derives its floor from the quiet part of the scanned range', () => {
    const peaks = [0.01, 0.01, 0.01, 0.4, 0.5, 0.6];
    const threshold = estimateAdaptiveThreshold(peaks, 0, peaks.length);
    expect(threshold).toBeCloseTo(0.025, 5);
    expect(resolveDeadAirOptions({ preset: 'auto' }, peaks).adaptive).toBe(true);
  });

  test('adaptive floor stays inside its safe bounds', () => {
    expect(estimateAdaptiveThreshold([0, 0, 0])).toBe(0.005);
    expect(estimateAdaptiveThreshold([0.9, 0.9, 0.9])).toBe(0.08);
  });

  test('Tighten honors a preset minimum silence run', () => {
    const peaks = new Array(100).fill(0.5);
    for (let i = 0; i < 9; i++) peaks[i] = 0; // 0.9s at 10s / 100 buckets
    expect(detectSilenceBounds(peaks, 10, { preset: 'natural' }).leadingSilenceSec).toBeCloseTo(0.9, 5);
    expect(detectSilenceBounds(peaks, 10, { preset: 'podcast' }).leadingSilenceSec).toBe(0);
  });

  test('the natural preset keeps Tighten\'s original 0.35s floor', () => {
    const peaks = new Array(100).fill(0.5);
    for (let i = 0; i < 5; i++) peaks[i] = 0; // 0.5s
    expect(detectSilenceBounds(peaks, 10, { preset: 'natural' }).leadingSilenceSec).toBeCloseTo(0.5, 5);
    expect(detectSilenceBounds(peaks, 10).leadingSilenceSec).toBeCloseTo(0.5, 5);
  });

  test('returns null when there are no peaks to analyze', () => {
    expect(detectSilenceBounds(null, 10)).toBeNull();
    expect(detectSilenceBounds([], 10)).toBeNull();
    expect(detectSilenceBounds(undefined, 10)).toBeNull();
  });

  test('returns null for a duration that is not a positive number', () => {
    expect(detectSilenceBounds([0.5, 0.5], 0)).toBeNull();
    expect(detectSilenceBounds([0.5, 0.5], -3)).toBeNull();
    expect(detectSilenceBounds([0.5, 0.5], NaN)).toBeNull();
    expect(detectSilenceBounds([0.5, 0.5], 'ten')).toBeNull();
  });

  test('reports no silence for a clip that is loud end to end', () => {
    // duration === peaks.length, so one bucket spans exactly one second.
    const result = detectSilenceBounds([0.5, 0.6, 0.7], 3);
    expect(result.hasSilence).toBe(false);
    expect(result.leadingSilenceSec).toBe(0);
    expect(result.trailingSilenceSec).toBe(0);
    expect(result.trimmedSec).toBe(0);
    expect(result.startSec).toBe(0);
    expect(result.endSec).toBe(3);
  });

  test('trims leading silence only', () => {
    const result = detectSilenceBounds([0, 0, 0, 0.5, 0.5, 0.5, 0.5, 0.5], 8);
    expect(result.leadingSilenceSec).toBe(3);
    expect(result.trailingSilenceSec).toBe(0);
    expect(result.trimmedSec).toBe(3);
    expect(result.startSec).toBe(3);
    expect(result.endSec).toBe(8);
    expect(result.hasSilence).toBe(true);
  });

  test('trims trailing silence only', () => {
    const result = detectSilenceBounds([0.5, 0.5, 0.5, 0, 0], 5);
    expect(result.leadingSilenceSec).toBe(0);
    expect(result.trailingSilenceSec).toBe(2);
    expect(result.startSec).toBe(0);
    expect(result.endSec).toBe(3);
    expect(result.hasSilence).toBe(true);
  });

  test('trims both ends at once', () => {
    const result = detectSilenceBounds([0, 0, 0.5, 0.5, 0.5, 0, 0], 7);
    expect(result.leadingSilenceSec).toBe(2);
    expect(result.trailingSilenceSec).toBe(2);
    expect(result.trimmedSec).toBe(4);
    expect(result.startSec).toBe(2);
    expect(result.endSec).toBe(5);
  });

  test('leaves interior silence alone', () => {
    // A zero in the middle is a pause between sounds, never a trim candidate.
    const result = detectSilenceBounds([0.5, 0, 0.5], 3);
    expect(result.hasSilence).toBe(false);
    expect(result.startSec).toBe(0);
    expect(result.endSec).toBe(3);
  });

  test('ignores a run shorter than the minimum', () => {
    // 100 buckets over 1 second -> each bucket is 0.01s; two silent buckets
    // (0.02s) are well under the 0.35s default and must not be trimmed.
    const peaks = new Array(100).fill(0.5);
    peaks[0] = 0;
    peaks[1] = 0;
    const result = detectSilenceBounds(peaks, 1);
    expect(result.trimmedSec).toBe(0);
    expect(result.hasSilence).toBe(false);
  });

  test('honors a custom threshold and minimum', () => {
    const peaks = [0.05, 0.05, 0.9, 0.9];
    // With the default 0.02 floor those 0.05 buckets count as sound.
    expect(detectSilenceBounds(peaks, 4).trimmedSec).toBe(0);
    // A 0.1 floor treats them as silent, and 2s clears any sane minimum.
    const loosened = detectSilenceBounds(peaks, 4, { threshold: 0.1, minSilenceSec: 0.35 });
    expect(loosened.leadingSilenceSec).toBe(2);
    expect(loosened.startSec).toBe(2);
  });

  test('never trims the whole clip when every bucket is silent', () => {
    const result = detectSilenceBounds([0, 0, 0, 0], 4);
    expect(result.trimmedSec).toBe(3.5); // 4s - the 0.5s survivor
    expect(result.endSec - result.startSec).toBe(0.5);
    expect(result.hasSilence).toBe(true);
  });

  test('detectSilence returns null when the waveform cannot be produced', async () => {
    extractWaveform.mockResolvedValue(null);
    await expect(detectSilence('clip.mp4', 0, 10)).resolves.toBeNull();
  });

  test('detectSilence swallows extraction errors and returns null', async () => {
    extractWaveform.mockRejectedValue(new Error('ffmpeg missing'));
    await expect(detectSilence('clip.mp4', 0, 10)).resolves.toBeNull();
  });

  test('detectSilence forwards the extracted peaks and options', async () => {
    extractWaveform.mockResolvedValue(new Float32Array([0, 0, 0.8, 0.8]));
    const result = await detectSilence('clip.mp4', 1, 4, { minSilenceSec: 0.35 });
    expect(extractWaveform).toHaveBeenCalledWith('clip.mp4', 1);
    expect(result.startSec).toBe(2);
    expect(result.hasSilence).toBe(true);
  });

  test('detectSilence keeps video before a late, short audio track instead of trimming it', async () => {
    // The track starts at 2s and has no leading silence of its own. Without
    // alignment, the first raw peak (0) is treated as two seconds of lead-in
    // and Tighten cuts into the clip before any audio has played.
    extractWaveform.mockResolvedValue(new Float32Array([0, 0.5, 0.5, 0.5, 0.5]));
    const result = await detectSilence('clip.mp4', 0, 10, {
      audioStartSec: 2,
      audioDurationSec: 5
    });
    expect(result.hasSilence).toBe(false);
    expect(result.startSec).toBe(0);
  });

  test('detectSilence refuses a track whose duration is unavailable', async () => {
    await expect(detectSilence('clip.mp4', 0, 10, { audioStartSec: 0 }))
      .rejects.toThrow('no readable duration');
  });
});

describe('dead air detection', () => {
  beforeEach(() => {
    extractWaveform.mockReset();
  });

  test('exposes a conservative 0.8s default for interior gaps', () => {
    expect(DEFAULT_DEAD_AIR_OPTIONS).toEqual({
      threshold: 0.02,
      minSilenceSec: 0.8,
      minSegmentSec: 0.2,
      paddingSec: 0.08
    });
  });

  test('returns the audible spans between interior silent runs', () => {
    // One bucket per second: two seconds of silence at each end and in the
    // middle, with two two-second audible islands.
    const result = detectDeadAirSegments([0, 0, 0.5, 0.5, 0, 0, 0.5, 0.5, 0, 0], 10);
    // The default 80 ms pad keeps a little room tone on each side of a cut.
    expect(result.segments).toEqual([
      { startSec: 1.92, endSec: 4.08 },
      { startSec: 5.92, endSec: 8.08 }
    ]);
    expect(result.gaps).toEqual([
      { startSec: 0, endSec: 2 },
      { startSec: 4, endSec: 6 },
      { startSec: 8, endSec: 10 }
    ]);
    expect(result.gaps.length).toBe(3);
    expect(result.removedSec).toBeCloseTo(5.68, 5);
    expect(result.hasSilence).toBe(true);
    expect(result.allSilent).toBe(false);
  });

  test('crops leading and trailing silence around one audible span', () => {
    const result = detectDeadAirSegments([0, 0, 0.5, 0.5, 0.5, 0, 0], 7);
    expect(result.segments).toEqual([{ startSec: 1.92, endSec: 5.08 }]);
    expect(result.gaps.length).toBe(2);
    expect(result.removedSec).toBeCloseTo(3.84, 5);
  });

  test('ignores a pause shorter than the minimum', () => {
    // 100 buckets over 10s: the five silent buckets are only 0.5s total.
    const peaks = new Array(100).fill(0.5);
    for (let i = 50; i < 55; i++) peaks[i] = 0;
    const result = detectDeadAirSegments(peaks, 10);
    expect(result.segments).toEqual([]);
    expect(result.gaps).toEqual([]);
    expect(result.removedSec).toBe(0);
    expect(result.hasSilence).toBe(false);
  });

  test('returns no segments for an all-silent clip instead of eating it', () => {
    const result = detectDeadAirSegments(new Array(10).fill(0), 10);
    expect(result.segments).toEqual([]);
    expect(result.removedSec).toBe(0);
    expect(result.gaps.length).toBe(1);
    expect(result.allSilent).toBe(true);
    expect(result.hasSilence).toBe(false);
  });

  test('padding can be turned off for exact cut points', () => {
    const result = detectDeadAirSegments([0, 0, 0.5, 0.5, 0, 0], 6, { paddingSec: 0 });
    expect(result.segments).toEqual([{ startSec: 2, endSec: 4 }]);
    expect(result.removedSec).toBe(4);
  });

  test('drops an audible island shorter than the 0.2s segment floor', () => {
    const peaks = new Array(100).fill(0);
    peaks[50] = 0.5;
    const result = detectDeadAirSegments(peaks, 10);
    expect(result.segments).toEqual([]);
    expect(result.removedSec).toBe(0);
    expect(result.allSilent).toBe(false);
  });

  test('scans only the requested trim range and returns absolute times', () => {
    const result = detectDeadAirSegments([0, 0, 0.5, 0.5, 0, 0, 0.5, 0.5, 0, 0], 10, {
      startSec: 4,
      endSec: 8
    });
    expect(result.segments).toEqual([{ startSec: 5.92, endSec: 8 }]);
    expect(result.gaps).toEqual([{ startSec: 4, endSec: 6 }]);
    expect(result.removedSec).toBeCloseTo(1.92, 5);
  });

  test('reports no gaps for a fully audible range', () => {
    const result = detectDeadAirSegments([0.5, 0.5, 0.5, 0.5], 4, { startSec: 0, endSec: 4 });
    expect(result.segments).toEqual([]);
    expect(result.gaps.length).toBe(0);
    expect(result.hasSilence).toBe(false);
    expect(result.allSilent).toBe(false);
  });

  test.each([
    {
      name: 'a range that starts and ends inside buckets',
      peaks: [0, 0.5, 0.5, 0, 0, 0.5, 0.5, 0],
      duration: 8,
      range: { startSec: 1.5, endSec: 6.5 },
      segments: [{ startSec: 1.5, endSec: 3.08 }, { startSec: 4.92, endSec: 6.5 }],
      gaps: [{ startSec: 3, endSec: 5 }],
      removedSec: 1.84,
      allSilent: false
    },
    {
      name: 'an all-silent range',
      peaks: [0.5, 0.5, 0, 0, 0, 0, 0.5, 0.5],
      duration: 8,
      range: { startSec: 2, endSec: 6 },
      segments: [],
      gaps: [{ startSec: 2, endSec: 6 }],
      removedSec: 0,
      allSilent: true
    }
  ])('handles $name', ({ peaks, duration, range, segments, gaps, removedSec, allSilent }) => {
    const result = detectDeadAirSegments(peaks, duration, range);
    expect(result.segments).toEqual(segments);
    expect(result.gaps).toEqual(gaps);
    expect(result.removedSec).toBe(removedSec);
    expect(result.allSilent).toBe(allSilent);
  });

  test('returns every audible section when a long source has many gaps', () => {
    // Each kept span is one encode, run one after another through the single
    // encoder, so the number of edits is not a processing limit. A recording
    // full of pauses has to clean up in one action.
    const peaks = [];
    for (let i = 0; i < 120; i++) {
      peaks.push(1, 0, 0); // one second of sound, two of silence
    }

    const result = detectDeadAirSegments(peaks, peaks.length);
    expect(result.segments).toHaveLength(120);
    expect(result.tooManySegments).toBeUndefined();
  });

  test('detectDeadAir returns null when the waveform cannot be produced', async () => {
    extractWaveform.mockResolvedValue(null);
    await expect(detectDeadAir('clip.mp4', 0, 10)).resolves.toBeNull();

    extractWaveform.mockRejectedValue(new Error('ffmpeg missing'));
    await expect(detectDeadAir('clip.mp4', 0, 10)).resolves.toBeNull();
  });

  test('detectDeadAir forwards the track and options and extracts once', async () => {
    extractWaveform.mockResolvedValue(new Float32Array([0, 0, 0.8, 0.8]));
    const result = await detectDeadAir('clip.mp4', 1, 4, { minSilenceSec: 0.5 });
    expect(extractWaveform).toHaveBeenCalledTimes(1);
    expect(extractWaveform).toHaveBeenCalledWith('clip.mp4', 1, 100);
    expect(result.segments).toEqual([{ startSec: 1.92, endSec: 4 }]);
    expect(result.removedSec).toBeCloseTo(1.92, 5);
  });

  test('aligns a late audio track to the clip and preserves video outside it', () => {
    const aligned = alignPeaksToClip(new Float32Array([0, 0.5, 0.5, 0.5, 0]), 10, 2, 5);
    expect(aligned.length).toBe(10 * DEAD_AIR_POINTS_PER_SEC);
    expect(aligned[0]).toBe(1);
    expect(aligned[39]).toBe(1);
    expect(aligned[40]).toBe(0);
    expect(aligned[89]).toBe(0.5);
    expect(aligned[160]).toBe(1);
  });

  test('aligns a track that starts before the video', () => {
    const peaks = new Float32Array(100);
    for (let i = 0; i < peaks.length; i++) peaks[i] = i / 100;
    const aligned = alignPeaksToClip(peaks, 10, -2, 10);
    expect(aligned.length).toBe(10 * DEAD_AIR_POINTS_PER_SEC);
    // At t=0 the stream is already two seconds in, so the first visible bucket
    // comes from peaks[20], not peaks[0].
    expect(aligned[0]).toBeCloseTo(0.2, 5);
    expect(aligned[159]).toBeCloseTo(0.99, 5);
    // The track ends at t=8; the last two seconds keep the audible fill so
    // Remove Dead Air does not cut video with no matching audio.
    expect(aligned[160]).toBe(1);
  });

  test('detects a gap that falls between bucket boundaries', () => {
    // 15 full silent buckets represent a 0.8s pause whose edges sit inside
    // the adjacent audible buckets. Without one bucket of tolerance it would
    // look like 0.75s and be missed.
    const peaks = new Float32Array(200).fill(0.5);
    for (let i = 41; i <= 55; i++) peaks[i] = 0;
    const result = detectDeadAirSegments(peaks, 10);
    expect(result.gaps).toEqual([{ startSec: 2.05, endSec: 2.8 }]);
    expect(result.segments).toEqual([{ startSec: 0, endSec: 2.13 }, { startSec: 2.72, endSec: 10 }]);
    expect(result.removedSec).toBeCloseTo(0.59, 5);
  });

  test('does not cut the lead-in before a late audio track starts', async () => {
    extractWaveform.mockResolvedValue(new Float32Array([0, 0, 0.5, 0.5, 0]));
    const result = await detectDeadAir('clip.mp4', 0, 10, {
      audioStartSec: 2,
      audioDurationSec: 5
    });
    expect(result.segments[0]).toEqual({ startSec: 0, endSec: 2.08 });
    expect(result.gaps).not.toContainEqual({ startSec: 0, endSec: 2 });
  });

  test('resamples an audio track that is longer than the clip', () => {
    const aligned = alignPeaksToClip(new Float32Array(120).fill(0.5), 10, 0, 12);
    expect(aligned.length).toBe(10 * DEAD_AIR_POINTS_PER_SEC);
    expect(aligned[99]).toBe(0.5);
  });

  test('refuses a track whose duration is unavailable instead of guessing', async () => {
    await expect(detectDeadAir('clip.mp4', 0, 10, { audioStartSec: 0 }))
      .rejects.toThrow('no readable duration');
    expect(extractWaveform).not.toHaveBeenCalled();
  });

  test('requests enough detail for a long recording', async () => {
    extractWaveform.mockResolvedValue(new Float32Array(72000).fill(0.5));
    await detectDeadAir('long.mp4', 0, 3600);
    expect(extractWaveform).toHaveBeenCalledWith('long.mp4', 0, 3600 * DEAD_AIR_POINTS_PER_SEC);
  });
});

describe('selected-range extraction and scan control', () => {
  beforeEach(() => {
    extractWaveform.mockReset();
  });

  test('maps ranged peaks back onto the clip grid and keeps outside buckets audible', () => {
    const peaks = new Float32Array(40);
    for (let i = 0; i < 20; i++) peaks[i] = 0.5;
    for (let i = 20; i < 40; i++) peaks[i] = 0;

    const aligned = alignRangePeaksToClip(peaks, 10, 2, 10, 1, 2);
    expect(aligned.length).toBe(10 * DEAD_AIR_POINTS_PER_SEC);
    expect(aligned[39]).toBe(1); // before the extracted range
    expect(aligned[60]).toBeCloseTo(0.5, 5); // range starts at clip t=3
    expect(aligned[79]).toBeCloseTo(0.5, 5);
    expect(aligned[80]).toBe(0);
    expect(aligned[99]).toBe(0);
    expect(aligned[100]).toBe(1); // after the extracted range
  });

  test('dead-air scan narrows extraction to the current In/Out window', async () => {
    const clipDuration = 60;
    const fullPeaks = new Float32Array(clipDuration * DEAD_AIR_POINTS_PER_SEC).fill(0.5);
    // A 1.5s gap at 25s..26.5s, inside the requested 20s..30s window.
    const gapStart = 25 * DEAD_AIR_POINTS_PER_SEC;
    const gapEnd = 26.5 * DEAD_AIR_POINTS_PER_SEC;
    for (let i = gapStart; i < gapEnd; i++) fullPeaks[i] = 0;

    extractWaveform.mockImplementation(async (_file, _index, _points, options = {}) => {
      if (options.startSec === undefined) return fullPeaks;
      const startIndex = Math.round(options.startSec * DEAD_AIR_POINTS_PER_SEC);
      const count = Math.round(options.durationSec * DEAD_AIR_POINTS_PER_SEC);
      return fullPeaks.slice(startIndex, startIndex + count);
    });

    const options = { startSec: 20, endSec: 30 };
    const result = await detectDeadAir('clip.mp4', 0, clipDuration, options);
    const expected = detectDeadAirSegments(fullPeaks, clipDuration, options);
    expect(result.gaps).toEqual(expected.gaps);
    expect(result.segments).toEqual(expected.segments);
    expect(result.removedSec).toBeCloseTo(expected.removedSec, 5);

    expect(extractWaveform).toHaveBeenCalledTimes(1);
    const call = extractWaveform.mock.calls[0];
    expect(call[0]).toBe('clip.mp4');
    expect(call[1]).toBe(0);
    expect(call[2]).toBeLessThan(300); // ~10.1s at 20/sec, far below 1200
    expect(call[3].startSec).toBeCloseTo(19.95, 5);
    expect(call[3].durationSec).toBeCloseTo(10.1, 5);
    expect(call[3].totalDurationSec).toBeCloseTo(10.1, 5);
  });

  test('forwards scan progress and abort signal to waveform extraction', async () => {
    const onProgress = jest.fn();
    const controller = new AbortController();
    extractWaveform.mockImplementationOnce(async (_file, _index, _points, options) => {
      options.onProgress(55);
      return new Float32Array(100).fill(0.5);
    });

    const result = await detectDeadAir('clip.mp4', 0, 5, {
      onProgress,
      signal: controller.signal
    });
    expect(result.gaps).toEqual([]);
    expect(extractWaveform).toHaveBeenCalledWith('clip.mp4', 0, 100, {
      onProgress,
      signal: controller.signal,
      totalDurationSec: 5
    });
    expect(onProgress).toHaveBeenCalledWith(55);
  });

  test('propagates AbortError from extraction instead of swallowing it', async () => {
    const abortError = Object.assign(new Error('cancelled'), { name: 'AbortError' });
    extractWaveform.mockRejectedValue(abortError);
    await expect(detectDeadAir('clip.mp4', 0, 10)).rejects.toMatchObject({ name: 'AbortError' });
    extractWaveform.mockRejectedValue(abortError);
    await expect(detectSilence('clip.mp4', 0, 10)).rejects.toMatchObject({ name: 'AbortError' });
  });

  test('an already aborted signal rejects before extraction starts', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(detectDeadAir('clip.mp4', 0, 10, { signal: controller.signal }))
      .rejects.toMatchObject({ name: 'AbortError' });
    await expect(detectSilence('clip.mp4', 0, 10, { signal: controller.signal }))
      .rejects.toMatchObject({ name: 'AbortError' });
    expect(extractWaveform).not.toHaveBeenCalled();
  });
});
