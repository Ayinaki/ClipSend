/**
 * Real-binary export pipeline integration coverage.
 *
 * Why this exists: unit suites mock child_process, so they prove argument
 * arrays but not that Encoder / Merger / GifExporter actually produce a file,
 * clean up after a cancel, keep portrait orientation, or convert a merge to a
 * size target. test/ffmpeg-render-graphs.test.js proves individual filter
 * graphs; this suite proves the orchestration around them, using the same
 * slim bundled FFmpeg the app ships.
 *
 * Gated on the gitignored `bin/ffmpeg.exe` and `bin/ffprobe.exe` (fetched by
 * CI or bin/README.md), so a fresh clone stays green. The GIF case also needs
 * `bin/gifski.exe`; that one test skips loudly when it is absent rather than
 * hiding a missing binary.
 *
 * Windows-only, like the app. Fixtures are generated from a hand-rolled PNG
 * and WAV because the slim build ships no lavfi/color source.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { execFileSync } = require('child_process');

const { probeFile } = require('../main/probe-service');
const { calculatePlan } = require('../main/export-planner');
const { detectAvailableEncoders } = require('../main/encoder-profiles');
const { Encoder } = require('../main/encoder');
const { Merger } = require('../main/merger');
const { createMergeConverter, planMergePostConvert } = require('../main/merge-export');
const gifExporter = require('../main/gif-exporter');

const MB = 1024 * 1024;

const FFMPEG = path.join(__dirname, '..', 'bin', 'ffmpeg.exe');
const FFPROBE = path.join(__dirname, '..', 'bin', 'ffprobe.exe');
const GIFSKI = path.join(__dirname, '..', 'bin', 'gifski.exe');
const BINARIES_PRESENT = fs.existsSync(FFMPEG) && fs.existsSync(FFPROBE);
const GIF_AVAILABLE = fs.existsSync(GIFSKI);

if (!BINARIES_PRESENT) {
  // Loud on purpose: a silent skip is how an integration suite rots unnoticed.
  console.warn(
    '[pipeline.integration] bin/ffmpeg.exe or bin/ffprobe.exe is missing, ' +
    'so the real export pipeline suite is skipped. Fetch them (see bin/README.md) to run it.'
  );
}
if (BINARIES_PRESENT && !GIF_AVAILABLE) {
  console.warn('[pipeline.integration] bin/gifski.exe is missing; the GIF export test will be skipped.');
}

/** A plain describe when the binaries exist, a skipped one otherwise. */
const whenBundled = BINARIES_PRESENT ? describe : describe.skip;

/** Minimal solid-colour PNG (the slim FFmpeg has no lavfi/color source). */
function solidPng(width, height, [r, g, b]) {
  const crcTable = [];
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf) => {
    let c = ~0;
    for (const byte of buf) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
    return (~c) >>> 0;
  };
  const chunk = (type, data) => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(data.length, 0);
    head.write(type, 4, 'ascii');
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
    return Buffer.concat([head, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // colour type: truecolour RGB
  const row = Buffer.concat([
    Buffer.from([0]),
    Buffer.from(Array.from({ length: width }, () => [r, g, b]).flat())
  ]);
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0))
  ]);
}

/** Minimal 16-bit mono WAV of a sine tone (again: no lavfi source available). */
function toneWav(seconds, freq, rate = 44100) {
  const samples = Math.floor(seconds * rate);
  const data = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) {
    data.writeInt16LE(Math.round(Math.sin((2 * Math.PI * freq * i) / rate) * 12000), i * 2);
  }
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

function baseSettings(overrides) {
  return Object.assign({
    mode: 'size-limit',
    targetSizeMB: 10,
    outputFormat: 'mp4',
    videoCodec: 'h264',
    hwAccel: 'cpu',
    maxQuality: false,
    audioBitrateKbps: 128,
    selectedAudioTrackIndex: 0,
    disableAutoDownscale: false
  }, overrides);
}

function leftoverEncodeFiles(dir) {
  return fs.readdirSync(dir).filter(n => /\.temp\.y4m$|\.retry|^ffmpeg2pass-/.test(n));
}

