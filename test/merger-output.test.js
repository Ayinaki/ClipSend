/**
 * Destination safety for the merge pipeline.
 *
 * The merger used to write its joins and conversions straight to the path the
 * user picked, with FFmpeg's `-y`, and unlink that path on failure. These tests
 * pin the newer rule: work happens in a sibling, and the destination is only
 * replaced by a complete file. A failed run must leave an existing export byte
 * for byte as it was.
 *
 * Real filesystem, a stubbed `_runProcess` / join method: no FFmpeg needed, but
 * the rename and cleanup behavior is the real one.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { Merger } = require('../main/merger');

describe('merge destination safety', () => {
  let dir;
  let merger;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clipsend-merger-output-'));
    merger = new Merger();
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function writeFile(name, contents) {
    const filePath = path.join(dir, name);
    fs.writeFileSync(filePath, contents, 'utf8');
    return filePath;
  }

  function readFile(filePath) {
    return fs.readFileSync(filePath, 'utf8');
  }

  function leftoverFiles(fragment) {
    return fs.readdirSync(dir).filter(name => name.includes(fragment));
  }

  function stubCompatibility() {
    const clip = (filePath) => ({
      filePath,
      duration: 10,
      videoCodec: 'h264',
      width: 1280,
      height: 720,
      fps: 30,
      pixFmt: 'yuv420p',
      audioCodec: null,
      audioTracks: []
    });
    merger.checkCompatibility = jest.fn(async () => ({
      compatible: true,
      clips: [clip(path.join(dir, 'a.mp4')), clip(path.join(dir, 'b.mp4'))],
      reason: null
    }));
  }

  test('shutdown blocks a join before it probes or spawns', async () => {
    merger.checkCompatibility = jest.fn();
    merger.shutdown();

    const result = await merger.runMerge(
      [path.join(dir, 'a.mp4'), path.join(dir, 'b.mp4')],
      path.join(dir, 'joined.mp4')
    );

    expect(result).toEqual({ success: false, cancelled: true });
    expect(merger.checkCompatibility).not.toHaveBeenCalled();
  });

  test('a failed join leaves the existing destination untouched', async () => {
    const outputPath = writeFile('joined.mp4', 'previous export');
    stubCompatibility();
    merger._runConcatDemuxer = jest.fn(async () => { throw new Error('join boom'); });

    await expect(merger.runMerge([path.join(dir, 'a.mp4'), path.join(dir, 'b.mp4')], outputPath))
      .rejects.toThrow('join boom');

    expect(readFile(outputPath)).toBe('previous export');
    expect(leftoverFiles('.merge-')).toEqual([]);
  });

  test('a successful join replaces the destination from the sibling', async () => {
    const outputPath = writeFile('joined.mp4', 'previous export');
    stubCompatibility();
    let workSeen = null;
    merger._runConcatDemuxer = jest.fn(async (files, workPath) => {
      workSeen = workPath;
      fs.writeFileSync(workPath, 'new export', 'utf8');
    });

    const result = await merger.runMerge(
      [path.join(dir, 'a.mp4'), path.join(dir, 'b.mp4')],
      outputPath
    );

    expect(workSeen).not.toBe(outputPath);
    expect(path.dirname(workSeen)).toBe(dir);
    expect(readFile(outputPath)).toBe('new export');
    expect(result.filePath).toBe(outputPath);
    expect(fs.existsSync(workSeen)).toBe(false);
  });

  test('a failed audio concat leaves an existing MP3 untouched', async () => {
    const outputPath = writeFile('joined.mp3', 'previous audio');
    merger._runProcess = jest.fn(async () => { throw new Error('concat boom'); });

    await expect(merger.concatAudio([path.join(dir, 'a.mp3'), path.join(dir, 'b.mp3')], outputPath))
      .rejects.toThrow('concat boom');

    expect(readFile(outputPath)).toBe('previous audio');
    expect(leftoverFiles('.audio-')).toEqual([]);
  });

  test('a failed conversion leaves the destination and the intermediate intact', async () => {
    const inputPath = writeFile('intermediate.mp4', 'intermediate');
    const finalPath = writeFile('final.mp4', 'previous export');
    merger._runProcess = jest.fn(async () => { throw new Error('conversion boom'); });

    await expect(merger.postConvertMerged(inputPath, {
      format: 'mp4',
      codec: 'h264',
      encoder: 'libx264',
      targetSizeMB: 10,
      totalDurationSec: 10,
      finalPath
    })).rejects.toThrow('conversion boom');

    expect(readFile(finalPath)).toBe('previous export');
    expect(readFile(inputPath)).toBe('intermediate');
    expect(leftoverFiles('.convert-')).toEqual([]);
  });

  test('a failed in-place conversion leaves the merged file intact', async () => {
    const mergedPath = writeFile('merged.mp4', 'previous merge');
    merger._runProcess = jest.fn(async () => { throw new Error('conversion boom'); });

    await expect(merger.postConvertMerged(mergedPath, {
      format: 'mp4',
      codec: 'h264',
      encoder: 'libx264',
      targetSizeMB: 10,
      totalDurationSec: 10,
      finalPath: mergedPath
    })).rejects.toThrow('conversion boom');

    expect(readFile(mergedPath)).toBe('previous merge');
    expect(leftoverFiles('.convert-')).toEqual([]);
  });

  test('a successful conversion replaces the destination and drops the intermediate', async () => {
    const inputPath = writeFile('intermediate.mp4', 'intermediate');
    const finalPath = writeFile('final.mp4', 'previous export');
    merger._runProcess = jest.fn(async (args) => {
      fs.writeFileSync(args[args.length - 1], 'converted', 'utf8');
    });

    const result = await merger.postConvertMerged(inputPath, {
      format: 'mp4',
      codec: 'h264',
      encoder: 'libx264',
      finalPath
    });

    expect(readFile(finalPath)).toBe('converted');
    expect(fs.existsSync(inputPath)).toBe(false);
    expect(result.path).toBe(finalPath);
    expect(leftoverFiles('.convert-')).toEqual([]);
  });

  test('keepInput leaves the intermediate for a lower-bitrate retry', async () => {
    const inputPath = writeFile('retry-input.mp4', 'intermediate');
    const finalPath = writeFile('retry-final.mp4', 'previous export');
    merger._runProcess = jest.fn(async (args) => {
      fs.writeFileSync(args[args.length - 1], 'converted', 'utf8');
    });

    await merger.postConvertMerged(inputPath, {
      format: 'mp4',
      codec: 'h264',
      encoder: 'libx264',
      finalPath,
      keepInput: true
    });

    expect(readFile(finalPath)).toBe('converted');
    // The retry still needs its source after a successful first attempt.
    expect(readFile(inputPath)).toBe('intermediate');
  });

  test('a successful in-place conversion replaces the merged file in one step', async () => {
    const mergedPath = writeFile('merged.mp4', 'previous merge');
    merger._runProcess = jest.fn(async (args) => {
      fs.writeFileSync(args[args.length - 1], 'converted', 'utf8');
    });

    const result = await merger.postConvertMerged(mergedPath, {
      format: 'mp4',
      codec: 'h264',
      encoder: 'libx264',
      finalPath: mergedPath
    });

    expect(readFile(mergedPath)).toBe('converted');
    expect(result.path).toBe(mergedPath);
    expect(leftoverFiles('.convert-')).toEqual([]);
  });

  test('concat demuxer refuses to start after a cancel', async () => {
    merger.cancelled = true;
    await expect(merger._runConcatDemuxer(
      [path.join(dir, 'a.mp4'), path.join(dir, 'b.mp4')],
      path.join(dir, 'out.mp4'),
      10,
      () => {}
    )).rejects.toThrow(/cancelled/i);
  });
});
