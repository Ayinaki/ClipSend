/**
 * Boundary coverage for the IPC channels that accept a renderer-supplied path
 * or setting.
 *
 * These are the channels where a renderer bug (or a compromised renderer)
 * would otherwise reach the user's files: export destinations, watermark image
 * reads, the recent list and preference writes. The real handlers are
 * registered; only Electron, the store, the encoders and the native dialogs
 * are faked.
 */

const mockHandlers = new Map();
const mockListeners = new Map();
const mockStoreData = { hwAccel: 'auto', videoCodec: 'h264' };
let mockSaveDialogResult = null;
let mockOpenImageResult = null;
let mockEncodeImpl = null;
let mockMergeTargetPath = null;
let mockCompatClips = [];

jest.mock('electron', () => ({
  ipcMain: {
    handle: (channel, fn) => mockHandlers.set(channel, fn),
    on: (channel, fn) => mockListeners.set(channel, fn)
  },
  BrowserWindow: {
    fromWebContents: () => null
  },
  app: {
    on: jest.fn(),
    getPath: () => require('os').tmpdir(),
    getVersion: () => '2.5.3'
  },
  shell: { openExternal: jest.fn() },
  nativeImage: {
    createFromPath: () => ({ isEmpty: () => true, resize: jest.fn() })
  }
}));

jest.mock('../main/file-manager', () => ({
  openFileDialog: jest.fn(),
  openMultipleFilesDialog: jest.fn(),
  showSaveDialog: jest.fn(async () => mockSaveDialogResult),
  pickDirectoryDialog: jest.fn(),
  openImageDialog: jest.fn(async () => mockOpenImageResult)
}));

jest.mock('../main/store', () => ({
  initStores: jest.fn(async () => {}),
  getSettingsStore: () => ({
    store: mockStoreData,
    get: (key) => mockStoreData[key],
    set: (key, value) => { mockStoreData[key] = value; },
    delete: (key) => { delete mockStoreData[key]; }
  }),
  getWindowStateStore: () => ({ get: () => null, set: () => {} })
}));

jest.mock('../main/export-planner', () => {
  const actual = jest.requireActual('../main/export-planner');
  return { ...actual, calculatePlan: jest.fn() };
});

jest.mock('../main/encoder', () => ({
  Encoder: class {
    async runEncodeWithSizeRetry() {
      if (mockEncodeImpl) return mockEncodeImpl();
      return { success: true, filePath: 'encoded.mp4', finalSizeMB: 1 };
    }
    cancel() {}
  }
}));

jest.mock('../main/merger', () => ({
  Merger: class {
    async checkCompatibility() {
      return { compatible: true, clips: mockCompatClips };
    }
    async runMerge(filePaths, outputPath) {
      mockMergeTargetPath = outputPath;
      require('fs').writeFileSync(outputPath, 'merged');
      return { success: true, filePath: outputPath, finalSizeMB: 1, strategy: 'concat_demuxer' };
    }
    async postConvertMerged(inputPath, options = {}) {
      require('fs').writeFileSync(options.finalPath || inputPath, 'converted');
      return { path: options.finalPath || inputPath, sizeMB: 0.5 };
    }
    cancel() {}
  }
}));

jest.mock('../main/gif-exporter', () => ({
  runEncode: jest.fn(),
  cancel: jest.fn()
}));

jest.mock('../main/encoder-profiles', () => {
  const actual = jest.requireActual('../main/encoder-profiles');
  return {
    ...actual,
    pickEncoder: () => 'libx264',
    resolveCpuEncoder: () => 'libx264',
    detectAvailableEncoders: jest.fn(async () => ({}))
  };
});

jest.mock('../main/taskbar', () => ({
  updateTaskbarProgress: jest.fn(),
  clearTaskbarProgress: jest.fn(),
  setTaskbarError: jest.fn(),
  notifyExportComplete: jest.fn()
}));

