const { Merger, normalizeTrimPlan } = require('../main/merger');
const { buildMergeTrims } = require('../renderer/export-runner');
const child_process = require('child_process');
const fs = require('fs');
const path = require('path');

jest.mock('child_process');
jest.mock('fs');

// --- normalizeTrimPlan (pure helper) ---

describe('normalizeTrimPlan', () => {
  const filePaths = ['a.mp4', 'b.mp4', 'c.mp4'];
  const durations = [100, 50, 30];

  test('defaults to full range when no trims are provided', () => {
    const plan = normalizeTrimPlan(filePaths, undefined, durations);
    expect(plan).toEqual([
      { filePath: 'a.mp4', duration: 100, trimIn: 0, trimOut: 100, trimDuration: 100, audioOrdinal: 0, isTrimmed: false },
      { filePath: 'b.mp4', duration: 50, trimIn: 0, trimOut: 50, trimDuration: 50, audioOrdinal: 0, isTrimmed: false },
      { filePath: 'c.mp4', duration: 30, trimIn: 0, trimOut: 30, trimDuration: 30, audioOrdinal: 0, isTrimmed: false }
    ]);
  });

  test('carries and clamps the per-clip audio ordinal', () => {
    const plan = normalizeTrimPlan(filePaths, [
      { audioOrdinal: 1 },
      { audioOrdinal: -2 },
      { audioOrdinal: '3' }
    ], durations);
    expect(plan.map(p => p.audioOrdinal)).toEqual([1, 0, 3]);
  });

  test('buildMergeTrims carries the selected audio ordinal', () => {
    const trims = buildMergeTrims([
      { trimIn: 1, trimOut: 2, audioOrdinal: 1, mediaInfo: { duration: 10 } },
      { mediaInfo: { duration: 10 } }
    ]);
    expect(trims[0].audioOrdinal).toBe(1);
    expect(trims[1]).not.toHaveProperty('audioOrdinal');
  });

  test('marks only clips with meaningful trims as trimmed', () => {
    const trims = [
      { trimIn: 10, trimOut: 40 },
      { trimIn: 0, trimOut: 50 },
      null
    ];
    const plan = normalizeTrimPlan(filePaths, trims, durations);
    expect(plan[0]).toMatchObject({ trimIn: 10, trimOut: 40, trimDuration: 30, isTrimmed: true });
    expect(plan[1].isTrimmed).toBe(false);
    expect(plan[2].isTrimmed).toBe(false);
  });

  test('clamps out-of-range trim values', () => {
    const trims = [{ trimIn: -5, trimOut: 999 }];
    const plan = normalizeTrimPlan(filePaths, trims, durations);
    expect(plan[0]).toMatchObject({ trimIn: 0, trimOut: 100, trimDuration: 100, isTrimmed: false });
  });

  test('treats sub-50ms trims as no-ops so untouched clips keep the fast path', () => {
    const trims = [{ trimIn: 0.01, trimOut: 99.99 }]; // applied to the 100s clip
    const plan = normalizeTrimPlan(filePaths, trims, durations);
    expect(plan[0].isTrimmed).toBe(false);
  });

  test('normalizes multiple kept ranges from Remove Dead Air', () => {
    const plan = normalizeTrimPlan(['a.mp4'], [{
      segments: [
        { startSec: 20, endSec: 23 },
        { startSec: 5, endSec: 8 },
        { startSec: 31, endSec: 31.05 }
      ]
    }], [100]);
    expect(plan[0]).toMatchObject({
      trimIn: 5,
      trimOut: 23,
      trimDuration: 6,
      isTrimmed: true
    });
    expect(plan[0].segments).toEqual([
      { startSec: 5, endSec: 8 },
      { startSec: 20, endSec: 23 }
    ]);
  });

  test('keeps a single cleaned span so its fade survives normalization', () => {
    const plan = normalizeTrimPlan(['a.mp4'], [{
      segments: [{ startSec: 2, endSec: 8 }]
    }], [10]);
    expect(plan[0]).toMatchObject({ trimIn: 2, trimOut: 8, trimDuration: 6, isTrimmed: true });
    expect(plan[0].segments).toEqual([{ startSec: 2, endSec: 8 }]);
  });

  test('carries per-edge fade lengths through normalization', () => {
    const plan = normalizeTrimPlan(['a.mp4'], [{
      segments: [{ startSec: 0, endSec: 8, fadeInSec: 0, fadeOutSec: 0.08 }]
    }], [10]);
    expect(plan[0].segments).toEqual([
      { startSec: 0, endSec: 8, fadeInSec: 0, fadeOutSec: 0.08 }
    ]);
  });

  test('clamps kept ranges to the clip and ignores unusable ones', () => {
    const plan = normalizeTrimPlan(['a.mp4'], [{
      segments: [
        { startSec: -2, endSec: 2 },
        { startSec: 98, endSec: 120 },
        { startSec: 40, endSec: 40.1 }
      ]
    }], [100]);
    expect(plan[0].segments).toEqual([
      { startSec: 0, endSec: 2 },
      { startSec: 98, endSec: 100 }
    ]);
    expect(plan[0].trimDuration).toBe(4);
  });
});

// --- runMerge with per-clip trims (spawn/execFile mocked) ---

