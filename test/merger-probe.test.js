/**
 * Cancellation and the deadline for the merger's own ffprobe.
 *
 * A merge probes every clip before it joins anything, and that probe used to
 * spawn with no timeout and no way to stop it. A clip on a locked file or a
 * sleeping drive parked the merge dialog for as long as the read took. These
 * tests drive a real child process (a sleeping node, since the spawn is what
 * is under test), so the timeout and abort plumbing is Node's own.
 */

jest.mock('child_process', () => {
  const actual = jest.requireActual('child_process');
  return { ...actual, execFile: jest.fn(), spawn: jest.fn() };
});

const childProcess = require('child_process');
const fs = require('fs');
const path = require('path');
const { Merger } = require('../main/merger');
const { FFPROBE_TIMEOUT_MS, UNREADABLE_FILE_MESSAGE } = require('../main/probe-service');

const actualExecFile = jest.requireActual('child_process').execFile;

/** A path that does not exist: the probe cache's stat fails and skips the cache. */
function missingClip(name) {
  return path.join(__dirname, 'no-such-clip', name);
}

/** Resolves once a spawned child has exited, even if it already had. */
function whenExited(child) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    child.once('exit', resolve);
    child.once('error', resolve);
  });
}

describe('merger probe cancellation', () => {
  let merger;
  let existsSpy;
  let children;

  beforeEach(() => {
    merger = new Merger();
    children = [];
    // The check only decides whether to spawn, and the spawn is replaced below.
    existsSpy = jest.spyOn(fs, 'existsSync').mockReturnValue(true);
    childProcess.execFile.mockReset();
    childProcess.execFile.mockImplementation((file, args, options, callback) => {
      // Ignore the ffprobe arguments and sleep: the process has to outlive the
      // cancel for the test to prove anything.
      const child = actualExecFile(
        process.execPath,
        ['-e', 'setTimeout(() => {}, 60000)'],
        options,
        callback
      );
      children.push(child);
      return child;
    });
  });

  afterEach(() => {
    existsSpy.mockRestore();
  });

  test('the probe runs with the shared deadline and an abort signal', async () => {
    const pending = merger.checkCompatibility([missingClip('a.mp4'), missingClip('b.mp4')]);
    merger.cancel();
    await pending.catch(() => {});

    expect(childProcess.execFile).toHaveBeenCalled();
    const options = childProcess.execFile.mock.calls[0][2];
    expect(options.timeout).toBe(FFPROBE_TIMEOUT_MS);
    expect(options.signal).toBeDefined();
  });

  test('cancel settles a hung probe promptly and leaves no child running', async () => {
    const started = Date.now();
    const pending = merger
      .checkCompatibility([missingClip('a.mp4'), missingClip('b.mp4')])
      .then(() => null, (err) => err);

    // Let both probes spawn before the cancel lands.
    await new Promise(resolve => setTimeout(resolve, 150));
    expect(merger.probeChildren.size).toBeGreaterThan(0);

    merger.cancel();
    const error = await pending;

    expect(error).toBeInstanceOf(Error);
    expect(error.message).toMatch(/cancelled/i);
    expect(Date.now() - started).toBeLessThan(5000);
    expect(merger.probeChildren.size).toBe(0);
    expect(children.length).toBeGreaterThan(0);

    // The execFile callback fires on abort, just before the child is reaped,
    // so wait for the exit rather than inspecting exitCode immediately.
    let exitTimer;
    await Promise.race([
      Promise.all(children.map(whenExited)),
      new Promise((_resolve, reject) => {
        exitTimer = setTimeout(() => reject(new Error('a probe child was still running after cancel')), 3000);
      })
    ]).finally(() => clearTimeout(exitTimer));
    for (const child of children) {
      expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
    }
  });

  test('a probe killed by its deadline reports the unreadable-file message', async () => {
    childProcess.execFile.mockImplementation((file, args, options, callback) => {
      const fake = { killed: true };
      process.nextTick(() => callback(
        Object.assign(new Error('Command failed: killed'), { killed: true, signal: 'SIGTERM' }),
        '',
        ''
      ));
      return fake;
    });

    const error = await merger
      .checkCompatibility([missingClip('a.mp4'), missingClip('b.mp4')])
      .catch((err) => err);

    expect(error.message).toContain(UNREADABLE_FILE_MESSAGE);
    expect(error.message).not.toContain('ffprobe error');
  });

  test('a new merge re-arms the abort controller after a cancel', () => {
    merger.cancel();
    expect(merger.probeAbort.signal.aborted).toBe(true);

    // A clip with no video stream stops the run right after the first probe,
    // which is all this test needs from it.
    childProcess.execFile.mockImplementation((file, args, options, callback) => {
      const fake = { killed: false };
      process.nextTick(() => callback(null, '{"format":{},"streams":[]}', ''));
      return fake;
    });

    const pending = merger.runMerge(
      [missingClip('a.mp4'), missingClip('b.mp4')],
      path.join(__dirname, 'out.mp4')
    );

    // runMerge resets cancellation on entry, so the probes it starts next must
    // not inherit the aborted controller from the cancelled run.
    expect(merger.probeAbort.signal.aborted).toBe(false);
    return pending.then(() => {}, () => {});
  });
});
