const {
  resolveExportMode,
  classifyExportResult,
  buildSegmentPlan,
  buildSegmentSettings,
  segmentOutputPath,
  buildMergeDestination,
  buildMergeTrims,
  buildMergeOptions,
  buildMergeModeOptions,
  describeMergeStrategy,
  trimPlanWindow,
  summarizeResults,
  separateExportNote
} = require('../../renderer/export-runner.js');

const BASE_PLAN = {
  outputFormat: 'mp4',
  codec: 'h264',
  width: 1920,
  height: 1080,
  videoBitrateKbps: 2500,
  audioBitrateKbps: 128,
  targetSizeMB: 37,
  estimatedSizeMB: 36.4,
  crfValue: 19
};

describe('resolveExportMode', () => {
  test('MP4 multi-trim follows the selected mode', () => {
    expect(resolveExportMode({ outputFormat: 'mp4', isMultiTrim: true, selectedMode: 'merged' }))
      .toEqual({ isMp3: false, isGif: false, exportMode: 'merged', isMerged: true });
    expect(resolveExportMode({ outputFormat: 'mp4', isMultiTrim: true, selectedMode: 'separate' }))
      .toEqual({ isMp3: false, isGif: false, exportMode: 'separate', isMerged: false });
  });

  test('merged only applies to a multi-trim selection', () => {
    const mode = resolveExportMode({ outputFormat: 'mp4', isMultiTrim: false, selectedMode: 'merged' });
    expect(mode.exportMode).toBe('merged');
    expect(mode.isMerged).toBe(false);
  });

  test('GIF is always separate, even when the UI says merged', () => {
    const mode = resolveExportMode({ outputFormat: 'gif', isMultiTrim: true, selectedMode: 'merged' });
    expect(mode).toMatchObject({ isGif: true, exportMode: 'separate', isMerged: false });
  });

  test('MP3 joins multiple spans into one audio file', () => {
    const mode = resolveExportMode({ outputFormat: 'mp3', isMultiTrim: true, selectedMode: 'separate' });
    expect(mode).toMatchObject({ isMp3: true, exportMode: 'merged', isMerged: true });
  });

  test('a single-span MP3 ignores a stale merged selection', () => {
    expect(resolveExportMode({ outputFormat: 'mp3', isMultiTrim: false, selectedMode: 'merged' }))
      .toMatchObject({ exportMode: 'separate', isMerged: false });
  });

  test('defaults to separate when no mode is supplied', () => {
    expect(resolveExportMode({ outputFormat: 'webm', isMultiTrim: true }).exportMode).toBe('separate');
  });
});

describe('classifyExportResult', () => {
  test.each([
    [null, 'dismissed'],
    [undefined, 'dismissed'],
    [{ cancelled: true }, 'cancelled'],
    [{ fallbackToCpu: true }, 'cpu-fallback'],
    [{ success: false, error: 'boom' }, 'failed'],
    [{ success: true, filePath: 'x.mp4' }, 'success']
  ])('%p -> %s', (result, expected) => {
    expect(classifyExportResult(result)).toBe(expected);
  });
});

describe('buildSegmentPlan', () => {
  test('overrides the trim window and encoder without mutating the base', () => {
    const plan = buildSegmentPlan(BASE_PLAN, { in: 12, out: 18 }, 'libsvtav1');
    expect(plan).toMatchObject({ trimIn: 12, trimOut: 18, encoder: 'libsvtav1', width: 1920 });
    expect(BASE_PLAN.trimIn).toBeUndefined();
    expect(BASE_PLAN.encoder).toBeUndefined();
  });
});

