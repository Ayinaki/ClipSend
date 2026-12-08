const gifExporter = require('../main/gif-exporter');
const child_process = require('child_process');
const fs = require('fs');

jest.mock('child_process');
jest.mock('fs');
jest.mock('../main/probe-service', () => ({
  ...jest.requireActual('../main/probe-service'),
  detectAvailableDecoders: jest.fn(async () => new Set(['h264']))
}));

/**
 * The GIF exporter previously only listened for 'close' on its spawned
 * processes. A failed spawn (e.g. gifski.exe missing) fires 'error' and never
 * 'close', so the export promise hung forever. These tests pin the error
 * handler behavior.
 */
describe('GifExporter spawn error handling', () => {
  let mockProcess;

  function makeMockProcess() {
    return { stderr: { on: jest.fn() }, on: jest.fn(), kill: jest.fn() };
  }

  beforeEach(() => {
    mockProcess = makeMockProcess();
    child_process.spawn.mockReturnValue(mockProcess);
    fs.existsSync.mockReturnValue(true);
    fs.unlinkSync.mockImplementation(() => {});
    fs.statSync.mockReturnValue({ size: 100 });
    fs.renameSync.mockImplementation(() => {});
    gifExporter.cancelled = false;
    gifExporter.shuttingDown = false;
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('shutdown blocks a new export before extraction starts', async () => {
    child_process.spawn.mockClear();
    gifExporter.shutdown();

    await expect(gifExporter.runEncode({
      clipDuration: 1,
      singlePassArgs: ['-i', 'in.mp4'],
      targetSizeMB: 1
    }, 'out.gif')).rejects.toThrow(/cancelled/i);

    expect(child_process.spawn).not.toHaveBeenCalled();
  });

  test('_runFfmpeg rejects when the process emits "error" instead of "close"', async () => {
    const promise = gifExporter._runFfmpeg(['-y', '-i', 'in.mp4'], 10, jest.fn());

    const errorHandler = mockProcess.on.mock.calls.find(c => c[0] === 'error')[1];
    expect(errorHandler).toBeDefined();
    errorHandler(new Error('spawn ENOENT'));

    await expect(promise).rejects.toThrow('spawn ENOENT');
  });

  test('_runGifski rejects when the process emits "error" instead of "close"', async () => {
    const promise = gifExporter._runGifski(['-o', 'out.gif']);

    const errorHandler = mockProcess.on.mock.calls.find(c => c[0] === 'error')[1];
    expect(errorHandler).toBeDefined();
    errorHandler(new Error('spawn ENOENT'));

    await expect(promise).rejects.toThrow('spawn ENOENT');
  });

  test('runEncode fails fast (rejects) when ffmpeg cannot be spawned', async () => {
    const plan = {
      clipDuration: 10,
      singlePassArgs: ['-i', 'in.mp4'],
      targetSizeMB: 10,
      width: 640
    };

    const promise = gifExporter.runEncode(plan, 'out.gif', jest.fn());

    const errorHandler = mockProcess.on.mock.calls.find(c => c[0] === 'error')[1];
    errorHandler(new Error('spawn ENOENT'));

    await expect(promise).rejects.toThrow('spawn ENOENT');
  });

  test('_runFfmpeg rejects with clear message when ffmpeg binary is missing', async () => {
    fs.existsSync.mockReturnValue(false);

    await expect(
      gifExporter._runFfmpeg(['-y', '-i', 'in.mp4'], 10, jest.fn())
    ).rejects.toThrow(/ffmpeg not found/);
  });

  test('_runGifski rejects with clear message when gifski binary is missing', async () => {
    fs.existsSync.mockReturnValue(false);

    await expect(
      gifExporter._runGifski(['-o', 'out.gif'])
    ).rejects.toThrow(/gifski not found/);
  });

  test('runEncode rejects with clear message when ffmpeg is missing', async () => {
    fs.existsSync.mockReturnValue(false);
    const plan = {
      clipDuration: 10,
      singlePassArgs: ['-i', 'in.mp4'],
      targetSizeMB: 10,
      width: 640
    };

    await expect(
      gifExporter.runEncode(plan, 'out.gif', jest.fn())
    ).rejects.toThrow(/ffmpeg not found/);
  });

  test('refuses an unsupported source codec before spawning ffmpeg', async () => {
    child_process.spawn.mockClear();

    await expect(gifExporter.runEncode({
      clipDuration: 1,
      singlePassArgs: ['-i', 'in.mp4'],
      targetSizeMB: 1,
      width: 640,
      sourceVideoCodec: 'prores'
    }, 'out.gif')).rejects.toThrow(/video "prores".*H\.264 video and AAC audio/);

    expect(child_process.spawn).not.toHaveBeenCalled();
  });
});

/**
 * The descension loop repeatedly re-encodes an over-size GIF with cheaper
 * settings. The order is a product decision (drop frame rate before
 * resolution, resolution before quality), so it is pinned here: a reorder
 * would trade sharpness for smoothness without anyone noticing.
 */
describe('GifExporter size descension', () => {
  const OUTPUT = 'C:\\out\\clip.gif';
  let spawnCalls;
  let unlinked;
  let renamed;

  function gifskiArgs() {
    return spawnCalls
      .filter((call) => /gifski\.exe$/i.test(call[0]))
      .map((call) => call[1]);
  }

  const flagValue = (args, flag) => args[args.indexOf(flag) + 1];

  beforeEach(() => {
    jest.clearAllMocks();
    spawnCalls = [];
    unlinked = [];
    renamed = [];
    // Attempts 1-6 overshoot the 1 MB cap (0.95 MB with the safety margin);
    // attempt 7 finally fits, so all three descension levers run in sequence.
    const attemptSizes = [2e6, 2e6, 2e6, 2e6, 2e6, 2e6, 900000];
    let statIndex = 0;

    child_process.spawn.mockImplementation((bin, args) => {
      spawnCalls.push([bin, args]);
      const proc = { stderr: { on: jest.fn() }, on: jest.fn(), kill: jest.fn() };
      // The exporter resolves each child on 'close' and a mocked child never
      // exits by itself, so complete every spawn on the next tick with code 0.
      proc.on.mockImplementation((event, callback) => {
        if (event === 'close') setImmediate(() => callback(0));
      });
      return proc;
    });

    fs.existsSync.mockReturnValue(true);
    fs.statSync.mockImplementation(() => ({
      size: attemptSizes[Math.min(statIndex++, attemptSizes.length - 1)]
    }));
    fs.unlinkSync.mockImplementation((tempPath) => { unlinked.push(tempPath); });
    fs.renameSync.mockImplementation((from, to) => { renamed.push([from, to]); });

    gifExporter.cancelled = false;
    gifExporter.shuttingDown = false;
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('a stat failure after gifski keeps the finished attempt', async () => {
    fs.statSync.mockImplementationOnce(() => { throw new Error('stat boom'); });

    const error = await gifExporter.runEncode({
      clipDuration: 1,
      singlePassArgs: ['-i', 'in.mp4'],
      targetSizeMB: 1,
      width: 640
    }, OUTPUT).catch((err) => err);

    expect(error.message).toContain('stat boom');
    expect(error.message).toContain('The finished file is still at');
    expect(error.workPath).toMatch(/\.recovered-\d+-\d+-\d+\.gif$/);
    expect(renamed.some(([from, to]) => /\.attempt1\.gif$/.test(from) && /\.recovered-/.test(to))).toBe(true);
    expect(unlinked.filter((p) => /\.attempt1\.gif$/.test(p))).toHaveLength(0);
  });

  test('lowers frame rate, then scale, then quality, and promotes the attempt that fits', async () => {
    const progress = [];
    const result = await gifExporter.runEncode({
      clipDuration: 1,
      singlePassArgs: ['-i', 'in.mp4'],
      targetSizeMB: 1,
      width: 640
    }, OUTPUT, (percent) => progress.push(percent));

    expect(result.success).toBe(true);
    expect(typeof result.finalSizeMB).toBe('number');
    expect(result.warning).toBeUndefined();

    const attempts = gifskiArgs();
    expect(attempts).toHaveLength(7);
    const fps = attempts.map((args) => flagValue(args, '-r'));
    const widths = attempts.map((args) => Number(flagValue(args, '-W')));
    const quality = attempts.map((args) => flagValue(args, '-Q'));

    // Frame rate descends first, one step per attempt, and stays there.
    expect(fps).toEqual(['30', '25', '24', '24', '24', '24', '24']);
    // The second attempt still uses the full width: rate fell before scale.
    expect(widths[0]).toBe(640);
    expect(widths[1]).toBe(640);
    // Scale then steps down while quality is untouched.
    expect(widths.slice(3)).toEqual([544, 448, 352, 352]);
    expect(quality.slice(0, 6)).toEqual(['90', '90', '90', '90', '90', '90']);
    // Only when scale cannot drop any further does quality fall.
    expect(quality[6]).toBe('75');

    // The fitting attempt replaces the destination; nothing is left behind.
    expect(renamed).toHaveLength(1);
    expect(renamed[0][1]).toBe(OUTPUT);
    expect(renamed[0][0]).toMatch(/\.attempt7\.gif$/);
    expect(unlinked.filter((p) => /\.attempt\d+\.gif$/.test(p))).toHaveLength(6);
    expect(unlinked.filter((p) => /\.y4m$/.test(p))).toHaveLength(1);

    // Each attempt is an indeterminate step for the taskbar, not a percent.
    expect(progress).toEqual(expect.arrayContaining([-1, -4, -7]));
  });

  test('an uncapped auto export encodes once at best settings', async () => {
    // Best Quality sends no size preset. A large GIF is the user's choice,
    // not a target to descend toward, so gifski must run exactly once.
    fs.statSync.mockImplementation(() => ({ size: 40e6 }));

    const progress = [];
    const result = await gifExporter.runEncode({
      clipDuration: 1,
      singlePassArgs: ['-i', 'in.mp4'],
      width: 640
    }, OUTPUT, (percent) => progress.push(percent));

    expect(result.success).toBe(true);
    expect(result.warning).toBeUndefined();
    expect(result.finalSizeMB).toBe(38.15);

    const attempts = gifskiArgs();
    expect(attempts).toHaveLength(1);
    expect(flagValue(attempts[0], '-r')).toBe('30');
    expect(flagValue(attempts[0], '-Q')).toBe('90');
    expect(flagValue(attempts[0], '-W')).toBe('640');

    // The single attempt replaces the destination and nothing is discarded.
    expect(renamed).toHaveLength(1);
    expect(renamed[0][0]).toMatch(/\.attempt1\.gif$/);
    expect(unlinked.filter((p) => /\.attempt\d+\.gif$/.test(p))).toHaveLength(0);
    expect(progress).toContain(-1);
  });

  test('a capped export that never fits names the target in its warning', async () => {
    fs.statSync.mockImplementation(() => ({ size: 5e6 }));

    const result = await gifExporter.runEncode({
      clipDuration: 1,
      singlePassArgs: ['-i', 'in.mp4'],
      targetSizeMB: 1,
      width: 640
    }, OUTPUT);

    expect(gifskiArgs()).toHaveLength(8);
    expect(result.warning).toContain('the 1 MB target');
    expect(result.warning).toContain('Final size: 4.77 MB');
  });
});
