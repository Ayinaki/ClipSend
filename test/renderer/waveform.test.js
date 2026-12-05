const { alignWaveformToClip } = require('../../renderer/utils/waveform.js');

describe('alignWaveformToClip', () => {
  test('leaves a full-length track untouched', () => {
    const peaks = new Float32Array([0.1, 0.5, 0.2]);
    expect(alignWaveformToClip(peaks, 10, 0, 10)).toBe(peaks);
  });

  test('leaves legacy callers without timing untouched', () => {
    const peaks = new Float32Array([0.1, 0.5, 0.2]);
    expect(alignWaveformToClip(peaks, 10)).toBe(peaks);
  });

  test('places a late track at its real start and ends it at its real end', () => {
    const peaks = new Float32Array(100).fill(0.5);
    const aligned = alignWaveformToClip(peaks, 10, 2, 5);
    expect(aligned.length).toBe(100);
    expect(aligned[19]).toBe(0);
    expect(aligned[20]).toBe(0.5);
    expect(aligned[69]).toBe(0.5);
    expect(aligned[70]).toBe(0);
  });

  test('places a track that starts before the video partway into its peaks', () => {
    const peaks = new Float32Array(100);
    for (let i = 0; i < peaks.length; i++) peaks[i] = i / 100;
    const aligned = alignWaveformToClip(peaks, 10, -2, 10);
    expect(aligned.length).toBe(100);
    // At t=0 the stream is already two seconds in, so the first visible bucket
    // comes from peaks[20], not peaks[0].
    expect(aligned[0]).toBeCloseTo(0.2, 5);
    expect(aligned[79]).toBeCloseTo(0.99, 5);
    expect(aligned[80]).toBe(0);
  });

  test('leaves video after a short track blank instead of stretching sound into it', () => {
    const peaks = new Float32Array(100).fill(0.5);
    const aligned = alignWaveformToClip(peaks, 10, 0, 5);
    expect(aligned[49]).toBe(0.5);
    expect(aligned[50]).toBe(0);
  });

  test('shows only the part of an overlong track that fits the clip', () => {
    const peaks = new Float32Array(100).fill(0.5);
    const aligned = alignWaveformToClip(peaks, 10, 0, 20);
    expect(aligned[0]).toBe(0.5);
    expect(aligned[99]).toBe(0.5);
  });

  test('keeps showing the waveform when a supplied track has no usable duration', () => {
    const peaks = new Float32Array(100).fill(0.5);
    expect(alignWaveformToClip(peaks, 10, 0, undefined)).toBe(peaks);
    expect(alignWaveformToClip(peaks, 10, 0, 0)).toBe(peaks);
  });

  test('keeps a late start when duration is missing', () => {
    const peaks = new Float32Array(100).fill(0.5);
    const aligned = alignWaveformToClip(peaks, 10, 2, undefined);
    expect(aligned[19]).toBe(0);
    expect(aligned[20]).toBe(0.5);
    expect(aligned[99]).toBe(0.5);
  });

  test('covers the whole clip when an early track has no duration', () => {
    const peaks = new Float32Array(100);
    for (let i = 0; i < peaks.length; i++) peaks[i] = i / 100;
    const aligned = alignWaveformToClip(peaks, 10, -2, undefined);
    expect(aligned[0]).toBeCloseTo(0.17, 5);
    expect(aligned[99]).toBeCloseTo(0.99, 5);
  });

  test('returns an empty waveform when the track starts past the clip', () => {
    const peaks = new Float32Array(100).fill(0.5);
    const aligned = alignWaveformToClip(peaks, 10, 12, 5);
    expect(aligned.length).toBe(100);
    expect(aligned.every(value => value === 0)).toBe(true);
  });
});
