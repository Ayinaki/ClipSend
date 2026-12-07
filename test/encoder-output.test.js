/**
 * Encoder destination-safety and size-retry coverage.
 *
 * Why this exists: the encoder used to hand FFmpeg the exact path the user
 * picked, so a failed or cancelled run unlinked whatever was already there.
 * These tests use the real filesystem and only fake the child process, which
 * is the smallest setup that can prove the destination survives a failure and
 * that a retry keeps a muxer-inferable extension.
 */

const { EventEmitter } = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');

jest.mock('child_process');
jest.mock('../main/probe-service', () => ({
  ...jest.requireActual('../main/probe-service'),
  detectAvailableDecoders: jest.fn(async () => new Set(['h264', 'aac']))
}));

const childProcess = require('child_process');
const { Encoder } = require('../main/encoder');
const { isExportLeftover } = require('../main/output-path');

let tempDir;
let realExistsSync;

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clipsend-encoder-'));
  realExistsSync = fs.existsSync.bind(fs);
  // Only the bundled-binary check needs a yes. Everything else (including the
  // assertions about the work file being gone) uses the real filesystem.
  jest.spyOn(fs, 'existsSync').mockImplementation((filePath) =>
    /ffmpeg\.exe$/i.test(String(filePath)) || realExistsSync(filePath)
  );
});

afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function singlePassPlan(overrides = {}) {
  return {
    clipDuration: 1,
    isSinglePass: true,
    singlePassArgs: ['-i', 'input.mp4', '-c:v', 'libx264'],
    outputFormat: 'mp4',
    ...overrides
  };
}

/** Record each spawn and answer it with a real file write plus a close event. */
function stubFfmpeg({ exitCode = 0, holdOpen = false, stderr = '' } = {}) {
  const spawned = [];
  jest.spyOn(childProcess, 'spawn').mockImplementation((exe, args) => {
    const child = new EventEmitter();
    child.stderr = new EventEmitter();
    const outputArg = args[args.length - 1];
    const record = { child, outputArg, args };
    spawned.push(record);

    child.kill = jest.fn(() => {
      setImmediate(() => child.emit('close', -1));
    });

    if (!holdOpen) {
      setImmediate(() => {
        if (outputArg && !/^NUL$/i.test(outputArg)) {
          fs.writeFileSync(outputArg, 'encoded');
        }
        if (stderr) child.stderr.emit('data', Buffer.from(stderr));
        child.emit('close', exitCode);
      });
    }
    return child;
  });
  return spawned;
}

test('writes to a sibling and promotes it only after a clean exit', async () => {
  const outputPath = path.join(tempDir, 'clip.mp4');
  fs.writeFileSync(outputPath, 'old');
  const spawned = stubFfmpeg();

  const result = await new Encoder().runEncode(singlePassPlan(), outputPath);

  expect(result.success).toBe(true);
  expect(result.filePath).toBe(outputPath);
  expect(fs.readFileSync(outputPath, 'utf8')).toBe('encoded');

  const workPath = spawned[0].outputArg;
  expect(workPath).not.toBe(outputPath);
  expect(path.extname(workPath)).toBe('.mp4');
  expect(fs.existsSync(workPath)).toBe(false);
});

test('a failed run leaves an existing destination untouched', async () => {
  const outputPath = path.join(tempDir, 'clip.mp4');
  fs.writeFileSync(outputPath, 'old');
  const spawned = stubFfmpeg({ exitCode: 1, stderr: 'Invalid data found when processing input' });

  await expect(new Encoder().runEncode(singlePassPlan(), outputPath)).rejects.toThrow();

  expect(fs.readFileSync(outputPath, 'utf8')).toBe('old');
  expect(fs.existsSync(spawned[0].outputArg)).toBe(false);
});

test('refuses an unsupported source codec before spawning FFmpeg', async () => {
  const outputPath = path.join(tempDir, 'prores.mp4');
  const spawned = stubFfmpeg();
  const plan = {
    ...singlePassPlan(),
    sourceVideoCodec: 'prores',
    sourceAudioCodec: 'aac',
    audioBitrateKbps: 128
  };

  const error = await new Encoder().runEncode(plan, outputPath).catch((err) => err);

  expect(error.message).toContain('prores');
  expect(error.message).toContain('H.264 video and AAC audio');
  expect(spawned).toHaveLength(0);
  expect(fs.existsSync(outputPath)).toBe(false);
});