describe('buildSegmentSettings', () => {
  const context = {
    selectedAudioTrackIndex: 1,
    hwAccel: 'cpu',
    videoCodec: 'h264',
    encoders: { libx264: true },
    disableAutoDownscale: false,
    crop: { enable: false },
    manualResolution: null,
    outputFormat: 'mp4',
    maxQuality: true,
    playbackSpeed: 1,
    watermark: null,
    audio: { volume: 1, muted: false }
  };

  test('separate export uses the picked preset size', () => {
    const settings = buildSegmentSettings({
      basePlan: BASE_PLAN,
      preset: { mode: 'size-limit', sizeMB: 20 },
      isMp3: false,
      exportMode: 'separate',
      context
    });
    expect(settings).toMatchObject({ mode: 'size-limit', targetSizeMB: 20, outputFormat: 'mp4', maxQuality: true });
    expect(settings.selectedAudioTrackIndex).toBe(1);
  });

  test('separate export propagates a custom target from the base plan', () => {
    // The bug this pins: the custom value lives in an input, not the preset,
    // and the per-segment loop used to fall back to the planner default.
    const settings = buildSegmentSettings({
      basePlan: { ...BASE_PLAN, targetSizeMB: 37.5 },
      preset: { mode: 'size-limit', isCustom: true },
      isMp3: false,
      exportMode: 'separate',
      context
    });
    expect(settings.targetSizeMB).toBe(37.5);
  });

  test('separate export refuses an invalid custom target', () => {
    expect(() => buildSegmentSettings({
      basePlan: { ...BASE_PLAN, targetSizeMB: null },
      preset: { mode: 'size-limit', isCustom: true },
      isMp3: false,
      exportMode: 'separate',
      context
    })).toThrow('Enter a valid target size in MB before exporting.');
  });

  test('separate auto preset carries the CRF', () => {
    const settings = buildSegmentSettings({
      basePlan: BASE_PLAN,
      preset: { mode: 'auto', crfValue: 19 },
      isMp3: false,
      exportMode: 'separate',
      context
    });
    expect(settings).toMatchObject({ mode: 'auto', crfValue: 19 });
  });

  test('MP3 ignores the preset and uses the 10 MB audio default', () => {
    const settings = buildSegmentSettings({
      basePlan: { ...BASE_PLAN, outputFormat: 'mp3' },
      preset: { mode: 'auto', crfValue: 19 },
      isMp3: true,
      exportMode: 'separate',
      context: { ...context, outputFormat: 'mp3' }
    });
    expect(settings).toMatchObject({ mode: 'size-limit', targetSizeMB: 10 });
  });

  test('merged export forces the base plan bitrate when size-capped', () => {
    const settings = buildSegmentSettings({
      basePlan: BASE_PLAN,
      preset: { mode: 'size-limit', sizeMB: 20 },
      isMp3: false,
      exportMode: 'merged',
      context
    });
    expect(settings).toMatchObject({
      mode: 'custom',
      customBitrateKbps: 2500,
      audioBitrateKbps: 128
    });
    expect(settings.targetSizeMB).toBeUndefined();
  });

  test('merged export falls back to the base plan CRF when uncapped', () => {
    const { targetSizeMB, ...uncapped } = BASE_PLAN;
    const settings = buildSegmentSettings({
      basePlan: uncapped,
      preset: { mode: 'size-limit', sizeMB: 20 },
      isMp3: false,
      exportMode: 'merged',
      context
    });
    expect(settings).toMatchObject({ mode: 'auto', crfValue: 19 });
  });

  test('CPU fallback rebuilds the original plan mode', () => {
    const auto = buildSegmentSettings({
      basePlan: { ...BASE_PLAN, crfValue: 23 },
      preset: { mode: 'size-limit', sizeMB: 20 },
      isMp3: false,
      exportMode: 'merged',
      fallback: true,
      context
    });
    expect(auto).toMatchObject({ mode: 'auto', crfValue: 23 });

    // A real size-limit plan has no CRF; the fixture's 19 would (correctly)
    // win the "rebuild from the plan" check first.
    const { crfValue, ...sizeCappedPlan } = BASE_PLAN;
    const capped = buildSegmentSettings({
      basePlan: sizeCappedPlan,
      preset: {},
      isMp3: false,
      exportMode: 'merged',
      fallback: true,
      context
    });
    expect(capped).toMatchObject({ mode: 'size-limit', targetSizeMB: 37 });

    const { targetSizeMB: _target, crfValue: _crf, ...uncapped } = BASE_PLAN;
    const custom = buildSegmentSettings({
      basePlan: uncapped,
      preset: {},
      isMp3: false,
      exportMode: 'merged',
      fallback: true,
      context
    });
    expect(custom).toMatchObject({ mode: 'custom', customBitrateKbps: 2500, audioBitrateKbps: 128 });
  });
});

