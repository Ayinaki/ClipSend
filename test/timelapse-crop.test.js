const {
  normalizeCrop,
  buildTimelapseArgs,
  buildTimelapsePlan
} = require('../main/timelapse');

/** The argument that follows `flag` in an FFmpeg argv array. */
function valueAfter(args, flag) {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

describe('normalizeCrop', () => {
  test('keeps a rectangle that already fits the frame', () => {
    expect(normalizeCrop({ enable: true, x: 420, y: 0, w: 1080, h: 1080 }, 1920, 1080))
      .toEqual({ x: 420, y: 0, w: 1080, h: 1080 });
  });

  test('is null unless cropping is on', () => {
    expect(normalizeCrop(null, 1920, 1080)).toBeNull();
    expect(normalizeCrop({ enable: false, x: 0, y: 0, w: 100, h: 100 }, 1920, 1080)).toBeNull();
  });

  test('floors an odd size to even, as yuv420p needs', () => {
    expect(normalizeCrop({ enable: true, x: 1, y: 1, w: 1081, h: 779 }, 1920, 1080))
      .toEqual({ x: 1, y: 1, w: 1080, h: 778 });
  });

  test('pulls a rectangle back inside the frame', () => {
    expect(normalizeCrop({ enable: true, x: 1800, y: 1000, w: 1080, h: 720 }, 1920, 1080))
      .toEqual({ x: 840, y: 360, w: 1080, h: 720 });
  });

  test('caps a rectangle larger than the frame at the frame', () => {
    expect(normalizeCrop({ enable: true, x: 0, y: 0, w: 5000, h: 5000 }, 1920, 1080))
      .toEqual({ x: 0, y: 0, w: 1920, h: 1080 });
  });

  test('rejects a rectangle with no usable size or an unknown frame', () => {
    expect(normalizeCrop({ enable: true, x: 0, y: 0, w: 0, h: 100 }, 1920, 1080)).toBeNull();
    expect(normalizeCrop({ enable: true, x: 0, y: 0, w: 100, h: 100 }, 0, 0)).toBeNull();
    expect(normalizeCrop({ enable: true }, 1920, 1080)).toBeNull();
  });
});

describe('buildTimelapseArgs crop filter', () => {
  const base = { inputPath: 'D:\\vods\\vod.mp4', speed: 60, sourceWidth: 1920, sourceHeight: 1080 };

  test('crops before setpts, fps and the even-size scale', () => {
    const args = buildTimelapseArgs({
      ...base,
      crop: { enable: true, x: 420, y: 0, w: 1080, h: 1080 }
    });
    expect(valueAfter(args, '-vf'))
      .toBe('crop=1080:1080:420:0,setpts=PTS/60,fps=30,scale=trunc(iw/2)*2:trunc(ih/2)*2');
  });

  test('leaves the chain alone when cropping is off', () => {
    const args = buildTimelapseArgs({ ...base, crop: { enable: false } });
    expect(valueAfter(args, '-vf'))
      .toBe('setpts=PTS/60,fps=30,scale=trunc(iw/2)*2:trunc(ih/2)*2');
  });

  test('an odd crop rectangle is evened out in the filter itself', () => {
    const args = buildTimelapseArgs({
      ...base,
      crop: { enable: true, x: 3, y: 5, w: 801, h: 601 }
    });
    expect(valueAfter(args, '-vf')).toContain('crop=800:600:3:5,');
  });
});

describe('buildTimelapsePlan with a crop', () => {
  const mediaInfo = {
    filePath: 'D:\\vods\\vod.mp4',
    duration: 3600,
    width: 1920,
    height: 1080,
    videoCodec: 'h264',
    audioTracks: [{ codec: 'aac', audioOrdinal: 0 }]
  };

  test('the planned chain crops first, so the output is the cropped size', () => {
    const plan = buildTimelapsePlan({
      mediaInfo,
      speed: 60,
      crop: { enable: true, x: 0, y: 0, w: 1080, h: 1080 }
    });
    const filters = valueAfter(plan.singlePassArgs, '-vf');
    expect(filters.startsWith('crop=1080:1080:0:0,')).toBe(true);
    expect(filters).toContain('setpts=PTS/60');
    expect(plan.singlePassArgs).not.toContain('-s');
  });

  test('no crop means the same chain as before', () => {
    const plan = buildTimelapsePlan({ mediaInfo, speed: 60 });
    expect(valueAfter(plan.singlePassArgs, '-vf'))
      .toBe('setpts=PTS/60,fps=30,scale=trunc(iw/2)*2:trunc(ih/2)*2');
  });

  test('refuses an enabled crop that cannot be applied instead of exporting everything', () => {
    expect(() => buildTimelapsePlan({
      mediaInfo,
      speed: 60,
      crop: { enable: true, x: 0, y: 0, w: 0, h: 0 }
    })).toThrow(/crop area does not fit/);
  });
});