test('a stat failure after a clean encode keeps the finished sibling', async () => {
  const outputPath = path.join(tempDir, 'stat.mp4');
  stubFfmpeg();
  const statSpy = jest.spyOn(fs.promises, 'stat').mockRejectedValueOnce(new Error('stat boom'));

  try {
    const error = await new Encoder().runEncode(singlePassPlan(), outputPath).catch((err) => err);

    expect(error.message).toContain('stat boom');
    expect(error.message).toContain('The finished file is still at');
    expect(fs.existsSync(outputPath)).toBe(false);
    expect(fs.existsSync(error.workPath)).toBe(true);
    expect(fs.readFileSync(error.workPath, 'utf8')).toBe('encoded');
    expect(path.basename(error.workPath)).toMatch(/\.recovered-\d+-\d+-\d+\.mp4$/);
  } finally {
    statSpy.mockRestore();
  }
});

(process.platform === 'win32' ? test : test.skip)(
  'a read-only destination keeps the finished encode and names the fix',
  async () => {
    const outputPath = path.join(tempDir, 'locked.mp4');
    fs.writeFileSync(outputPath, 'old');
    fs.chmodSync(outputPath, 0o444);
    const spawned = stubFfmpeg();

    try {
      const error = await new Encoder().runEncode(singlePassPlan(), outputPath).catch((err) => err);

      expect(error.promoteFailed).toBe(true);
      expect(error.message).toContain(outputPath);
      expect(error.message).toContain('read-only');
      expect(error.message).toContain(error.workPath);
      expect(error.message).toMatch(/close/i);
      expect(fs.readFileSync(outputPath, 'utf8')).toBe('old');
      expect(fs.existsSync(error.workPath)).toBe(true);
      expect(fs.readFileSync(error.workPath, 'utf8')).toBe('encoded');
      expect(error.workPath).not.toBe(spawned[0].outputArg);
      expect(fs.existsSync(spawned[0].outputArg)).toBe(false);
      expect(path.basename(error.workPath)).toMatch(/\.recovered-\d+-\d+-\d+\.mp4$/);
      expect(isExportLeftover(path.basename(error.workPath))).toBe(false);
    } finally {
      fs.chmodSync(outputPath, 0o666);
    }
  }
);

test('a cancelled run leaves an existing destination untouched', async () => {
  const outputPath = path.join(tempDir, 'clip.mp4');
  fs.writeFileSync(outputPath, 'old');
  const spawned = stubFfmpeg({ holdOpen: true });

  const encoder = new Encoder();
  const runPromise = encoder.runEncode(singlePassPlan(), outputPath);
  await new Promise((resolve) => setImmediate(resolve));

  expect(spawned[0]).toBeDefined();
  encoder.cancel();
  const result = await runPromise;

  expect(result).toEqual({ success: false, cancelled: true });
  expect(fs.readFileSync(outputPath, 'utf8')).toBe('old');
  expect(fs.existsSync(spawned[0].outputArg)).toBe(false);
});

test('shutdown blocks an encode that has not started yet', async () => {
  const spawned = stubFfmpeg();
  const encoder = new Encoder();
  encoder.shutdown();

  const result = await encoder.runEncode(singlePassPlan(), path.join(tempDir, 'clip.mp4'));

  expect(result).toEqual({ success: false, cancelled: true });
  expect(spawned).toHaveLength(0);
});

test('size retries keep the container extension and promote the smaller file', async () => {
  const outputPath = path.join(tempDir, 'clip.mp4');
  fs.writeFileSync(outputPath, 'first');

  const encoder = new Encoder();
  const encoded = [];
  encoder.runEncode = jest.fn(async (plan, attemptPath) => {
    encoded.push(attemptPath);
    fs.writeFileSync(attemptPath, encoded.length === 1 ? 'oversize' : 'smaller');
    return {
      success: true,
      filePath: attemptPath,
      finalSizeMB: encoded.length === 1 ? 30 : 10
    };
  });

  const result = await encoder.runEncodeWithSizeRetry({
    targetSizeMB: 20,
    videoBitrateKbps: 2000,
    estimatedSizeMB: 30,
    outputFormat: 'mp4',
    isSinglePass: true,
    singlePassArgs: ['-i', 'input.mp4', '-b:v', '2000k']
  }, outputPath);

  expect(encoded).toHaveLength(2);
  expect(encoded[1]).toMatch(/\.retry2-\d+-\d+-\d+\.mp4$/);
  expect(fs.readFileSync(outputPath, 'utf8')).toBe('smaller');
  expect(result.filePath).toBe(outputPath);
  expect(result.warning).toBeUndefined();
});

