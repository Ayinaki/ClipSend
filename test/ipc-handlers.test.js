/**
 * IPC handler coverage for the two surfaces a renderer can reach without
 * touching FFmpeg: the temp-file cleanup channel and settings reads/writes.
 *
 * `util:cleanupFiles` is the one channel that deletes files by path, so both
 * its containment check and its `clipsend-*` allowlist are asserted. The
 * settings test registers the real handlers: after the electron-store 12
 * migration, a handler that still closes over the old `store` variable throws
 * only at call time, which no amount of module-load testing catches.
 *
 * Electron and the store are mocked; registration itself is the real code.
 */

const mockHandlers = new Map();
const mockListeners = new Map();
const mockStoreData = { hwAccel: 'auto', videoCodec: 'h264' };

jest.mock('electron', () => ({
  ipcMain: {
    handle: (channel, fn) => mockHandlers.set(channel, fn),
    on: (channel, fn) => mockListeners.set(channel, fn)
  },
  nativeImage: {
    createFromPath: jest.fn(() => ({
      isEmpty: () => false,
      resize: jest.fn(function () { return this; })
    }))
  },
  BrowserWindow: class {},
  app: {
    on: jest.fn(),
    getPath: () => require('os').tmpdir(),
    getVersion: () => '2.4.0'
  },
  shell: { openExternal: jest.fn() }
}));

jest.mock('../main/store', () => ({
  initStores: jest.fn(async () => {}),
  getSettingsStore: () => ({
    store: mockStoreData,
    get: (key) => mockStoreData[key],
    set: (key, value) => { mockStoreData[key] = value; }
  }),
  getWindowStateStore: () => ({ get: () => null, set: () => {} })
}));

jest.mock('../main/silence-service', () => ({
  detectSilence: jest.fn(async () => null),
  detectDeadAir: jest.fn(async () => null)
}));

const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  registerIpcHandlers,
  _internals: { isSafeTempPath, rememberDeletableExport, sweepPendingReservations, getUniqueFilePath }
} = require('../main/ipc-handlers');
const { detectDeadAir, detectSilence } = require('../main/silence-service');

const tempRoot = path.resolve(os.tmpdir());
const handler = (channel) => mockHandlers.get(channel);

beforeAll(async () => {
  await registerIpcHandlers();
});

afterAll(() => {
  mockHandlers.clear();
  mockListeners.clear();
});

describe('isSafeTempPath', () => {
  test('accepts clipsend files in and below the temp directory', () => {
    expect(isSafeTempPath(path.join(tempRoot, 'clipsend-seg-1.mp4'), tempRoot)).toBe(true);
    expect(isSafeTempPath(path.join(tempRoot, 'clipsend', 'clipsend-nested.webm'), tempRoot)).toBe(true);
  });

  test('rejects other applications\' temp files', () => {
    expect(isSafeTempPath(path.join(tempRoot, 'other-app.tmp'), tempRoot)).toBe(false);
    expect(isSafeTempPath(path.join(tempRoot, 'clipsend'), tempRoot)).toBe(false);
  });

  test('rejects the temp root itself and empty paths', () => {
    expect(isSafeTempPath(tempRoot, tempRoot)).toBe(false);
    expect(isSafeTempPath('', tempRoot)).toBe(false);
  });

  test('rejects traversal and sibling-directory paths', () => {
    expect(isSafeTempPath(path.join(tempRoot, '..', 'clipsend-outside.txt'), tempRoot)).toBe(false);
    expect(isSafeTempPath(path.join(tempRoot, '..', `${path.basename(tempRoot)}-evil`, 'x.mp4'), tempRoot)).toBe(false);
  });

  test('rejects absolute paths outside temp and relative paths', () => {
    const outside = process.platform === 'win32' ? 'C:\\Windows\\System32\\drivers\\etc\\hosts' : '/etc/hosts';
    expect(isSafeTempPath(outside, tempRoot)).toBe(false);
    expect(isSafeTempPath('clipsend-seg-1.mp4', tempRoot)).toBe(false);
  });
});

