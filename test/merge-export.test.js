const path = require('path');
const { planMergePostConvert, createMergeConverter } = require('../main/merge-export');
const { MAX_SIZE_RETRIES, SIZE_RETRY_FACTOR, sizeRetryTargets } = require('../main/export-planner');

const MB = 1024 * 1024;

function fakeFs({ size = 0 } = {}) {
  const calls = { copyFile: [], rename: [], renameSync: [], unlink: [] };
  return {
    calls,
    renameSync: jest.fn((from, to) => { calls.renameSync.push([from, to]); }),
    promises: {
      stat: jest.fn(async () => ({ size })),
      copyFile: jest.fn(async (from, to) => { calls.copyFile.push([from, to]); }),
      rename: jest.fn(async (from, to) => { calls.rename.push([from, to]); }),
      unlink: jest.fn(async (p) => { calls.unlink.push(p); })
    }
  };
}

function fakeMerger(sizes) {
  const calls = [];
  let index = 0;
  return {
    calls,
    postConvertMerged: jest.fn(async (input, options) => {
      calls.push({ input, options });
      const sizeMB = Array.isArray(sizes) ? sizes[Math.min(index, sizes.length - 1)] : sizes;
      index++;
      return { path: options.finalPath || 'out.mp4', sizeMB };
    })
  };
}

function makeConverter({ sizes = 12, fs = fakeFs(), merger = fakeMerger(sizes), ...rest } = {}) {
  return {
    converter: createMergeConverter({
      merger,
      fs,
      path,
      os: { tmpdir: () => 'C:\\temp' },
      isHardwareEncoderFailure: () => false,
      resolveCpuEncoder: () => 'libx264',
      ...rest
    }),
    merger,
    fs
  };
}

const convertArgs = (overrides = {}) => ({
  mergeOutputPath: 'C:\\out\\merged.mp4',
  outputPath: 'C:\\out\\final.mp4',
  outputExt: '.mp4',
  encoder: 'libx264',
  convertLabel: 'MP4',
  totalDurationSec: 60,
  ...overrides
});

describe('planMergePostConvert', () => {
  test('lossless MP4 merge with no target needs no conversion', () => {
    const plan = planMergePostConvert({ codec: 'h264', format: 'mp4' });
    expect(plan).toMatchObject({
      postFormat: 'mp4',
      postCodec: 'h264',
      needsPostConvert: false,
      sizeRetryable: false,
      isWebmRetry: false,
      postTargetSizeMB: null
    });
  });

  test('an explicit target makes a plain MP4 merge size-retryable', () => {
    const plan = planMergePostConvert({ codec: 'h264', format: 'mp4', targetSizeMB: 10 });
    expect(plan.needsPostConvert).toBe(true);
    expect(plan.sizeRetryable).toBe(true);
    expect(plan.isWebmRetry).toBe(false);
    expect(plan.postTargetSizeMB).toBe(10);
  });

  test('webm with a target uses the copy-and-rename retry path', () => {
    const plan = planMergePostConvert({ codec: 'vp9', format: 'webm', targetSizeMB: 20 });
    expect(plan.postCodec).toBe('vp9');
    expect(plan.isWebmRetry).toBe(true);
    expect(plan.sizeRetryable).toBe(true);
  });

  test('GIF and MP3 never size-retry', () => {
    expect(planMergePostConvert({ format: 'gif', targetSizeMB: 10 }).sizeRetryable).toBe(false);
    expect(planMergePostConvert({ format: 'mp3', targetSizeMB: 10 }).sizeRetryable).toBe(false);
  });

  test('AV1 forces a conversion unless the segments are already final', () => {
    expect(planMergePostConvert({ codec: 'av1', format: 'mp4' }).wantsAv1).toBe(true);
    expect(planMergePostConvert({ codec: 'av1', format: 'mp4', skipConvert: true }).wantsAv1).toBe(false);
  });

  test('skipConvert never schedules a post-conversion, even with a target', () => {
    const plan = planMergePostConvert({ codec: 'h264', format: 'mp4', targetSizeMB: 10, skipConvert: true });
    expect(plan.skipConvert).toBe(true);
    expect(plan.needsPostConvert).toBe(false);
    expect(plan.postTargetSizeMB).toBe(10);
  });

  test('resolution and non-MP4 containers force a conversion', () => {
    expect(planMergePostConvert({ format: 'mp4', resolution: '1280x720' }).needsPostConvert).toBe(true);
    expect(planMergePostConvert({ format: 'webm' }).needsPostConvert).toBe(true);
  });

  test('invalid targets are ignored', () => {
    expect(planMergePostConvert({ format: 'mp4', targetSizeMB: 0 }).postTargetSizeMB).toBeNull();
    expect(planMergePostConvert({ format: 'mp4', targetSizeMB: -5 }).postTargetSizeMB).toBeNull();
    // Numeric strings are accepted (IPC payloads are JSON, but a string is
    // unambiguous); non-numeric values are not.
    expect(planMergePostConvert({ format: 'mp4', targetSizeMB: '10' }).postTargetSizeMB).toBe(10);
    expect(planMergePostConvert({ format: 'mp4', targetSizeMB: 'ten' }).postTargetSizeMB).toBeNull();
  });

  test('an unknown format falls back to MP4', () => {
    expect(planMergePostConvert({ format: 'mkv' }).postFormat).toBe('mp4');
  });
});

