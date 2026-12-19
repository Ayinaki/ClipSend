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
const { execFileSync, spawnSync } = require('child_process');

const { probeFile } = require('../main/probe-service');
const { calculatePlan } = require('../main/export-planner');
const { detectAvailableEncoders, parseFilterCapabilities } = require('../main/encoder-profiles');
const { Encoder } = require('../main/encoder');
const { Merger } = require('../main/merger');
const { createMergeConverter, planMergePostConvert } = require('../main/merge-export');
const gifExporter = require('../main/gif-exporter');
const { isExportLeftover } = require('../main/output-path');
const { extractWaveform, clearCache: clearWaveformCache } = require('../main/waveform-service');
const { detectDeadAir } = require('../main/silence-service');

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
// Match loudness needs loudnorm, which slim builds made before it was added to
// scripts/build-ffmpeg.sh do not have. Skip that one case loudly on such a
// binary instead of failing the whole suite.
const LOUDNORM_AVAILABLE = BINARIES_PRESENT && parseFilterCapabilities(
  execFileSync(FFMPEG, ['-hide_banner', '-filters'], { encoding: 'utf8' })
).loudnorm;
if (BINARIES_PRESENT && !LOUDNORM_AVAILABLE) {
  console.warn('[pipeline.integration] bin/ffmpeg.exe has no loudnorm filter; the Match loudness test will be skipped.');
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

/** Minimal WAV with tone outside the listed silent [start,end] spans. */
function gappedToneWav(seconds, silences, freq, rate = 44100) {
  const samples = Math.floor(seconds * rate);
  const data = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) {
    const time = i / rate;
    if (silences.some(([start, end]) => time >= start && time < end)) continue;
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
  let shortMp4;
  let mkvA;
  let mkvB;
  let timebase90k;
  let rotatedPortrait;
  let sarWide;
  let sarSquare;
  let oddA;
  let oddB;
  let fastCutClip;

  const run = (args) => execFileSync(FFMPEG, args, { stdio: ['ignore', 'ignore', 'pipe'] });

  function ffprobeJson(file, args) {
    const raw = execFileSync(FFPROBE, ['-v', 'quiet', '-print_format', 'json', ...args, file], {
      encoding: 'utf8'
    });
    return JSON.parse(raw);
  }

  function formatTags(file) {
    const parsed = ffprobeJson(file, ['-show_format']);
    return (parsed.format && parsed.format.tags) || {};
  }

  function videoPacketCount(file) {
    const parsed = ffprobeJson(file, [
      '-select_streams', 'v:0',
      '-count_packets',
      '-show_entries', 'stream=nb_read_packets'
    ]);
    const stream = parsed.streams && parsed.streams[0];
    return stream ? Number(stream.nb_read_packets) : 0;
  }

  function makeClip(name, {
    w, h, seconds, freq,
    crf = 23,
    bitrate = null,
    metadata = null,
    pixFmt = 'yuv420p',
    vf = null,
    af = null,
    outputArgs = []
  }) {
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
      '-c:v', 'libx264', '-preset', 'veryfast', ...videoArgs, '-pix_fmt', pixFmt,
      ...(vf ? ['-vf', vf] : []),
      ...(af ? ['-af', af] : []),
      '-c:a', 'aac', '-b:a', '96k', '-shortest',
      ...(path.extname(out).toLowerCase() === '.mp4' ? ['-movflags', '+faststart'] : []),
      ...(metadata ? Object.entries(metadata).flatMap(([key, value]) => ['-metadata', `${key}=${value}`]) : []),
      ...outputArgs,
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

    shortMp4 = makeClip('short.mp4', { w: 640, h: 360, seconds: 1, freq: 300 });
    mkvA = makeClip('short-a.mkv', { w: 640, h: 360, seconds: 1, freq: 360 });
    mkvB = makeClip('short-b.mkv', { w: 640, h: 360, seconds: 1, freq: 420 });
    timebase90k = makeClip('timebase-90k.mp4', {
      w: 640, h: 360, seconds: 1, freq: 480,
      outputArgs: ['-video_track_timescale', '90000']
    });
    const rotatedSource = makeClip('rotated-source.mp4', {
      w: 1920, h: 1080, seconds: 1, freq: 540
    });
    rotatedPortrait = path.join(dir, 'rotated-portrait.mp4');
    run([
      '-hide_banner', '-y',
      '-display_rotation', '90',
      '-i', rotatedSource,
      '-c', 'copy',
      rotatedPortrait
    ]);
    sarWide = makeClip('sar-4-3.mp4', {
      w: 320, h: 240, seconds: 1, freq: 600, vf: 'setsar=4/3'
    });
    sarSquare = makeClip('sar-1-1.mp4', {
      w: 320, h: 240, seconds: 1, freq: 660, vf: 'setsar=1/1'
    });
    oddA = makeClip('odd-a.mp4', { w: 321, h: 241, seconds: 1, freq: 720, pixFmt: 'yuv444p' });
    oddB = makeClip('odd-b.mp4', { w: 321, h: 241, seconds: 1, freq: 780, pixFmt: 'yuv444p' });
    fastCutClip = makeClip('fast-cut.mp4', {
      w: 640, h: 360, seconds: 6, freq: 440, outputArgs: ['-g', '30', '-keyint_min', '30']
    });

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
    // The mov muxer normalizes an ISO 6709 location tag and appends the altitude
    // ("+000.000/"), and recent versions no longer write the localized
    // location-eng duplicate. Assert the coordinates survived the fixture write,
    // not the exact string a given FFmpeg version produces; the export is still
    // checked for both tags below.
    expect(inputTags.location).toMatch(/^\+37\.7749-122\.4194/);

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

  test('merging silent clips at 2x does not add an audio track', async () => {
    // Neither source has audio, so the filter join must not fill the graph
    // with anullsrc: that produced a merge carrying an empty AAC track. 2x
    // speed forces the concat-filter path even for compatible clips.
    const silentClip = (name) => {
      const out = path.join(dir, name);
      const frame = path.join(dir, 'frame-silent.png');
      if (!fs.existsSync(frame)) fs.writeFileSync(frame, solidPng(320, 240, [30, 120, 60]));
      run([
        '-hide_banner', '-y',
        '-loop', '1', '-i', frame,
        '-t', '1', '-r', '30',
        '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p',
        '-an', out
      ]);
      return out;
    };
    const silentA = silentClip('silent-a.mp4');
    const silentB = silentClip('silent-b.mp4');
    const probeAudio = (file) => ffprobeJson(file, [
      '-select_streams', 'a',
      '-show_entries', 'stream=index,codec_name'
    ]).streams || [];
    expect(probeAudio(silentA)).toEqual([]);

    const outputPath = path.join(dir, 'silent-merge.mp4');
    const result = await new Merger().runMerge([silentA, silentB], outputPath, null, { speed: 2 });

    expect(result.success).toBe(true);
    expect(result.strategy).toMatch(/^concat_filter/);
    expect(fs.existsSync(outputPath)).toBe(true);
    expect(probeAudio(outputPath)).toEqual([]);
    // The retimed video is still there: two one-second clips at 2x = ~1s.
    const info = await probeFile(outputPath);
    expect(Math.abs(info.duration - 1)).toBeLessThanOrEqual(0.15);
  });

  test('a PQ-tagged source probes as HDR and its plan carries the SDR warning', async () => {
    // The slim build has no lavfi or rawvideo input, so the fixture is the same
    // still image as every other clip here. FFmpeg's -color_* options alone do
    // not reach the H.264 bitstream; x264's own VUI parameters do.
    const hdrClip = makeClip('hdr-tagged.mp4', {
      w: 320, h: 240, seconds: 1, freq: 300,
      pixFmt: 'yuv420p10le',
      outputArgs: [
        '-color_trc', 'smpte2084',
        '-color_primaries', 'bt2020',
        '-colorspace', 'bt2020nc',
        '-x264-params', 'colorprim=bt2020:transfer=smpte2084:colormatrix=bt2020nc'
      ]
    });

    const info = await probeFile(hdrClip);
    expect(info.colorTransfer).toBe('smpte2084');
    expect(info.colorPrimaries).toBe('bt2020');

    const plan = calculatePlan(info, 0, 1, baseSettings({ targetSizeMB: 20 }));
    expect(plan.warnings.map(w => w.id)).toContain('hdr-flattened');
  });

  test('a tagged 10-bit source keeps its color tags on the export', async () => {
    const tagged = makeClip('deep-color-tagged.mp4', {
      w: 320, h: 240, seconds: 1, freq: 300,
      pixFmt: 'yuv420p10le',
      outputArgs: [
        '-color_trc', 'bt709',
        '-color_primaries', 'bt709',
        '-colorspace', 'bt709',
        '-x264-params', 'colorprim=bt709:transfer=bt709:colormatrix=bt709'
      ]
    });
    const info = await probeFile(tagged);
    expect(info.pixFmt).toBe('yuv420p10le');
    expect(info.colorTransfer).toBe('bt709');

    const plan = calculatePlan(info, 0, 1, baseSettings({ targetSizeMB: 20 }));
    expect(plan.pass2Args.join(' ')).toContain('-color_primaries bt709');

    const outputPath = path.join(dir, 'deep-color-tagged-out.mp4');
    const result = await new Encoder().runEncodeWithSizeRetry(plan, outputPath);
    expect(result.success).toBe(true);

    const exported = await probeFile(outputPath);
    expect(exported.colorPrimaries).toBe('bt709');
    expect(exported.colorTransfer).toBe('bt709');

    // The merge re-encode writes new pixels too, so it tags them the same way.
    const mergedPath = path.join(dir, 'deep-color-tagged-merge.mp4');
    const merged = await new Merger().runMerge([tagged, tagged], mergedPath, null, { speed: 2 });
    expect(merged.success).toBe(true);
    const mergedInfo = await probeFile(mergedPath);
    expect(mergedInfo.colorPrimaries).toBe('bt709');
  });

  test('a Display P3 source exports and keeps its primaries with the source matrix', async () => {
    const p3 = makeClip('display-p3.mp4', {
      w: 320, h: 240, seconds: 1, freq: 300,
      pixFmt: 'yuv420p10le',
      outputArgs: [
        '-color_trc', 'bt709',
        '-color_primaries', 'smpte432',
        '-colorspace', 'bt709',
        '-x264-params', 'colorprim=smpte432:transfer=bt709:colormatrix=bt709'
      ]
    });
    const info = await probeFile(p3);
    expect(info.colorPrimaries).toBe('smpte432');
    expect(info.colorSpace).toBe('bt709');

    const plan = calculatePlan(info, 0, 1, baseSettings({ targetSizeMB: 20 }));
    const args = plan.pass2Args.join(' ');
    expect(args).toContain('-color_primaries smpte432');
    expect(args).toContain('-colorspace bt709');
    expect(args).not.toContain('-colorspace smpte432');

    // The old derivation passed smpte432 as -colorspace and FFmpeg refused the
    // whole export, so a real encode is the check that matters.
    const outputPath = path.join(dir, 'display-p3-out.mp4');
    const result = await new Encoder().runEncodeWithSizeRetry(plan, outputPath);
    expect(result.success).toBe(true);

    const exported = await probeFile(outputPath);
    expect(exported.colorPrimaries).toBe('smpte432');
    expect(exported.colorSpace).toBe('bt709');
  });

  test('a tagged source with no matrix exports without a colorspace tag', async () => {
    const noMatrix = makeClip('no-matrix.mp4', {
      w: 320, h: 240, seconds: 1, freq: 300,
      pixFmt: 'yuv420p10le',
      outputArgs: ['-color_trc', 'bt709', '-color_primaries', 'bt709']
    });
    const info = await probeFile(noMatrix);
    expect(info.colorPrimaries).toBe('bt709');

    const plan = calculatePlan(info, 0, 1, baseSettings({ targetSizeMB: 20 }));
    expect(plan.pass2Args.join(' ')).not.toContain('-colorspace');

    const outputPath = path.join(dir, 'no-matrix-out.mp4');
    const result = await new Encoder().runEncodeWithSizeRetry(plan, outputPath);
    expect(result.success).toBe(true);
    expect(fs.existsSync(outputPath)).toBe(true);
  });

  test('an untagged 10-bit source warns and still exports', async () => {
    const untagged = makeClip('deep-color-untagged.mp4', {
      w: 320, h: 240, seconds: 1, freq: 360, pixFmt: 'yuv420p10le'
    });
    const info = await probeFile(untagged);
    expect(info.pixFmt).toBe('yuv420p10le');
    expect(info.colorTransfer).toBeNull();

    const plan = calculatePlan(info, 0, 1, baseSettings({ targetSizeMB: 20 }));
    expect(plan.warnings.map(w => w.id)).toContain('ten-bit-untagged');

    const outputPath = path.join(dir, 'deep-color-untagged-out.mp4');
    const result = await new Encoder().runEncodeWithSizeRetry(plan, outputPath);
    expect(result.success).toBe(true);
    expect(fs.existsSync(outputPath)).toBe(true);
  });

  test('two HDR clips entering a re-encoding merge report the SDR warning', async () => {
    const hdrArgs = [
      '-color_trc', 'smpte2084',
      '-color_primaries', 'bt2020',
      '-colorspace', 'bt2020nc',
      '-x264-params', 'colorprim=bt2020:transfer=smpte2084:colormatrix=bt2020nc'
    ];
    const hdrA = makeClip('merge-hdr-a.mp4', {
      w: 320, h: 240, seconds: 1, freq: 300, pixFmt: 'yuv420p10le', outputArgs: hdrArgs
    });
    const hdrB = makeClip('merge-hdr-b.mp4', {
      w: 320, h: 240, seconds: 1, freq: 660, pixFmt: 'yuv420p10le', outputArgs: hdrArgs
    });
    const outputPath = path.join(dir, 'merge-hdr.mp4');
    // Playback speed forces the concat filter, which is the merge path that
    // writes new 8-bit pixels and therefore flattens the range.
    const result = await new Merger().runMerge([hdrA, hdrB], outputPath, null, { speed: 2 });

    expect(result.success).toBe(true);
    expect(result.strategy).toMatch(/^concat_filter/);
    expect(result.warnings.map(w => w.id)).toContain('hdr-flattened');
  });

  test('an SDR merge reports no color warning', async () => {
    const outputPath = path.join(dir, 'merge-sdr-color.mp4');
    const result = await new Merger().runMerge([clipA, clipB], outputPath, null, { speed: 2 });

    expect(result.success).toBe(true);
    expect(result.warnings).toEqual([]);
  });

  test('an MP4 + MKV pair re-encodes and keeps the full duration', async () => {
    const outputPath = path.join(dir, 'mixed-container.mp4');
    const result = await new Merger().runMerge([shortMp4, mkvA], outputPath);

    expect(result.success).toBe(true);
    expect(result.strategy).toBe('concat_filter');
    expect(result.reason).toMatch(/Container mismatch/);
    const info = await probeFile(outputPath);
    expect(Math.abs(info.duration - 2.0)).toBeLessThanOrEqual(0.05);
    expect(videoPacketCount(outputPath)).toBe(60);
  });

  test('MP4 clips with different video time bases re-encode', async () => {
    const outputPath = path.join(dir, 'mixed-timebase.mp4');
    const result = await new Merger().runMerge([shortMp4, timebase90k], outputPath);

    expect(result.success).toBe(true);
    expect(result.strategy).toBe('concat_filter');
    expect(result.reason).toMatch(/Video time base mismatch/);
    const info = await probeFile(outputPath);
    expect(Math.abs(info.duration - 2.0)).toBeLessThanOrEqual(0.05);
    expect(videoPacketCount(outputPath)).toBe(60);
  });

  test('a trimmed MKV joined with an untouched MKV re-encodes the MP4 temp', async () => {
    const outputPath = path.join(dir, 'trimmed-mkv.mp4');
    const result = await new Merger().runMerge([mkvA, mkvB], outputPath, null, {
      trims: [{ trimIn: 0.2, trimOut: 0.8 }]
    });

    expect(result.success).toBe(true);
    expect(result.trimmedClips).toBe(1);
    expect(result.strategy).toBe('concat_filter');
    expect(result.reason).toMatch(/Container mismatch/);
    const info = await probeFile(outputPath);
    expect(Math.abs(info.duration - 1.6)).toBeLessThanOrEqual(0.05);
    expect(Math.abs(videoPacketCount(outputPath) - 48)).toBeLessThanOrEqual(1);
  });

  test('a rotated source exports portrait and joins an upright clip unrotated', async () => {
    const rotatedInfo = await probeFile(rotatedPortrait);
    expect(rotatedInfo.rotation).toBe(90);
    expect(rotatedInfo.width).toBe(1080);
    expect(rotatedInfo.height).toBe(1920);

    const plan = calculatePlan(rotatedInfo, 0, 1, baseSettings({ targetSizeMB: 10 }));
    expect(plan.width).toBe(1080);
    expect(plan.height).toBe(1920);

    const trimPath = path.join(dir, 'rotated-trim.mp4');
    const trimResult = await new Encoder().runEncodeWithSizeRetry(plan, trimPath);
    expect(trimResult.success).toBe(true);
    const trimInfo = await probeFile(trimPath);
    expect(trimInfo.width).toBe(1080);
    expect(trimInfo.height).toBe(1920);

    const mergePath = path.join(dir, 'rotated-merge.mp4');
    const mergeResult = await new Merger().runMerge([rotatedPortrait, portrait], mergePath);
    expect(mergeResult.success).toBe(true);
    expect(mergeResult.strategy).toBe('concat_filter');
    expect(mergeResult.reason).toMatch(/Rotation mismatch/);

    const mergeInfo = await probeFile(mergePath);
    expect(mergeInfo.rotation).toBe(0);
    expect(mergeInfo.width).toBe(1080);
    expect(mergeInfo.height).toBe(1920);
  });

  test('a SAR 4:3 plus 1:1 pair re-encodes to square pixels', async () => {
    const wideInfo = await probeFile(sarWide);
    expect(wideInfo.sampleAspectRatio).toBe('4:3');

    const outputPath = path.join(dir, 'mixed-sar.mp4');
    const result = await new Merger().runMerge([sarWide, sarSquare], outputPath);

    expect(result.success).toBe(true);
    expect(result.strategy).toBe('concat_filter');
    expect(result.reason).toMatch(/Sample aspect ratio mismatch/);
    const info = await probeFile(outputPath);
    expect(info.sampleAspectRatio).toBe('1:1');
    expect(info.width).toBe(320);
    expect(info.height).toBe(240);
    expect(videoPacketCount(outputPath)).toBe(60);
  });

  test('a 321x241 pair at 2x succeeds with an even output canvas', async () => {
    const outputPath = path.join(dir, 'odd-merge.mp4');
    const result = await new Merger().runMerge([oddA, oddB], outputPath, null, { speed: 2 });

    expect(result.success).toBe(true);
    expect(result.strategy).toMatch(/^concat_filter/);
    const info = await probeFile(outputPath);
    expect(info.width).toBe(320);
    expect(info.height).toBe(240);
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

  test('a merge-to-GIF conversion reports progress across both palette passes', async () => {
    const merged = path.join(dir, 'merged.mp4');
    if (!fs.existsSync(merged)) {
      await new Merger().runMerge([clipA, clipB], merged);
    }
    const info = await probeFile(merged);

    const events = [];
    const outputPath = path.join(dir, 'merged-progress.gif');
    const result = await new Merger().postConvertMerged(merged, {
      format: 'gif',
      totalDurationSec: info.videoDuration,
      finalPath: outputPath,
      onProgress: (pct) => events.push(pct)
    });

    expect(fs.existsSync(outputPath)).toBe(true);
    expect(result.path).toBe(outputPath);
    expect(events.length).toBeGreaterThan(0);
    // The bar ran through the palette use pass, so it ends near the top
    // instead of restarting from 0 or sitting at 100% from the first pass.
    expect(events[events.length - 1]).toBeGreaterThanOrEqual(90);
    expect(events.some((pct) => pct > 0 && pct < 100)).toBe(true);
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

  (GIF_AVAILABLE && process.platform === 'win32' ? test : test.skip)(
    'a read-only GIF destination keeps the finished attempt and names the fix',
    async () => {
      const info = await probeFile(clipA);
      const plan = calculatePlan(info, 0, 1.0, baseSettings({ targetSizeMB: 5, outputFormat: 'gif' }));
      const outputPath = path.join(dir, 'locked.gif');
      fs.writeFileSync(outputPath, 'previous gif');
      fs.chmodSync(outputPath, 0o444);

      try {
        const error = await gifExporter.runEncode(plan, outputPath).catch((err) => err);

        expect(error.promoteFailed).toBe(true);
        expect(error.message).toContain(outputPath);
        expect(error.message).toContain('read-only');
        expect(error.message).toContain(error.workPath);
        expect(error.message).toMatch(/close/i);
        expect(fs.readFileSync(outputPath, 'utf8')).toBe('previous gif');
        expect(fs.existsSync(error.workPath)).toBe(true);
        expect(path.basename(error.workPath)).toMatch(/\.recovered-\d+-\d+-\d+\.gif$/);
        expect(isExportLeftover(path.basename(error.workPath))).toBe(false);
        expect(fs.readdirSync(dir).filter(n => /\.y4m$/.test(n))).toEqual([]);
      } finally {
        fs.chmodSync(outputPath, 0o666);
      }
    }
  );

  test('fast cut stream-copies video and audio into a playable MP4', async () => {
    const info = await probeFile(fastCutClip);
    const plan = calculatePlan(info, 1.5, 3.5, baseSettings({
      mode: 'auto', targetSizeMB: undefined, fastCut: true, outputFormat: 'mp4'
    }));
    expect(plan.streamCopy).toBe(true);
    expect(plan.singlePassArgs).toContain('copy');

    const outputPath = path.join(dir, 'fast-cut-out.mp4');
    const statuses = [];
    const result = await new Encoder().runEncodeWithSizeRetry(
      plan, outputPath, (pct, status) => statuses.push(status)
    );

    expect(result.success).toBe(true);
    expect(fs.existsSync(outputPath)).toBe(true);
    expect(statuses).toContain('Copying (fast cut)...');
    const outInfo = await probeFile(outputPath);
    expect(outInfo.videoCodec).toBe('h264');
    expect(outInfo.audioTracks.length).toBe(1);
    expect(outInfo.audioTracks[0].codec).toBe('aac');
    // The source is 6s; the requested 2s cut lands near the keyframes and
    // must be much shorter than the full clip.
    expect(outInfo.videoDuration).toBeGreaterThan(1.8);
    expect(outInfo.videoDuration).toBeLessThan(4.5);
    expect(leftoverEncodeFiles(dir)).toEqual([]);
  });

  (LOUDNORM_AVAILABLE ? test : test.skip)('match loudness levels a quiet and a loud source to one target', async () => {
    // Integrated loudness and true peak, read back with loudnorm's own meter.
    const meter = (file) => {
      const { stderr } = spawnSync(FFMPEG, [
        '-hide_banner', '-nostats', '-i', file, '-map', '0:a:0',
        '-af', 'loudnorm=print_format=json', '-f', 'null', '-'
      ], { encoding: 'utf8' });
      const json = JSON.parse(stderr.slice(stderr.lastIndexOf('{'), stderr.lastIndexOf('}') + 1));
      return { i: Number(json.input_i), tp: Number(json.input_tp) };
    };
    const caps = await detectAvailableEncoders(FFMPEG);
    expect(caps.loudnorm).toBe(true);

    const sources = [
      makeClip('quiet-tone.mp4', { w: 320, h: 240, seconds: 6, freq: 440, af: 'volume=-30dB' }),
      makeClip('loud-tone.mp4', { w: 320, h: 240, seconds: 6, freq: 1000, af: 'volume=6dB' })
    ];
    const before = sources.map(meter);
    // The fixtures really are far apart, or the test proves nothing.
    expect(before[1].i - before[0].i).toBeGreaterThan(30);

    const after = [];
    for (const [index, source] of sources.entries()) {
      const info = await probeFile(source);
      const plan = calculatePlan(info, 0, 6, baseSettings({ encoders: caps, loudnessMatch: true }));
      const outputPath = path.join(dir, `leveled-${index}.mp4`);
      const result = await new Encoder().runEncodeWithSizeRetry(plan, outputPath);
      expect(result.success).toBe(true);
      const stream = ffprobeJson(outputPath, ['-select_streams', 'a:0', '-show_streams']).streams[0];
      // loudnorm runs at 192 kHz; the planner must bring it back down.
      expect(Number(stream.sample_rate)).toBe(48000);
      after.push(meter(outputPath));
    }

    for (const { i, tp } of after) {
      expect(Math.abs(i - -16)).toBeLessThan(1.5);
      expect(tp).toBeLessThan(-1);
    }
    expect(Math.abs(after[0].i - after[1].i)).toBeLessThan(1);
    expect(leftoverEncodeFiles(dir)).toEqual([]);
  });

  test('dead-air scan decodes only the selected range and reports progress', async () => {
    const frame = path.join(dir, 'gap-frame.png');
    if (!fs.existsSync(frame)) fs.writeFileSync(frame, solidPng(320, 240, [20, 80, 160]));
    const wav = path.join(dir, 'gap-audio.wav');
    fs.writeFileSync(wav, gappedToneWav(12, [[2, 5]], 440));
    const gappedClip = path.join(dir, 'gapped.mp4');
    run([
      '-hide_banner', '-y',
      '-loop', '1', '-i', frame,
      '-i', wav,
      '-t', '12', '-r', '30',
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '28', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '64k', '-shortest',
      gappedClip
    ]);

    clearWaveformCache();
    const progress = [];
    const result = await detectDeadAir(gappedClip, 0, 12, {
      startSec: 4,
      endSec: 12,
      onProgress: (pct) => progress.push(pct)
    });
    expect(result).not.toBeNull();
    expect(result.gaps.length).toBe(1);
    expect(result.gaps[0].startSec).toBeGreaterThan(3.9);
    expect(result.gaps[0].startSec).toBeLessThan(4.1);
    expect(result.gaps[0].endSec).toBeGreaterThan(4.9);
    expect(result.gaps[0].endSec).toBeLessThan(5.1);
    expect(result.segments.length).toBe(1);
    expect(result.segments[0].startSec).toBeGreaterThan(4.7);
    expect(result.segments[0].endSec).toBe(12);
    expect(progress.length).toBeGreaterThan(0);
    expect(progress[progress.length - 1]).toBe(100);

    clearWaveformCache();
    const rangePeaks = await extractWaveform(gappedClip, 0, 160, {
      startSec: 4,
      durationSec: 8,
      totalDurationSec: 8
    });
    expect(rangePeaks).toBeInstanceOf(Float32Array);
    expect(rangePeaks.length).toBe(160);
    const fullPeaks = await extractWaveform(gappedClip, 0, 250, {});
    expect(fullPeaks.length).toBe(250);
    // The 4s..12s range opens on the 4s..5s silence then tone for 5s..12s.
    const rangeGap = Math.max(...rangePeaks.slice(2, 17));
    const rangeLoud = Math.max(...rangePeaks.slice(30, 60));
    expect(rangeGap).toBeLessThan(0.05);
    expect(rangeLoud).toBeGreaterThan(0.2);
    // Whole-file peaks (250 points over 12s) see tone, then silence at 2s..5s.
    const fullLoud = Math.max(...fullPeaks.slice(5, 30));
    const fullGap = Math.max(...fullPeaks.slice(60, 95));
    expect(fullLoud).toBeGreaterThan(0.2);
    expect(fullGap).toBeLessThan(0.05);

    // Aborting before extraction starts rejects as AbortError, without peaks.
    clearWaveformCache();
    const controller = new AbortController();
    const pending = extractWaveform(gappedClip, 0, 2000, { signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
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