describe('Merger.runMerge with trims', () => {
  let merger;
  let mockSpawn;
  let processes;
  let execFileMock;
  let onProgress;

  const PROBE_JSON = JSON.stringify({
    streams: [
      { codec_type: 'video', codec_name: 'h264', width: 1920, height: 1080, r_frame_rate: '30/1', pix_fmt: 'yuv420p' },
      { codec_type: 'audio', codec_name: 'aac', sample_rate: '44100', channels: 2, channel_layout: 'stereo' }
    ],
    format: { duration: '10' }
  });
  const DECODER_OUTPUT = [
    ' V....D h264  H.264',
    ' A....D aac   AAC',
    ' A....D opus  Opus'
  ].join('\n');

  // OBS-style recording: two audio streams with the same format, so only the
  // selected ordinal distinguishes them.
  const MULTI_TRACK_PROBE_JSON = JSON.stringify({
    streams: [
      { codec_type: 'video', codec_name: 'h264', width: 1920, height: 1080, r_frame_rate: '30/1', pix_fmt: 'yuv420p' },
      { codec_type: 'audio', codec_name: 'aac', sample_rate: '48000', channels: 2, channel_layout: 'stereo' },
      { codec_type: 'audio', codec_name: 'aac', sample_rate: '48000', channels: 2, channel_layout: 'stereo' }
    ],
    format: { duration: '10' }
  });

  function useProbeJson(json) {
    execFileMock.mockImplementation((bin, args, opts, cb) => {
      if (typeof opts === 'function') cb = opts;
      cb(null, args.includes('-decoders') ? DECODER_OUTPUT : json, '');
    });
  }

  function makeMockProcess() {
    return { stderr: { on: jest.fn() }, on: jest.fn(), kill: jest.fn() };
  }

  function completeProcess(p) {
    const dataHandler = p.stderr.on.mock.calls.find(c => c[0] === 'data')?.[1];
    if (dataHandler) dataHandler(Buffer.from('time=00:00:02.00'));
    const closeHandler = p.on.mock.calls.find(c => c[0] === 'close')?.[1];
    expect(closeHandler).toBeDefined();
    closeHandler(0);
  }

  const flush = () => new Promise(r => setTimeout(r, 0));

  beforeEach(() => {
    jest.clearAllMocks(); // reset call history on child_process auto-mocks across tests
    merger = new Merger();
    processes = [];
    onProgress = jest.fn();

    mockSpawn = jest.spyOn(child_process, 'spawn').mockImplementation(() => {
      const p = makeMockProcess();
      processes.push(p);
      return p;
    });

    execFileMock = jest.spyOn(child_process, 'execFile').mockImplementation((bin, args, opts, cb) => {
      if (typeof opts === 'function') cb = opts;
      cb(null, args.includes('-decoders') ? DECODER_OUTPUT : PROBE_JSON, '');
    });

    fs.promises = {
      stat: jest.fn(async () => ({ mtimeMs: 123, size: 999 })),
      writeFile: jest.fn(async () => {}),
      unlink: jest.fn(async () => {}),
      rename: jest.fn(async () => {}),
      readdir: jest.fn(async () => []),
      access: jest.fn(async () => { throw new Error('not found'); })
    };
    jest.spyOn(fs, 'existsSync').mockReturnValue(true); // pretend ffmpeg/ffprobe exist
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('trims a clip to a temp file before lossless concat, then cleans up', async () => {
    const runPromise = merger.runMerge(
      ['C:\\a.mp4', 'C:\\b.mp4'],
      'C:\\out.mp4',
      onProgress,
      {
        trims: [
          { trimIn: 5, trimOut: 8 }, // trimmed
          { trimIn: 0, trimOut: 10 } // full
        ]
      }
    );

    await flush(); // initial probes settle

    // First spawn = trim pass for clip 1
    expect(processes.length).toBe(1);
    const trimArgs = mockSpawn.mock.calls[0][1];
    expect(trimArgs).toContain('-ss');
    expect(trimArgs[trimArgs.indexOf('-ss') + 1]).toBe('5.000');
    expect(trimArgs).toContain('-t');
    expect(trimArgs[trimArgs.indexOf('-t') + 1]).toBe('3.000');
    expect(trimArgs).toContain('-map_metadata');
    expect(trimArgs[trimArgs.indexOf('-map_metadata') + 1]).toBe('-1');
    expect(trimArgs).toContain('-map_chapters');
    expect(trimArgs[trimArgs.indexOf('-map_chapters') + 1]).toBe('-1');
    const tempOut = trimArgs[trimArgs.length - 1];
    expect(path.basename(tempOut)).toMatch(/^clipsend-merge-trim/);

    completeProcess(processes[0]);
    await flush(); // effective compat probes settle

    // Second spawn = lossless concat demuxer
    expect(processes.length).toBe(2);
    const concatArgs = mockSpawn.mock.calls[1][1];
    expect(concatArgs).toContain('-f');
    expect(concatArgs[concatArgs.indexOf('-f') + 1]).toBe('concat');
    expect(concatArgs).toContain('-c');
    expect(concatArgs[concatArgs.indexOf('-c') + 1]).toBe('copy');
    expect(concatArgs).toContain('-map_metadata');
    expect(concatArgs[concatArgs.indexOf('-map_metadata') + 1]).toBe('-1');
    expect(concatArgs).toContain('-map_chapters');
    expect(concatArgs[concatArgs.indexOf('-map_chapters') + 1]).toBe('-1');

    // The concat list must reference the trimmed temp file (forward slashes)
    const listPath = concatArgs[concatArgs.indexOf('-i') + 1];
    const listContents = fs.promises.writeFile.mock.calls.find(c => c[0] === listPath)?.[1] || '';
    expect(listContents).toContain(tempOut.replace(/\\/g, '/'));

    completeProcess(processes[1]);
    await flush();

    const result = await runPromise;
    expect(result.success).toBe(true);
    expect(result.strategy).toBe('concat_demuxer');
    expect(result.trimmedClips).toBe(1);

    // Temp file cleaned up afterwards
    expect(fs.promises.unlink).toHaveBeenCalledWith(tempOut);
  });

  // The concat-filter fallback derives its container from the output
  // extension so the re-encode lands in the muxer the output will use
  // (multi-segment trim exports pre-encode VP9/Opus segments into .webm and
     // merge with skipConvert: H.264 into a .webm destination would be
  // rejected by the muxer).
  test('concat-filter fallback to a .webm output uses vp9/opus and no faststart', async () => {
    const clips = [
      { width: 1280, height: 720, fps: 30, audioCodec: 'opus', duration: 5 },
      { width: 1280, height: 720, fps: 30, audioCodec: 'opus', duration: 5 }
    ];
    const runPromise = merger._runConcatFilter(
      ['C:\\a.webm', 'C:\\b.webm'],
      clips,
      'C:\\out.webm',
      10,
      onProgress,
      'libvpx-vp9',
      'vp9'
    );

    await flush();
    const args = mockSpawn.mock.calls[0][1];
    expect(args[args.length - 1]).toBe('C:\\out.webm');
    expect(args).toContain('libvpx-vp9');
    expect(args).toContain('-c:a');
    expect(args[args.indexOf('-c:a') + 1]).toBe('opus');
    expect(args).toContain('-strict');
    expect(args[args.indexOf('-strict') + 1]).toBe('-2');
    expect(args).toContain('-map_metadata');
    expect(args[args.indexOf('-map_metadata') + 1]).toBe('-1');
    expect(args).not.toContain('+faststart');

    completeProcess(processes[0]);
    await flush();
    await runPromise;
  });

  test('concat-filter fallback to a .mp4 output keeps aac + faststart', async () => {
    const clips = [
      { width: 1280, height: 720, fps: 30, audioCodec: 'aac', duration: 5 },
      { width: 1280, height: 720, fps: 30, audioCodec: 'aac', duration: 5 }
    ];
    const runPromise = merger._runConcatFilter(
      ['C:\\a.mp4', 'C:\\b.mp4'],
      clips,
      'C:\\out.mp4',
      10,
      onProgress,
      'libx264',
      'h264'
    );

    await flush();
    const args = mockSpawn.mock.calls[0][1];
    expect(args[args.length - 1]).toBe('C:\\out.mp4');
    expect(args).toContain('-c:a');
    expect(args[args.indexOf('-c:a') + 1]).toBe('aac');
    expect(args).toContain('+faststart');
    expect(args).toContain('-map_metadata');
    expect(args[args.indexOf('-map_metadata') + 1]).toBe('-1');
    expect(args).not.toContain('-strict');

    completeProcess(processes[0]);
    await flush();
    await runPromise;
  });

  test('a one-span cleanup does not fade an edge that starts on speech', async () => {
    const runPromise = merger.runMerge(
      ['C:\\a.mp4', 'C:\\b.mp4'],
      'C:\\out.mp4',
      onProgress,
      {
        audioEdgeFadeSec: 0.06,
        trims: [
          { segments: [{ startSec: 0, endSec: 8, fadeInSec: 0, fadeOutSec: 0.06 }] },
          { trimIn: 0, trimOut: 10 }
        ]
      }
    );

    await flush();
    expect(processes.length).toBe(1);
    const trimArgs = mockSpawn.mock.calls[0][1];
    const fadeArg = trimArgs[trimArgs.indexOf('-af') + 1];
    expect(fadeArg).toContain("volume=volume='");
    expect(fadeArg).toContain('(8-t)/0.06');
    expect(fadeArg).not.toContain('if(lt(t,');
    completeProcess(processes[0]);

    await flush();
    expect(processes.length).toBe(2);
    completeProcess(processes[1]);
    await runPromise;
  });

  test('a one-span cleanup still applies its edge fade', async () => {
    const runPromise = merger.runMerge(
      ['C:\\a.mp4', 'C:\\b.mp4'],
      'C:\\out.mp4',
      onProgress,
      {
        audioEdgeFadeSec: 0.06,
        trims: [
          { segments: [{ startSec: 2, endSec: 8 }] },
          { trimIn: 0, trimOut: 10 }
        ]
      }
    );

    await flush();
    expect(processes.length).toBe(1);
    const trimArgs = mockSpawn.mock.calls[0][1];
    expect(trimArgs[trimArgs.indexOf('-ss') + 1]).toBe('2.000');
    expect(trimArgs[trimArgs.indexOf('-t') + 1]).toBe('6.000');
    const fadeArg = trimArgs[trimArgs.indexOf('-af') + 1];
    expect(fadeArg).toContain("volume=volume='");
    expect(fadeArg).toContain('t/0.06');
    completeProcess(processes[0]);

    await flush();
    expect(processes.length).toBe(2);
    completeProcess(processes[1]);
    await runPromise;
  });

  test('encodes every kept range before concat when a clip was cleaned', async () => {
    const runPromise = merger.runMerge(
      ['C:\\a.mp4', 'C:\\b.mp4'],
      'C:\\out.mp4',
      onProgress,
      {
        trims: [
          { segments: [{ startSec: 1, endSec: 2 }, { startSec: 4, endSec: 5 }] },
          { trimIn: 0, trimOut: 10 }
        ]
      }
    );

    await flush();
    expect(processes.length).toBe(1);
    const firstArgs = mockSpawn.mock.calls[0][1];
    expect(firstArgs[firstArgs.indexOf('-ss') + 1]).toBe('1.000');
    expect(firstArgs[firstArgs.indexOf('-t') + 1]).toBe('1.000');
    completeProcess(processes[0]);

    await flush();
    expect(processes.length).toBe(2);
    const secondArgs = mockSpawn.mock.calls[1][1];
    expect(secondArgs[secondArgs.indexOf('-ss') + 1]).toBe('4.000');
    expect(secondArgs[secondArgs.indexOf('-t') + 1]).toBe('1.000');
    const firstTemp = firstArgs[firstArgs.length - 1];
    const secondTemp = secondArgs[secondArgs.length - 1];
    expect(firstTemp).not.toBe(secondTemp);
    completeProcess(processes[1]);

    await flush();
    expect(processes.length).toBe(3);
    const concatArgs = mockSpawn.mock.calls[2][1];
    const listPath = concatArgs[concatArgs.indexOf('-i') + 1];
    const listContents = fs.promises.writeFile.mock.calls.find(c => c[0] === listPath)?.[1] || '';
    expect(listContents).toContain(firstTemp.replace(/\\/g, '/'));
    expect(listContents).toContain(secondTemp.replace(/\\/g, '/'));
    expect(listContents).toContain('C:/b.mp4');
    completeProcess(processes[2]);

    const result = await runPromise;
    expect(result.success).toBe(true);
    expect(result.trimmedClips).toBe(1);
    expect(onProgress).toHaveBeenCalledWith(expect.any(Number), expect.stringContaining('part 1/2'));
  });

  test('concatAudio joins encoded spans with a copy, not another encode', async () => {
    const runPromise = merger.concatAudio(
      ['C:\\seg1.mp3', 'C:\\seg2.mp3'],
      'C:\\joined.mp3',
      onProgress,
      4
    );
    await flush();

    expect(processes.length).toBe(1);
    const args = mockSpawn.mock.calls[0][1];
    expect(args).toContain('concat');
    expect(args).toContain('-c:a');
    expect(args[args.indexOf('-c:a') + 1]).toBe('copy');
    // The join writes a sibling, so a failed run cannot remove an existing
    // C:\joined.mp3; the result path is still the final one.
    const workOut = args[args.length - 1];
    expect(path.dirname(workOut)).toBe('C:\\');
    expect(path.basename(workOut)).toMatch(/^joined\.audio-.*\.mp3$/);
    const listPath = args[args.indexOf('-i') + 1];
    const listContents = fs.promises.writeFile.mock.calls.find(c => c[0] === listPath)?.[1] || '';
    expect(listContents).toContain('C:/seg1.mp3');
    expect(listContents).toContain('C:/seg2.mp3');

    completeProcess(processes[0]);
    const result = await runPromise;
    expect(result).toMatchObject({ success: true, filePath: 'C:\\joined.mp3', strategy: 'Audio concat' });
  });

  test('skips the trim pass entirely when nothing is trimmed', async () => {
    const runPromise = merger.runMerge(
      ['C:\\x.mp4', 'C:\\y.mp4'],
      'C:\\out2.mp4',
      onProgress,
      {
        trims: [
          { trimIn: 0, trimOut: 10 },
          { trimIn: 0, trimOut: 10 }
        ]
      }
    );

    await flush();

    // Only the concat spawn happens: no trim pass
    expect(processes.length).toBe(1);
    const concatArgs = mockSpawn.mock.calls[0][1];
    expect(concatArgs).toContain('-f');
    expect(concatArgs[concatArgs.indexOf('-f') + 1]).toBe('concat');

    completeProcess(processes[0]);
    await flush();

    const result = await runPromise;
    expect(result.success).toBe(true);
    expect(result.trimmedClips).toBe(0);
  });

  test('rejects degenerate trim ranges before spawning anything', async () => {
    await expect(
      merger.runMerge(
        ['C:\\p.mp4', 'C:\\q.mp4'],
        'C:\\out3.mp4',
        () => {},
        { trims: [{ trimIn: 5, trimOut: 5.05 }, { trimIn: 0, trimOut: 10 }] }
      )
    ).rejects.toThrow(/invalid trim range/);
    expect(mockSpawn).not.toHaveBeenCalled();
  });


  test('playback speed forces the re-encode path and retimes the join', async () => {
    const runPromise = merger.runMerge(
      ['C:\\x.mp4', 'C:\\y.mp4'],
      'C:\\out-speed.mp4',
      onProgress,
      { speed: 2 }
    );

    await flush();
    // One spawn only: nothing is trimmed, so there is no per-clip pre-encode.
    expect(processes.length).toBe(1);
    const args = mockSpawn.mock.calls[0][1];
    expect(args).toContain('-filter_complex');
    const fc = args[args.indexOf('-filter_complex') + 1];
    // The joined video is retimed and the stretched audio follows with atempo.
    expect(fc).toContain('setpts=PTS/2');
    expect(fc).toContain('atempo=2');

    completeProcess(processes[0]);
    await flush();

    const result = await runPromise;
    expect(result.success).toBe(true);
    expect(result.strategy).toBe('concat_filter (playback speed 2x)');
  });

  test('speed 1 keeps the lossless concat_demuxer fast path', async () => {
    const runPromise = merger.runMerge(
      ['C:\\x.mp4', 'C:\\y.mp4'],
      'C:\\out-normal.mp4',
      onProgress,
      { speed: 1 }
    );

    await flush();
    const args = mockSpawn.mock.calls[0][1];
    expect(args[args.indexOf('-f') + 1]).toBe('concat'); // the demuxer, not a filter graph
    expect(args).not.toContain('-filter_complex');
    // Explicit maps keep the lossless output to one video + one optional audio
    // stream instead of whatever FFmpeg's default selection picks.
    expect(args[args.indexOf('-map') + 1]).toBe('0:v:0');
    expect(args[args.indexOf('-map', args.indexOf('-map') + 1) + 1]).toBe('0:a:0?');

    completeProcess(processes[0]);
    await flush();

    const result = await runPromise;
    expect(result.strategy).toBe('concat_demuxer');
  });

  test('trim pre-encode maps the selected audio track, then the filter keeps it', async () => {
    useProbeJson(MULTI_TRACK_PROBE_JSON);
    const runPromise = merger.runMerge(
      ['C:\\multi-a.mp4', 'C:\\multi-b.mp4'],
      'C:\\out-audio.mp4',
      onProgress,
      {
        trims: [
          { trimIn: 2, trimOut: 4, audioOrdinal: 1 },
          { trimIn: 0, trimOut: 10, audioOrdinal: 1 }
        ]
      }
    );

    await flush();
    expect(processes.length).toBe(1);
    const trimArgs = mockSpawn.mock.calls[0][1];
    expect(trimArgs).toContain('0:a:1?');
    completeProcess(processes[0]);

    await flush();
    expect(processes.length).toBe(2);
    const concatArgs = mockSpawn.mock.calls[1][1];
    const filter = concatArgs[concatArgs.indexOf('-filter_complex') + 1];
    // The trimmed temp has one track (ordinal 0); the untouched source keeps
    // the user's ordinal 1.
    expect(filter).toContain('[0:a:0]');
    expect(filter).toContain('[1:a:1]');

    completeProcess(processes[1]);
    const result = await runPromise;
    expect(result.strategy).toBe('concat_filter (per-clip audio)');
  });

  test('a cleaned clip whose only input is a trim temp still joins losslessly', async () => {
    // Remove Dead Air on a merge clip pre-encodes every kept span with the
    // chosen track mapped to ordinal 0. Reading the original selection forced a
    // filter join with one -i per span, which overflows the Windows command line
    // once a long source keeps hundreds of them.
    useProbeJson(MULTI_TRACK_PROBE_JSON);
    const runPromise = merger.runMerge(
      ['C:\\cleaned.mp4', 'C:\\other.mp4'],
      'C:\\out-cleaned.mp4',
      onProgress,
      {
        trims: [
          { audioOrdinal: 1, segments: [{ startSec: 2, endSec: 5 }] },
          { audioOrdinal: 0 }
        ]
      }
    );

    await flush();
    expect(processes.length).toBe(1);
    expect(mockSpawn.mock.calls[0][1]).toContain('0:a:1?');
    completeProcess(processes[0]);

    await flush();
    expect(processes.length).toBe(2);
    const joinArgs = mockSpawn.mock.calls[1][1];
    expect(joinArgs).not.toContain('-filter_complex');
    expect(joinArgs[joinArgs.indexOf('-c') + 1]).toBe('copy');

    completeProcess(processes[1]);
    const result = await runPromise;
    expect(result.strategy).toBe('concat_demuxer');
  });

  test('multi-track sources that all select track 0 still take the lossless path', async () => {
    useProbeJson(MULTI_TRACK_PROBE_JSON);
    const runPromise = merger.runMerge(
      ['C:\\track0-a.mp4', 'C:\\track0-b.mp4'],
      'C:\\out-track0.mp4',
      onProgress,
      { trims: [{}, {}] }
    );

    await flush();
    expect(processes.length).toBe(1);
    const args = mockSpawn.mock.calls[0][1];
    expect(args).toContain('concat');
    expect(args).not.toContain('-filter_complex');
    expect(args[args.indexOf('-map') + 1]).toBe('0:v:0');
    expect(args[args.indexOf('-map', args.indexOf('-map') + 1) + 1]).toBe('0:a:0?');

    completeProcess(processes[0]);
    const result = await runPromise;
    expect(result.strategy).toBe('concat_demuxer');
  });

  test('refuses an unsupported source codec before the trim pass', async () => {
    useProbeJson(JSON.stringify({
      streams: [
        { codec_type: 'video', codec_name: 'prores', width: 1920, height: 1080, r_frame_rate: '30/1', pix_fmt: 'yuv422p10le' },
        { codec_type: 'audio', codec_name: 'aac', sample_rate: '44100', channels: 2, channel_layout: 'stereo' }
      ],
      format: { duration: '10' }
    }));

    await expect(merger.runMerge(
      ['C:\\prores-a.mp4', 'C:\\prores-b.mp4'],
      'C:\\out-prores.mp4',
      onProgress,
      { trims: [{ trimIn: 1, trimOut: 2 }, { trimIn: 0, trimOut: 10 }] }
    )).rejects.toThrow(/video "prores".*H\.264 video and AAC audio/);

    expect(mockSpawn).not.toHaveBeenCalled();
  });

  test('a mixed per-clip selection forces the filter and maps each source', async () => {
    useProbeJson(MULTI_TRACK_PROBE_JSON);
    const runPromise = merger.runMerge(
      ['C:\\mix-a.mp4', 'C:\\mix-b.mp4'],
      'C:\\out-mixed.mp4',
      onProgress,
      { trims: [{ audioOrdinal: 1 }, { audioOrdinal: 0 }] }
    );

    await flush();
    expect(processes.length).toBe(1);
    const args = mockSpawn.mock.calls[0][1];
    expect(args).toContain('-filter_complex');
    const filter = args[args.indexOf('-filter_complex') + 1];
    expect(filter).toContain('[0:a:1]');
    expect(filter).toContain('[1:a:0]');

    completeProcess(processes[0]);
    const result = await runPromise;
    expect(result.strategy).toBe('concat_filter (per-clip audio)');
  });

  test('compatibility compares the selected track, not the first one', async () => {
    useProbeJson(JSON.stringify({
      streams: [
        { codec_type: 'video', codec_name: 'h264', width: 1920, height: 1080, r_frame_rate: '30/1', pix_fmt: 'yuv420p' },
        { codec_type: 'audio', codec_name: 'aac', sample_rate: '48000', channels: 2, channel_layout: 'stereo' },
        { codec_type: 'audio', codec_name: 'opus', sample_rate: '48000', channels: 2, channel_layout: 'stereo' }
      ],
      format: { duration: '10' }
    }));

    const result = await merger.checkCompatibility(['C:\\codec-a.mp4', 'C:\\codec-b.mp4'], [0, 1]);
    expect(result.compatible).toBe(false);
    expect(result.reason).toContain('Audio codec mismatch');
    expect(result.reason).toContain('aac');
    expect(result.reason).toContain('opus');
  });

  test('a watermark forces the re-encode path and overlays the logo', async () => {
    const runPromise = merger.runMerge(
      ['C:\\x.mp4', 'C:\\y.mp4'],
      'C:\\out-wm.mp4',
      onProgress,
      { watermark: { path: 'C:\\logo.png', position: 'br', sizePct: 15, opacity: 0.5 } }
    );

    await flush();
    expect(processes.length).toBe(1);
    const args = mockSpawn.mock.calls[0][1];
    // The logo rides along as input index n (two clips -> index 2).
    expect(args).toContain('C:\\logo.png');
    const fc = args[args.indexOf('-filter_complex') + 1];
    expect(fc).toContain('[2:v:0]scale=');
    expect(fc).toContain('[wm]overlay=');
    expect(fc).toContain('[outvw]');

    completeProcess(processes[0]);
    await flush();

    const result = await runPromise;
    expect(result.success).toBe(true);
    expect(result.strategy).toBe('concat_filter (watermark)');
  });

  test('speed plus a watermark names both reasons in the strategy', async () => {
    const runPromise = merger.runMerge(
      ['C:\\x.mp4', 'C:\\y.mp4'],
      'C:\\out-both.mp4',
      onProgress,
      { speed: 1.5, watermark: { path: 'C:\\logo.png' } }
    );

    await flush();
    const fc = mockSpawn.mock.calls[0][1][mockSpawn.mock.calls[0][1].indexOf('-filter_complex') + 1];
    // Overlay is chained before the retime so the still logo stays pinned.
    expect(fc.indexOf('overlay=')).toBeLessThan(fc.indexOf('setpts=PTS/1.5'));

    completeProcess(processes[0]);
    await flush();

    const result = await runPromise;
    expect(result.strategy).toBe('concat_filter (playback speed 1.5x + watermark)');
  });

  test('an out-of-range speed falls back to 1x and keeps the fast path', async () => {
    const runPromise = merger.runMerge(
      ['C:\\x.mp4', 'C:\\y.mp4'],
      'C:\\out-bogus.mp4',
      onProgress,
      { speed: 'banana' }
    );

    await flush();
    expect(mockSpawn.mock.calls[0][1]).not.toContain('-filter_complex');

    completeProcess(processes[0]);
    await flush();

    const result = await runPromise;
    expect(result.strategy).toBe('concat_demuxer');
  });
});

// --- postConvertMerged size targeting (the 10.33 MB vs 10 MB fix) ---

describe('Merger.postConvertMerged size targeting', () => {
  let merger;
  let mockSpawn;
  let processes;

  function makeMockProcess() {
    return { stderr: { on: jest.fn() }, on: jest.fn(), kill: jest.fn() };
  }

  function completeProcess(p, code = 0) {
    const closeHandler = p.on.mock.calls.find(c => c[0] === 'close')?.[1];
    expect(closeHandler).toBeDefined();
    closeHandler(code);
  }

  const flush = () => new Promise(r => setTimeout(r, 0));

  beforeEach(() => {
    jest.clearAllMocks();
    merger = new Merger();
    processes = [];

    mockSpawn = jest.spyOn(child_process, 'spawn').mockImplementation(() => {
      const p = makeMockProcess();
      processes.push(p);
      return p;
    });

    fs.promises = {
      stat: jest.fn(async () => ({ mtimeMs: 123, size: 10 * 1024 * 1024 })),
      writeFile: jest.fn(async () => {}),
      unlink: jest.fn(async () => {}),
      rename: jest.fn(async () => {}),
      readdir: jest.fn(async () => []),
      access: jest.fn(async () => { throw new Error('not found'); })
    };
    jest.spyOn(fs, 'existsSync').mockReturnValue(true);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  // 10 MB / 60 s / 192 kbps audio with the planner's margin + muxing overhead
  // math gives ~1116 kbps video. The naive full-size calc (~1206 kbps) is what
  // overshot to 10.33 MB before this fix.
  const MARGIN_BITRATE = '1116k';

  test('CPU encoders use a margin-buffered bitrate with a real 2-pass encode', async () => {
    const runPromise = merger.postConvertMerged('C:\\merged.mp4', {
      format: 'mp4',
      targetSizeMB: 10,
      totalDurationSec: 60,
      codec: 'h264',
      encoder: 'libx264'
    });

    await flush();
    // Pass 1 spawns first; pass 2 only starts after pass 1 completes.
    expect(processes.length).toBe(1);
    const pass1Args = mockSpawn.mock.calls[0][1];
    expect(pass1Args).toContain('-pass:v');
    expect(pass1Args[pass1Args.indexOf('-pass:v') + 1]).toBe('1');
    expect(pass1Args).toContain('-an');
    expect(pass1Args[pass1Args.indexOf('-f') + 1]).toBe('null');
    expect(pass1Args).not.toContain('-map_metadata');

    completeProcess(processes[0]);
    await flush();
    expect(processes.length).toBe(2);
    const pass2Args = mockSpawn.mock.calls[1][1];
    expect(pass2Args).toContain('-pass:v');
    expect(pass2Args[pass2Args.indexOf('-pass:v') + 1]).toBe('2');
    expect(pass2Args).toContain('-b:v');
    expect(pass2Args[pass2Args.indexOf('-b:v') + 1]).toBe(MARGIN_BITRATE);
    expect(pass2Args).toContain('-c:a');
    expect(pass2Args[pass2Args.indexOf('-c:a') + 1]).toBe('aac');
    expect(pass2Args[pass2Args.indexOf('-map_metadata') + 1]).toBe('-1');
    expect(pass2Args[pass2Args.indexOf('-map_chapters') + 1]).toBe('-1');
    expect(pass2Args[pass2Args.indexOf('-movflags') + 1]).toBe('+faststart');

    completeProcess(processes[1]);
    await flush();

    const result = await runPromise;
    expect(result.path).toBe('C:\\merged.mp4');
    expect(typeof result.sizeMB).toBe('number');
  });

  test('a muted merge does not reserve audio bitrate and encodes with -an', async () => {
    const runPromise = merger.postConvertMerged('C:\\merged.mp4', {
      format: 'mp4',
      targetSizeMB: 10,
      totalDurationSec: 1200,
      codec: 'h264',
      encoder: 'libx264',
      hasAudio: false
    });

    await flush();
    expect(processes.length).toBe(1);
    completeProcess(processes[0]);
    await flush();
    expect(processes.length).toBe(2);

    const pass2Args = mockSpawn.mock.calls[1][1];
    expect(pass2Args).toContain('-an');
    expect(pass2Args).not.toContain('-c:a');
    const videoBitrate = parseInt(pass2Args[pass2Args.indexOf('-b:v') + 1], 10);
    expect(videoBitrate).toBeGreaterThan(50);

    completeProcess(processes[1]);
    await flush();
    await expect(runPromise).resolves.toMatchObject({ path: 'C:\\merged.mp4' });
  });

  test('a size target without a duration is refused instead of encoding at CRF', async () => {
    await expect(merger.postConvertMerged('C:\\merged.mp4', {
      format: 'mp4',
      targetSizeMB: 10,
      totalDurationSec: 0,
      codec: 'h264',
      encoder: 'libx264'
    })).rejects.toThrow(/without the merged duration/);

    expect(mockSpawn).not.toHaveBeenCalled();
  });

  test('a failed pass 2 removes the in-place conversion partial', async () => {
    const runPromise = merger.postConvertMerged('C:\\out\\merged.mp4', {
      format: 'mp4',
      targetSizeMB: 10,
      totalDurationSec: 60,
      codec: 'h264',
      encoder: 'libx264',
      finalPath: 'C:\\out\\merged.mp4'
    });

    await flush();
    completeProcess(processes[0]);
    await flush();
    expect(processes.length).toBe(2);

    completeProcess(processes[1], 1);
    await expect(runPromise).rejects.toThrow();

    // The conversion partial is a sibling of the final path, never the final
    // path itself; the previous file must be left alone.
    const discarded = fs.promises.unlink.mock.calls.map(call => call[0]);
    expect(discarded.some(p => /^C:\\out\\merged\.convert-.*\.mp4$/.test(p))).toBe(true);
    expect(discarded).not.toContain('C:\\out\\merged.mp4');
  });

  test('AV1 CPU encode (the reported merge scenario) is also 2-pass into MP4 with AAC', async () => {
    const runPromise = merger.postConvertMerged('C:\\merged.mp4', {
      format: 'mp4',
      targetSizeMB: 10,
      totalDurationSec: 60,
      codec: 'av1',
      encoder: 'libaom-av1'
    });

    await flush();
    expect(processes.length).toBe(1);
    completeProcess(processes[0]);
    await flush();
    expect(processes.length).toBe(2);

    const pass2Args = mockSpawn.mock.calls[1][1];
    expect(pass2Args).toContain('-c:v');
    expect(pass2Args[pass2Args.indexOf('-c:v') + 1]).toBe('libaom-av1');
    expect(pass2Args).toContain('-pass:v');
    expect(pass2Args[pass2Args.indexOf('-pass:v') + 1]).toBe('2');
    expect(pass2Args[pass2Args.indexOf('-b:v') + 1]).toBe(MARGIN_BITRATE);
    expect(pass2Args[pass2Args.indexOf('-c:a') + 1]).toBe('aac');

    completeProcess(processes[1]);
    await runPromise;
  });

  test('hardware encoders stay single-pass (no 2-pass support) but keep the margin bitrate', async () => {
    const runPromise = merger.postConvertMerged('C:\\merged.mp4', {
      format: 'mp4',
      targetSizeMB: 10,
      totalDurationSec: 60,
      codec: 'h264',
      encoder: 'h264_nvenc'
    });

    await flush();
    expect(processes.length).toBe(1); // single pass only

    const args = mockSpawn.mock.calls[0][1];
    expect(args).not.toContain('-pass:v');
    expect(args[args.indexOf('-b:v') + 1]).toBe(MARGIN_BITRATE);
    expect(args).toContain('-c:v');
    expect(args[args.indexOf('-c:v') + 1]).toBe('h264_nvenc');
    expect(args[args.indexOf('-map_metadata') + 1]).toBe('-1');
    expect(args[args.indexOf('-movflags') + 1]).toBe('+faststart');

    completeProcess(processes[0]);
    await runPromise;
  });

  // A long merge into a small target cannot afford the FULL audio rate, but
  // the video side has a hard floor. This used to clamp video to 64 kbps and
  // encode anyway, busting the cap the user picked; it now refuses with the
  // same numbers the trim planner gives.
  test('a merge far below the video floor is refused instead of clamped', async () => {
    await expect(merger.postConvertMerged('C:\\merged.mp4', {
      format: 'mp4',
      targetSizeMB: 10,
      totalDurationSec: 1800,
      codec: 'h264',
      encoder: 'libx264'
    })).rejects.toThrow(/does not fit in 10 MB/);

    // The refusal happens before any FFmpeg process is spawned.
    expect(processes.length).toBe(0);
  });

  // x264-on-Windows passlog regression: the 2-pass re-encode must pass a
  // RELATIVE passlog name and run with cwd = output dir (like encoder.js), or
  // pass 2 fails to find the stats file when the path has backslashes.
  test('CPU 2-pass uses a relative passlog filename with cwd set to the output dir', async () => {
    const runPromise = merger.postConvertMerged('C:\\out\\merged.mp4', {
      format: 'mp4',
      targetSizeMB: 10,
      totalDurationSec: 60,
      codec: 'h264',
      encoder: 'libx264'
    });

    await flush();
    const pass1Args = mockSpawn.mock.calls[0][1];
    const plIdx = pass1Args.indexOf('-passlogfile');
    expect(plIdx).not.toBe(-1);
    const passlog = pass1Args[plIdx + 1];
    // Relative (no drive letter / no directory), not an absolute Windows path.
    expect(passlog).not.toMatch(/^[A-Za-z]:/);
    expect(passlog).not.toContain('\\');
    expect(passlog).toMatch(/^clipsend-pass-/);

    // Pass 1 ran with cwd = the output directory.
    expect(mockSpawn.mock.calls[0][2]).toMatchObject({ cwd: 'C:\\out', windowsHide: true });

    completeProcess(processes[0]);
    await flush();
    const pass2Args = mockSpawn.mock.calls[1][1];
    const pl2 = pass2Args[pass2Args.indexOf('-passlogfile') + 1];
    expect(pl2).toBe(passlog); // same relative name both passes
    expect(mockSpawn.mock.calls[1][2]).toMatchObject({ cwd: 'C:\\out', windowsHide: true });

    completeProcess(processes[1]);
    await runPromise;
  });

  test('MP3 conversion strips source metadata', async () => {
    const runPromise = merger.postConvertMerged('C:\\merged.mp4', {
      format: 'mp3',
      totalDurationSec: 10
    });

    await flush();
    expect(processes.length).toBe(1);
    const args = mockSpawn.mock.calls[0][1];
    expect(args).toContain('-map_metadata');
    expect(args[args.indexOf('-map_metadata') + 1]).toBe('-1');

    completeProcess(processes[0]);
    await runPromise;
  });

  // Merged-GIF regression: pass 2 previously dropped fps=15 when no scale
  // filter was present, so the GIF ran at the source framerate.
  test('GIF conversion applies fps=15 on the palette pass even without a scale filter', async () => {
    const runPromise = merger.postConvertMerged('C:\\merged.mp4', {
      format: 'gif',
      codec: 'h264',
      encoder: 'libx264'
    });

    await flush();
    expect(processes.length).toBe(1); // palettegen
    completeProcess(processes[0]);
    await flush();

    expect(processes.length).toBe(2); // paletteuse
    const pass2Args = mockSpawn.mock.calls[1][1];
    const lavfiIdx = pass2Args.indexOf('-lavfi');
    expect(lavfiIdx).not.toBe(-1);
    const lavfi = pass2Args[lavfiIdx + 1];
    expect(lavfi).toContain('fps=15');
    expect(lavfi).toContain('paletteuse');
    expect(pass2Args).toContain('-map_metadata');
    expect(pass2Args[pass2Args.indexOf('-map_metadata') + 1]).toBe('-1');

    completeProcess(processes[1]);
    await runPromise;
  });
});

describe('filtered join batching', () => {
  test('splits a large join so no command carries every span', async () => {
    const merger = new Merger();
    const filterCalls = [];
    const demuxCalls = [];
    merger._runConcatFilter = jest.fn(async (files) => { filterCalls.push(files.length); });
    merger._runConcatDemuxer = jest.fn(async (files) => { demuxCalls.push(files.length); });

    const count = 90;
    const files = Array.from({ length: count }, (_, i) => path.join('C:', 'tmp', `seg-${i}.mp4`));
    const clips = Array.from({ length: count }, () => ({
      width: 1920, height: 1080, fps: 30, duration: 2
    }));

    await merger._runFilteredJoin(
      files,
      clips,
      new Array(count).fill(0),
      path.join('C:', 'tmp', 'out.mp4'),
      180,
      () => {},
      { encoder: 'libx264', codec: 'h264', speed: 1, watermark: null, audio: { muted: false, volume: 1 } }
    );

    expect(filterCalls).toEqual([40, 40, 10]);
    expect(demuxCalls).toEqual([3]);
  });
});
