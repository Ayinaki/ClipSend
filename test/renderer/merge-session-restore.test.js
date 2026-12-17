/**
 * @jest-environment jsdom
 *
 * Startup restore flow for the last merge session, driven through the built
 * renderer bundle with a stubbed window.clipSend bridge. Each test starts the
 * app fresh on a new DOM so loadMergeSession can return its own saved session.
 */
const fs = require('fs');
const path = require('path');

function makeClipSendStub(session) {
  const fn = () => Promise.resolve({});
  return {
    getVersion: jest.fn(async () => '2.6.7'),
    getAllSettings: jest.fn(async () => ({})),
    detectEncoders: jest.fn(async () => ({
      nvenc: { h264: false, av1: false },
      qsv: { h264: false, av1: false },
      amf: { h264: false, av1: false },
      svtav1: true,
      libx264: true
    })),
    setSetting: jest.fn(async () => {}),
    getSetting: jest.fn(async (key) => key === 'hasSeenOnboarding'),
    getWaveformData: fn,
    saveRecentState: jest.fn(async () => {}),
    loadMergeSession: jest.fn(async () => session),
    saveMergeSession: jest.fn(async () => true),
    clearMergeSession: jest.fn(async () => true),
    detectSilence: jest.fn(async () => ({})),
    detectDeadAir: jest.fn(async () => ({})),
    cancelScan: jest.fn(async () => true),
    onScanProgress: jest.fn(() => () => {}),
    generatePreviewRemux: jest.fn(fn),
    cleanupPreviewRemux: fn,
    openFile: fn,
    openSpecificFile: jest.fn(fn),
    openMultipleFiles: jest.fn(async () => ({})),
    openSpecificMultipleFiles: jest.fn(fn),
    getRecentFiles: jest.fn(async () => []),
    removeRecentFile: fn,
    clearRecentFiles: fn,
    calculatePlan: fn,
    startExport: fn,
    cancelExport: fn,
    onExportProgress: jest.fn(),
    onMergeProgress: jest.fn(),
    checkForUpdates: jest.fn(async () => ({ available: false })),
    onUpdateAvailable: jest.fn(),
    onUpdateProgress: jest.fn(),
    onUpdateDownloaded: jest.fn(),
    onUpdateError: jest.fn(),
    onUpdateInstalledResult: jest.fn(),
    minimizeWindow: jest.fn(),
    closeWindow: jest.fn(),
    onOpenFiles: jest.fn(() => () => {}),
    startFileDrag: jest.fn(),
    deleteExportedFile: jest.fn(fn),
    pickDirectory: fn,
    checkMergeCompat: jest.fn(async () => ({})),
    startMerge: jest.fn(async () => ({})),
    resolveMergeDestination: fn,
    releaseMergeDestination: fn,
    cleanupFiles: fn,
    getTempPath: fn,
    showItemInFolder: jest.fn(),
    copyFileToClipboard: fn,
    readClipboardFiles: jest.fn(async () => ({ success: true, filePaths: [] })),
    getPathForFile: jest.fn(() => 'C:\\file.mp4'),
    submitFeedback: fn,
    openExternalUrl: jest.fn()
  };
}

function flushAsync() {
  return new Promise(resolve => setTimeout(resolve, 0));
}

const htmlPath = path.join(__dirname, '..', '..', 'renderer', 'index.html');
const bundlePath = path.join(__dirname, '..', '..', 'renderer', 'dist', 'app.bundle.cjs');

function startApp(session) {
  document.documentElement.innerHTML = fs.readFileSync(htmlPath, 'utf8');
  window.clipSend = makeClipSendStub(session);

  const fakeCtx = new Proxy({}, {
    get(target, prop) {
      if (prop === 'canvas') return target.canvas;
      if (typeof prop === 'string' && !(prop in target)) target[prop] = () => {};
      return target[prop];
    },
    set(target, prop, value) {
      target[prop] = value;
      return true;
    }
  });
  window.HTMLCanvasElement.prototype.getContext = () => fakeCtx;
  window.console.error = jest.fn();
  if (!window.ResizeObserver) {
    window.ResizeObserver = class {
      observe() {}
      disconnect() {}
      unobserve() {}
    };
  }
  if (!('mediaSession' in navigator)) {
    Object.defineProperty(navigator, 'mediaSession', {
      value: { setActionHandler: jest.fn() },
      configurable: true
    });
  }

  require(bundlePath);
  document.dispatchEvent(new window.Event('DOMContentLoaded'));
}

const savedSession = {
  version: 1,
  clips: [
    { filePath: 'C:\\replay-a.mp4', trimIn: 2, trimOut: 12, audioOrdinal: 1 },
    { filePath: 'C:\\missing.mp4', trimIn: 0, trimOut: 5, audioOrdinal: 0 },
    { filePath: 'C:\\replay-b.mp4', trimIn: 0, trimOut: 30, audioOrdinal: 0 }
  ],
  currentClipIndex: 1,
  exportSettings: { presetId: 'discord-nitro-basic', format: 'webm', resolution: 'native', speed: 1.5 }
};

