const { formatPlanDisplay, fastCutBlockedReason, buildPlanWarnings, isTrimPastVideoEnd } = require('../../renderer/export-flow.js');

const PLAN = {
  width: 854,
  height: 480,
  videoBitrateKbps: 365,
  audioBitrateKbps: 96,
  estimatedSizeMB: 9.36,
  crfValue: 19,
  warnings: []
};

describe('formatPlanDisplay', () => {
  test('size-limit mp4 shows video bitrate, resolution and size', () => {
    const d = formatPlanDisplay(PLAN, { isMp3: false, outputFormat: 'mp4', mode: 'size-limit' });
    expect(d).toEqual({
      vbrLabel: 'Video:',
      vbrText: '365 kbps',
      sizeText: '9.36 MB',
      resText: '854x480',
      resVisible: true
    });
  });

  test('mp3 shows audio bitrate and hides resolution', () => {
    const d = formatPlanDisplay(PLAN, { isMp3: true, outputFormat: 'mp3', mode: 'size-limit' });
    expect(d).toEqual({
      vbrLabel: 'Audio:',
      vbrText: '96 kbps',
      sizeText: '9.36 MB',
      resText: '',
      resVisible: false
    });
  });

  test('gif names the size cap when a preset applies', () => {
    const d = formatPlanDisplay({ ...PLAN, targetSizeMB: 20 }, { isMp3: false, outputFormat: 'gif', mode: 'size-limit' });
    expect(d.vbrText).toBe('GIF');
    expect(d.sizeText).toBe('Up to 20 MB');
    expect(d.resText).toBe('854x480');
  });

  test('gif auto mode states that there is no size cap', () => {
    const d = formatPlanDisplay({ ...PLAN, targetSizeMB: undefined }, { isMp3: false, outputFormat: 'gif', mode: 'auto' });
    expect(d.vbrText).toBe('GIF');
    expect(d.sizeText).toBe('No size limit');
  });

  test('webm shows the same size-based display as mp4', () => {
    const d = formatPlanDisplay(PLAN, { isMp3: false, outputFormat: 'webm', mode: 'size-limit' });
    expect(d).toEqual({
      vbrLabel: 'Video:',
      vbrText: '365 kbps',
      sizeText: '9.36 MB',
      resText: '854x480',
      resVisible: true
    });
  });

  test('auto mode shows CRF and variable size', () => {
    const d = formatPlanDisplay(PLAN, { isMp3: false, outputFormat: 'mp4', mode: 'auto' });
    expect(d.vbrText).toBe('CRF 19');
    expect(d.sizeText).toBe('Variable (quality-based)');
  });

  test('handles a missing plan', () => {
    const d = formatPlanDisplay(null, {});
    expect(d.resVisible).toBe(false);
    expect(d.vbrText).toBe('');
  });

  test('stream copy plan shows Stream copy and approximate source size', () => {
    const d = formatPlanDisplay(
      { ...PLAN, streamCopy: true, estimatedSizeMB: 4.2 },
      { isMp3: false, outputFormat: 'mp4', mode: 'auto' }
    );
    expect(d.vbrText).toBe('Stream copy');
    expect(d.sizeText).toBe('≈ 4.2 MB (source copy)');

    const unknown = formatPlanDisplay(
      { ...PLAN, streamCopy: true, estimatedSizeMB: 0 },
      { isMp3: false, outputFormat: 'mp4', mode: 'auto' }
    );
    expect(unknown.sizeText).toBe('Source size');
  });
});

describe('fastCutBlockedReason', () => {
  const media = {
    filePath: 'clip.mp4',
    videoCodec: 'h264',
    audioTracks: [{ audioOrdinal: 0, codec: 'aac' }]
  };
  const base = { mediaInfo: media, format: 'mp4', presetMode: 'auto' };

  test('allows a compatible Auto single trim with no filters', () => {
    expect(fastCutBlockedReason(base)).toBe('');
    expect(fastCutBlockedReason({ ...base, resolution: 'native', playbackSpeed: 1 })).toBe('');
    expect(fastCutBlockedReason({
      ...base,
      mediaInfo: { filePath: 'clip.webm', videoCodec: 'vp9', audioTracks: [{ audioOrdinal: 0, codec: 'opus' }] },
      format: 'webm'
    })).toBe('');
    expect(fastCutBlockedReason({
      ...base,
      mediaInfo: { ...media, audioTracks: [{ audioOrdinal: 0, codec: 'opus' }] },
      audioMuted: true
    })).toBe('');
  });

  test.each([
    ['merge mode', { isMerge: true }, /Trim mode only/],
    ['missing clip', { mediaInfo: null }, /Load a clip/],
    ['GIF format', { format: 'gif' }, /MP4 or WebM only/],
    ['size target preset', { presetMode: 'size-limit' }, /Auto \(Best Quality\)/],
    ['custom size preset', { isCustom: true }, /Auto \(Best Quality\)/],
    ['multi-trim', { isMultiTrim: true }, /Multi-Trim/],
    ['manual resolution', { resolution: '1280x720' }, /Native resolution/],
    ['crop', { cropEnabled: true }, /Crop/],
    ['watermark', { hasWatermark: true }, /watermark/],
    ['speed', { playbackSpeed: 2 }, /1x/],
    ['edge fade', { edgeFadeSec: 0.05 }, /audio fades/],
    ['volume', { audioVolume: 0.5 }, /100% or mute/],
    ['HEVC in MP4', { mediaInfo: { ...media, videoCodec: 'hevc' } }, /H\.264 or AV1/],
    ['Opus in MP4', { mediaInfo: { ...media, audioTracks: [{ audioOrdinal: 0, codec: 'opus' }] } }, /AAC source audio/],
    ['H.264 in WebM', { format: 'webm' }, /VP9 or AV1/],
    ['AAC in WebM', { format: 'webm', mediaInfo: { ...media, videoCodec: 'vp9' } }, /Opus source audio/]
  ])('explains why %s is blocked', (label, overrides, message) => {
    expect(fastCutBlockedReason({ ...base, ...overrides })).toMatch(message);
  });
});

