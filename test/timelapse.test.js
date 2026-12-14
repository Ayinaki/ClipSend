const {
  MIN_SPEED,
  MAX_SPEED,
  DEFAULT_SPEED,
  OUTPUT_FPS,
  normalizeSpeed,
  outputDurationSec,
  atempoChain,
  buildTimelapseOutputName,
  buildTimelapseArgs,
  buildTimelapsePlan
} = require('../main/timelapse');

/** The argument that follows `flag` in an FFmpeg argv array. */
function valueAfter(args, flag) {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

/** atempo factors from a filter string like "atempo=1.5,atempo=1.5". */
function atempoFactors(chain) {
  return chain.split(',').map((step) => Number(step.replace('atempo=', '')));
}

describe('normalizeSpeed', () => {
  test('accepts the ends of the range', () => {
    expect(normalizeSpeed(MIN_SPEED)).toBe(2);
    expect(normalizeSpeed(MAX_SPEED)).toBe(1000);
  });

  test('rejects values outside the range', () => {
    expect(normalizeSpeed(1)).toBeNull();
    expect(normalizeSpeed(1001)).toBeNull();
    expect(normalizeSpeed(0)).toBeNull();
    expect(normalizeSpeed(-60)).toBeNull();
  });

  test('rounds a fractional speed to a whole number', () => {
    expect(normalizeSpeed(2.4)).toBe(2);
    expect(normalizeSpeed(59.6)).toBe(60);
  });

  test('reads a numeric string', () => {
    expect(normalizeSpeed('60')).toBe(60);
  });

  test('rejects values that are not numbers', () => {
    expect(normalizeSpeed(null)).toBeNull();
    expect(normalizeSpeed(undefined)).toBeNull();
    expect(normalizeSpeed(NaN)).toBeNull();
    expect(normalizeSpeed('fast')).toBeNull();
  });
});

describe('outputDurationSec', () => {
  test('divides the source length by the speed', () => {
    expect(outputDurationSec(36000, 60)).toBe(600);
    expect(outputDurationSec(36000, 10)).toBe(3600);
    expect(outputDurationSec(60, 120)).toBe(0.5);
  });

  test('returns null for an unusable duration or speed', () => {
    expect(outputDurationSec(0, 60)).toBeNull();
    expect(outputDurationSec(-5, 60)).toBeNull();
    expect(outputDurationSec(undefined, 60)).toBeNull();
    expect(outputDurationSec(36000, 1)).toBeNull();
    expect(outputDurationSec(36000, 1001)).toBeNull();
  });
});

describe('atempoChain', () => {
  test.each([10, 30, 60, 120, 1000])('stays within atempo limits and multiplies out to %ix', (speed) => {
    const factors = atempoFactors(atempoChain(speed));

    // atempo refuses anything above 2 per instance.
    for (const factor of factors) {
      expect(factor).toBeLessThanOrEqual(2);
      expect(factor).toBeGreaterThan(1);
    }

    const product = factors.reduce((total, factor) => total * factor, 1);
    expect(Math.abs(product - speed) / speed).toBeLessThan(0.001);
  });

  test('uses one step below 2x, where no chain is needed', () => {
    expect(atempoFactors(atempoChain(2))).toEqual([2]);
  });
});

describe('buildTimelapseOutputName', () => {
  test('puts the speed in the name, from the source', () => {
    expect(buildTimelapseOutputName('D:\\vods\\My Vod.mp4', 60)).toBe('My Vod - 60x');
  });

  test('sanitizes Windows-illegal characters', () => {
    const name = buildTimelapseOutputName('D:\\vods\\a<b>c:d"e|f?.mp4', 30);
    expect(name).not.toMatch(/[<>:"/\\|?*]/);
    expect(name.endsWith(' - 30x')).toBe(true);
  });

  test('never ends the name with a dot or a space', () => {
    // The speed suffix always follows the source stem, so a dot inside the
    // stem is legal. A trailing dot of the final name is not, and the shared
    // sanitizer is what guarantees that.
    const name = buildTimelapseOutputName('D:\\vods\\clip. ', 60);
    expect(name).not.toMatch(/[. ]$/);
    expect(name.endsWith(' - 60x')).toBe(true);
  });

  test('names a path with no extension from its stem', () => {
    expect(buildTimelapseOutputName('/tmp/vod', 10)).toBe('vod - 10x');
  });

  test('falls back to the default speed when the value is unusable', () => {
    expect(buildTimelapseOutputName('D:\\vods\\vod.mp4', 1)).toBe(`vod - ${DEFAULT_SPEED}x`);
    expect(buildTimelapseOutputName('D:\\vods\\vod.mp4', null)).toBe(`vod - ${DEFAULT_SPEED}x`);
  });
});

describe('buildTimelapseArgs', () => {
  const base = { inputPath: 'D:\\vods\\vod.mp4', speed: 60 };

  test('retimes the video with setpts and a constant fps', () => {
    expect(valueAfter(buildTimelapseArgs(base), '-vf')).toBe(`setpts=PTS/60,fps=${OUTPUT_FPS},scale=trunc(iw/2)*2:trunc(ih/2)*2`);
  });

  test('drops the audio by default', () => {
    const args = buildTimelapseArgs(base);
    expect(args).toContain('-an');
    expect(args).not.toContain('-af');
  });

  test('keeps a sped-up AAC track when asked', () => {
    const args = buildTimelapseArgs({ ...base, keepAudio: true });
    expect(args).not.toContain('-an');
    expect(valueAfter(args, '-af')).toMatch(/atempo=/);
    expect(valueAfter(args, '-c:a')).toBe('aac');
  });

  test('encodes H.264 with the fast preset and the privacy map flags', () => {
    const args = buildTimelapseArgs(base);
    expect(valueAfter(args, '-c:v')).toBe('libx264');
    // Max Quality off: the faster preset and the higher CRF.
    expect(valueAfter(args, '-preset')).toBe('veryfast');
    expect(valueAfter(args, '-crf')).toBe('23');
    expect(valueAfter(args, '-pix_fmt')).toBe('yuv420p');
    expect(valueAfter(args, '-movflags')).toBe('+faststart');
    expect(valueAfter(args, '-map_metadata')).toBe('-1');
    expect(valueAfter(args, '-map_chapters')).toBe('-1');
  });

  test('Max Quality switches to the higher-quality preset and CRF', () => {
    const args = buildTimelapseArgs({ ...base, maxQuality: true });
    expect(valueAfter(args, '-preset')).toBe('fast');
    expect(valueAfter(args, '-crf')).toBe('20');
  });

  test('carries the color tags it is given', () => {
    const colorArgs = ['-colorspace', 'bt709'];
    const args = buildTimelapseArgs({ ...base, colorArgs });
    expect(args).toContain('-colorspace');
    expect(valueAfter(args, '-colorspace')).toBe('bt709');
  });
});

describe('buildTimelapsePlan', () => {
  const mediaInfo = {
    filePath: 'D:\\vods\\vod.mp4',
    duration: 36000,
    videoCodec: 'h264',
    audioTracks: [{ codec: 'aac', audioOrdinal: 0 }]
  };

  test('plans one single pass against the output clock', () => {
    const plan = buildTimelapsePlan({ mediaInfo, speed: 60 });
    expect(plan.isSinglePass).toBe(true);
    expect(plan.outputFormat).toBe('mp4');
    expect(plan.clipDuration).toBe(600);
    expect(plan.sourceVideoCodec).toBe('h264');
    expect(plan.singlePassArgs).toEqual(expect.arrayContaining(['-vf', 'setpts=PTS/60,fps=30,scale=trunc(iw/2)*2:trunc(ih/2)*2']));
  });

  test('reserves no audio bitrate unless audio is kept', () => {
    expect(buildTimelapsePlan({ mediaInfo, speed: 60 }).audioBitrateKbps).toBe(0);
    const withAudio = buildTimelapsePlan({ mediaInfo, speed: 60, keepAudio: true });
    expect(withAudio.audioBitrateKbps).toBe(128);
    expect(withAudio.sourceAudioCodec).toBe('aac');
  });

  test('refuses a speed below the minimum', () => {
    expect(() => buildTimelapsePlan({ mediaInfo, speed: 1 })).toThrow(/2x and 1000x/);
  });

  test('refuses a source whose length could not be read', () => {
    expect(() => buildTimelapsePlan({ mediaInfo: { filePath: 'x.mp4' }, speed: 60 }))
      .toThrow(/could not read this file's length/);
  });

  test('refuses a run that would produce less than one frame', () => {
    // 0.01s at 1000x is far below 1/30s.
    expect(() => buildTimelapsePlan({ mediaInfo: { ...mediaInfo, duration: 0.01 }, speed: 1000 }))
      .toThrow(/less than a frame/);
  });
});