describe('segmentOutputPath', () => {
  test('uses .webm for WebM so the muxer matches the segments', () => {
    expect(segmentOutputPath({ tempDir: 'C:\\Temp', index: 2, outputFormat: 'webm', timestamp: 1234 }))
      .toBe('C:\\Temp\\clipsend-seg-1234-2.webm');
  });

  test('uses .mp4 for MP4 and GIF segments (GIF is forced separate)', () => {
    expect(segmentOutputPath({ tempDir: 'C:\\Temp', index: 0, outputFormat: 'mp4', timestamp: 99 }))
      .toBe('C:\\Temp\\clipsend-seg-99-0.mp4');
    expect(segmentOutputPath({ tempDir: 'C:\\Temp', index: 1, outputFormat: 'gif', timestamp: 99 }))
      .toBe('C:\\Temp\\clipsend-seg-99-1.mp4');
  });

  test('uses .mp3 for audio spans that get joined afterwards', () => {
    expect(segmentOutputPath({ tempDir: 'C:\\Temp', index: 0, outputFormat: 'mp3', timestamp: 99 }))
      .toBe('C:\\Temp\\clipsend-seg-99-0.mp3');
  });
});

describe('buildMergeDestination', () => {
  test('derives template variables from the source clip', () => {
    const vars = buildMergeDestination({
      mediaInfo: { filePath: 'C:\\Videos\\holiday\\clip #1.final.mp4' },
      plan: BASE_PLAN
    });
    expect(vars).toEqual({
      name: 'clip #1.final',
      codec: 'h264',
      res: '1920x1080',
      sizeMB: 37,
      format: 'mp4'
    });
  });

  test('handles POSIX separators and a missing plan size', () => {
    const vars = buildMergeDestination({
      mediaInfo: { filePath: '/home/me/take.webm' },
      plan: { outputFormat: 'webm', width: 1280, height: 720, estimatedSizeMB: 12.5 }
    });
    expect(vars).toMatchObject({ name: 'take', sizeMB: 12.5, format: 'webm', res: '1280x720' });
  });

  test('falls back to Merged Video without a source', () => {
    expect(buildMergeDestination({ mediaInfo: null, plan: null })).toEqual({
      name: 'Merged Video',
      codec: null,
      res: null,
      sizeMB: null,
      format: null
    });
  });
});

describe('buildMergeOptions', () => {
  test('always skips conversion, carries the cap, duration and audio flag', () => {
    expect(buildMergeOptions({ outputFormat: 'webm', codec: 'vp9', targetSizeMB: 20, totalDurationSec: 12.5, hasAudio: false }))
      .toEqual({ skipConvert: true, audioOnly: false, format: 'webm', codec: 'vp9', hasAudio: false, targetSizeMB: 20, totalDurationSec: 12.5 });
  });

  test('marks MP3 joins as audio-only', () => {
    expect(buildMergeOptions({ outputFormat: 'mp3' })).toMatchObject({ audioOnly: true });
  });

  test('normalizes a missing target and duration to null', () => {
    expect(buildMergeOptions({ outputFormat: 'mp4', codec: 'h264' }))
      .toMatchObject({ targetSizeMB: null, totalDurationSec: null });
    expect(buildMergeOptions({ totalDurationSec: 0 })).toMatchObject({ totalDurationSec: null });
  });
});

describe('describeMergeStrategy', () => {
  test('labels the base strategies and keeps conversion suffixes', () => {
    expect(describeMergeStrategy('concat_demuxer')).toBe('Lossless fast merge');
    expect(describeMergeStrategy('concat_filter')).toBe('Re-encoded');
    expect(describeMergeStrategy('concat_filter (playback speed 2x)'))
      .toBe('Re-encoded (playback speed 2x)');
    expect(describeMergeStrategy('concat_demuxer + re-encoded to fit 10 MB'))
      .toBe('Lossless fast merge (re-encoded to fit 10 MB)');
    expect(describeMergeStrategy('concat_demuxer + conversion cancelled (saved as MP4)'))
      .toBe('Lossless fast merge (conversion cancelled (saved as MP4))');
  });

  test('passes unknown strategies through and handles empty values', () => {
    expect(describeMergeStrategy('some_future_merge')).toBe('some_future_merge');
    expect(describeMergeStrategy('')).toBeNull();
    expect(describeMergeStrategy(null)).toBeNull();
  });
});