describe('merge session restore at launch', () => {
  test('offers the last merge and restores clips, trims and export settings', async () => {
    startApp(savedSession);
    await flushAsync();

    const modal = document.getElementById('restore-merge-modal');
    expect(modal.style.display).toBe('flex');
    expect(document.getElementById('restore-merge-summary').textContent).toContain('last merge of 3 clips');

    window.clipSend.openSpecificMultipleFiles.mockResolvedValueOnce({
      success: true,
      clips: [
        {
          filePath: 'C:\\replay-a.mp4',
          thumbnailPath: '',
          mediaInfo: { duration: 60, width: 1920, height: 1080, audioTracks: [{ audioOrdinal: 0, codec: 'aac', channels: 2 }, { audioOrdinal: 1, codec: 'aac', channels: 2 }] }
        },
        { filePath: 'C:\\replay-b.mp4', thumbnailPath: '', mediaInfo: { duration: 30, width: 1920, height: 1080, audioTracks: [] } }
      ]
    });

    document.getElementById('restore-merge-yes-btn').click();
    await flushAsync();
    await flushAsync();

    expect(window.clipSend.openSpecificMultipleFiles).toHaveBeenCalledWith([
      'C:\\replay-a.mp4', 'C:\\missing.mp4', 'C:\\replay-b.mp4'
    ]);
    expect(modal.style.display).toBe('none');
    expect(document.getElementById('mode-merge-btn').classList.contains('active')).toBe(true);
    expect(document.querySelectorAll('.merge-clip-item').length).toBe(2);
    const metas = Array.from(document.querySelectorAll('.merge-clip-meta')).map(el => el.textContent);
    expect(metas[0]).toContain('0:02-0:12');
    expect(document.getElementById('preset-select').value).toBe('discord-nitro-basic');
    expect(document.getElementById('format-select').value).toBe('webm');
    expect(document.getElementById('resolution-select').value).toBe('native');
    expect(document.getElementById('speed-select').value).toBe('1.5');
    const dropdownLabel = (id) => document.getElementById(id)
      .nextElementSibling.querySelector('.cs-dropdown-label').textContent;
    expect(dropdownLabel('preset-select')).toBe('50 MB - Discord (Nitro Basic)');
    expect(dropdownLabel('format-select')).toBe('WebM (Video)');
    expect(dropdownLabel('resolution-select')).toBe('Native (1920x1080)');
    expect(dropdownLabel('speed-select')).toBe('1.5×');
    expect(dropdownLabel('merge-speed-select')).toBe('1.5×');
    expect(document.querySelector('.toast-container').textContent)
      .toContain('Restored last merge. 1 file could not be found and was left out.');

    // Let the post-restore autosave debounce fire while this test still owns the stub.
    await new Promise(resolve => setTimeout(resolve, 650));
  });

  test('Start Fresh clears the saved merge and leaves the current mode alone', async () => {
    startApp(savedSession);
    await flushAsync();

    document.getElementById('restore-merge-fresh-btn').click();
    await flushAsync();

    expect(document.getElementById('restore-merge-modal').style.display).toBe('none');
    expect(window.clipSend.clearMergeSession).toHaveBeenCalled();
    expect(window.clipSend.openSpecificMultipleFiles).not.toHaveBeenCalled();
    expect(document.getElementById('mode-trim-btn').classList.contains('active')).toBe(true);
  });

  test('a restore whose files cannot be opened reports it and clears the session', async () => {
    startApp(savedSession);
    await flushAsync();

    window.clipSend.openSpecificMultipleFiles.mockResolvedValueOnce({ success: false, error: 'Failed to open files.' });
    document.getElementById('restore-merge-yes-btn').click();
    await flushAsync();
    await flushAsync();

    expect(document.getElementById('error-modal').style.display).toBe('flex');
    expect(document.getElementById('error-modal-title').textContent).toBe('Merge not restored');
    expect(document.getElementById('error-modal-message').textContent).toBe('Failed to open files.');
    expect(window.clipSend.clearMergeSession).toHaveBeenCalled();
  });

  test('dismissing the prompt with Escape keeps the saved merge for next launch', async () => {
    startApp(savedSession);
    await flushAsync();
    expect(document.getElementById('restore-merge-modal').style.display).toBe('flex');

    document.body.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await flushAsync();

    expect(document.getElementById('restore-merge-modal').style.display).toBe('none');
    expect(window.clipSend.clearMergeSession).not.toHaveBeenCalled();
    expect(window.clipSend.openSpecificMultipleFiles).not.toHaveBeenCalled();
  });

  test('the prompt waits behind an update report and returns when it closes', async () => {
    startApp(savedSession);
    await flushAsync();

    const showAvailable = window.clipSend.onUpdateAvailable.mock.calls[0][0];
    showAvailable({ version: '2.7.0', currentVersion: '2.6.7', releaseNotes: '<p>New version.</p>' });
    await flushAsync();
    document.getElementById('update-badge-btn').click();
    await flushAsync();
    expect(document.getElementById('update-modal').style.display).toBe('flex');
    expect(document.getElementById('restore-merge-modal').style.display).toBe('none');

    document.getElementById('close-update-modal-btn').click();
    await flushAsync();
    expect(document.getElementById('restore-merge-modal').style.display).toBe('flex');
    expect(window.clipSend.clearMergeSession).not.toHaveBeenCalled();
  });

  test('no saved merge means no prompt', async () => {
    startApp(null);
    await flushAsync();
    expect(document.getElementById('restore-merge-modal').style.display).toBe('none');
  });
});
