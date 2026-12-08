const {
  probeFile,
  extractThumbnail,
  getCreatedThumbnails,
  parseDecoderCapabilities,
  detectAvailableDecoders,
  assertCodecsDecodable
} = require('../main/probe-service');
const child_process = require('child_process');
const fs = require('fs');

jest.mock('child_process');
jest.mock('fs');

describe('extractThumbnail temp-file tracking', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    fs.existsSync.mockReturnValue(true); // ffmpeg exists + thumbnail written
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('returns { url, tempPath } and registers the temp file for cleanup', async () => {
    child_process.execFile.mockImplementation((bin, args, opts, cb) => {
      cb(null, '', ''); // extraction succeeds
    });

    const result = await extractThumbnail('C:\\vid.mp4', 'C:\\temp');
    expect(result).toBeTruthy();
    expect(result.url).toMatch(/^file:\/\//);
    expect(result.tempPath).toMatch(/\\clipsend-thumb-\d+-\d+\.jpg$/);
    expect(result.tempPath).toContain('C:\\temp');
    expect(getCreatedThumbnails()).toContain(result.tempPath);
  });

  test('falls back to the 0s frame and still tracks the file', async () => {
    // First attempt (1s) fails to produce a file, fallback (0s) succeeds.
    fs.existsSync.mockImplementation((p) => {
      if (p.includes('ffmpeg.exe')) return true; // binary present
      return String(p).includes('clipsend-thumb-'); // thumbnail appears on fallback
    });
    child_process.execFile.mockImplementation((bin, args, opts, cb) => cb(null, '', ''));

    const result = await extractThumbnail('C:\\vid.mp4', 'C:\\temp');
    expect(result).toBeTruthy();
    expect(getCreatedThumbnails()).toContain(result.tempPath);
  });

  test('resolves null and tracks nothing when both attempts fail', async () => {
    fs.existsSync.mockImplementation((p) => {
      if (p.includes('ffmpeg.exe')) return true;
      return false; // thumbnail never written
    });
    child_process.execFile.mockImplementation((bin, args, opts, cb) => cb(null, '', ''));

    const result = await extractThumbnail('C:\\vid.mp4', 'C:\\temp');
    expect(result).toBeNull();
  });

  test('a timed-out attempt resolves null without spending the fallback deadline', async () => {
    child_process.execFile.mockImplementation((bin, args, opts, cb) => {
      expect(opts.timeout).toBe(30000);
      cb(Object.assign(new Error('Command failed: ffmpeg.exe ...'), { killed: true, signal: 'SIGTERM' }), '', '');
    });

    // The clip still opens; it just has no thumbnail. The 0s retry would wait
    // another 30 seconds on the same locked file, so it must not run.
    await expect(extractThumbnail('C:\\locked.mp4', 'C:\\temp')).resolves.toBeNull();
    expect(child_process.execFile).toHaveBeenCalledTimes(1);
  });
});