describe('trimPlanWindow', () => {
  const segments = [
    { in: 2, out: 5 },
    { in: 10, out: 22 },
    { in: 30, out: 33 }
  ];

  test('uses the full selection for a merged multi-segment export', () => {
    expect(trimPlanWindow({
      segments, selectedMode: 'merged', outputFormat: 'mp4',
      trimIn: 2, trimOut: 33, totalDuration: 18
    })).toEqual({ trimIn: 0, trimOut: 18 });
  });

  test('uses the longest segment for separate output, including GIF', () => {
    expect(trimPlanWindow({
      segments, selectedMode: 'separate', outputFormat: 'mp4',
      trimIn: 2, trimOut: 33, totalDuration: 18
    })).toEqual({ trimIn: 10, trimOut: 22 });

    expect(trimPlanWindow({
      segments, selectedMode: 'merged', outputFormat: 'gif',
      trimIn: 2, trimOut: 33, totalDuration: 18
    })).toEqual({ trimIn: 10, trimOut: 22 });
  });

  test('MP3 forces the full selection because it joins the spans', () => {
    expect(trimPlanWindow({
      segments, selectedMode: 'separate', outputFormat: 'mp3',
      trimIn: 2, trimOut: 33, totalDuration: 18
    })).toEqual({ trimIn: 0, trimOut: 18 });
  });

  test('leaves a single segment unchanged', () => {
    expect(trimPlanWindow({
      segments: [{ in: 4, out: 9 }], selectedMode: 'merged', outputFormat: 'mp4',
      trimIn: 4, trimOut: 9, totalDuration: 5
    })).toEqual({ trimIn: 4, trimOut: 9 });
  });
});

describe('buildMergeTrims', () => {
  test('forwards a one-span cleanup so the merger can fade it', () => {
    const [trim] = buildMergeTrims([{
      trimIn: 0,
      trimOut: 8,
      segments: [{ startSec: 0, endSec: 8, fadeInSec: 0, fadeOutSec: 0.08 }],
      deadAirRemoved: true
    }]);
    expect(trim).toEqual({
      trimIn: 0,
      trimOut: 8,
      segments: [{ startSec: 0, endSec: 8, fadeInSec: 0, fadeOutSec: 0.08 }]
    });
  });

  test('keeps multi-range cleanup and ignores a plain trim', () => {
    const trims = buildMergeTrims([
      { trimIn: 1, trimOut: 9, segments: [{ startSec: 1, endSec: 4 }, { startSec: 6, endSec: 9 }] },
      { trimIn: 2, trimOut: 5, mediaInfo: { duration: 5 } }
    ]);
    expect(trims[0].segments).toHaveLength(2);
    expect(trims[1]).toEqual({ trimIn: 2, trimOut: 5 });
  });
});

describe('buildMergeModeOptions', () => {
  test('keeps format, target, speed and audio settings for a queued merge', () => {
    expect(buildMergeModeOptions({
      outputFormat: 'webm', resolution: '1280x720', targetSizeMB: 50,
      totalDurationSec: 12.5, speed: 2, watermark: { x: 1 }, muted: false,
      volume: 0.5, audioEdgeFadeSec: 0.06
    })).toEqual({
      format: 'webm', resolution: '1280x720', targetSizeMB: 50,
      totalDurationSec: 12.5, speed: 2, watermark: { x: 1 }, muted: false,
      volume: 0.5, audioEdgeFadeSec: 0.06
    });
  });

  test('drops the size target for GIF and fills safe defaults', () => {
    expect(buildMergeModeOptions({ outputFormat: 'gif', targetSizeMB: 20, speed: 0 })).toEqual({
      format: 'gif', resolution: 'native', targetSizeMB: null,
      totalDurationSec: null, speed: 1, watermark: null, muted: false,
      volume: 1, audioEdgeFadeSec: 0
    });
  });
});

describe('summarizeResults', () => {
  test('sums sizes while keeping the last file size separate', () => {
    const summary = summarizeResults([
      { filePath: 'a.mp4', finalSizeMB: 4.25 },
      { filePath: 'b.mp4', finalSizeMB: '3.5', warning: 'over target' }
    ]);
    expect(summary.finalFilePath).toBe('b.mp4');
    expect(summary.lastFileSizeMB).toBe(3.5);
    expect(summary.totalFinalSizeMB).toBeCloseTo(7.75, 5);
    expect(summary.warnings).toEqual(['over target']);
  });

  test('tolerates missing sizes and an empty list', () => {
    expect(summarizeResults([])).toEqual({
      finalFilePath: null, lastFileSizeMB: 0, totalFinalSizeMB: 0, warnings: []
    });
    const summary = summarizeResults([{ filePath: 'a.mp4', finalSizeMB: 'nope' }]);
    expect(summary.lastFileSizeMB).toBe(0);
    expect(summary.totalFinalSizeMB).toBe(0);
  });
});

describe('separateExportNote', () => {
  test('states the clip count and the total', () => {
    expect(separateExportNote({ count: 3, totalFinalSizeMB: 7.756 }))
      .toBe('Exported 3 separate clips (7.76 MB total).');
  });
});