test('a retry that comes out larger keeps the smaller first file', async () => {
  const outputPath = path.join(tempDir, 'clip.mp4');
  fs.writeFileSync(outputPath, 'first');

  const encoder = new Encoder();
  let calls = 0;
  encoder.runEncode = jest.fn(async (plan, attemptPath) => {
    calls++;
    if (calls === 1) {
      fs.writeFileSync(attemptPath, 'first');
      return { success: true, filePath: attemptPath, finalSizeMB: 30 };
    }
    fs.writeFileSync(attemptPath, 'bigger retry');
    return { success: true, filePath: attemptPath, finalSizeMB: 35 };
  });

  const result = await encoder.runEncodeWithSizeRetry({
    targetSizeMB: 20,
    videoBitrateKbps: 2000,
    estimatedSizeMB: 30,
    outputFormat: 'mp4',
    isSinglePass: true,
    singlePassArgs: ['-i', 'input.mp4', '-b:v', '2000k']
  }, outputPath);

  expect(result.finalSizeMB).toBe(30);
  expect(result.filePath).toBe(outputPath);
  expect(fs.readFileSync(outputPath, 'utf8')).toBe('first');
  expect(result.warning).toContain('over the 20 MB target');
  expect(result.warning).toContain('re-encoded it at a lower bitrate');
});

test('does not claim a retry when the bitrate floor blocks one', async () => {
  const outputPath = path.join(tempDir, 'clip.mp4');

  const encoder = new Encoder();
  encoder.runEncode = jest.fn(async (plan, attemptPath) => {
    fs.writeFileSync(attemptPath, 'oversize');
    return { success: true, filePath: attemptPath, finalSizeMB: 40 };
  });

  const result = await encoder.runEncodeWithSizeRetry({
    targetSizeMB: 20,
    videoBitrateKbps: 64,
    estimatedSizeMB: 40,
    outputFormat: 'mp4',
    isSinglePass: true,
    singlePassArgs: ['-i', 'input.mp4', '-b:v', '64k']
  }, outputPath);

  expect(encoder.runEncode).toHaveBeenCalledTimes(1);
  expect(result.warning).toContain('over the 20 MB target');
  expect(result.warning).not.toContain('re-encoded it at a lower bitrate');
});

describe('isExportLeftover', () => {
  // One real name per producer: the startup sweep only deletes what these
  // patterns match, so a producer that changes its name shape silently stops
  // being cleaned up.
  test('matches the name each producer leaves behind', () => {
    const names = [
      'clipsend-pass-1712345678901-0.log',                    // encoder x264 stats
      'clip.mp4.encode-1234-1712345678901-42.mp4',            // temporarySibling
      'clip.mp4.retry2-1234-1712345678901-42.mp4',            // retrySibling
      'joined.mp3.audio-1234-1712345678901-42.mp3',           // audio concat
      'merged.mp4.merge-1234-1712345678901-42.mp4',           // merge join
      'converted.mp4.convert-1234-1712345678901-42.mp4',      // merge post-convert
      'clip.gif.clipsend-gif-1234-1712345678901-42.y4m',      // GIF frame dump
      'clip.gif.clipsend-gif-1234-1712345678901-42.attempt2.gif',
      'clip.clipsend-attempt-1234-1712345678901-42-0.webm'    // WebM attempt
    ];

    for (const name of names) expect(isExportLeftover(name)).toBe(true);
  });

  // The sweep deletes what it matches. Missing a leftover only wastes disk;
  // deleting someone else's file is not recoverable.
  test('keeps names this app never creates', () => {
    const names = [
      'ffmpeg2pass-0.log', // another tool's x264 stats
      'my-clip.retry2.mp4', // a user's own file, no run id
      'clip.recovered-1234-1712345678901-42.mp4', // a finished export, kept on purpose
      'logo.temp.y4m',
      'logo.attempt1.gif'
    ];

    for (const name of names) expect(isExportLeftover(name)).toBe(false);
  });
});