describe('probeFile', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    fs.existsSync.mockReturnValue(true); // ffprobe present
  });

  test('a timed-out probe rejects with a readable message, not raw ffprobe text', async () => {
    child_process.execFile.mockImplementation((bin, args, opts, cb) => {
      expect(opts.timeout).toBe(30000);
      cb(
        Object.assign(new Error('Command failed: ffprobe.exe -v quiet ...'), { killed: true, signal: 'SIGTERM' }),
        '',
        'spawn C:\\bin\\ffprobe.exe killed by signal'
      );
    });

    const error = await probeFile('C:\\locked.mp4').catch((e) => e);
    expect(error.message).toBe(
      "Couldn't read this file. It may be locked or on a slow drive. Try again."
    );
    expect(error.message).not.toMatch(/ffprobe error|killed|stderr/i);
  });

  test('reports videoDuration when the video stream is shorter than the container', async () => {
    const PROBE_JSON = JSON.stringify({
      format: { duration: '10.0', size: '1048576' },
      streams: [
        {
          codec_type: 'video',
          codec_name: 'h264',
          width: 1920,
          height: 1080,
          r_frame_rate: '30/1',
          duration: '2.0'
        },
        { codec_type: 'audio', codec_name: 'aac', channels: 2 }
      ]
    });
    child_process.execFile.mockImplementation((bin, args, opts, cb) => {
      cb(null, PROBE_JSON, '');
    });

    const info = await probeFile('C:\\music-video.mp4');
    expect(info.duration).toBe(10);
    expect(info.videoDuration).toBe(2);
    expect(info.fileSize).toBe(1048576);
  });

  test('reports the HDR color tags so the planner can warn about the range', async () => {
    const PROBE_JSON = JSON.stringify({
      format: { duration: '10.0', size: '1048576' },
      streams: [
        {
          codec_type: 'video',
          codec_name: 'hevc',
          width: 3840,
          height: 2160,
          r_frame_rate: '30/1',
          pix_fmt: 'yuv420p10le',
          color_transfer: 'smpte2084',
          color_primaries: 'bt2020',
          color_space: 'bt2020nc'
        }
      ]
    });
    child_process.execFile.mockImplementation((bin, args, opts, cb) => {
      cb(null, PROBE_JSON, '');
    });

    const info = await probeFile('C:\\hdr.mp4');
    expect(info.colorTransfer).toBe('smpte2084');
    expect(info.colorPrimaries).toBe('bt2020');
    expect(info.pixFmt).toBe('yuv420p10le');
    // Primaries and matrix are separate declarations and must stay separate.
    expect(info.colorSpace).toBe('bt2020nc');
  });

  test('leaves the color tags null when the stream never declared them', async () => {
    const PROBE_JSON = JSON.stringify({
      format: { duration: '10.0', size: '1048576' },
      streams: [
        {
          codec_type: 'video',
          codec_name: 'h264',
          width: 1280,
          height: 720,
          r_frame_rate: '30/1',
          color_transfer: 'unknown',
          color_primaries: 'reserved'
        }
      ]
    });
    child_process.execFile.mockImplementation((bin, args, opts, cb) => {
      cb(null, PROBE_JSON, '');
    });

    const info = await probeFile('C:\\plain.mp4');
    expect(info.colorTransfer).toBeNull();
    expect(info.colorPrimaries).toBeNull();
  });

  test('reports audio start and duration for waveform alignment', async () => {
    const PROBE_JSON = JSON.stringify({
      format: { duration: '10.0', size: '1048576' },
      streams: [
        {
          codec_type: 'video',
          codec_name: 'h264',
          width: 1920,
          height: 1080,
          r_frame_rate: '30/1'
        },
        {
          codec_type: 'audio',
          codec_name: 'aac',
          channels: 2,
          start_time: '1.5',
          duration: '5.25'
        }
      ]
    });
    child_process.execFile.mockImplementation((bin, args, opts, cb) => {
      cb(null, PROBE_JSON, '');
    });

    const info = await probeFile('C:\\delayed-audio.mp4');
    expect(info.audioTracks[0].startSec).toBe(1.5);
    expect(info.audioTracks[0].durationSec).toBe(5.25);
  });

  test('reads a Matroska DURATION tag when stream duration is N/A', async () => {
    const PROBE_JSON = JSON.stringify({
      format: { duration: '159.424', size: '1048576' },
      streams: [
        { codec_type: 'video', codec_name: 'h264', width: 1920, height: 1080, r_frame_rate: '30/1' },
        {
          codec_type: 'audio',
          codec_name: 'opus',
          channels: 2,
          start_time: '0.000000',
          duration: 'N/A',
          tags: { DURATION: '00:02:39.424000000' }
        }
      ]
    });
    child_process.execFile.mockImplementation((bin, args, opts, cb) => {
      cb(null, PROBE_JSON, '');
    });

    const info = await probeFile('C:\\replay.mkv');
    expect(info.audioTracks[0].durationSec).toBeCloseTo(159.424, 3);
  });

  test('derives audio duration from duration_ts and time_base', async () => {
    const PROBE_JSON = JSON.stringify({
      format: { duration: '10.0', size: '1048576' },
      streams: [
        { codec_type: 'video', codec_name: 'h264', width: 1920, height: 1080, r_frame_rate: '30/1' },
        {
          codec_type: 'audio',
          codec_name: 'aac',
          channels: 2,
          start_time: '0.0',
          duration_ts: '480000',
          time_base: '1/48000'
        }
      ]
    });
    child_process.execFile.mockImplementation((bin, args, opts, cb) => {
      cb(null, PROBE_JSON, '');
    });

    const info = await probeFile('C:\\timestamps.mp4');
    expect(info.audioTracks[0].durationSec).toBe(10);
  });

  test('falls back to the remaining container duration when a stream has no duration metadata', async () => {
    const PROBE_JSON = JSON.stringify({
      format: { duration: '10.0', size: '1048576' },
      streams: [
        { codec_type: 'video', codec_name: 'h264', width: 1920, height: 1080, r_frame_rate: '30/1' },
        { codec_type: 'audio', codec_name: 'aac', channels: 2, start_time: '2.0', duration: 'N/A' }
      ]
    });
    child_process.execFile.mockImplementation((bin, args, opts, cb) => {
      cb(null, PROBE_JSON, '');
    });

    const info = await probeFile('C:\\late-start.mkv');
    expect(info.audioTracks[0].durationSec).toBe(8);
  });

  test('keeps a negative audio start when estimating container duration', async () => {
    const PROBE_JSON = JSON.stringify({
      format: { duration: '10.0', size: '1048576' },
      streams: [
        { codec_type: 'video', codec_name: 'h264', width: 1920, height: 1080, r_frame_rate: '30/1' },
        { codec_type: 'audio', codec_name: 'aac', channels: 2, start_time: '-2.0', duration: 'N/A' }
      ]
    });
    child_process.execFile.mockImplementation((bin, args, opts, cb) => {
      cb(null, PROBE_JSON, '');
    });

    const info = await probeFile('C:\\early-audio.mkv');
    expect(info.audioTracks[0].startSec).toBe(-2);
    expect(info.audioTracks[0].durationSec).toBe(12);
  });

  test('leaves videoDuration undefined when the stream has no duration field', async () => {
    const PROBE_JSON = JSON.stringify({
      format: { duration: '10.0', size: '1048576' },
      streams: [
        {
          codec_type: 'video',
          codec_name: 'h264',
          width: 1920,
          height: 1080,
          r_frame_rate: '30/1'
        },
        { codec_type: 'audio', codec_name: 'aac', channels: 2 }
      ]
    });
    child_process.execFile.mockImplementation((bin, args, opts, cb) => {
      cb(null, PROBE_JSON, '');
    });

    const info = await probeFile('C:\\plain.mp4');
    expect(info.videoDuration).toBeUndefined();
  });
});