describe('isTrimPastVideoEnd', () => {
  test('flags a trim past the end of a meaningfully shorter video track', () => {
    expect(isTrimPastVideoEnd(62, 60, 120)).toBe(true);
  });

  test('never flags normal files (video ≈ container duration)', () => {
    expect(isTrimPastVideoEnd(59.99, 60, 60.02)).toBe(false);
    expect(isTrimPastVideoEnd(60, 60, 60)).toBe(false);
  });

  test('does not flag a trim inside the video track', () => {
    expect(isTrimPastVideoEnd(10, 60, 120)).toBe(false);
  });

  test('fails safe on missing/NaN durations', () => {
    expect(isTrimPastVideoEnd(62, undefined, 120)).toBe(false);
    expect(isTrimPastVideoEnd(62, NaN, 120)).toBe(false);
    expect(isTrimPastVideoEnd(62, 60, NaN)).toBe(false);
  });
});

describe('buildPlanWarnings', () => {
  test('includes plan warnings and VFR notice', () => {
    const warnings = buildPlanWarnings(
      { warnings: [{ id: 'x', title: 'X', body: 'y' }] },
      { isVFR: true, outputFormat: 'mp4', trimDuration: 10, targetSizeMB: 10 }
    );
    expect(warnings).toHaveLength(2);
    expect(warnings.map(w => w.id)).toEqual(['x', 'vfr']);
  });

  test('adds GIF feasibility warning for long clips in a 10MB target', () => {
    const warnings = buildPlanWarnings(
      { warnings: [] },
      { isVFR: false, outputFormat: 'gif', trimDuration: 45, targetSizeMB: 10 }
    );
    expect(warnings.map(w => w.id)).toEqual(['gif_feasibility']);
    expect(warnings[0].body).toContain('45s');
  });

  test('does not warn about GIF feasibility for short clips', () => {
    const warnings = buildPlanWarnings(
      { warnings: [] },
      { isVFR: false, outputFormat: 'gif', trimDuration: 20, targetSizeMB: 10 }
    );
    expect(warnings).toHaveLength(0);
  });

  test('does not warn for a large target', () => {
    const warnings = buildPlanWarnings(
      { warnings: [] },
      { isVFR: false, outputFormat: 'gif', trimDuration: 45, targetSizeMB: 50 }
    );
    expect(warnings).toHaveLength(0);
  });

  test('warns when the trim In point is past the end of the video track', () => {
    const warnings = buildPlanWarnings(
      { warnings: [] },
      { isVFR: false, outputFormat: 'mp4', trimDuration: 30, targetSizeMB: 10, trimIn: 62, videoDuration: 60, duration: 120 }
    );
    expect(warnings.map(w => w.id)).toEqual(['no_video_frames']);
    expect(warnings[0].title).toContain('no video frames');
  });

  test('does not warn when the trim In is inside the video track', () => {
    const warnings = buildPlanWarnings(
      { warnings: [] },
      { isVFR: false, outputFormat: 'mp4', trimDuration: 30, targetSizeMB: 10, trimIn: 10, videoDuration: 60, duration: 120 }
    );
    expect(warnings).toHaveLength(0);
  });

  test('does not warn when the video track is not meaningfully shorter than the container', () => {
    // Normal file: videoDuration ≈ container duration. A trim to the very
    // end must not be flagged even though trimIn ≈ videoDuration.
    const warnings = buildPlanWarnings(
      { warnings: [] },
      { isVFR: false, outputFormat: 'mp4', trimDuration: 0.1, targetSizeMB: 10, trimIn: 59.99, videoDuration: 60, duration: 60.02 }
    );
    expect(warnings).toHaveLength(0);
  });

  test('does not warn when the video track duration is unknown', () => {
    const warnings = buildPlanWarnings(
      { warnings: [] },
      { isVFR: false, outputFormat: 'mp4', trimDuration: 30, targetSizeMB: 10, trimIn: 62, videoDuration: undefined }
    );
    expect(warnings).toHaveLength(0);
  });

  test('tolerates missing plan and context', () => {
    expect(buildPlanWarnings(null, {})).toEqual([]);
    expect(buildPlanWarnings(undefined, undefined)).toEqual([]);
  });
});