jest.mock('../main/waveform-service', () => ({
  extractWaveform: jest.fn(),
  configureDiskCache: jest.fn()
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
  cancelActiveExports,
  hasActiveExports,
  _internals: {
    isValidSetting,
    resolveMergeAudio,
    resolveMergeHasAudio,
    isSegmentOutputPath,
    sweepExportFolderLeftovers,
    getUniqueFilePath
  }
} = require('../main/ipc-handlers');
const { calculatePlan } = require('../main/export-planner');

const tempRoot = path.resolve(os.tmpdir());
const handler = (channel) => mockHandlers.get(channel);

function makePlan(overrides = {}) {
  return {
    outputFormat: 'mp4',
    codec: 'h264',
    encoder: 'libx264',
    width: 320,
    height: 240,
    clipDuration: 5,
    estimatedSizeMB: 1,
    targetSizeMB: 10,
    isSinglePass: true,
    pass1Args: [],
    pass2Args: [],
    singlePassArgs: [],
    ...overrides
  };
}

const created = [];

function tempFile(name, contents = 'x') {
  const filePath = path.join(tempRoot, `clipsend-boundary-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}-${name}`);
  fs.writeFileSync(filePath, contents);
  created.push(filePath);
  return filePath;
}

beforeAll(async () => {
  await registerIpcHandlers();
});

beforeEach(() => {
  calculatePlan.mockReset();
  calculatePlan.mockReturnValue(makePlan());
  mockSaveDialogResult = null;
  mockOpenImageResult = null;
  mockEncodeImpl = null;
  mockMergeTargetPath = null;
  mockCompatClips = [];
  require('../main/gif-exporter').runEncode.mockReset();
  delete mockStoreData.defaultExportDirectory;
  delete mockStoreData.recentFiles;
  delete mockStoreData.lastExportDirectory;
  delete mockStoreData.mergeSession;
  delete mockStoreData.maxQuality;
  delete mockStoreData.loudnessMatch;
  delete mockStoreData.silencePreset;
  delete mockStoreData.silencePaddingSec;
});

afterAll(() => {
  for (const filePath of created) {
    try { fs.rmSync(filePath, { force: true, recursive: true }); } catch (e) { /* ignore */ }
  }
  mockHandlers.clear();
  mockListeners.clear();
});

describe('isValidSetting', () => {
  test('accepts the known keys and their real value types', () => {
    expect(isValidSetting('maxQuality', true)).toBe(true);
    expect(isValidSetting('loudnessMatch', false)).toBe(true);
    expect(isValidSetting('playbackVolume', 0.5)).toBe(true);
    expect(isValidSetting('hwAccel', 'nvenc')).toBe(true);
    expect(isValidSetting('videoCodec', 'av1')).toBe(true);
    expect(isValidSetting('theme', 'auto')).toBe(true);
    expect(isValidSetting('fontFamily', 'opendyslexic')).toBe(true);
    expect(isValidSetting('filenameTemplateTrim', '{name} - clip')).toBe(true);
    expect(isValidSetting('defaultExportDirectory', '')).toBe(true);
    expect(isValidSetting('shortcuts', { undo: 'ctrl+KeyZ' })).toBe(true);
    expect(isValidSetting('hasSeenOnboarding', true)).toBe(true);
    expect(isValidSetting('silencePreset', 'podcast')).toBe(true);
    expect(isValidSetting('silencePaddingSec', 0.12)).toBe(true);
  });

  test('rejects unknown keys and wrong types', () => {
    // Prototype members are not rules, however function-shaped they are.
    expect(isValidSetting('constructor', {})).toBe(false);
    expect(isValidSetting('toString', {})).toBe(false);
    expect(isValidSetting('hasOwnProperty', {})).toBe(false);
    expect(isValidSetting('recentFiles', [])).toBe(false);
    expect(isValidSetting('lastExportDirectory', 'C:\\clips')).toBe(false);
    expect(isValidSetting('mergeSession', { clips: [] })).toBe(false);
    expect(isValidSetting('maxQuality', 'yes')).toBe(false);
    expect(isValidSetting('loudnessMatch', 1)).toBe(false);
    expect(isValidSetting('playbackVolume', 2)).toBe(false);
    expect(isValidSetting('hwAccel', 'cuda')).toBe(false);
    expect(isValidSetting('theme', 'blue')).toBe(false);
    expect(isValidSetting('filenameTemplateTrim', 'x'.repeat(201))).toBe(false);
    expect(isValidSetting('shortcuts', { undo: 1 })).toBe(false);
    expect(isValidSetting('defaultExportDirectory', null)).toBe(false);
    expect(isValidSetting('silencePreset', 'rock')).toBe(false);
    expect(isValidSetting('silencePaddingSec', 0.3)).toBe(false);
    expect(isValidSetting('silencePaddingSec', -0.01)).toBe(false);
    expect(isValidSetting('silencePaddingSec', NaN)).toBe(false);
  });
});

describe('settings:set', () => {
  test('writes a valid setting', () => {
    expect(handler('settings:set')(null, 'maxQuality', false)).toBe(true);
    expect(mockStoreData.maxQuality).toBe(false);
    expect(handler('settings:set')(null, 'silencePreset', 'auto')).toBe(true);
    expect(mockStoreData.silencePreset).toBe('auto');
    expect(handler('settings:set')(null, 'silencePaddingSec', 0.04)).toBe(true);
    expect(mockStoreData.silencePaddingSec).toBe(0.04);
  });

  test('refuses an unknown key or a wrong type without throwing', () => {
    expect(handler('settings:set')(null, 'recentFiles', [])).toBe(false);
    expect(handler('settings:set')(null, 'maxQuality', 'yes')).toBe(false);
    expect(mockStoreData.recentFiles).toBeUndefined();
    expect(mockStoreData.maxQuality).toBeUndefined();
  });
});

describe('match loudness comes from the store, not the renderer', () => {
  const request = (loudnessMatch) => ({
    mediaInfo: { filePath: 'C:\\clips\\a.mp4', width: 320, height: 240, audioTracks: [] },
    trimIn: 0,
    trimOut: 5,
    settings: { mode: 'auto', outputFormat: 'mp4', loudnessMatch }
  });
  const lastPlanSettings = () => calculatePlan.mock.calls[calculatePlan.mock.calls.length - 1][3];

  test('the stored switch turns it on even when the renderer sends false', () => {
    mockStoreData.loudnessMatch = true;
    calculatePlan.mockReturnValue(makePlan());
    expect(handler('export:calculatePlan')(null, request(false)).success).toBe(true);
    expect(lastPlanSettings().loudnessMatch).toBe(true);
    expect(lastPlanSettings().mode).toBe('auto');
  });

  test('the real export path reads the same switch', async () => {
    mockStoreData.loudnessMatch = true;
    calculatePlan.mockImplementation(() => { throw new Error('stop after planning'); });
    const result = await handler('export:start')({ sender: {} }, request(false));
    expect(result.success).toBe(false);
    expect(lastPlanSettings().loudnessMatch).toBe(true);
    calculatePlan.mockReset();
  });

  test('off in the store means off, whatever the renderer sends', () => {
    calculatePlan.mockReturnValue(makePlan());
    handler('export:calculatePlan')(null, request(true));
    expect(lastPlanSettings().loudnessMatch).toBe(false);
  });

  test('a missing settings object still reaches the planner as missing', () => {
    calculatePlan.mockImplementation((m, i, o, settings) => {
      if (!settings) throw new Error('settings are required');
      return makePlan();
    });
    const result = handler('export:calculatePlan')(null, { ...request(true), settings: undefined });
    expect(result.success).toBe(false);
    calculatePlan.mockReset();
  });
});

describe('merge session storage', () => {
  const validSession = () => ({
    version: 1,
    clips: [{ filePath: 'C:\\clips\\a.mp4', trimIn: 0, trimOut: 10, audioOrdinal: 0 }],
    currentClipIndex: 0,
    exportSettings: { format: 'mp4' }
  });

  test('saves a sanitized session and loads it back', () => {
    expect(handler('merge:saveSession')(null, validSession())).toBe(true);
    const stored = mockStoreData.mergeSession;
    expect(stored.clips).toHaveLength(1);
    expect(typeof stored.savedAt).toBe('number');
    expect(handler('merge:loadSession')()).toEqual({
      version: 1,
      clips: [stored.clips[0]],
      currentClipIndex: 0,
      exportSettings: { format: 'mp4' }
    });
  });

  test('refuses an invalid session without touching the stored one', () => {
    expect(handler('merge:saveSession')(null, { clips: [] })).toBe(false);
    expect(handler('merge:saveSession')(null, { clips: [{ filePath: 'relative.mp4', trimIn: 0, trimOut: 5 }] })).toBe(false);
    expect(mockStoreData.mergeSession).toBeUndefined();
  });

  test('load clears a corrupt stored value instead of restoring it', () => {
    mockStoreData.mergeSession = { clips: [{ filePath: 'C:\\clips\\a.mp4', trimIn: 9, trimOut: 2 }] };
    expect(handler('merge:loadSession')()).toBeNull();
    expect(mockStoreData.mergeSession).toBeUndefined();
  });

  test('clear removes the stored session', () => {
    handler('merge:saveSession')(null, validSession());
    expect(handler('merge:clearSession')()).toBe(true);
    expect(mockStoreData.mergeSession).toBeUndefined();
  });
});

describe('merge audio decisions', () => {
  test('MP3 keeps audio even when the transport is muted', () => {
    expect(resolveMergeAudio({ postFormat: 'mp3', muted: true, volume: 0 }))
      .toEqual({ muted: false, volume: 1 });
    expect(resolveMergeHasAudio({ postFormat: 'mp3', muted: true, volume: 0 })).toBe(true);
  });

  test('a muted video merge still drops audio', () => {
    expect(resolveMergeAudio({ postFormat: 'mp4', muted: true, volume: 1 }))
      .toEqual({ muted: true, volume: 1 });
    expect(resolveMergeHasAudio({ postFormat: 'mp4', muted: true, volume: 1 })).toBe(false);
  });

  test('skipConvert leaves the already-applied segment audio alone', () => {
    expect(resolveMergeAudio({ skipConvert: true, postFormat: 'webm', muted: true, volume: 0 }))
      .toEqual({ muted: false, volume: 1 });
    expect(resolveMergeHasAudio({ skipConvert: true, postFormat: 'webm' })).toBe(true);
  });
});

describe('export:start destination safety', () => {
  test('recomputes the plan in main and refuses the source as the destination', async () => {
    const source = path.join(tempRoot, `clipsend-seg-${Date.now()}-0.mp4`);
    const response = await handler('export:start')({ sender: {} }, {
      mediaInfo: { filePath: source },
      trimIn: 0,
      trimOut: 5,
      settings: { outputFormat: 'mp4' },
      outputPath: source
    });

    expect(calculatePlan).toHaveBeenCalledWith(
      { filePath: source }, 0, 5, { outputFormat: 'mp4', loudnessMatch: false }
    );
    expect(response.success).toBe(false);
    expect(response.error).toMatch(/cannot replace the video/i);
  });

  test('refuses a destination outside the segment temp namespace', async () => {
    const source = tempFile('source.mp4');
    const outside = path.join(tempRoot, '..', `clipsend-outside-${process.pid}.mp4`);
    const response = await handler('export:start')({ sender: {} }, {
      mediaInfo: { filePath: source },
      trimIn: 0,
      trimOut: 5,
      settings: { outputFormat: 'mp4' },
      outputPath: outside
    });

    expect(response.success).toBe(false);
    expect(response.error).toMatch(/could not use that export path/i);
  });

  (process.platform === 'win32' ? test : test.skip)(
    'refuses a destination that reaches the source through a junction',
    async () => {
      // A junction names the source folder a second way. The strings differ, so
      // only a realpath comparison keeps the promote from renaming over the
      // clip being read.
      const source = tempFile('junction-source.mp4');
      const linkDir = path.join(tempRoot, `clipsend-junction-${process.pid}-${Date.now()}`);
      fs.symlinkSync(tempRoot, linkDir, 'junction');
      try {
        const aliased = path.join(linkDir, path.basename(source));
        expect(aliased).not.toBe(source);
        expect(fs.existsSync(aliased)).toBe(true);
        mockSaveDialogResult = aliased;

        const response = await handler('export:start')({ sender: {} }, {
          mediaInfo: { filePath: source },
          trimIn: 0,
          trimOut: 5,
          settings: { outputFormat: 'mp4' }
        });

        expect(response.success).toBe(false);
        expect(response.error).toMatch(/cannot replace the video/i);
        expect(fs.readFileSync(source, 'utf8')).toBe('x');
      } finally {
        fs.unlinkSync(linkDir);
      }
    }
  );

  test('maps a hardware encoder failure to the CPU fallback signal', async () => {
    const dir = fs.mkdtempSync(path.join(tempRoot, 'clipsend-boundary-hw-'));
    created.push(dir);
    const source = tempFile('source.mp4');
    mockStoreData.defaultExportDirectory = dir;
    calculatePlan.mockReturnValue(makePlan({ encoder: 'h264_nvenc' }));
    mockEncodeImpl = () => {
      const error = new Error('FFmpeg exited with code 1');
      error.ffmpegStderr = 'OpenEncodeSessionEx failed: out of memory (10): (No Error)';
      throw error;
    };

    const response = await handler('export:start')({
      sender: { isDestroyed: () => false, send: jest.fn() }
    }, {
      mediaInfo: { filePath: source },
      trimIn: 0,
      trimOut: 5,
      settings: { outputFormat: 'mp4' }
    });

    expect(response).toEqual({ success: false, fallbackToCpu: true });
  });

  test('normalizes a GIF cancel to the renderer cancel shape', async () => {
    const dir = fs.mkdtempSync(path.join(tempRoot, 'clipsend-boundary-cancel-'));
    created.push(dir);
    const source = tempFile('source.mp4');
    mockStoreData.defaultExportDirectory = dir;
    calculatePlan.mockReturnValue(makePlan({ outputFormat: 'gif', encoder: 'gifski' }));
    require('../main/gif-exporter').runEncode.mockRejectedValueOnce(new Error('Export cancelled by user.'));

    const response = await handler('export:start')({
      sender: { isDestroyed: () => false, send: jest.fn() }
    }, {
      mediaInfo: { filePath: source },
      trimIn: 0,
      trimOut: 5,
      settings: { outputFormat: 'gif' }
    });

    expect(response).toEqual({ success: false, cancelled: true });
  });

  test('resolves a user destination in main and reports the rendered path', async () => {
    const dir = fs.mkdtempSync(path.join(tempRoot, 'clipsend-boundary-out-'));
    created.push(dir);
    const source = tempFile('source.mp4');
    mockStoreData.defaultExportDirectory = dir;

    const response = await handler('export:start')({
      sender: { isDestroyed: () => false, send: jest.fn() }
    }, {
      mediaInfo: { filePath: source },
      trimIn: 0,
      trimOut: 5,
      settings: { outputFormat: 'mp4', mode: 'size-limit', targetSizeMB: 10 }
    });

    expect(response.success).toBe(true);
    expect(response.filePath).toBe('encoded.mp4');
    expect(mockStoreData.lastExportDirectory).toBe(path.resolve(dir));
    expect(mockStoreData.defaultExportDirectory).toBe(dir);
  });
});

describe('getUniqueFilePath', () => {
  test('two exports racing for the same name never share a path', async () => {
    const dir = fs.mkdtempSync(path.join(tempRoot, 'clipsend-boundary-reserve-'));
    created.push(dir);
    const base = path.join(dir, 'clip.mp4');

    const [a, b] = await Promise.all([getUniqueFilePath(base), getUniqueFilePath(base)]);

    // The name is held by creating it, so the loser sees EEXIST and takes the
    // next one instead of both runs reading "free" and encoding to one file.
    expect(a).not.toBe(b);
    expect(new Set([a, b])).toEqual(new Set([base, path.join(dir, 'clip (1).mp4')]));
    expect(fs.statSync(a).size).toBe(0);
    expect(fs.statSync(b).size).toBe(0);
  });
});

describe('export job lock', () => {
  test('refuses a second job while one is running, then accepts the next', async () => {
    const dir = fs.mkdtempSync(path.join(tempRoot, 'clipsend-boundary-lock-'));
    created.push(dir);
    const source = tempFile('lock-source.mp4');
    mockStoreData.defaultExportDirectory = dir;

    let release;
    let signalStarted;
    const started = new Promise((resolve) => { signalStarted = resolve; });
    mockEncodeImpl = () => new Promise((resolve) => {
      release = () => resolve({ success: true, filePath: path.join(dir, 'locked.mp4'), finalSizeMB: 1 });
      signalStarted();
    });

    const sender = { isDestroyed: () => false, send: jest.fn() };
    const first = handler('export:start')(sender, {
      mediaInfo: { filePath: source },
      trimIn: 0,
      trimOut: 5,
      settings: { outputFormat: 'mp4' }
    });

    // The claim happens before the first await, so a second channel is
    // refused even though the first encode has not finished.
    const busy = await handler('merge:export')(sender, { filePaths: [], trims: [], options: {} });
    expect(busy.success).toBe(false);
    expect(busy.error).toMatch(/wait for the current export to finish/i);

    await started;
    release();
    await expect(first).resolves.toMatchObject({ success: true });

    mockEncodeImpl = null;
    const next = await handler('export:start')(sender, {
      mediaInfo: { filePath: source },
      trimIn: 0,
      trimOut: 5,
      settings: { outputFormat: 'mp4' }
    });
    expect(next.success).toBe(true);
  });
});

describe('isSegmentOutputPath', () => {
  test('accepts only clipsend-seg files in temp with the planned extension', () => {
    const plan = makePlan({ outputFormat: 'webm' });
    expect(isSegmentOutputPath(path.join(tempRoot, 'clipsend-seg-1-0.webm'), plan)).toBe(true);
    expect(isSegmentOutputPath(path.join(tempRoot, 'clipsend-seg-1-0.mp4'), plan)).toBe(false);
    expect(isSegmentOutputPath(path.join(tempRoot, 'other.webm'), plan)).toBe(false);
    expect(isSegmentOutputPath(path.join(tempRoot, 'clipsend-seg-1-0.webm'), makePlan({ outputFormat: 'gif' }))).toBe(false);
  });
});

describe('util:readImage', () => {
  test('refuses a path that did not come from the image dialog', async () => {
    const image = tempFile('watermark.png', 'not really a png');
    const response = await handler('util:readImage')(null, image);
    expect(response.success).toBe(false);
    expect(response.error).toMatch(/dialog/i);
  });

  test('accepts the path the image dialog just returned', async () => {
    const image = tempFile('watermark.png', 'png bytes');
    mockOpenImageResult = image;
    await expect(handler('dialog:openImage')()).resolves.toBe(image);

    const response = await handler('util:readImage')(null, image);
    expect(response.success).toBe(true);
    expect(response.dataUrl).toMatch(/^data:image\/png;base64,/);
  });
});

describe('recent files', () => {
  test('a missing file is hidden but not removed from the store', async () => {
    const existing = tempFile('present.mp4');
    const missing = path.join(tempRoot, `clipsend-boundary-missing-${Date.now()}.mp4`);
    mockStoreData.recentFiles = [
      { path: missing, name: path.basename(missing), state: { trimIn: 1 } },
      { path: existing, name: path.basename(existing), state: null }
    ];

    const list = await handler('recent:list')();
    expect(list.map((entry) => entry.path)).toEqual([existing]);
    expect(mockStoreData.recentFiles).toHaveLength(2);
  });

  test('a replaced or non-array value is tolerated', async () => {
    mockStoreData.recentFiles = { nope: true };
    await expect(handler('recent:list')()).resolves.toEqual([]);
    expect(mockStoreData.recentFiles).toEqual([]);
  });

  test('record refuses an unsupported path and accepts a real video', () => {
    const text = tempFile('notes.txt');
    expect(handler('recent:record')(null, text)).toBe(false);

    const video = tempFile('clip.mp4');
    expect(handler('recent:record')(null, video)).toBe(true);
    expect(mockStoreData.recentFiles.some((entry) => entry.path === video)).toBe(true);
  });

  test('remove matches a Windows path case-insensitively', () => {
    if (process.platform !== 'win32') return;
    const video = tempFile('CASE.mp4');
    mockStoreData.recentFiles = [{ path: video, name: path.basename(video), state: null }];

    handler('recent:remove')(null, video.toLowerCase());
    expect(mockStoreData.recentFiles).toEqual([]);
  });
});

describe('merge:export destination safety', () => {
  test('refuses an output path main did not issue', async () => {
    const clipA = tempFile('a.mp4');
    const clipB = tempFile('b.mp4');
    const response = await handler('merge:export')({ sender: {} }, {
      filePaths: [clipA, clipB],
      outputPath: path.join(tempRoot, `clipsend-unissued-${Date.now()}.mp4`),
      trims: [],
      options: { format: 'mp4' }
    });

    expect(response.success).toBe(false);
    expect(response.error).toMatch(/could not use that export path/i);
  });

  test('an MP4 merge that still needs a conversion joins into a temp first', async () => {
    const dir = fs.mkdtempSync(path.join(tempRoot, 'clipsend-boundary-merge-'));
    created.push(dir);
    const clipA = tempFile('mp4-a.mp4');
    const clipB = tempFile('mp4-b.mp4');
    mockSaveDialogResult = path.join(dir, 'merged.mp4');
    const dest = await handler('merge:resolveDestination')(null, { format: 'mp4' });

    const response = await handler('merge:export')(
      { sender: { isDestroyed: () => false, send: jest.fn() } },
      {
        filePaths: [clipA, clipB],
        outputPath: dest,
        trims: [],
        options: { format: 'mp4', targetSizeMB: 1, totalDurationSec: 10 }
      }
    );

    expect(response.success).toBe(true);
    // The join must not replace the picked destination before the conversion
    // (target size here) has succeeded.
    expect(mockMergeTargetPath).not.toBe(dest);
    expect(path.dirname(mockMergeTargetPath)).toBe(tempRoot);
    expect(fs.existsSync(dest)).toBe(true);
    expect(fs.existsSync(mockMergeTargetPath)).toBe(false);
  });

  test('refuses an MP3 merge of clips with no audio tracks', async () => {
    const dir = fs.mkdtempSync(path.join(tempRoot, 'clipsend-boundary-mp3-'));
    created.push(dir);
    const clipA = tempFile('silent-a.mp4');
    const clipB = tempFile('silent-b.mp4');
    mockSaveDialogResult = path.join(dir, 'merged.mp3');
    const dest = await handler('merge:resolveDestination')(null, { format: 'mp3' });
    mockCompatClips = [
      { duration: 5, audioTracks: [] },
      { duration: 5, audioTracks: [] }
    ];

    const response = await handler('merge:export')(
      { sender: { isDestroyed: () => false, send: jest.fn() } },
      {
        filePaths: [clipA, clipB],
        outputPath: dest,
        trims: [],
        options: { format: 'mp3' }
      }
    );

    expect(response.success).toBe(false);
    expect(response.error).toMatch(/no audio tracks/i);
    // Refused before the join: no merged file was written anywhere.
    expect(mockMergeTargetPath).toBeNull();
    expect(fs.existsSync(dest)).toBe(false);
  });

  test('an MP3 merge keeps working when the clips carry audio', async () => {
    const dir = fs.mkdtempSync(path.join(tempRoot, 'clipsend-boundary-mp3-ok-'));
    created.push(dir);
    const clipA = tempFile('tone-a.mp4');
    const clipB = tempFile('tone-b.mp4');
    mockSaveDialogResult = path.join(dir, 'joined.mp3');
    const dest = await handler('merge:resolveDestination')(null, { format: 'mp3' });
    // The second clip's chosen track is ordinal 1, not 0. Only the selected
    // track counts, so a present-but-unselected track must not decide this.
    mockCompatClips = [
      { duration: 5, audioTracks: [{ audioOrdinal: 0, codec: 'aac' }] },
      { duration: 5, audioTracks: [{ audioOrdinal: 1, codec: 'aac' }] }
    ];

    const response = await handler('merge:export')(
      { sender: { isDestroyed: () => false, send: jest.fn() } },
      {
        filePaths: [clipA, clipB],
        outputPath: dest,
        trims: [{ audioOrdinal: 0 }, { audioOrdinal: 1 }],
        options: { format: 'mp3' }
      }
    );

    expect(response.success).toBe(true);
  });

  test('refuses a destination that is one of its own clips', async () => {
    const clipA = tempFile('a.mp4');
    const clipB = tempFile('b.mp4');
    mockSaveDialogResult = clipA;
    const issued = await handler('merge:resolveDestination')(null, { format: 'mp4' });
    expect(issued).toBe(clipA);

    const response = await handler('merge:export')({ sender: {} }, {
      filePaths: [clipA, clipB],
      outputPath: issued,
      trims: [],
      options: { format: 'mp4' }
    });

    expect(response.success).toBe(false);
    expect(response.error).toMatch(/cannot write over one of its own clips/i);
  });
});

describe('export folder sweep', () => {
  test('removes stale ClipSend leftovers and keeps everything else', async () => {
    const dir = fs.mkdtempSync(path.join(tempRoot, 'clipsend-sweep-'));
    created.push(dir);
    const oldPass = path.join(dir, 'clipsend-pass-1-0.log');
    // Only the names ClipSend itself generates are swept. A user's own
    // logo.attempt1.gif or logo.temp.y4m must survive the same age gate.
    const oldY4m = path.join(dir, 'clip.gif.clipsend-gif-1234-5678-9.y4m');
    const oldAttempt = path.join(dir, 'clip.gif.clipsend-gif-1234-5678-9.attempt1.gif');
    const oldSibling = path.join(dir, 'clip.merge-1234-5678-9.mp4');
    const oldRetry = path.join(dir, 'clip.retry2-1234-5678-9.mp4');
    const oldWebmAttempt = path.join(dir, 'clip.clipsend-attempt-1234-5678-9-0.webm');
    // FFmpeg's default pass-log prefix. Another tool's x264 stats can look like
    // this, so it survives even when it is a day old in our export folder.
    const otherAppPass = path.join(dir, 'ffmpeg2pass-1-0.log');
    const freshPass = path.join(dir, 'clipsend-pass-2-0.log');
    const userY4m = path.join(dir, 'logo.temp.y4m');
    const userAttempt = path.join(dir, 'logo.attempt1.gif');
    const keep = path.join(dir, 'clip.mp4');
    for (const filePath of [oldPass, oldY4m, oldAttempt, oldSibling, oldRetry, oldWebmAttempt, otherAppPass, freshPass, userY4m, userAttempt, keep]) {
      fs.writeFileSync(filePath, 'x');
    }
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    for (const filePath of [oldPass, oldY4m, oldAttempt, oldSibling, oldRetry, oldWebmAttempt, userY4m, userAttempt]) {
      fs.utimesSync(filePath, twoHoursAgo, twoHoursAgo);
    }
    const dayAgo = new Date(Date.now() - 25 * 60 * 60 * 1000);
    fs.utimesSync(otherAppPass, dayAgo, dayAgo);
    mockStoreData.lastExportDirectory = dir;

    await sweepExportFolderLeftovers();

    expect(fs.existsSync(oldPass)).toBe(false);
    expect(fs.existsSync(oldY4m)).toBe(false);
    expect(fs.existsSync(oldAttempt)).toBe(false);
    expect(fs.existsSync(oldSibling)).toBe(false);
    expect(fs.existsSync(oldRetry)).toBe(false);
    expect(fs.existsSync(oldWebmAttempt)).toBe(false);
    expect(fs.existsSync(freshPass)).toBe(true);
    // Not ClipSend's names, even though they look like old leftovers.
    expect(fs.existsSync(otherAppPass)).toBe(true);
    expect(fs.existsSync(userY4m)).toBe(true);
    expect(fs.existsSync(userAttempt)).toBe(true);
    expect(fs.existsSync(keep)).toBe(true);
  });
});

describe('quit cancellation', () => {
  test('reports no active export and resolves when idle', async () => {
    expect(hasActiveExports()).toBe(false);
    await expect(cancelActiveExports()).resolves.toBeUndefined();
  });
});
