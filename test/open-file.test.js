const path = require('path');
const {
  VIDEO_EXTENSIONS,
  OPEN_FILE_BATCH_DELAY_MS,
  isSupportedVideoFile,
  filePathsFromArgv,
  createOpenFileQueue
} = require('../main/open-file');
const { ALLOWED_EXTENSIONS } = require('../renderer/video-extensions');

const CWD = 'C:\\videos';
const A = 'C:\\videos\\a.mp4';
const B = 'C:\\videos\\b.MKV';
const C = 'C:\\videos\\c.MoV';

function fakeFs(entries) {
  // entries: path -> 'file' | 'dir'
  const byLower = new Map(
    Object.entries(entries).map(([filePath, kind]) => [filePath.toLowerCase(), kind])
  );
  return {
    existsSync: (filePath) => byLower.has(filePath.toLowerCase()),
    statSync: (filePath) => ({
      isFile: () => byLower.get(filePath.toLowerCase()) === 'file'
    })
  };
}

describe('filePathsFromArgv', () => {
  const fs = fakeFs({
    [A]: 'file',
    [B]: 'file',
    [C]: 'file',
    'C:\\videos\\folder.mp4': 'dir'
  });

  const read = (argv) => filePathsFromArgv(argv, { cwd: CWD, platform: 'win32', ...fs });

  test('keeps supported video files and ignores the exe, flags, directories, and other types', () => {
    expect(read([
      'C:\\Program Files\\ClipSend\\ClipSend.exe',
      '--no-sandbox',
      'C:\\videos\\a.mp4',
      'C:\\videos\\b.MKV',
      'C:\\videos\\notes.txt',
      'C:\\videos\\folder.mp4',
      'C:\\videos\\missing.mp4'
    ])).toEqual([A, B]);
  });

  test('resolves relative paths against cwd', () => {
    expect(read(['a.mp4', 'b.MKV'])).toEqual([A, B]);
  });

  test('dedupes case variants on Windows while preserving the first path', () => {
    expect(read(['C:\\videos\\a.mp4', 'c:\\VIDEOS\\A.MP4'])).toEqual([A]);
  });

  test('matches extensions case-insensitively', () => {
    expect(read(['c.MoV'])).toEqual([C]);
  });

  test('returns an empty list for non-array input and bad entries', () => {
    expect(filePathsFromArgv(null, fs)).toEqual([]);
    expect(read([null, '', 42, '-x'])).toEqual([]);
  });

  test('VIDEO_EXTENSIONS matches the supported set', () => {
    expect(VIDEO_EXTENSIONS).toEqual(['mp4', 'mkv', 'mov', 'avi', 'webm']);
  });

  test('the build claims no default handlers and keeps the shared extension list', () => {
    const pkg = require('../package.json');
    expect(pkg.build.fileAssociations).toBeUndefined();
    expect(ALLOWED_EXTENSIONS).toEqual(VIDEO_EXTENSIONS);
    expect(pkg.build.files).toContain('build/icon.png');
    expect(pkg.build.nsis.include).toBe('build/installer.nsh');
  });
});

describe('isSupportedVideoFile', () => {
  const fs = fakeFs({
    [A]: 'file',
    [B]: 'file',
    'C:\\videos\\folder.mp4': 'dir'
  });

  test('accepts an existing supported video file regardless of extension case', () => {
    expect(isSupportedVideoFile(A, fs)).toBe(true);
    expect(isSupportedVideoFile(B, fs)).toBe(true);
  });

  test('rejects a directory, a missing file, an unsupported extension, and empty input', () => {
    expect(isSupportedVideoFile('C:\\videos\\folder.mp4', fs)).toBe(false);
    expect(isSupportedVideoFile('C:\\videos\\missing.mp4', fs)).toBe(false);
    expect(isSupportedVideoFile('C:\\videos\\notes.txt', fs)).toBe(false);
    expect(isSupportedVideoFile('', fs)).toBe(false);
    expect(isSupportedVideoFile(null, fs)).toBe(false);
  });

  test('treats a stat failure as unsupported instead of throwing', () => {
    const throwing = { statSync: () => { throw new Error('EBUSY'); } };
    expect(isSupportedVideoFile(A, throwing)).toBe(false);
  });
});