describe('decoder preflight', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    fs.existsSync.mockReturnValue(true);
  });

  const decoders = parseDecoderCapabilities([
    'Decoders:',
    ' V..... = Video',
    ' VFS..D h264                 H.264 / AVC / MPEG-4 AVC',
    ' A....D aac                  AAC (Advanced Audio Coding)',
    ' A....D dca                  DCA (DTS Coherent Acoustics)'
  ].join('\n'));

  test('accepts codecs the fake capability list contains', () => {
    expect(decoders.has('h264')).toBe(true);
    expect(decoders.has('aac')).toBe(true);
    expect(() => assertCodecsDecodable({ video: 'h264', audio: 'aac' }, decoders)).not.toThrow();
  });

  test('names a missing video codec and the remux path', () => {
    expect(() => assertCodecsDecodable({ video: 'prores' }, decoders))
      .toThrow(/video "prores".*H\.264 video and AAC audio/);
  });

  test('names a missing audio codec and maps dts to the dca decoder', () => {
    expect(() => assertCodecsDecodable({ audio: 'dts' }, new Set(['h264', 'aac'])))
      .toThrow(/audio "dts".*H\.264 video and AAC audio/);
    expect(() => assertCodecsDecodable({ audio: 'dts' }, new Set(['dca']))).not.toThrow();
    expect(() => assertCodecsDecodable({ video: 'msmpeg4v3' }, new Set(['msmpeg4']))).not.toThrow();
  });

  test('retries a detector run that failed or parsed no decoders', async () => {
    child_process.execFile.mockImplementationOnce((bin, args, opts, cb) => {
      cb(null, 'Decoders:\n', ''); // an upstream format change parses to nothing
    });
    child_process.execFile.mockImplementationOnce((bin, args, opts, cb) => {
      cb(new Error('binary busy'), '', '');
    });
    child_process.execFile.mockImplementationOnce((bin, args, opts, cb) => {
      cb(null, ' V....D h264  H.264\n A....D aac   AAC', '');
    });

    expect(await detectAvailableDecoders()).toBeNull();
    expect(await detectAvailableDecoders()).toBeNull();
    const retried = await detectAvailableDecoders();
    expect(retried.has('h264')).toBe(true);
    expect(retried.has('aac')).toBe(true);
  });
});
