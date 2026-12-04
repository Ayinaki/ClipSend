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
const mockStoreData = { hwAccel: 'auto', videoCodec: 'h264' };

jest.mock('electron', () => ({
  ipcMain: { handle: (channel, fn) => mockHandlers.set(channel, fn) },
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

const fs = require('fs');
const os = require('os');
const path = require('path');

const { registerIpcHandlers, _internals: { isSafeTempPath } } = require('../main/ipc-handlers');

const tempRoot = path.resolve(os.tmpdir());
const handler = (channel) => mockHandlers.get(channel);

beforeAll(async () => {
  await registerIpcHandlers();
});

afterAll(() => {
  mockHandlers.clear();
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
});