describe('runConvertWithSizeRetry', () => {
  test('retries at a discounted target until the file fits', async () => {
    const { converter, merger } = makeConverter({ sizes: [12, 8] });
    const plan = planMergePostConvert({ format: 'mp4', targetSizeMB: 10 });
    const result = await converter.runConvertWithSizeRetry({ plan, ...convertArgs() });

    expect(merger.calls).toHaveLength(2);
    expect(merger.calls[0].options.targetSizeMB).toBe(10);
    expect(merger.calls[1].options.targetSizeMB).toBeCloseTo(10 * SIZE_RETRY_FACTOR, 5);
    expect(result).toEqual({ path: 'C:\\out\\final.mp4', sizeMB: 8 });
  });

  test('stops after the maximum attempts and returns the last conversion', async () => {
    const { converter, merger } = makeConverter({ sizes: 12 });
    const plan = planMergePostConvert({ format: 'mp4', targetSizeMB: 10 });
    const result = await converter.runConvertWithSizeRetry({ plan, ...convertArgs() });

    expect(merger.calls).toHaveLength(MAX_SIZE_RETRIES);
    expect(result.sizeMB).toBe(12);
  });

  test('a single non-retryable conversion is attempted once', async () => {
    const { converter, merger } = makeConverter({ sizes: 2 });
    const plan = planMergePostConvert({ format: 'gif', targetSizeMB: 5 });
    const result = await converter.runConvertWithSizeRetry({
      plan,
      ...convertArgs({ outputPath: 'C:\\out\\final.gif', outputExt: '.gif', convertLabel: 'GIF' })
    });

    expect(merger.calls).toHaveLength(1);
    expect(merger.calls[0].options.targetSizeMB).toBe(5);
    expect(result.path).toBe('C:\\out\\final.gif');
  });

  test('webm attempts write to unique temp siblings and rename the winner', async () => {
    const { converter, merger, fs } = makeConverter({ sizes: [15, 8] });
    const plan = planMergePostConvert({ format: 'webm', codec: 'vp9', targetSizeMB: 10 });
    const result = await converter.runConvertWithSizeRetry({
      plan,
      ...convertArgs({ outputPath: 'C:\\out\\final.webm', outputExt: '.webm', encoder: 'libvpx-vp9', convertLabel: 'WEBM' })
    });

    expect(merger.calls).toHaveLength(2);
    expect(merger.calls[0].input).toMatch(/^C:\\temp[\\/]clipsend-merge-src-.*-0\.mp4$/);
    expect(merger.calls[0].options.finalPath).toMatch(/\.clipsend-attempt-\d+-\d+-\d+-0\.webm$/);
    expect(fs.calls.copyFile).toHaveLength(2);
    // Each successful attempt is promoted to the destination before the next
    // retry starts, so both attempts leave a rename behind. Attempt names are
    // unique per run, so they cannot replace a file the user already has.
    expect(fs.calls.rename).toHaveLength(2);
    expect(fs.calls.rename[0][0]).toMatch(/^C:\\out\\final\.clipsend-attempt-\d+-\d+-\d+-0\.webm$/);
    expect(fs.calls.rename[0][1]).toBe('C:\\out\\final.webm');
    expect(fs.calls.rename[1][0]).toMatch(/^C:\\out\\final\.clipsend-attempt-\d+-\d+-\d+-1\.webm$/);
    expect(fs.calls.rename[1][1]).toBe('C:\\out\\final.webm');
    expect(result.path).toBe('C:\\out\\final.webm');
  });

  test('a locked webm destination keeps the finished attempt', async () => {
    const fs = fakeFs();
    fs.promises.rename.mockImplementation(async (from, to) => {
      fs.calls.rename.push([from, to]);
      const err = new Error("EPERM: operation not permitted, rename 'attempt.webm' -> 'final.webm'");
      err.code = 'EPERM';
      throw err;
    });
    const { converter } = makeConverter({ sizes: 8, fs });
    const plan = planMergePostConvert({ format: 'webm', codec: 'vp9', targetSizeMB: 10 });

    const error = await converter.runConvertWithSizeRetry({
      plan,
      ...convertArgs({ outputPath: 'C:\\out\\final.webm', outputExt: '.webm', encoder: 'libvpx-vp9', convertLabel: 'WEBM' })
    }).catch((err) => err);

    expect(error.promoteFailed).toBe(true);
    expect(error.message).toContain('final.webm');
    expect(error.message).toContain('read-only');
    expect(error.workPath).toMatch(/\.recovered-\d+-\d+-\d+\.webm$/);
    expect(error.message).toContain(error.workPath);
    expect(fs.calls.rename).toHaveLength(2);
    expect(fs.calls.renameSync).toHaveLength(1);
    expect(fs.calls.unlink).not.toContain(error.workPath);
    expect(fs.calls.unlink.some(p => /clipsend-merge-src-/.test(p))).toBe(true);
  });

  test('an MP4 retry keeps the merge intermediate until the last attempt', async () => {
    const { converter, merger } = makeConverter({ sizes: [15, 12, 8] });
    const plan = planMergePostConvert({ format: 'mp4', targetSizeMB: 10 });
    const result = await converter.runConvertWithSizeRetry({
      plan,
      ...convertArgs()
    });

    expect(merger.postConvertMerged).toHaveBeenCalledTimes(3);
    for (const call of merger.calls) {
      expect(call.input).toBe('C:\\out\\merged.mp4');
    }
    expect(merger.calls[0].options.keepInput).toBe(true);
    expect(merger.calls[1].options.keepInput).toBe(true);
    expect(merger.calls[2].options.keepInput).toBe(false);
    expect(result.sizeMB).toBe(8);
  });

  test('a failed first attempt propagates; a failed retry keeps the previous result', async () => {
    const ok = makeConverter({ sizes: [12, 8] });
    ok.merger.postConvertMerged
      .mockImplementationOnce(async (input, options) => ({ path: options.finalPath, sizeMB: 12 }))
      .mockImplementationOnce(async () => { throw new Error('retry boom'); });
    const plan = planMergePostConvert({ format: 'mp4', targetSizeMB: 10 });
    const result = await ok.converter.runConvertWithSizeRetry({ plan, ...convertArgs() });
    // First attempt succeeded (overshoot), retry failed: keep the first file.
    expect(result.sizeMB).toBe(12);

    const bad = makeConverter();
    bad.merger.postConvertMerged.mockImplementationOnce(async () => { throw new Error('first boom'); });
    await expect(bad.converter.runConvertWithSizeRetry({ plan, ...convertArgs() }))
      .rejects.toThrow('first boom');
  });

  test('a cancel aborts the retry loop', async () => {
    const { converter, merger } = makeConverter({ sizes: [12, 8] });
    merger.postConvertMerged
      .mockImplementationOnce(async () => { throw new Error('Cancelled'); })
      .mockResolvedValueOnce({ path: 'x', sizeMB: 8 });
    const plan = planMergePostConvert({ format: 'mp4', targetSizeMB: 10 });
    await expect(converter.runConvertWithSizeRetry({ plan, ...convertArgs() }))
      .rejects.toThrow(/cancell/i);
    expect(merger.postConvertMerged).toHaveBeenCalledTimes(1);
  });
});