whenBundled('real export pipeline (bundled binaries)', () => {
  jest.setTimeout(180000);

  let dir;
  let portrait;
  let clipA;
  let clipB;
  let longClip;
  let bigClip;

  const run = (args) => execFileSync(FFMPEG, args, { stdio: ['ignore', 'ignore', 'pipe'] });

  function formatTags(file) {
    const raw = execFileSync(FFPROBE, ['-v', 'quiet', '-print_format', 'json', '-show_format', file], {
      encoding: 'utf8'
    });
    const parsed = JSON.parse(raw);
    return (parsed.format && parsed.format.tags) || {};
  }

  function makeClip(name, { w, h, seconds, freq, crf = 23, bitrate = null, metadata = null }) {
    const out = path.join(dir, name);
    const frame = path.join(dir, `frame-${w}x${h}.png`);
    if (!fs.existsSync(frame)) fs.writeFileSync(frame, solidPng(w, h, [40, 90, 200]));
    const tone = path.join(dir, `tone-${freq}-${seconds}.wav`);
    if (!fs.existsSync(tone)) fs.writeFileSync(tone, toneWav(seconds, freq));
    // CBR + filler makes a deliberately large file from a static frame, for
    // the over-target final-size test (CRF on solid colour is tiny).
    const videoArgs = bitrate
      ? ['-b:v', bitrate, '-minrate', bitrate, '-maxrate', bitrate, '-bufsize', '4M',
         '-x264-params', 'nal-hrd=cbr:filler=1']
      : ['-crf', String(crf)];
    run([
      '-hide_banner', '-y',
      '-loop', '1', '-i', frame,
      '-i', tone,
      '-t', String(seconds), '-r', '30',
      '-c:v', 'libx264', '-preset', 'veryfast', ...videoArgs, '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '96k', '-shortest', '-movflags', '+faststart',
      ...(metadata ? Object.entries(metadata).flatMap(([key, value]) => ['-metadata', `${key}=${value}`]) : []),
      out
    ]);
    return out;
  }

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clipsend-pipeline-'));
    portrait = makeClip('portrait.mp4', { w: 1080, h: 1920, seconds: 2, freq: 440 });
    clipA = makeClip('a.mp4', { w: 1280, h: 720, seconds: 1.5, freq: 300 });
    clipB = makeClip('b.mp4', { w: 1280, h: 720, seconds: 1.5, freq: 660 });
    longClip = makeClip('long.mp4', { w: 1280, h: 720, seconds: 8, freq: 220, crf: 18 });
    bigClip = makeClip('big.mp4', { w: 1280, h: 720, seconds: 5, freq: 520, bitrate: '2M' });

    const caps = await detectAvailableEncoders(FFMPEG);
    if (!caps) throw new Error('encoder detection failed');
  });

  afterAll(() => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  test('portrait size-capped trim keeps its orientation and cleans up', async () => {
    const info = await probeFile(portrait);
    const plan = calculatePlan(info, 0, 2, baseSettings({ targetSizeMB: 10 }));

    expect(plan.height).toBeGreaterThan(plan.width);
    expect(plan.width).toBe(1080);
    expect(plan.height).toBe(1920);

    const outputPath = path.join(dir, 'portrait-10mb.mp4');
    const encoder = new Encoder();
    const result = await encoder.runEncodeWithSizeRetry(plan, outputPath);

    expect(result.success).toBe(true);
    expect(fs.existsSync(outputPath)).toBe(true);
    expect(typeof result.finalSizeMB).toBe('number');
    expect(result.finalSizeMB).toBeLessThanOrEqual(10.02);

    const outputInfo = await probeFile(outputPath);
    expect(outputInfo.width).toBe(1080);
    expect(outputInfo.height).toBe(1920);
    expect(leftoverEncodeFiles(dir)).toEqual([]);
  });

  test('trim export strips the source location tags', async () => {
    const tagged = makeClip('tagged.mp4', {
      w: 640, h: 360, seconds: 2, freq: 440,
      metadata: { location: '+37.7749-122.4194/' }
    });
    const inputTags = formatTags(tagged);
    expect(inputTags.location).toBe('+37.7749-122.4194/');
    expect(inputTags['location-eng']).toBe('+37.7749-122.4194/');

    const info = await probeFile(tagged);
    const plan = calculatePlan(info, 0, 2, baseSettings({ targetSizeMB: 10 }));
    const outputPath = path.join(dir, 'tagged-export.mp4');
    const result = await new Encoder().runEncodeWithSizeRetry(plan, outputPath);

    expect(result.success).toBe(true);
    const outputTags = formatTags(outputPath);
    expect(outputTags.location).toBeUndefined();
    expect(outputTags['location-eng']).toBeUndefined();
  });

  test('audio-only concat joins encoded MP3 spans into one playable file', async () => {
    const first = path.join(dir, 'span-a.mp3');
    const second = path.join(dir, 'span-b.mp3');
    for (const [file, freq] of [[first, 300], [second, 660]]) {
      const wav = path.join(dir, `span-${freq}.wav`);
      fs.writeFileSync(wav, toneWav(0.4, freq));
      run(['-hide_banner', '-y', '-i', wav, '-t', '0.4', '-c:a', 'libmp3lame', '-b:a', '128k', file]);
    }

    const outputPath = path.join(dir, 'joined.mp3');
    const result = await new Merger().concatAudio([first, second], outputPath, null, 0.8);

    expect(result.success).toBe(true);
    expect(result.strategy).toBe('Audio concat');
    expect(fs.existsSync(outputPath)).toBe(true);
    const raw = execFileSync(FFPROBE, ['-v', 'quiet', '-print_format', 'json', '-show_format', outputPath], {
      encoding: 'utf8'
    });
    const duration = Number(JSON.parse(raw).format.duration);
    expect(duration).toBeGreaterThan(0.7);
    expect(duration).toBeLessThan(0.95);
  });

  test('compatible clips merge losslessly into one file', async () => {
    const outputPath = path.join(dir, 'merged.mp4');
    const merger = new Merger();
    const result = await merger.runMerge([clipA, clipB], outputPath);

    expect(result.success).toBe(true);
    expect(result.strategy).toMatch(/concat/);
    const info = await probeFile(outputPath);
    expect(info.videoDuration).toBeGreaterThan(2.4);
    expect(info.videoDuration).toBeLessThan(3.6);
  });

  test('trim + 2x speed merge takes the concat-filter path and retimes', async () => {
    const outputPath = path.join(dir, 'merged-speed.mp4');
    const merger = new Merger();
    const result = await merger.runMerge([clipA, clipB], outputPath, null, {
      trims: [{ trimIn: 0.2, trimOut: 1.2 }],
      speed: 2,
      encoder: 'libx264'
    });

    expect(result.success).toBe(true);
    expect(result.strategy).toMatch(/concat_filter/);

    const info = await probeFile(outputPath);
    const expected = (1.0 + 1.5) / 2;
    expect(Math.abs(info.videoDuration - expected)).toBeLessThan(0.35);
    expect(info.width).toBe(1280);
    expect(info.height).toBe(720);
  });

  test('merge post-conversion lands under a 1 MB target', async () => {
    const merged = path.join(dir, 'merged.mp4');
    if (!fs.existsSync(merged)) {
      const merger = new Merger();
      await merger.runMerge([clipA, clipB], merged);
    }
    const inputPath = path.join(dir, 'convert-source.mp4');
    fs.copyFileSync(merged, inputPath);
    const mergedInfo = await probeFile(inputPath);

    const outputPath = path.join(dir, 'merged-1mb.mp4');
    const merger = new Merger();
    const result = await merger.postConvertMerged(inputPath, {
      format: 'mp4',
      targetSizeMB: 1,
      totalDurationSec: mergedInfo.videoDuration,
      codec: 'h264',
      encoder: 'libx264',
      finalPath: outputPath
    });

    expect(fs.existsSync(outputPath)).toBe(true);
    // Static fixtures undershoot ABR targets, so only the cap is meaningful.
    expect(result.sizeMB).toBeLessThanOrEqual(1.15);
  });

  test('a skipConvert merged file over target shrinks in place with no .convert partial', async () => {
    const mergedPath = path.join(dir, 'big-merged.mp4');
    fs.copyFileSync(bigClip, mergedPath);
    const sourceBytes = fs.statSync(mergedPath).size;
    expect(sourceBytes).toBeGreaterThan(0.6 * MB);

    const plan = planMergePostConvert({ format: 'mp4', codec: 'h264', targetSizeMB: 0.5, skipConvert: true });
    const converter = createMergeConverter({ merger: new Merger() });
    const result = {
      success: true,
      filePath: mergedPath,
      finalSizeMB: sourceBytes / MB,
      strategy: 'concat_demuxer'
    };

    const out = await converter.ensureMergedFitsTarget({
      result, plan, encoder: 'libx264', convertLabel: 'MP4', totalDurationSec: 5
    });

    expect(out.strategy).toContain('re-encoded to fit 0.5 MB');
    expect(out.finalSizeMB).toBeLessThanOrEqual(0.6);
    expect(fs.readdirSync(dir).filter(n => n.includes('.convert.'))).toEqual([]);
  });

  test('a failed in-place conversion keeps its input and leaves no partial', async () => {
    const merged = path.join(dir, 'merged.mp4');
    if (!fs.existsSync(merged)) {
      const merger = new Merger();
      await merger.runMerge([clipA, clipB], merged);
    }
    const badConvert = path.join(dir, 'failed-convert.mp4');
    fs.copyFileSync(merged, badConvert);
    const info = await probeFile(badConvert);

    const merger = new Merger();
    await expect(merger.postConvertMerged(badConvert, {
      format: 'mp4',
      targetSizeMB: 1,
      totalDurationSec: info.videoDuration,
      codec: 'h264',
      encoder: 'nosuch-encoder',
      finalPath: badConvert
    })).rejects.toThrow();

    expect(fs.existsSync(badConvert)).toBe(true);
    expect(fs.readdirSync(dir).filter(n => n.startsWith('failed-convert.convert.'))).toEqual([]);
  });

  test('cancel mid 2-pass stops cleanly without partial output or pass logs', async () => {
    const info = await probeFile(longClip);
    const plan = calculatePlan(info, 0, 8, baseSettings({ targetSizeMB: 500, maxQuality: true }));
    const outputPath = path.join(dir, 'cancelled.mp4');
    const encoder = new Encoder();

    let cancelled = false;
    let resolveStarted;
    const started = new Promise((resolve) => { resolveStarted = resolve; });
    const onProgress = (percent) => {
      if (!cancelled && percent > 0) {
        cancelled = true;
        encoder.cancel();
        resolveStarted();
      }
    };
    const timer = setTimeout(() => {
      if (!cancelled) {
        cancelled = true;
        encoder.cancel();
      }
      resolveStarted();
    }, 15000);

    const promise = encoder.runEncode(plan, outputPath, onProgress);
    await started;
    clearTimeout(timer);
    const result = await promise;

    expect(result.cancelled).toBe(true);
    expect(fs.existsSync(outputPath)).toBe(false);
    expect(fs.readdirSync(dir).filter(n => /^cancelled|ffmpeg2pass-/.test(n))).toEqual([]);
  });

  test('a failed encode leaves an existing destination untouched', async () => {
    const info = await probeFile(clipA);
    const plan = calculatePlan(info, 0, 1, baseSettings({ targetSizeMB: 1 }));
    const outputPath = path.join(dir, 'existing-export.mp4');
    fs.writeFileSync(outputPath, 'previous export');

    // A missing input makes the real FFmpeg exit non-zero, which is the same
    // failure shape as a bad encoder or an unreadable clip.
    await expect(new Encoder().runEncode({
      ...plan,
      isSinglePass: true,
      singlePassArgs: ['-i', path.join(dir, 'missing-input.mp4'), '-c:v', 'libx264']
    }, outputPath)).rejects.toThrow();

    expect(fs.readFileSync(outputPath, 'utf8')).toBe('previous export');
    expect(fs.readdirSync(dir).filter(n => n.includes('.encode-'))).toEqual([]);
  });

  (GIF_AVAILABLE ? test : test.skip)('GIF export produces a real GIF and leaves no y4m/attempt files', async () => {
    const info = await probeFile(clipA);
    const plan = calculatePlan(info, 0, 1.0, baseSettings({ targetSizeMB: 5, outputFormat: 'gif' }));
    const outputPath = path.join(dir, 'clip.gif');

    const result = await gifExporter.runEncode(plan, outputPath);

    expect(fs.existsSync(outputPath)).toBe(true);
    expect(fs.statSync(outputPath).size).toBeGreaterThan(0);
    expect(typeof result.finalSizeMB).toBe('number');

    const gifInfo = await probeFile(outputPath);
    expect(gifInfo.videoCodec).toBe('gif');
    expect(fs.readdirSync(dir).filter(n => /\.y4m$|\.attempt/.test(n))).toEqual([]);
  });

  test('a merge runs from a directory with spaces and non-ASCII characters', async () => {
    // Spaces and non-ASCII characters in a path are what break FFmpeg argument
    // quoting and the concat list. The trim temp pass reads the source, the
    // join writes the destination, and ffprobe reads the result back, all
    // inside this folder.
    const unicodeDir = path.join(dir, 'clipsend tëst 日本語');
    fs.mkdirSync(unicodeDir, { recursive: true });
    const sourceA = path.join(unicodeDir, 'clip ä.mp4');
    const sourceB = path.join(unicodeDir, 'clip β.mp4');
    fs.copyFileSync(clipA, sourceA);
    fs.copyFileSync(clipB, sourceB);

    const outputPath = path.join(unicodeDir, 'merged õutput.mp4');
    const result = await new Merger().runMerge([sourceA, sourceB], outputPath, null, {
      trims: [{ trimIn: 0.2, trimOut: 1.2 }]
    });

    expect(result.success).toBe(true);
    // The trim pass ran (it writes a temp file read back from this folder),
    // and the join itself took the lossless path.
    expect(result.trimmedClips).toBe(1);
    expect(result.strategy).toBe('concat_demuxer');
    expect(fs.existsSync(outputPath)).toBe(true);

    const info = await probeFile(outputPath);
    // 1.0s kept from the first clip plus 1.5s from the second; the untrimmed
    // join would be 3.0s, so this range proves the trim was applied.
    expect(info.videoDuration).toBeGreaterThan(2.2);
    expect(info.videoDuration).toBeLessThan(2.8);

    // Nothing this run created is left beside the output.
    expect(fs.readdirSync(unicodeDir).filter(n => /clipsend|\.convert\./.test(n))).toEqual([]);
  });
});