describe('registered IPC handlers', () => {
  test('settings:getAll reads through the shared store accessor', () => {
    const fn = handler('settings:getAll');
    expect(fn).toBeDefined();
    expect(fn()).toEqual({ hwAccel: 'auto', videoCodec: 'h264' });
  });

  test('settings:set writes through the shared store accessor', () => {
    const fn = handler('settings:set');
    expect(fn(null, 'maxQuality', true)).toBe(true);
    expect(mockStoreData.maxQuality).toBe(true);
    delete mockStoreData.maxQuality;
  });

  test('util:cleanupFiles deletes clipsend temp files but not other apps\' files', () => {
    const owned = path.join(tempRoot, `clipsend-test-${process.pid}-${Date.now()}.tmp`);
    const foreign = path.join(tempRoot, `other-app-${process.pid}-${Date.now()}.tmp`);
    fs.writeFileSync(owned, 'owned');
    fs.writeFileSync(foreign, 'foreign');

    try {
      handler('util:cleanupFiles')(null, [owned, foreign]);
      expect(fs.existsSync(owned)).toBe(false);
      expect(fs.existsSync(foreign)).toBe(true);
    } finally {
      if (fs.existsSync(owned)) fs.unlinkSync(owned);
      if (fs.existsSync(foreign)) fs.unlinkSync(foreign);
    }
  });

  test('export:startDrag hands an existing file to the native OS drag', () => {
    const dragged = path.join(tempRoot, `clipsend-drag-${process.pid}-${Date.now()}.mp4`);
    fs.writeFileSync(dragged, 'video');
    const startDrag = jest.fn();
    try {
      mockListeners.get('export:startDrag')({ sender: { startDrag } }, dragged);
      expect(startDrag).toHaveBeenCalledWith(expect.objectContaining({
        file: path.resolve(dragged),
        icon: expect.anything()
      }));
    } finally {
      if (fs.existsSync(dragged)) fs.unlinkSync(dragged);
    }
  });

  test('export:startDrag ignores a path that is not an existing file', () => {
    const startDrag = jest.fn();
    mockListeners.get('export:startDrag')({ sender: { startDrag } }, path.join(tempRoot, 'clipsend-missing.mp4'));
    expect(startDrag).not.toHaveBeenCalled();
  });

  test('export:deleteFile removes exactly the exported file', async () => {
    const dir = fs.mkdtempSync(path.join(tempRoot, 'clipsend-delete-'));
    const exported = path.join(dir, 'clip.mp4');
    const sibling = path.join(dir, 'keep.mp4');
    fs.writeFileSync(exported, 'video');
    fs.writeFileSync(sibling, 'keep');

    rememberDeletableExport(exported);
    try {
      await expect(handler('export:deleteFile')(null, exported)).resolves.toEqual({ success: true });
      expect(fs.existsSync(exported)).toBe(false);
      expect(fs.existsSync(sibling)).toBe(true);
      expect(fs.existsSync(dir)).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('export:deleteFile refuses a file this run did not export', async () => {
    const dir = fs.mkdtempSync(path.join(tempRoot, 'clipsend-delete-unlisted-'));
    const stranger = path.join(dir, 'user-document.mp4');
    fs.writeFileSync(stranger, 'not ours');

    try {
      const refused = await handler('export:deleteFile')(null, stranger);
      expect(refused.success).toBe(false);
      expect(refused.error).toMatch(/just exported/i);
      expect(fs.existsSync(stranger)).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('export:deleteFile refuses a directory and explains a missing file', async () => {
    const dir = fs.mkdtempSync(path.join(tempRoot, 'clipsend-delete-dir-'));
    rememberDeletableExport(dir);
    try {
      const refused = await handler('export:deleteFile')(null, dir);
      expect(refused.success).toBe(false);
      expect(fs.existsSync(dir)).toBe(true);

      const gone = path.join(dir, 'gone.mp4');
      rememberDeletableExport(gone);
      const missing = await handler('export:deleteFile')(null, gone);
      expect(missing.success).toBe(false);
      expect(missing.error).toMatch(/already gone/i);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('trim:detectSilence forwards the selected audio track timing', async () => {
    detectSilence.mockResolvedValueOnce(null);
    const response = await handler('trim:detectSilence')(null, {
      filePath: 'clip.mp4',
      audioIndex: 0,
      clipDuration: 10,
      audioStartSec: 1.5,
      audioDurationSec: 4
    });

    expect(response).toEqual({ success: true, bounds: null });
    expect(detectSilence).toHaveBeenCalledWith('clip.mp4', 0, 10, {
      audioStartSec: 1.5,
      audioDurationSec: 4
    });
  });

  test('trim:detectDeadAir forwards the clip and the 0.8s floor', async () => {
    const result = {
      segments: [{ startSec: 2, endSec: 5 }],
      gaps: [{ startSec: 0, endSec: 2 }, { startSec: 5, endSec: 7 }],
      removedSec: 4,
      hasSilence: true,
      allSilent: false
    };
    detectDeadAir.mockResolvedValueOnce(result);

    const response = await handler('trim:detectDeadAir')(null, {
      filePath: 'clip.mp4',
      audioIndex: 0,
      clipDuration: 7,
      startSec: 2,
      endSec: 5,
      audioStartSec: 1.5,
      audioDurationSec: 4
    });

    expect(response).toEqual({ success: true, result });
    expect(detectDeadAir).toHaveBeenCalledWith('clip.mp4', 0, 7, {
      startSec: 2,
      endSec: 5,
      audioStartSec: 1.5,
      audioDurationSec: 4
    });
  });

  test('trim:detectDeadAir reports a detector failure', async () => {
    detectDeadAir.mockRejectedValueOnce(new Error('waveform failed'));
    const response = await handler('trim:detectDeadAir')(null, {
      filePath: 'clip.mp4',
      audioIndex: 0,
      clipDuration: 7
    });
    expect(response).toEqual({ success: false, error: 'waveform failed' });
  });

  test('trim:detectDeadAir reports scan progress through the sender', async () => {
    const result = { segments: [], gaps: [], removedSec: 0, hasSilence: false, allSilent: false };
    detectDeadAir.mockImplementationOnce(async (_file, _index, _duration, options) => {
      options.onProgress(40);
      options.onProgress(75);
      return result;
    });
    const sender = { id: 17, send: jest.fn(), isDestroyed: () => false };

    const response = await handler('trim:detectDeadAir')({ sender }, {
      filePath: 'clip.mp4',
      audioIndex: 0,
      clipDuration: 10,
      scanId: 'scan-progress'
    });

    expect(response).toEqual({ success: true, result });
    expect(sender.send).toHaveBeenNthCalledWith(1, 'audio:scanProgress', { scanId: 'scan-progress', percent: 40 });
    expect(sender.send).toHaveBeenNthCalledWith(2, 'audio:scanProgress', { scanId: 'scan-progress', percent: 75 });
    const passed = detectDeadAir.mock.calls.at(-1)[3];
    expect(passed.signal).toBeDefined();
    expect(typeof passed.onProgress).toBe('function');
    // Done scans give up their controller so a late cancel is a no-op.
    expect(handler('audio:cancelScan')({ sender }, { scanId: 'scan-progress' })).toBe(false);
  });

  test('audio:cancelScan aborts a running scan and returns cancelled', async () => {
    let abortedSignal = null;
    detectDeadAir.mockImplementationOnce((_file, _index, _duration, options) => new Promise((_resolve, reject) => {
      abortedSignal = options.signal;
      options.signal.addEventListener('abort', () => {
        const err = new Error('cancelled');
        err.name = 'AbortError';
        reject(err);
      });
    }));
    const sender = { id: 18, send: jest.fn(), isDestroyed: () => false };

    const pending = handler('trim:detectDeadAir')({ sender }, {
      filePath: 'clip.mp4',
      audioIndex: 0,
      clipDuration: 10,
      scanId: 'scan-cancel'
    });
    await Promise.resolve();
    expect(abortedSignal).not.toBeNull();
    expect(abortedSignal.aborted).toBe(false);

    expect(handler('audio:cancelScan')({ sender }, { scanId: 'scan-cancel' })).toBe(true);
    expect(abortedSignal.aborted).toBe(true);
    await expect(pending).resolves.toEqual({ success: false, cancelled: true });
    expect(handler('audio:cancelScan')({ sender }, { scanId: 'scan-cancel' })).toBe(false);
  });

  test('a scan that resolves after cancellation still returns cancelled', async () => {
    detectDeadAir.mockImplementationOnce((_file, _index, _duration, options) => new Promise((resolve) => {
      options.signal.addEventListener('abort', () => resolve({ segments: [], gaps: [] }));
    }));
    const sender = { id: 19, send: jest.fn(), isDestroyed: () => false };
    const pending = handler('trim:detectDeadAir')({ sender }, {
      filePath: 'clip.mp4',
      audioIndex: 0,
      clipDuration: 10,
      scanId: 'scan-late'
    });
    await Promise.resolve();
    expect(handler('audio:cancelScan')({ sender }, { scanId: 'scan-late' })).toBe(true);
    await expect(pending).resolves.toEqual({ success: false, cancelled: true });
  });

  test('audio:cancelScan ignores unknown scans and missing ids', () => {
    expect(handler('audio:cancelScan')(null, { scanId: 'missing' })).toBe(false);
    expect(handler('audio:cancelScan')(null, {})).toBe(false);
  });
});

describe('pending export reservations', () => {
  let dir;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(tempRoot, 'clipsend-reservation-'));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    delete mockStoreData.pendingOutputReservations;
  });

  test('startup removes a recorded empty placeholder and keeps a filled one', async () => {
    const empty = path.join(dir, 'crashed.mp4');
    const filled = path.join(dir, 'finished.mp4');
    fs.writeFileSync(empty, '');
    fs.writeFileSync(filled, 'video');
    mockStoreData.pendingOutputReservations = [empty, filled];

    const removed = await sweepPendingReservations();

    expect(removed).toEqual([empty]);
    expect(fs.existsSync(empty)).toBe(false);
    expect(fs.readFileSync(filled, 'utf8')).toBe('video');
    // The record is settled either way: a path with bytes is the user's file.
    expect(mockStoreData.pendingOutputReservations).toEqual([]);
  });

  test('a reserved name is written to the record while its placeholder exists', async () => {
    const target = path.join(dir, 'clip.mp4');

    const reserved = await getUniqueFilePath(target);

    expect(fs.existsSync(reserved)).toBe(true);
    expect(mockStoreData.pendingOutputReservations).toEqual([path.resolve(reserved)]);
  });

  test('an empty file nobody reserved is left alone', async () => {
    const userFile = path.join(dir, 'notes.mp4');
    fs.writeFileSync(userFile, '');
    mockStoreData.pendingOutputReservations = [];

    await sweepPendingReservations();

    expect(fs.existsSync(userFile)).toBe(true);
  });
});