describe('applyPostConvert', () => {
  const makeResult = () => ({
    success: true,
    filePath: 'C:\\out\\final.mp4',
    finalSizeMB: 12,
    strategy: 'concat_demuxer'
  });

  test('attaches the converted path, size and strategy', async () => {
    const { converter } = makeConverter({ sizes: 9 });
    const plan = planMergePostConvert({ format: 'mp4', targetSizeMB: 10 });
    const result = await converter.applyPostConvert({
      result: makeResult(),
      plan,
      encoder: 'libx264',
      convertLabel: 'MP4',
      ...convertArgs()
    });

    expect(result.filePath).toBe('C:\\out\\final.mp4');
    expect(result.finalSizeMB).toBe(9);
    expect(result.strategy).toBe('concat_demuxer + MP4 convert');
    expect(result.warning).toBeUndefined();
  });

  test('the plan carries the caller\'s color tags to the conversion', async () => {
    const { converter, merger } = makeConverter({ sizes: 9 });
    const plan = planMergePostConvert({
      format: 'mp4',
      targetSizeMB: 10,
      colorArgs: ['-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709']
    });
    await converter.applyPostConvert({
      result: makeResult(),
      plan,
      encoder: 'libx264',
      convertLabel: 'MP4',
      ...convertArgs()
    });

    expect(merger.calls[0].options.colorArgs).toEqual([
      '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709'
    ]);
  });

  test('warns when every retry is still over the target', async () => {
    const { converter } = makeConverter({ sizes: 12 });
    const plan = planMergePostConvert({ format: 'mp4', targetSizeMB: 10 });
    const result = await converter.applyPostConvert({
      result: makeResult(),
      plan,
      encoder: 'libx264',
      convertLabel: 'MP4',
      ...convertArgs()
    });

    expect(result.finalSizeMB).toBe(12);
    expect(result.warning).toMatch(/over the 10 MB target/);
  });

  test('a 1 MB floor target does not claim a lower-bitrate re-encode', async () => {
    // At the floor sizeRetryTargets yields a single target, so only one
    // attempt can run; the old warning still described a retry.
    expect(sizeRetryTargets(1, MAX_SIZE_RETRIES, SIZE_RETRY_FACTOR)).toEqual([1]);
    const { converter, merger } = makeConverter({ sizes: 5 });
    const plan = planMergePostConvert({ format: 'mp4', targetSizeMB: 1 });
    const result = await converter.applyPostConvert({
      result: makeResult(),
      plan,
      encoder: 'libx264',
      convertLabel: 'MP4',
      ...convertArgs()
    });

    expect(merger.postConvertMerged).toHaveBeenCalledTimes(1);
    expect(result.warning).toMatch(/over the 1 MB target/);
    expect(result.warning).not.toMatch(/lower bitrate|re-encoded/);
  });

  test('claims a lower-bitrate re-encode only after a retry ran', async () => {
    const { converter, merger } = makeConverter({ sizes: [12, 11] });
    const plan = planMergePostConvert({ format: 'mp4', targetSizeMB: 10 });
    const result = await converter.applyPostConvert({
      result: makeResult(),
      plan,
      encoder: 'libx264',
      convertLabel: 'MP4',
      ...convertArgs()
    });

    expect(merger.postConvertMerged.mock.calls.length).toBeGreaterThan(1);
    expect(result.warning).toMatch(/re-encoded it at a lower bitrate/);
  });

  test('a failed retry keeps the first file and does not claim a re-encode', async () => {
    const { converter, merger } = makeConverter({ sizes: 12 });
    merger.postConvertMerged
      .mockImplementationOnce(async (input, options) => ({ path: options.finalPath, sizeMB: 12 }))
      .mockImplementationOnce(async () => { throw new Error('retry boom'); });
    const plan = planMergePostConvert({ format: 'mp4', targetSizeMB: 10 });
    const result = await converter.applyPostConvert({
      result: makeResult(),
      plan,
      encoder: 'libx264',
      convertLabel: 'MP4',
      ...convertArgs()
    });

    expect(result.finalSizeMB).toBe(12);
    expect(result.warning).toMatch(/over the 10 MB target/);
    expect(result.warning).not.toMatch(/lower bitrate/);
  });

  test('skipConvert results are left for the size check, not converted again', async () => {
    const { converter, merger } = makeConverter({ sizes: 9 });
    const plan = planMergePostConvert({ format: 'mp4', targetSizeMB: 10, skipConvert: true });
    const result = await converter.applyPostConvert({
      result: makeResult(),
      plan,
      encoder: 'libx264',
      convertLabel: 'MP4',
      ...convertArgs()
    });

    expect(merger.postConvertMerged).not.toHaveBeenCalled();
    expect(result.finalSizeMB).toBe(12);
  });

  test('a cancelled conversion surfaces the merge as done', async () => {
    const { converter, merger } = makeConverter();
    merger.postConvertMerged.mockImplementationOnce(async () => { throw new Error('Cancelled'); });
    const plan = planMergePostConvert({ format: 'gif' });
    const result = await converter.applyPostConvert({
      result: makeResult(),
      plan,
      encoder: 'libx264',
      convertLabel: 'GIF',
      ...convertArgs({ outputPath: 'C:\\out\\final.gif', outputExt: '.gif' })
    });

    expect(result.filePath).toBe('C:\\out\\final.mp4');
    expect(result.warning).toBeUndefined();
  });

  test('a hardware encoder failure retries with the CPU encoder for that codec', async () => {
    const merger = fakeMerger(9);
    merger.postConvertMerged.mockImplementationOnce(async () => {
      throw Object.assign(new Error('hardware failed'), { ffmpegStderr: 'No NVENC capable devices found' });
    });
    const converter = createMergeConverter({
      merger,
      path,
      fs: fakeFs(),
      os: { tmpdir: () => 'C:\\temp' },
      isHardwareEncoderFailure: (enc) => enc === 'av1_nvenc',
      resolveCpuEncoder: () => 'libaom-av1'
    });
    const plan = planMergePostConvert({ codec: 'av1', format: 'mp4' });
    const result = await converter.applyPostConvert({
      result: makeResult(),
      plan,
      caps: {},
      convertLabel: 'AV1 (MP4)',
      ...convertArgs({ encoder: 'av1_nvenc' })
    });

    expect(merger.postConvertMerged.mock.calls[1][1].encoder).toBe('libaom-av1');
    expect(result.strategy).toContain('(CPU)');
  });
});