describe('createOpenFileQueue', () => {
  test('holds paths until the renderer is ready, then sends one deduped batch', () => {
    const sent = [];
    const queue = createOpenFileQueue({ send: (batch) => sent.push(batch) });

    queue.enqueue([A, A]);
    queue.enqueue([B]);
    expect(sent).toEqual([]);
    expect(queue.getPending()).toEqual([A, B]);

    queue.setReady(true);
    expect(sent).toEqual([[A, B]]);
    expect(queue.getPending()).toEqual([]);
  });

  test('sends immediately after ready', () => {
    const sent = [];
    const queue = createOpenFileQueue({ send: (batch) => sent.push(batch), isReady: true });

    queue.enqueue([A]);
    expect(sent).toEqual([[A]]);
  });

  test('never sends an empty batch', () => {
    const sent = [];
    const queue = createOpenFileQueue({ send: (batch) => sent.push(batch) });

    queue.setReady(true);
    queue.flush();
    queue.enqueue([]);
    expect(sent).toEqual([]);
  });

  test('flush before ready is a no-op and preserves pending paths', () => {
    const sent = [];
    const queue = createOpenFileQueue({ send: (batch) => sent.push(batch) });

    queue.enqueue([A]);
    queue.flush();
    expect(sent).toEqual([]);
    expect(queue.getPending()).toEqual([A]);
  });

  test('debounces a ready batch so separate launch events arrive together', () => {
    jest.useFakeTimers();
    try {
      const sent = [];
      const queue = createOpenFileQueue({
        send: (batch) => sent.push(batch),
        batchDelayMs: OPEN_FILE_BATCH_DELAY_MS
      });

      queue.setReady(true);
      queue.enqueue([A]);
      // Just short of the window: still holding, which is what lets a slow
      // second launch join instead of opening its own batch.
      jest.advanceTimersByTime(OPEN_FILE_BATCH_DELAY_MS - 1);
      expect(sent).toEqual([]);

      // The second arrival restarts the trailing clock rather than flushing.
      queue.enqueue([B]);
      jest.advanceTimersByTime(OPEN_FILE_BATCH_DELAY_MS - 1);
      expect(sent).toEqual([]);

      jest.advanceTimersByTime(1);
      expect(sent).toEqual([[A, B]]);
      expect(queue.getPending()).toEqual([]);
    } finally {
      jest.useRealTimers();
    }
  });

  test('the join window is wide enough for a cold second launch', () => {
    // A quarter second split a multi-select whose later launches were slow; the
    // first clip opened Trim and each later one replaced it.
    expect(OPEN_FILE_BATCH_DELAY_MS).toBe(600);
  });

  test('keeps paths queued when no window accepted the batch', () => {
    const sent = [];
    let accept = false;
    const queue = createOpenFileQueue({
      send: (batch) => { sent.push(batch); return accept; }
    });

    queue.setReady(true);
    queue.enqueue([A]);
    expect(sent).toEqual([[A]]);
    expect(queue.getPending()).toEqual([A]);

    accept = true;
    queue.enqueue([B]);
    expect(sent).toEqual([[A], [A, B]]);
    expect(queue.getPending()).toEqual([]);
  });

  test('accepts a readiness function', () => {
    const sent = [];
    let ready = false;
    const queue = createOpenFileQueue({
      send: (batch) => sent.push(batch),
      isReady: () => ready
    });

    queue.enqueue([A]);
    expect(sent).toEqual([]);
    ready = true;
    queue.flush();
    expect(sent).toEqual([[A]]);
  });
});

describe('context-menu verb launch', () => {
  // The installer registers `"ClipSend.exe" "%1"`, so the verb reaches the app
  // as an Open With launch does: the exe path plus one clicked file. Nothing
  // marks the launch as a compress request, and the renderer loads it like any
  // other opened clip.
  const fs = fakeFs({ [A]: 'file', [B]: 'file' });
  const read = (argv, cwd = CWD) => filePathsFromArgv(argv, { cwd, platform: 'win32', ...fs });

  test('reads the path the verb appends after the exe', () => {
    expect(read(['C:\\Program Files\\ClipSend\\ClipSend.exe', A])).toEqual([A]);
  });

  test('a verb click forwarded by the running instance resolves in its working directory', () => {
    expect(read(['ClipSend.exe', 'a.mp4'], 'C:\\videos')).toEqual([A]);
  });

  test('two verb launches from one multi-select arrive as a single batch', () => {
    jest.useFakeTimers();
    try {
      const sent = [];
      const queue = createOpenFileQueue({
        send: (batch) => sent.push(batch),
        batchDelayMs: OPEN_FILE_BATCH_DELAY_MS
      });

      queue.setReady(true);
      queue.enqueue(read(['ClipSend.exe', A]));
      // The second file's process is the slow one; it still has to land in the
      // same batch as the first.
      jest.advanceTimersByTime(OPEN_FILE_BATCH_DELAY_MS - 1);
      expect(sent).toEqual([]);

      queue.enqueue(read(['ClipSend.exe', B]));
      jest.advanceTimersByTime(OPEN_FILE_BATCH_DELAY_MS);

      expect(sent).toEqual([[A, B]]);
    } finally {
      jest.useRealTimers();
    }
  });
});
