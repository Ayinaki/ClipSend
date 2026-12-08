const { Encoder } = require('../main/encoder');
const child_process = require('child_process');
const fs = require('fs');

jest.mock('child_process');
jest.mock('fs');

describe('Encoder', () => {
  let encoder;
  let mockSpawn;
  let mockProcess;

  beforeEach(() => {
    encoder = new Encoder();
    
    // Mock child process
    mockProcess = {
      stderr: { on: jest.fn() },
      on: jest.fn(),
      kill: jest.fn()
    };
    
    mockSpawn = jest.spyOn(child_process, 'spawn').mockReturnValue(mockProcess);
    jest.spyOn(fs, 'existsSync').mockReturnValue(true); // Pretend ffmpeg exists
    jest.spyOn(fs, 'statSync').mockReturnValue({ size: 10 * 1024 * 1024 }); // Mock file size 10MB
    jest.spyOn(fs, 'unlinkSync').mockImplementation(() => {});
    // The encoder now writes to a sibling and promotes it with the promise
    // API. Automocked fs has no usable fs.promises, so provide one.
    Object.defineProperty(fs, 'promises', {
      configurable: true,
      value: {
        stat: jest.fn(async () => ({ size: 10 * 1024 * 1024 })),
        rename: jest.fn(async () => {}),
        unlink: jest.fn(async () => {}),
        readdir: jest.fn(async () => [])
      }
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('runs two passes and reports progress', async () => {
    const plan = {
      clipDuration: 10,
      pass1Args: ['-pass:v', '1'],
      pass2Args: ['-pass:v', '2']
    };

    const progressLogs = [];
    const runPromise = encoder.runEncode(plan, 'out.mp4', (pct, status) => {
      progressLogs.push({ pct, status });
    });

    // Simulate pass 1 events
    // 1. Get the stderr handler
    const pass1StderrHandler = mockProcess.stderr.on.mock.calls.find(c => c[0] === 'data')[1];
    // Send time=00:00:05.00 (5 seconds in = 50% of 10s pass = 25% total)
    pass1StderrHandler(Buffer.from('time=00:00:05.00'));
    
    // Close pass 1
    const pass1CloseHandler = mockProcess.on.mock.calls.find(c => c[0] === 'close')[1];
    pass1CloseHandler(0);

    // Give microtasks time to run so pass 2 spawns
    await Promise.resolve();

    // Pass 2 should now be spawned
    expect(mockSpawn).toHaveBeenCalledTimes(2);

    // Simulate pass 2 events
    // Find the latest stderr handler (for pass 2)
    const pass2StderrHandler = mockProcess.stderr.on.mock.calls.find(
      (c, idx, arr) => c[0] === 'data' && idx === arr.length - 1
    )[1];
    
    // Send time=00:00:10.00 (100% of pass 2 = 100% total)
    pass2StderrHandler(Buffer.from('time=00:00:10.00'));

    // Close pass 2
    const pass2CloseHandler = mockProcess.on.mock.calls.find(
      (c, idx, arr) => c[0] === 'close' && idx === arr.length - 2 // -2 because error handler is last
    )[1];
    pass2CloseHandler(0);

    const result = await runPromise;

    expect(result.success).toBe(true);
    expect(result.filePath).toBe('out.mp4');
    expect(result.finalSizeMB).toBe(10); // from our statSync mock

    // Check progress scaling
    expect(progressLogs).toContainEqual({ pct: 25, status: 'Pass 1/2: Analyzing...' });
    expect(progressLogs).toContainEqual({ pct: 100, status: 'Pass 2/2: Encoding...' });
  });

  it('cancels the process and cleans up', async () => {
    const plan = {
      clipDuration: 10,
      pass1Args: ['-pass:v', '1'],
      pass2Args: ['-pass:v', '2']
    };

    const runPromise = encoder.runEncode(plan, 'out.mp4');
    
    // Cancel while pass 1 is running
    encoder.cancel();
    
    expect(mockProcess.kill).toHaveBeenCalledWith('SIGKILL');
    
    // Simulate close after kill
    const pass1CloseHandler = mockProcess.on.mock.calls.find(c => c[0] === 'close')[1];
    pass1CloseHandler(-1); // arbitrary non-zero code on kill

    const result = await runPromise;
    expect(result.success).toBe(false);
    expect(result.cancelled).toBe(true);
    
    // Should have tried to clean up log files and the sibling it created
    expect(fs.promises.unlink).toHaveBeenCalled();
  });

  it('attaches ffmpegStderr to error on non-zero exit', async () => {
    const plan = {
      clipDuration: 10,
      pass1Args: ['-pass:v', '1'],
      pass2Args: ['-pass:v', '2']
    };

    const runPromise = encoder.runEncode(plan, 'out.mp4');
    
    const stderrHandler = mockProcess.stderr.on.mock.calls.find(c => c[0] === 'data')[1];
    stderrHandler(Buffer.from('Cannot load nvcuda.dll'));

    const pass1CloseHandler = mockProcess.on.mock.calls.find(c => c[0] === 'close')[1];
    pass1CloseHandler(1); // non-zero exit code

    await expect(runPromise).rejects.toThrow();
    try {
      await runPromise;
    } catch (err) {
      expect(err.ffmpegStderr).toContain('Cannot load nvcuda.dll');
      expect(err.details).toContain('Cannot load nvcuda.dll');
    }
  });

  it('translates the zero-video-frames failure into a clear message', async () => {
    const plan = {
      clipDuration: 10,
      isSinglePass: true,
      singlePassArgs: ['-i', 'in.mp4']
    };

    const runPromise = encoder.runEncode(plan, 'out.mp4');

    const stderrHandler = mockProcess.stderr.on.mock.calls.find(c => c[0] === 'data')[1];
    // The exact signature the user hit: audio encoded, zero video frames.
    stderrHandler(Buffer.from('[mp4 @ ...] video:0KiB audio:4KiB ... muxing overhead: 23%\nframe=    0 fps=0.0 ... Conversion failed!'));

    const pass1CloseHandler = mockProcess.on.mock.calls.find(c => c[0] === 'close')[1];
    pass1CloseHandler(69);

    await expect(runPromise).rejects.toThrow();
    try {
      await runPromise;
    } catch (err) {
      expect(err.message).toContain('no video frames to encode');
      expect(err.message).not.toContain('Conversion failed!');
      expect(err.details).toContain('Conversion failed!');
    }
  });

  it('translates the newer ffmpeg zero-video shape (Nothing was written)', async () => {
    const plan = {
      clipDuration: 10,
      isSinglePass: true,
      singlePassArgs: ['-i', 'in.mp4']
    };

    const runPromise = encoder.runEncode(plan, 'out.mp4');

    const stderrHandler = mockProcess.stderr.on.mock.calls.find(c => c[0] === 'data')[1];
    stderrHandler(Buffer.from('[out#0/mp4 @ ...] Nothing was written into output file, because at least one of its streams received no packets.\nframe=    0 fps=0.0 q=0.0 Lsize=       0KiB\nConversion failed!'));

    const pass1CloseHandler = mockProcess.on.mock.calls.find(c => c[0] === 'close')[1];
    pass1CloseHandler(1);

    await expect(runPromise).rejects.toThrow();
    try {
      await runPromise;
    } catch (err) {
      expect(err.message).toContain('no video frames to encode');
      expect(err.details).toContain('Nothing was written');
    }
  });

  it('throttles rapid progress updates and always emits 100% at end', async () => {
    const plan = {
      clipDuration: 100,
      isSinglePass: true,
      singlePassArgs: ['-i', 'in.mp4']
    };

    const progressCalls = [];
    const runPromise = encoder.runEncode(plan, 'out.mp4', (pct) => {
      progressCalls.push(pct);
    });

    const stderrHandler = mockProcess.stderr.on.mock.calls.find(c => c[0] === 'data')[1];
    
    // Fire rapid updates with small incremental changes
    stderrHandler(Buffer.from('time=00:00:10.00')); // 10%
    stderrHandler(Buffer.from('time=00:00:10.10')); // 10.1% (sub-1% change within 200ms -> should throttle)
    stderrHandler(Buffer.from('time=00:01:40.00')); // 100% (should emit)

    const closeHandler = mockProcess.on.mock.calls.find(c => c[0] === 'close')[1];
    closeHandler(0);

    await runPromise;

    expect(progressCalls.length).toBeGreaterThan(0);
    expect(progressCalls[progressCalls.length - 1]).toBe(100);
  });

  it('names the reason a lower-bitrate retry failed', async () => {
    const plan = {
      clipDuration: 10,
      isSinglePass: true,
      singlePassArgs: ['-b:v', '2000k', '-i', 'in.mp4'],
      videoBitrateKbps: 2000,
      audioBitrateKbps: 128,
      estimatedSizeMB: 10,
      targetSizeMB: 5,
      outputFormat: 'mp4'
    };

    const waitFor = async (condition, label) => {
      for (let i = 0; i < 200; i++) {
        if (condition()) return;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error(`timed out waiting for ${label}`);
    };

    // The automocked spawn is the same jest.fn across tests, so its call
    // history from earlier cases has to go before counting spawns here.
    mockSpawn.mockClear();
    const runPromise = encoder.runEncodeWithSizeRetry(plan, 'out.mp4');

    // First encode succeeds, but the 10 MB result busts the 5 MB target.
    await waitFor(() => mockSpawn.mock.calls.length >= 1, 'the first encode');
    mockProcess.on.mock.calls.filter(c => c[0] === 'close').pop()[1](0);
    await waitFor(() => mockSpawn.mock.calls.length >= 2, 'the retry encode');

    // The retry dies on a read-only destination, not on being over target.
    const stderrHandler = mockProcess.stderr.on.mock.calls.filter(c => c[0] === 'data').pop()[1];
    stderrHandler(Buffer.from('Error opening output files: Permission denied'));
    mockProcess.on.mock.calls.filter(c => c[0] === 'close').pop()[1](1);

    const result = await runPromise;

    expect(result.success).toBe(true);
    expect(result.finalSizeMB).toBe(10);
    expect(result.warning).toContain('that attempt failed');
    expect(result.warning).toContain('Windows denied access');
    expect(result.warning).toContain('The first export was kept.');
  });

  it('reports the NVENC failure stderr so the caller can fall back to the CPU', async () => {
    const plan = {
      encoder: 'h264_nvenc',
      clipDuration: 10,
      isSinglePass: true,
      singlePassArgs: ['-c:v', 'h264_nvenc']
    };

    const runPromise = encoder.runEncode(plan, 'out.mp4');
    
    const stderrHandler = mockProcess.stderr.on.mock.calls.find(c => c[0] === 'data')[1];
    stderrHandler(Buffer.from('OpenEncodeSessionEx failed: out of memory (10): (No Error)'));

    const closeHandler = mockProcess.on.mock.calls.find(c => c[0] === 'close')[1];
    closeHandler(1);

    // Capture outside catch so a resolve fails the test instead of passing it.
    let error = null;
    try {
      await runPromise;
    } catch (err) {
      error = err;
    }
    expect(error).not.toBeNull();
    expect(error.ffmpegStderr).toContain('OpenEncodeSessionEx failed');
  });
});