describe('ensureMergedFitsTarget', () => {
  const plan = () => planMergePostConvert({ format: 'mp4', targetSizeMB: 10, skipConvert: true });

  test('does nothing when the joined file fits, including the 1% tolerance', async () => {
    for (const size of [8 * MB, 10 * MB, 10.05 * MB]) {
      const merger = fakeMerger(9);
      const converter = createMergeConverter({
        merger, path, os: { tmpdir: () => 'C:\\temp' }, fs: fakeFs({ size })
      });
      const result = { success: true, filePath: 'merged.mp4', finalSizeMB: size / MB, strategy: 'concat_demuxer' };
      const out = await converter.ensureMergedFitsTarget({
        result, plan: plan(), encoder: 'libx264', convertLabel: 'MP4', totalDurationSec: 60
      });
      expect(out.finalSizeMB).toBeCloseTo(size / MB, 5);
      expect(merger.postConvertMerged).not.toHaveBeenCalled();
    }
  });

  test('re-encodes an over-target merge in place and updates the result', async () => {
    const merger = fakeMerger(9);
    const converter = createMergeConverter({
      merger, path, os: { tmpdir: () => 'C:\\temp' }, fs: fakeFs({ size: 15 * MB })
    });
    const result = { success: true, filePath: 'C:\\out\\merged.mp4', finalSizeMB: 15, strategy: 'concat_demuxer' };
    const out = await converter.ensureMergedFitsTarget({
      result, plan: plan(), encoder: 'libx264', convertLabel: 'MP4', totalDurationSec: 60
    });

    expect(merger.postConvertMerged).toHaveBeenCalledTimes(1);
    expect(merger.calls[0].options.finalPath).toBe('C:\\out\\merged.mp4');
    expect(merger.calls[0].options.targetSizeMB).toBe(10);
    expect(out.finalSizeMB).toBe(9);
    expect(out.strategy).toContain('re-encoded to fit 10 MB');
    expect(out.warning).toBeUndefined();
  });

  test('warns when the re-encode still misses the target', async () => {
    const merger = fakeMerger(11);
    const converter = createMergeConverter({
      merger, path, os: { tmpdir: () => 'C:\\temp' }, fs: fakeFs({ size: 15 * MB })
    });
    const result = { success: true, filePath: 'merged.mp4', finalSizeMB: 15, strategy: 'concat_demuxer' };
    const out = await converter.ensureMergedFitsTarget({
      result, plan: plan(), encoder: 'libx264', convertLabel: 'MP4', totalDurationSec: 60
    });

    expect(out.finalSizeMB).toBe(11);
    expect(out.warning).toMatch(/still could not fit/);
  });

  test('a failed or cancelled shrink keeps the file and explains it', async () => {
    for (const message of ['ffmpeg died', 'Cancelled']) {
      const merger = fakeMerger(9);
      merger.postConvertMerged.mockImplementationOnce(async () => { throw new Error(message); });
      const converter = createMergeConverter({
        merger, path, os: { tmpdir: () => 'C:\\temp' }, fs: fakeFs({ size: 15 * MB })
      });
      const result = { success: true, filePath: 'merged.mp4', finalSizeMB: 15, strategy: 'concat_demuxer' };
      const out = await converter.ensureMergedFitsTarget({
        result, plan: plan(), encoder: 'libx264', convertLabel: 'MP4', totalDurationSec: 60
      });

      expect(out.filePath).toBe('merged.mp4');
      expect(out.finalSizeMB).toBe(15);
      expect(out.warning).toBeTruthy();
      expect(out.warning).toMatch(/15 MB/);
    }
  });

  test('retries the final shrink with the CPU encoder after a hardware failure', async () => {
    const merger = fakeMerger(9);
    merger.postConvertMerged.mockRejectedValueOnce(
      Object.assign(new Error('init failed'), { ffmpegStderr: 'Could not open encoder' })
    );
    const resolveCpu = jest.fn(() => 'libx264');
    const converter = createMergeConverter({
      merger,
      path,
      os: { tmpdir: () => 'C:\\temp' },
      fs: fakeFs({ size: 15 * MB }),
      isHardwareEncoderFailure: (encoder, stderr) => encoder === 'h264_nvenc' && /Could not open/.test(stderr),
      resolveCpuEncoder: resolveCpu
    });
    const result = { success: true, filePath: 'merged.mp4', finalSizeMB: 15, strategy: 'concat_demuxer' };

    const out = await converter.ensureMergedFitsTarget({
      result,
      plan: plan(),
      encoder: 'h264_nvenc',
      caps: { nvenc: true },
      convertLabel: 'MP4',
      totalDurationSec: 60
    });

    expect(resolveCpu).toHaveBeenCalledWith('h264', { nvenc: true });
    expect(merger.postConvertMerged.mock.calls[0][1].encoder).toBe('h264_nvenc');
    expect(merger.postConvertMerged.mock.calls[1][1].encoder).toBe('libx264');
    expect(out.finalSizeMB).toBe(9);
    expect(out.strategy).toBe('concat_demuxer + re-encoded to fit 10 MB');
  });

  test('does not re-encode blind when the merged duration is unknown', async () => {
    const merger = fakeMerger(9);
    const converter = createMergeConverter({
      merger, path, os: { tmpdir: () => 'C:\\temp' }, fs: fakeFs({ size: 15 * MB })
    });
    const result = { success: true, filePath: 'merged.mp4', finalSizeMB: 15, strategy: 'concat_demuxer' };

    const out = await converter.ensureMergedFitsTarget({
      result, plan: plan(), encoder: 'libx264', convertLabel: 'MP4', totalDurationSec: 0
    });

    expect(merger.postConvertMerged).not.toHaveBeenCalled();
    expect(out.finalSizeMB).toBe(15);
    expect(out.warning).toMatch(/duration was unavailable/);
  });

  test('never runs without a target, success or a known format', async () => {
    const merger = fakeMerger(9);
    const converter = createMergeConverter({
      merger, path, os: { tmpdir: () => 'C:\\temp' }, fs: fakeFs({ size: 15 * MB })
    });
    const base = { success: true, filePath: 'merged.mp4', finalSizeMB: 15 };
    const noTarget = planMergePostConvert({ format: 'mp4', skipConvert: true });
    expect(await converter.ensureMergedFitsTarget({ result: base, plan: noTarget, encoder: 'libx264', totalDurationSec: 60 }))
      .toBe(base);
    expect(await converter.ensureMergedFitsTarget({ result: { ...base, success: false }, plan: plan(), encoder: 'libx264', totalDurationSec: 60 }))
      .toMatchObject({ success: false });
    const gifPlan = planMergePostConvert({ format: 'gif', targetSizeMB: 10, skipConvert: true });
    expect(await converter.ensureMergedFitsTarget({ result: base, plan: gifPlan, encoder: 'libx264', totalDurationSec: 60 }))
      .toBe(base);
    expect(merger.postConvertMerged).not.toHaveBeenCalled();
  });
});
