/**
 * @jest-environment jsdom
 *
 * End-to-end smoke test: load the *built* esbuild bundle (renderer/dist/
 * app.bundle.js) against the real renderer/index.html in jsdom, with a
 * stubbed window.clipSend bridge, and confirm the app initializes without
 * throwing. This exercises the actual production artifact (modules wired
 * together by esbuild) rather than the individual modules.
 *
 * Run `npm run build:renderer` before running this suite.
 */
const fs = require('fs');
const path = require('path');

// Stub the preload bridge with the surface app.js uses during startup.
let openFilesHandler = null;
let scanProgressHandler = null;
function makeClipSendStub() {
  openFilesHandler = null;
  scanProgressHandler = null;
  const fn = () => Promise.resolve({});
  return {
    getVersion: jest.fn(async () => '1.8.18'),
    getAllSettings: jest.fn(async () => ({})),
    detectEncoders: jest.fn(async () => ({
      nvenc: { h264: false, av1: false },
      qsv: { h264: false, av1: false },
      amf: { h264: false, av1: false },
      svtav1: true,
      libx264: true
    })),
    setSetting: jest.fn(async () => {}),
    // hasSeenOnboarding -> true so the first-run tour never auto-opens mid-suite;
    // every other key behaves as before (false).
    getSetting: jest.fn(async (key) => key === 'hasSeenOnboarding'),
    getWaveformData: fn,
    saveRecentState: jest.fn(async () => {}),
    loadMergeSession: jest.fn(async () => null),
    saveMergeSession: jest.fn(async () => true),
    clearMergeSession: jest.fn(async () => true),
    detectSilence: jest.fn(async () => ({})),
    detectDeadAir: jest.fn(async () => ({})),
    cancelScan: jest.fn(async () => true),
    onScanProgress: jest.fn((callback) => { scanProgressHandler = callback; return () => {}; }),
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
    onOpenFiles: jest.fn((callback) => { openFilesHandler = callback; return () => {}; }),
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

// The build script (npm run build:renderer) emits a CJS copy of the bundle
// (app.bundle.cjs) alongside the ESM one. Requiring it executes the module's
// top-level `document.addEventListener('DOMContentLoaded', ...)` registration
// in the current jsdom document.
describe('built renderer bundle (smoke)', () => {
  beforeEach(() => {
    const html = fs.readFileSync(path.join(__dirname, '..', '..', 'renderer', 'index.html'), 'utf8');
    document.documentElement.innerHTML = html;

    window.clipSend = makeClipSendStub();

    // jsdom defines getContext but throws "Not implemented"; override it so
    // Timeline / MergePlayer / CropManager constructors don't crash on canvas
    // operations during startup.
    const fakeCtx = new Proxy({}, {
      get(target, prop) {
        if (prop === 'canvas') return target.canvas;
        if (typeof prop === 'string' && !(prop in target)) {
          target[prop] = () => {};
        }
        return target[prop];
      },
      set(target, prop, value) {
        target[prop] = value;
        return true;
      }
    });
    window.HTMLCanvasElement.prototype.getContext = () => fakeCtx;
    window.console.error = jest.fn(); // silence jsdom's not-implemented noise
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

    const bundlePath = path.join(__dirname, '..', '..', 'renderer', 'dist', 'app.bundle.cjs');
    require(bundlePath);
    document.dispatchEvent(new window.Event('DOMContentLoaded'));
  });

  test('app initializes without throwing (title bar present)', () => {
    expect(document.querySelector('.titlebar')).not.toBeNull();
    expect(document.getElementById('export-estimate-bar')).not.toBeNull();
    expect(document.getElementById('settings-btn')).not.toBeNull();
  });

  test('registers the expected IPC subscriptions', () => {
    expect(window.clipSend.onExportProgress).toHaveBeenCalled();
    expect(window.clipSend.onMergeProgress).toHaveBeenCalled();
    expect(window.clipSend.onUpdateAvailable).toHaveBeenCalled();
    expect(window.clipSend.onUpdateProgress).toHaveBeenCalled();
  });

  test('settings and volume handlers are wired', () => {
    // open the settings modal via the title bar button
    document.getElementById('settings-btn').click();
    expect(document.getElementById('settings-modal').style.display).toBe('flex');
  });

  test('theme select flips the document theme and persists it', () => {
    document.getElementById('settings-btn').click();
    const themeSelect = document.getElementById('setting-theme');
    expect(themeSelect).toBeTruthy();

    // The Auto (System) option is offered alongside the explicit choices.
    expect(themeSelect.querySelector('option[value="auto"]')).toBeTruthy();
    expect(themeSelect.querySelector('option[value="dark"]')).toBeTruthy();
    expect(themeSelect.querySelector('option[value="light"]')).toBeTruthy();

    // Dark is the default until changed.
    expect(document.documentElement.dataset.theme).toBe('dark');

    themeSelect.value = 'light';
    themeSelect.dispatchEvent(new window.Event('change', { bubbles: true }));

    // The data-theme attribute must flip immediately (CSS vars react to it).
    expect(document.documentElement.dataset.theme).toBe('light');
    expect(window.clipSend.setSetting).toHaveBeenCalledWith('theme', 'light');
  });

  test('auto theme resolves without crashing and persists the auto choice', () => {
    document.getElementById('settings-btn').click();
    const themeSelect = document.getElementById('setting-theme');

    themeSelect.value = 'auto';
    themeSelect.dispatchEvent(new window.Event('change', { bubbles: true }));

    // jsdom has no matchMedia, so auto must resolve to the dark fallback and
    // never throw; the raw choice is what gets persisted.
    expect(document.documentElement.dataset.theme).toBe('dark');
    expect(window.clipSend.setSetting).toHaveBeenCalledWith('theme', 'auto');
  });

  test('dead-air preset and padding changes persist from the Trim sidebar', () => {
    const preset = document.getElementById('silence-preset-select');
    const padding = document.getElementById('silence-padding');
    preset.value = 'aggressive';
    preset.dispatchEvent(new window.Event('change', { bubbles: true }));
    expect(padding.value).toBe('0.04');
    expect(window.clipSend.setSetting).toHaveBeenCalledWith('silencePreset', 'aggressive');
    expect(window.clipSend.setSetting).toHaveBeenCalledWith('silencePaddingSec', 0.04);

    padding.value = '0.5';
    padding.dispatchEvent(new window.Event('change', { bubbles: true }));
    expect(padding.value).toBe('0.25');
    expect(window.clipSend.setSetting).toHaveBeenCalledWith('silencePaddingSec', 0.25);
  });

  test('only one modal is visible at a time (no stacking)', () => {
    const modalIds = ['settings-modal', 'changelog-modal', 'feedback-modal', 'export-modal', 'warnings-modal', 'update-modal', 'shortcuts-modal', 'error-modal'];

    function visibleModals() {
      return modalIds.filter(id => document.getElementById(id).style.display === 'flex');
    }

    // Open settings, then changelog: settings must close.
    document.getElementById('settings-btn').click();
    expect(visibleModals()).toEqual(['settings-modal']);

    document.getElementById('changelog-btn').click();
    expect(visibleModals()).toEqual(['changelog-modal']);

    // Open feedback on top of changelog: changelog must close.
    document.getElementById('feedback-btn').click();
    expect(visibleModals()).toEqual(['feedback-modal']);

    // Escape closes everything (dispatch on body so it bubbles like a real keypress).
    document.body.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(visibleModals()).toEqual([]);
  });

  test('a startup install result replaces the update offer with installed state', () => {
    const showResult = window.clipSend.onUpdateInstalledResult.mock.calls[0][0];
    showResult({ success: true, version: '2.5.0', currentVersion: '2.5.0' });

    expect(document.getElementById('update-modal').style.display).toBe('flex');
    expect(document.getElementById('update-modal-title').textContent).toBe('Update Installed');
    expect(document.getElementById('update-modal-version-info').textContent)
      .toBe('ClipSend is now on version 2.5.0.');
    expect(document.getElementById('update-notes-container').style.display).toBe('none');
    expect(document.getElementById('start-update-btn').style.display).toBe('none');
    expect(document.getElementById('update-later-btn').textContent).toBe('Close');
    expect(document.getElementById('update-progress-status').textContent)
      .toBe('Update 2.5.0 installed successfully.');

    // A genuine newer release arriving while the report is open must replace
    // the result with the real offer and its install action.
    const showAvailable = window.clipSend.onUpdateAvailable.mock.calls[0][0];
    showAvailable({ version: '2.5.1', currentVersion: '2.5.0', releaseNotes: '<p>Fix notes</p>' });

    expect(document.getElementById('update-modal-title').textContent).toBe('Update Available');
    expect(document.getElementById('update-notes-container').style.display).not.toBe('none');
    expect(document.getElementById('update-notes-container').innerHTML).toContain('Fix notes');
    expect(document.getElementById('start-update-btn').style.display).toBe('flex');
    expect(document.getElementById('start-update-btn').textContent).toContain('Download & Install');
    expect(document.getElementById('update-later-btn').textContent).toBe('Later');
  });

  test('a failed startup result offers a fresh check instead of a dead install button', async () => {
    const showResult = window.clipSend.onUpdateInstalledResult.mock.calls[0][0];
    showResult({ success: false, version: '2.5.1', currentVersion: '2.5.0' });

    const primary = document.getElementById('start-update-btn');
    expect(document.getElementById('update-modal-title').textContent).toBe('Update Not Applied');
    expect(primary.style.display).toBe('flex');
    expect(primary.textContent).toContain('Check Again');

    primary.click();
    await flushAsync();
    expect(window.clipSend.checkForUpdates).toHaveBeenCalled();
    expect(primary.textContent).toContain('Check Again');
    expect(primary.disabled).toBe(false);
    expect(document.getElementById('update-progress-status').textContent)
      .toBe('No newer version was found. Check updater.log for details.');

    // A failed check must explain itself and still leave the retry available.
    window.clipSend.checkForUpdates.mockResolvedValueOnce({ available: false, error: 'network down' });
    primary.click();
    await flushAsync();
    expect(document.getElementById('update-progress-status').textContent)
      .toBe('Could not check for updates: network down');
    expect(document.getElementById('update-progress-status').style.color).toBe('var(--error-color)');
    expect(primary.disabled).toBe(false);
  });

  // Drag-and-drop overlay regression: the overlay used to stay visible forever
  // after dragging a file in and dragging away without dropping, because the
  // hide listener lived on the overlay itself (pointer-events: none, so its
  // dragleave never fired). The fix tracks enter/leave depth on the stage.
  function dragEvent(type, dataTransfer, relatedTarget = null) {
    const ev = new window.Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(ev, 'dataTransfer', { value: dataTransfer, configurable: true });
    Object.defineProperty(ev, 'relatedTarget', { value: relatedTarget, configurable: true });
    return ev;
  }

  test('trim drop overlay hides when the drag leaves without dropping', () => {
    const stage = document.getElementById('trim-stage');
    const overlay = document.getElementById('trim-drop-overlay');
    const fileDT = { types: ['Files'], files: [] };

    // Enter with an OS file drag -> overlay shows
    stage.dispatchEvent(dragEvent('dragenter', fileDT));
    expect(overlay.style.display).toBe('flex');

    // Crossing a child boundary (leave + enter pair) keeps it visible
    stage.dispatchEvent(dragEvent('dragleave', fileDT, document.getElementById('ready-state')));
    stage.dispatchEvent(dragEvent('dragenter', fileDT));
    expect(overlay.style.display).toBe('flex');

    // Leaving the window entirely (no relatedTarget) hides it - the fix
    stage.dispatchEvent(dragEvent('dragleave', fileDT, null));
    expect(overlay.style.display).toBe('none');
  });

  test('merge drop overlays hide when the drag leaves without dropping', () => {
    document.getElementById('mode-merge-btn').click();
    const stage = document.getElementById('merge-stage');
    const overlay = document.getElementById('merge-drop-overlay');
    const fileDT = { types: ['Files'], files: [] };

    stage.dispatchEvent(dragEvent('dragenter', fileDT));
    expect(overlay.style.display).toBe('flex');

    stage.dispatchEvent(dragEvent('dragleave', fileDT, null));
    expect(overlay.style.display).toBe('none');
  });

  test('loop playback buttons exist in both transports and toggle active state', () => {
    const trimLoop = document.getElementById('trim-loop-btn');
    const mergeLoop = document.getElementById('merge-loop-btn');
    expect(trimLoop).toBeTruthy();
    expect(mergeLoop).toBeTruthy();

    expect(trimLoop.classList.contains('active')).toBe(false);
    trimLoop.click();
    expect(trimLoop.classList.contains('active')).toBe(true);
    trimLoop.click();
    expect(trimLoop.classList.contains('active')).toBe(false);

    expect(mergeLoop.classList.contains('active')).toBe(false);
    mergeLoop.click();
    expect(mergeLoop.classList.contains('active')).toBe(true);
    mergeLoop.click();
    expect(mergeLoop.classList.contains('active')).toBe(false);
  });

  test('shared export settings panel exists exactly once (no duplicate ids from the move)', () => {
    expect(document.querySelectorAll('#format-select').length).toBe(1);
    expect(document.querySelectorAll('#preset-select').length).toBe(1);
    expect(document.querySelectorAll('#resolution-select').length).toBe(1);
    expect(document.getElementById('export-merged-btn')).toBeTruthy();

    // Trim-only plan machinery (Calculate Plan) hides in Merge mode and returns on switch back.
    const calculateBtn = document.getElementById('calculate-btn');
    expect(calculateBtn.style.display).toBe('');
    document.getElementById('mode-merge-btn').click();
    expect(calculateBtn.style.display).toBe('none');
    document.getElementById('mode-trim-btn').click();
    expect(calculateBtn.style.display).toBe('');
  });

  test('format, resolution and target size each get their own row', () => {
    const groups = ['format-select', 'resolution-select', 'preset-select']
      .map((id) => document.getElementById(id).closest('.input-group'));
    groups.forEach((group) => expect(group).not.toBeNull());
    expect(new Set(groups).size).toBe(3);
    expect(document.querySelector('#export-settings-panel .export-field-row')).toBeNull();
  });

  test('the preset dropdown mirrors the current Discord tiers', () => {
    const preset = document.getElementById('preset-select');
    const nitro = preset.querySelector('option[value="discord-nitro"]');
    const boost = preset.querySelector('option[value="discord-boost-3"]');
    expect(nitro?.textContent).toBe('1 GB - Discord (Nitro)');
    expect(boost?.textContent).toBe('100 MB - Discord (Boost Level 3)');
    expect([...preset.options].some(option => option.textContent.includes('500 MB'))).toBe(false);
  });

  test('timeline zoom controls exist and no-op safely before a file loads', () => {
    expect(document.getElementById('timeline-zoom-in')).toBeTruthy();
    expect(document.getElementById('timeline-zoom-out')).toBeTruthy();
    const readout = document.getElementById('timeline-zoom-readout');
    expect(readout.textContent).toBe('100%');
    // No file loaded -> timeline is null -> clicks must not throw and readout stays put
    document.getElementById('timeline-zoom-in').click();
    document.getElementById('timeline-zoom-out').click();
    readout.click();
    expect(readout.textContent).toBe('100%');
  });

  test('Remove Dead Air button exists and no-ops safely before a file loads', () => {
    const button = document.getElementById('remove-dead-air-btn');
    expect(button).toBeTruthy();
    expect(button.textContent).toBe('Remove Dead Air');
    expect(() => button.click()).not.toThrow();
    expect(window.clipSend.detectDeadAir).not.toHaveBeenCalled();
  });

  test('Remove Dead Air is disabled only for GIF, which cannot join spans', () => {
    const button = document.getElementById('remove-dead-air-btn');
    const format = document.getElementById('format-select');

    format.value = 'gif';
    format.dispatchEvent(new window.Event('change', { bubbles: true }));
    expect(button.disabled).toBe(true);

    for (const supported of ['mp3', 'mp4', 'webm']) {
      format.value = supported;
      format.dispatchEvent(new window.Event('change', { bubbles: true }));
      expect(button.disabled).toBe(false);
    }
  });

  test('GIF keeps Multi-Trim clickable while only the audio track picker is locked', async () => {
    await loadTrimForDeadAir();
    const format = document.getElementById('format-select');
    format.value = 'gif';
    format.dispatchEvent(new window.Event('change', { bubbles: true }));

    const audioControl = document.getElementById('audio-track-control');
    expect(audioControl.style.opacity).toBe('0.5');
    expect(audioControl.style.pointerEvents).toBe('none');
    expect(document.getElementById('audio-settings-panel').style.pointerEvents).toBe('');

    const multiTrim = document.getElementById('multi-trim-enable');
    expect(multiTrim.disabled).toBe(false);
    multiTrim.click();
    expect(multiTrim.checked).toBe(true);

    format.value = 'mp4';
    format.dispatchEvent(new window.Event('change', { bubbles: true }));
    expect(audioControl.style.pointerEvents).toBe('auto');
  });

  async function loadTrimForDeadAir(audioTrackOverrides = {}) {
    window.clipSend.openFile = jest.fn(async () => ({
      success: true,
      mediaInfo: {
        filePath: 'dead-air-source.mp4',
        width: 1280,
        height: 720,
        duration: 10,
        frameRate: 30,
        videoDuration: 10,
        videoCodec: 'h264',
        fileSize: 10 * 1024 * 1024,
        audioTracks: [{
          audioOrdinal: 0,
          streamIndex: 1,
          codec: 'aac',
          channels: 2,
          language: 'und',
          title: '',
          startSec: 0,
          durationSec: 10,
          ...audioTrackOverrides
        }]
      }
    }));
    document.getElementById('open-file-btn').click();
    await flushAsync();

    const video = document.getElementById('main-video');
    Object.defineProperty(video, 'duration', { value: 10, configurable: true });
    video.dispatchEvent(new window.Event('loadedmetadata'));
    await flushAsync();
  }

  test('export startup blocks Tighten and Remove Dead Air until it finishes', async () => {
    await loadTrimForDeadAir();
    window.clipSend.calculatePlan = jest.fn(async () => ({
      success: true,
      plan: {
        outputFormat: 'mp4',
        encoder: 'libx264',
        codec: 'h264',
        width: 1280,
        height: 720,
        targetSizeMB: 20,
        videoBitrateKbps: 1000,
        audioBitrateKbps: 128,
        clipDuration: 10,
        estimatedSizeMB: 1
      }
    }));

    document.getElementById('calculate-btn').click();
    for (let i = 0; i < 10 && document.getElementById('export-estimate-bar').style.display === 'none'; i++) {
      await flushAsync();
    }
    expect(document.getElementById('export-estimate-bar').style.display).not.toBe('none');

    let resolveExport;
    window.clipSend.startExport = jest.fn(() => new Promise((resolve) => {
      resolveExport = resolve;
    }));

    const deadAir = document.getElementById('remove-dead-air-btn');
    const tighten = document.getElementById('tighten-btn');
    document.getElementById('export-btn').click();
    await flushAsync();

    expect(window.clipSend.startExport).toHaveBeenCalled();
    // The renderer sends inputs now, never the prebuilt plan: main recomputes
    // it from these exact settings so the saved file matches the estimate.
    const exportArgs = window.clipSend.startExport.mock.calls[0][0];
    expect(exportArgs.plan).toBeUndefined();
    expect(exportArgs.mediaInfo.filePath).toBe('dead-air-source.mp4');
    expect(exportArgs.trimIn).toBe(0);
    expect(exportArgs.trimOut).toBe(10);
    expect(exportArgs.settings.outputFormat).toBe('mp4');
    expect(exportArgs.settings.targetSizeMB).toBe(20);
    deadAir.click();
    tighten.click();
    await flushAsync();
    expect(window.clipSend.detectDeadAir).not.toHaveBeenCalled();
    expect(window.clipSend.detectSilence).not.toHaveBeenCalled();

    resolveExport({ success: true, filePath: 'out.mp4', finalSizeMB: '1.0' });
    await flushAsync();

    window.clipSend.detectDeadAir.mockResolvedValue({
      success: true,
      result: { segments: [], gaps: [], removedSec: 0, hasSilence: false, allSilent: false }
    });
    deadAir.click();
    await flushAsync();
    expect(window.clipSend.detectDeadAir).toHaveBeenCalled();
  });

  test('a dead-air result that lands after export startup is discarded', async () => {
    await loadTrimForDeadAir();
    window.clipSend.calculatePlan = jest.fn(async () => ({
      success: true,
      plan: {
        outputFormat: 'mp4', encoder: 'libx264', codec: 'h264',
        width: 1280, height: 720, targetSizeMB: 20,
        videoBitrateKbps: 1000, audioBitrateKbps: 128,
        clipDuration: 10, estimatedSizeMB: 1
      }
    }));
    document.getElementById('calculate-btn').click();
    for (let i = 0; i < 10 && document.getElementById('export-estimate-bar').style.display === 'none'; i++) {
      await flushAsync();
    }
    expect(document.getElementById('export-estimate-bar').style.display).not.toBe('none');

    let resolveDetection;
    window.clipSend.detectDeadAir.mockReturnValue(new Promise((resolve) => {
      resolveDetection = resolve;
    }));
    document.getElementById('remove-dead-air-btn').click();
    await flushAsync();

    let resolveExport;
    window.clipSend.startExport = jest.fn(() => new Promise((resolve) => {
      resolveExport = resolve;
    }));
    document.getElementById('export-btn').click();
    await flushAsync();
    expect(window.clipSend.startExport).toHaveBeenCalled();

    resolveDetection({
      success: true,
      result: {
        segments: [{ startSec: 2, endSec: 5 }],
        gaps: [{ startSec: 0, endSec: 2 }, { startSec: 5, endSec: 10 }],
        removedSec: 5,
        hasSilence: true,
        allSilent: false
      }
    });
    await flushAsync();
    expect(document.getElementById('multi-trim-enable').checked).toBe(false);
    expect(document.querySelector('.toast').textContent).toContain('export started while scanning');

    resolveExport({ success: true, filePath: 'out.mp4', finalSizeMB: '1.0' });
    await flushAsync();
  });

  test('Remove Dead Air applies audible spans as multi-trim segments', async () => {
    await loadTrimForDeadAir();
    window.clipSend.detectDeadAir.mockResolvedValue({
      success: true,
      result: {
        segments: [{ startSec: 2, endSec: 5 }, { startSec: 7, endSec: 9 }],
        gaps: [{ startSec: 0, endSec: 2 }, { startSec: 5, endSec: 7 }, { startSec: 9, endSec: 10 }],
        removedSec: 4,
        hasSilence: true,
        allSilent: false
      }
    });

    const button = document.getElementById('remove-dead-air-btn');
    button.click();
    await flushAsync();

    // Review first: the scan must not replace the edit until Apply, and the
    // modal preview must show all three removed spans.
    expect(document.getElementById('dead-air-modal').style.display).toBe('flex');
    expect(document.querySelectorAll('#dead-air-preview .dead-air-preview-gap')).toHaveLength(3);
    expect(document.getElementById('multi-trim-enable').checked).toBe(false);
    document.getElementById('dead-air-apply-btn').click();
    await flushAsync();

    expect(document.getElementById('multi-trim-enable').checked).toBe(true);
    expect(document.getElementById('trim-segment-indicator').textContent).toBe('Segment 1 / 2');
    expect(document.querySelector('.toast').textContent).toContain('from 0:00-0:10');
    expect(window.clipSend.detectDeadAir).toHaveBeenCalledWith(
      'dead-air-source.mp4',
      0,
      10,
      expect.objectContaining({ startSec: 0, endSec: 10, audioStartSec: 0, audioDurationSec: 10 })
    );
    // A second scan and Tighten both make no sense while the edit is segmented.
    expect(button.disabled).toBe(true);
    expect(document.getElementById('tighten-btn').disabled).toBe(true);

    // Undo must restore both copies of multi-trim state, not just the timeline.
    document.dispatchEvent(new window.KeyboardEvent('keydown', {
      key: 'z', code: 'KeyZ', ctrlKey: true, bubbles: true
    }));
    await flushAsync();
    expect(document.getElementById('multi-trim-enable').checked).toBe(false);
    expect(document.getElementById('trim-segment-indicator').style.display).toBe('none');
    expect(button.disabled).toBe(false);
    expect(document.getElementById('tighten-btn').disabled).toBe(false);
  });

  test('Remove Dead Air result toast has an Undo action that reverts the edit', async () => {
    await loadTrimForDeadAir();
    window.clipSend.detectDeadAir.mockResolvedValue({
      success: true,
      result: {
        segments: [{ startSec: 2, endSec: 5 }, { startSec: 7, endSec: 9 }],
        gaps: [{ startSec: 0, endSec: 2 }, { startSec: 5, endSec: 7 }, { startSec: 9, endSec: 10 }],
        removedSec: 4,
        hasSilence: true,
        allSilent: false
      }
    });
    document.getElementById('remove-dead-air-btn').click();
    await flushAsync();
    document.getElementById('dead-air-apply-btn').click();
    await flushAsync();

    expect(document.getElementById('multi-trim-enable').checked).toBe(true);
    const action = document.querySelector('.toast-action');
    expect(action).not.toBeNull();
    expect(action.textContent).toBe('Undo');
    action.click();
    await flushAsync();

    expect(document.getElementById('multi-trim-enable').checked).toBe(false);
    expect(document.getElementById('trim-segment-indicator').style.display).toBe('none');
    expect(Array.from(document.querySelectorAll('.toast')).pop().textContent).toContain('Undid:');
  });

  test('Tighten result toast Undo reverts the trim and ignores a stale click after a later edit', async () => {
    await loadTrimForDeadAir();
    window.clipSend.detectSilence.mockResolvedValue({
      success: true,
      bounds: { startSec: 1, endSec: 9, trimmedSec: 2, hasSilence: true }
    });
    const tighten = document.getElementById('tighten-btn');
    tighten.click();
    await flushAsync();
    expect(document.getElementById('trim-in-display').textContent).toBe('00:00:01:00');
    expect(document.getElementById('trim-out-display').textContent).toBe('00:00:09:00');
    const oldAction = document.querySelector('.toast-action');
    expect(oldAction).not.toBeNull();
    expect(oldAction.textContent).toBe('Undo');

    // A newer edit means the earlier toast must not undo the new state.
    document.getElementById('trim-reset-btn').click();
    expect(document.getElementById('trim-in-display').textContent).toBe('00:00:00:00');
    oldAction.click();
    expect(document.getElementById('trim-in-display').textContent).toBe('00:00:00:00');
    expect(document.getElementById('trim-out-display').textContent).toBe('00:00:10:00');
    expect(Array.from(document.querySelectorAll('.toast')).pop().textContent).toContain('no longer the latest change');

    // Undo on the latest edit works from its own toast action.
    tighten.click();
    await flushAsync();
    expect(document.getElementById('trim-in-display').textContent).toBe('00:00:01:00');
    const freshAction = Array.from(document.querySelectorAll('.toast-action')).pop();
    freshAction.click();
    expect(document.getElementById('trim-in-display').textContent).toBe('00:00:00:00');
    expect(Array.from(document.querySelectorAll('.toast')).pop().textContent).toContain('Undid:');
  });

  test('Export Another Size keeps the trim and opens the target size picker', async () => {
    await loadTrimForDeadAir();
    window.clipSend.calculatePlan = jest.fn(async () => ({
      success: true,
      plan: {
        outputFormat: 'mp4', encoder: 'libx264', codec: 'h264',
        width: 1280, height: 720, targetSizeMB: 20, videoBitrateKbps: 1000,
        audioBitrateKbps: 128, clipDuration: 10, estimatedSizeMB: 1
      }
    }));
    window.clipSend.startExport = jest.fn(async () => ({
      success: true, filePath: 'C:\\out.mp4', finalSizeMB: '1.0'
    }));

    document.getElementById('calculate-btn').click();
    for (let i = 0; i < 10 && document.getElementById('export-estimate-bar').style.display === 'none'; i++) {
      await flushAsync();
    }
    document.getElementById('export-btn').click();
    for (let i = 0; i < 20 && document.getElementById('export-modal').style.display !== 'flex'; i++) {
      await flushAsync();
    }

    const anotherBtn = document.getElementById('export-another-size-btn');
    const trimInBefore = document.getElementById('trim-in-display').textContent;
    const trimOutBefore = document.getElementById('trim-out-display').textContent;
    expect(document.getElementById('export-modal').style.display).toBe('flex');
    expect(anotherBtn.style.display).not.toBe('none');

    anotherBtn.click();
    expect(document.getElementById('export-modal').style.display).toBe('none');

    const presetSelect = document.getElementById('preset-select');
    const trigger = presetSelect.nextElementSibling.querySelector('.cs-dropdown-btn');
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(document.activeElement).toBe(trigger);

    // Pick another target size straight from the reopened picker; the trim and
    // loaded clip are untouched.
    const option = Array.from(document.querySelectorAll('.cs-dropdown-option'))
      .find(el => el.textContent.includes('50 MB - Discord (Nitro Basic)'));
    expect(option).toBeTruthy();
    option.click();
    expect(presetSelect.value).toBe('discord-nitro-basic');
    expect(document.getElementById('trim-in-display').textContent).toBe(trimInBefore);
    expect(document.getElementById('trim-out-display').textContent).toBe(trimOutBefore);
  });

  test('Export Another Size is hidden when the export format ignores the target size', async () => {
    await loadTrimForDeadAir();
    const format = document.getElementById('format-select');
    format.value = 'mp3';
    format.dispatchEvent(new window.Event('change', { bubbles: true }));
    window.clipSend.calculatePlan = jest.fn(async () => ({
      success: true,
      plan: {
        outputFormat: 'mp3', encoder: 'libmp3lame', codec: null,
        width: 0, height: 0, targetSizeMB: 20, audioBitrateKbps: 192,
        clipDuration: 10, estimatedSizeMB: 1
      }
    }));
    window.clipSend.startExport = jest.fn(async () => ({
      success: true, filePath: 'C:\\out.mp3', finalSizeMB: '1.0'
    }));

    document.getElementById('calculate-btn').click();
    for (let i = 0; i < 10 && document.getElementById('export-estimate-bar').style.display === 'none'; i++) {
      await flushAsync();
    }
    document.getElementById('export-btn').click();
    for (let i = 0; i < 20 && document.getElementById('export-modal').style.display !== 'flex'; i++) {
      await flushAsync();
    }

    expect(document.getElementById('export-modal').style.display).toBe('flex');
    expect(document.getElementById('export-another-size-btn').style.display).toBe('none');
  });

  test('audio analysis estimates a missing duration while preserving a late start', async () => {
    await loadTrimForDeadAir({ startSec: 2, durationSec: undefined });
    window.clipSend.detectDeadAir.mockResolvedValue({
      success: true,
      result: { segments: [], gaps: [], hasSilence: false, allSilent: false }
    });

    document.getElementById('remove-dead-air-btn').click();
    await flushAsync();

    const options = window.clipSend.detectDeadAir.mock.calls.at(-1)[3];
    expect(options.audioStartSec).toBe(2);
    expect(options.audioDurationSec).toBe(8);
  });

  test('audio analysis covers the full span for an early start with no duration', async () => {
    await loadTrimForDeadAir({ startSec: -2, durationSec: undefined });
    window.clipSend.detectDeadAir.mockResolvedValue({
      success: true,
      result: { segments: [], gaps: [], hasSilence: false, allSilent: false }
    });

    document.getElementById('remove-dead-air-btn').click();
    await flushAsync();

    const options = window.clipSend.detectDeadAir.mock.calls.at(-1)[3];
    expect(options.audioStartSec).toBe(-2);
    expect(options.audioDurationSec).toBe(12);
  });

  test('a cleaned MP3 export writes mp3 spans and joins them through merge:export', async () => {
    await loadTrimForDeadAir();
    const format = document.getElementById('format-select');
    format.value = 'mp3';
    format.dispatchEvent(new window.Event('change', { bubbles: true }));

    window.clipSend.detectDeadAir.mockResolvedValue({
      success: true,
      result: {
        segments: [{ startSec: 2, endSec: 5 }, { startSec: 7, endSec: 9 }],
        gaps: [{ startSec: 5, endSec: 7 }],
        removedSec: 2,
        hasSilence: true,
        allSilent: false
      }
    });
    document.getElementById('remove-dead-air-btn').click();
    await flushAsync();
    document.getElementById('dead-air-apply-btn').click();
    await flushAsync();

    // MP3 always joins its spans, so it must not offer a separate-files mode.
    expect(document.getElementById('multi-export-mode-container').style.display).toBe('none');

    window.clipSend.getTempPath = jest.fn(async () => 'C:\\Temp');
    window.clipSend.resolveMergeDestination = jest.fn(async () => 'C:\\out.mp3');
    window.clipSend.calculatePlan = jest.fn(async ({ trimIn, trimOut }) => ({
      success: true,
      plan: {
        outputFormat: 'mp3', encoder: 'libmp3lame', codec: null,
        width: 0, height: 0, clipDuration: trimOut - trimIn,
        audioBitrateKbps: 192, targetSizeMB: 10, estimatedSizeMB: 1
      }
    }));
    window.clipSend.startExport = jest.fn(async ({ outputPath }) => ({
      success: true, filePath: outputPath, finalSizeMB: '0.1'
    }));
    window.clipSend.startMerge = jest.fn(async () => ({
      success: true, filePath: 'C:\\out.mp3', finalSizeMB: '0.2', strategy: 'Audio concat'
    }));

    document.getElementById('calculate-btn').click();
    for (let i = 0; i < 10 && document.getElementById('export-estimate-bar').style.display === 'none'; i++) {
      await flushAsync();
    }
    document.getElementById('export-btn').click();
    for (let i = 0; i < 20 && !window.clipSend.startMerge.mock.calls.length; i++) {
      await flushAsync();
    }

    expect(window.clipSend.startExport).toHaveBeenCalledTimes(2);
    for (const call of window.clipSend.startExport.mock.calls) {
      expect(call[0].outputPath.endsWith('.mp3')).toBe(true);
      expect(call[0].settings.outputFormat).toBe('mp3');
      expect(call[0].plan).toBeUndefined();
    }
    expect(window.clipSend.startMerge).toHaveBeenCalledTimes(1);
    const mergeOptions = window.clipSend.startMerge.mock.calls[0][3];
    expect(mergeOptions).toMatchObject({ audioOnly: true, format: 'mp3', skipConvert: true });
  });

  test('a merged video export pre-encodes clipsend-seg files and cleans them up', async () => {
    await loadTrimForDeadAir();
    const format = document.getElementById('format-select');
    format.value = 'mp4';
    format.dispatchEvent(new window.Event('change', { bubbles: true }));

    window.clipSend.detectDeadAir.mockResolvedValue({
      success: true,
      result: {
        segments: [{ startSec: 2, endSec: 5 }, { startSec: 7, endSec: 9 }],
        gaps: [{ startSec: 5, endSec: 7 }],
        removedSec: 2,
        hasSilence: true,
        allSilent: false
      }
    });
    document.getElementById('remove-dead-air-btn').click();
    await flushAsync();
    document.getElementById('dead-air-apply-btn').click();
    await flushAsync();

    // MP4 keeps both output modes; the default (merged) is what this covers.
    expect(document.getElementById('export-mode-select').value).toBe('merged');

    window.clipSend.getTempPath = jest.fn(async () => 'C:\\Temp');
    window.clipSend.resolveMergeDestination = jest.fn(async () => 'C:\\out.mp4');
    window.clipSend.calculatePlan = jest.fn(async ({ trimIn, trimOut }) => ({
      success: true,
      plan: {
        outputFormat: 'mp4', encoder: 'libx264', codec: 'h264',
        width: 1280, height: 720, clipDuration: trimOut - trimIn,
        audioBitrateKbps: 128, targetSizeMB: 10, estimatedSizeMB: 1
      }
    }));
    window.clipSend.startExport = jest.fn(async ({ outputPath }) => ({
      success: true, filePath: outputPath, finalSizeMB: '0.1'
    }));
    window.clipSend.startMerge = jest.fn(async () => ({
      success: true, filePath: 'C:\\out.mp4', finalSizeMB: '0.2', strategy: 'concat_demuxer'
    }));
    window.clipSend.cleanupFiles = jest.fn(async () => ({}));

    document.getElementById('calculate-btn').click();
    for (let i = 0; i < 10 && document.getElementById('export-estimate-bar').style.display === 'none'; i++) {
      await flushAsync();
    }
    document.getElementById('export-btn').click();
    for (let i = 0; i < 20 && !window.clipSend.startMerge.mock.calls.length; i++) {
      await flushAsync();
    }
    await flushAsync();

    // One pre-encoded MP4 per kept range, named for the startup temp sweep.
    expect(window.clipSend.startExport).toHaveBeenCalledTimes(2);
    const segmentPaths = window.clipSend.startExport.mock.calls.map(call => call[0].outputPath);
    for (const segmentPath of segmentPaths) {
      expect(segmentPath.startsWith('C:\\Temp\\clipsend-seg-')).toBe(true);
      expect(segmentPath.endsWith('.mp4')).toBe(true);
    }

    // The merge consumes exactly those segments and must not reconvert them.
    expect(window.clipSend.startMerge).toHaveBeenCalledTimes(1);
    const [mergePaths, mergeDest, mergeTrims, mergeOptions] = window.clipSend.startMerge.mock.calls[0];
    expect(mergePaths).toEqual(segmentPaths);
    expect(mergeDest).toBe('C:\\out.mp4');
    expect(mergeTrims).toEqual([]);
    expect(mergeOptions).toMatchObject({ skipConvert: true, format: 'mp4', audioOnly: false });

    // The segment temps are handed back to main for deletion once joined.
    expect(window.clipSend.cleanupFiles).toHaveBeenCalledTimes(1);
    expect(window.clipSend.cleanupFiles.mock.calls[0][0]).toEqual(segmentPaths);

    // And the real success path runs: the modal points at the merged file.
    expect(document.getElementById('export-modal').style.display).toBe('flex');
    expect(document.getElementById('export-saved-to').textContent).toContain('C:\\out.mp4');
  });

  test('Escape dismisses the review without applying or leaving preview bands', async () => {
    await loadTrimForDeadAir();
    window.clipSend.detectDeadAir.mockResolvedValue({
      success: true,
      result: {
        segments: [{ startSec: 2, endSec: 5 }, { startSec: 7, endSec: 9 }],
        gaps: [{ startSec: 0, endSec: 2 }, { startSec: 5, endSec: 7 }, { startSec: 9, endSec: 10 }],
        removedSec: 4,
        hasSilence: true,
        allSilent: false
      }
    });
    document.getElementById('remove-dead-air-btn').click();
    await flushAsync();

    document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await flushAsync();
    expect(document.getElementById('dead-air-modal').style.display).toBe('none');
    expect(document.querySelectorAll('#dead-air-preview .dead-air-preview-gap')).toHaveLength(0);

    // A hidden Apply must not fire after the review was dismissed.
    document.getElementById('dead-air-apply-btn').click();
    await flushAsync();
    expect(document.getElementById('multi-trim-enable').checked).toBe(false);
  });

  test('a fully audible clip says no dead air, not no usable audio', async () => {
    await loadTrimForDeadAir();
    window.clipSend.detectDeadAir.mockResolvedValue({
      success: true,
      result: {
        segments: [],
        gaps: [],
        removedSec: 0,
        hasSilence: false,
        allSilent: false
      }
    });

    document.getElementById('remove-dead-air-btn').click();
    await flushAsync();

    expect(document.querySelector('.toast').textContent).toContain('No dead air found.');
    expect(document.getElementById('multi-trim-enable').checked).toBe(false);
  });

  test('Remove Dead Air locks Tighten while it scans', async () => {
    await loadTrimForDeadAir();
    let resolveDetection;
    window.clipSend.detectDeadAir.mockReturnValue(new Promise((resolve) => {
      resolveDetection = resolve;
    }));

    const tighten = document.getElementById('tighten-btn');
    const deadAir = document.getElementById('remove-dead-air-btn');
    deadAir.click();
    await flushAsync();

    // The active button stays enabled as Cancel; the other scan is locked.
    expect(deadAir.disabled).toBe(false);
    expect(deadAir.textContent).toBe('Finding gaps...');
    expect(tighten.disabled).toBe(true);
    resolveDetection({
      success: true,
      result: { segments: [], gaps: [], allSilent: false }
    });
    await flushAsync();
    expect(tighten.disabled).toBe(false);
    expect(deadAir.textContent).toBe('Remove Dead Air');
  });

  test('Tighten and Remove Dead Air cannot run at the same time', async () => {
    await loadTrimForDeadAir();
    let resolveTighten;
    window.clipSend.detectSilence.mockReturnValue(new Promise((resolve) => {
      resolveTighten = resolve;
    }));

    const tighten = document.getElementById('tighten-btn');
    const deadAir = document.getElementById('remove-dead-air-btn');
    tighten.click();
    await flushAsync();

    expect(tighten.disabled).toBe(false);
    expect(tighten.textContent).toBe('Tightening...');
    expect(deadAir.disabled).toBe(true);
    expect(window.clipSend.detectSilence).toHaveBeenCalledWith(
      'dead-air-source.mp4',
      0,
      10,
      expect.objectContaining({
        audioStartSec: 0,
        audioDurationSec: 10,
        preset: 'natural',
        paddingSec: 0.08,
        scanId: expect.any(String)
      })
    );
    deadAir.click();
    expect(window.clipSend.detectDeadAir).not.toHaveBeenCalled();

    resolveTighten({ success: true, bounds: { hasSilence: false } });
    await flushAsync();
    expect(tighten.disabled).toBe(false);
    expect(deadAir.disabled).toBe(false);
  });

  test('a dead-air result is discarded when the format changes mid-scan', async () => {
    await loadTrimForDeadAir();
    let resolveDetection;
    window.clipSend.detectDeadAir.mockReturnValue(new Promise((resolve) => {
      resolveDetection = resolve;
    }));

    const button = document.getElementById('remove-dead-air-btn');
    const format = document.getElementById('format-select');
    button.click();
    await flushAsync();
    // The active scan button is the Cancel affordance, not disabled mid-run.
    expect(button.disabled).toBe(false);

    format.value = 'gif';
    format.dispatchEvent(new window.Event('change', { bubbles: true }));
    resolveDetection({
      success: true,
      result: {
        segments: [{ startSec: 2, endSec: 5 }],
        gaps: [{ startSec: 5, endSec: 8 }],
        removedSec: 3,
        hasSilence: true,
        allSilent: false
      }
    });
    await flushAsync();

    expect(document.getElementById('multi-trim-enable').checked).toBe(false);
    expect(document.getElementById('trim-segment-indicator').style.display).toBe('none');
    expect(button.disabled).toBe(true);
  });

  test('Remove Dead Air scan shows progress and cancels from its button', async () => {
    await loadTrimForDeadAir();
    let resolveDetection;
    window.clipSend.detectDeadAir.mockReturnValue(new Promise((resolve) => {
      resolveDetection = resolve;
    }));

    const tighten = document.getElementById('tighten-btn');
    const deadAir = document.getElementById('remove-dead-air-btn');
    deadAir.click();
    await flushAsync();

    const options = window.clipSend.detectDeadAir.mock.calls.at(-1)[3];
    expect(typeof options.scanId).toBe('string');
    scanProgressHandler({ scanId: options.scanId, percent: 42 });
    expect(deadAir.textContent).toBe('Gaps 42%');
    scanProgressHandler({ scanId: 'some-other-scan', percent: 99 });
    expect(deadAir.textContent).toBe('Gaps 42%');

    deadAir.click();
    await flushAsync();
    expect(window.clipSend.cancelScan).toHaveBeenCalledWith(options.scanId);
    expect(deadAir.textContent).toBe('Cancelling...');
    expect(deadAir.disabled).toBe(true);

    resolveDetection({ success: false, cancelled: true });
    await flushAsync();
    expect(deadAir.textContent).toBe('Remove Dead Air');
    expect(deadAir.disabled).toBe(false);
    expect(tighten.disabled).toBe(false);
  });

  test('Tighten scan reports progress on its button', async () => {
    await loadTrimForDeadAir();
    let resolveTighten;
    window.clipSend.detectSilence.mockReturnValue(new Promise((resolve) => {
      resolveTighten = resolve;
    }));

    const tighten = document.getElementById('tighten-btn');
    tighten.click();
    await flushAsync();

    const options = window.clipSend.detectSilence.mock.calls.at(-1)[3];
    scanProgressHandler({ scanId: options.scanId, percent: 50 });
    expect(tighten.textContent).toBe('Tighten 50%');

    resolveTighten({ success: true, bounds: { hasSilence: false } });
    await flushAsync();
    expect(tighten.textContent).toBe('Tighten');
  });

  test('waveform loading shows progress and can be cancelled from the overlay', async () => {
    let resolveWaveform;
    window.clipSend.getWaveformData = jest.fn(() => new Promise((resolve) => {
      resolveWaveform = resolve;
    }));
    await loadTrimForDeadAir();

    const overlay = document.getElementById('waveform-loading-overlay');
    const cancelBtn = document.getElementById('waveform-cancel-btn');
    const loadingText = document.getElementById('waveform-loading-text');
    expect(overlay.style.display).toBe('flex');
    const options = window.clipSend.getWaveformData.mock.calls.at(-1)[2];
    expect(typeof options.scanId).toBe('string');
    expect(options.durationSec).toBe(10);

    scanProgressHandler({ scanId: options.scanId, percent: 35 });
    expect(loadingText.textContent).toBe('Extracting waveform... 35%');
    cancelBtn.click();
    await flushAsync();
    expect(window.clipSend.cancelScan).toHaveBeenCalledWith(options.scanId);
    expect(loadingText.textContent).toBe('Cancelling...');
    expect(cancelBtn.disabled).toBe(true);

    resolveWaveform(null);
    await flushAsync();
    expect(overlay.style.display).toBe('none');
    expect(loadingText.textContent).toBe('Extracting waveform...');
    expect(cancelBtn.disabled).toBe(false);
  });

  test('onboarding tour renders from Settings replay and completes once', () => {
    const modal = document.getElementById('onboarding-modal');
    const replay = document.getElementById('replay-onboarding-btn');
    expect(modal).toBeTruthy();
    expect(replay).toBeTruthy();

    // Replay opens the tour even though the first-run flag is already seen.
    replay.click();
    expect(modal.style.display).toBe('flex');
    expect(document.getElementById('onboarding-title').textContent.length).toBeGreaterThan(0);
    // First step is rendered: a visual + one dot per step (6 steps).
    expect(document.querySelector('#onboarding-visual svg')).toBeTruthy();
    expect(document.querySelectorAll('#onboarding-dots .onboarding-dot').length).toBe(6);

    // Paging forward through all 6 steps closes the tour and marks it seen.
    const next = document.getElementById('onboarding-next-btn');
    for (let i = 0; i < 6; i++) next.click();
    expect(modal.style.display).toBe('none');
    expect(window.clipSend.setSetting).toHaveBeenCalledWith('hasSeenOnboarding', true);
  });

  test('shortcuts modal opens via the ? key and help button, highlights the active mode, and closes', () => {
    const modal = document.getElementById('shortcuts-modal');
    const helpBtn = document.getElementById('help-btn');
    expect(modal).toBeTruthy();
    expect(helpBtn).toBeTruthy();

    // ? opens it (Trim is the default mode -> Trim section highlighted)
    document.body.dispatchEvent(new window.KeyboardEvent('keydown', { shiftKey: true, code: 'Slash', bubbles: true }));
    expect(modal.style.display).toBe('flex');
    expect(document.getElementById('shortcuts-trim-section').classList.contains('active')).toBe(true);
    expect(document.getElementById('shortcuts-merge-section').classList.contains('active')).toBe(false);

    // Close via the close button (idempotent across accumulated listeners)
    document.getElementById('close-shortcuts-btn').click();
    expect(modal.style.display).toBe('none');

    // The title-bar help button reopens it
    helpBtn.click();
    expect(modal.style.display).toBe('flex');

    // In Merge mode, the Merge section gets highlighted
    document.getElementById('mode-merge-btn').click();
    document.getElementById('close-shortcuts-btn').click();
    document.body.dispatchEvent(new window.KeyboardEvent('keydown', { shiftKey: true, code: 'Slash', bubbles: true }));
    expect(modal.style.display).toBe('flex');
    expect(document.getElementById('shortcuts-merge-section').classList.contains('active')).toBe(true);
    expect(document.getElementById('shortcuts-trim-section').classList.contains('active')).toBe(false);
  });

  test('crop preset pills exist and track the active preset', () => {
    // Scoped to the crop group: the watermark position pills deliberately
    // reuse the same pill class so the two controls look identical.
    const pills = document.querySelectorAll('#crop-preset-pills .crop-preset-pill');
    expect(pills.length).toBe(5);
    expect(document.getElementById('crop-recenter-btn')).toBeTruthy();
    // Free is active by default
    expect(document.querySelector('.crop-preset-pill[data-preset="none"]').getAttribute('aria-pressed')).toBe('true');
    // Clicking a preset marks it active without throwing (no video loaded)
    document.querySelector('.crop-preset-pill[data-preset="9:16"]').click();
    expect(document.querySelector('.crop-preset-pill[data-preset="9:16"]').getAttribute('aria-pressed')).toBe('true');
    expect(document.querySelector('.crop-preset-pill[data-preset="none"]').getAttribute('aria-pressed')).toBe('false');
  });

  test('the watermark panel and Open Recent are wired into the sidebar', () => {
    const panel = document.getElementById('watermark-panel');
    expect(panel).toBeTruthy();
    // It joins the same accordion as Audio Settings and Cropping.
    expect(panel.classList.contains('collapsible')).toBe(true);
    expect(panel.classList.contains('collapsed')).toBe(true);
    expect(document.getElementById('watermark-choose-btn')).toBeTruthy();
    expect(document.getElementById('watermark-remove-btn')).toBeTruthy();
    expect(document.getElementById('watermark-text-input').getAttribute('maxlength')).toBe('40');
    expect(document.getElementById('watermark-text-btn').disabled).toBe(true);
    expect(document.getElementById('watermark-size').value).toBe('15');
    expect(document.getElementById('watermark-opacity').value).toBe('85');

    // Four corner pills, bottom right on by default. They deliberately reuse
    // the crop pill class so both controls look identical.
    expect(document.querySelectorAll('#watermark-position-pills .crop-preset-pill').length).toBe(4);
    expect(document.querySelector('#watermark-position-pills [data-position="br"]').getAttribute('aria-pressed')).toBe('true');
    // With no watermark set, clicking a corner is a no-op rather than a crash.
    document.querySelector('#watermark-position-pills [data-position="tl"]').click();
    expect(document.querySelector('#watermark-position-pills [data-position="br"]').getAttribute('aria-pressed')).toBe('true');

    expect(document.getElementById('watermark-preview')).toBeTruthy();
    expect(document.getElementById('watermark-preview-merge')).toBeTruthy();

    const recentBtn = document.getElementById('recent-files-btn');
    expect(recentBtn).toBeTruthy();
    expect(recentBtn.getAttribute('aria-haspopup')).toBe('menu');

    // Layout lock-in. The panel used to put four two-word labels in one
    // wrapping row (~54px each), which wrapped every label mid-phrase, and it
    // borrowed the transport bar's 60px .volume-slider for a settings column.
    // These assertions pin the structure the visual harness was used to check.
    const positions = document.getElementById('watermark-position-pills');
    expect(positions.classList.contains('watermark-positions')).toBe(true);
    expect(positions.parentElement.classList.contains('watermark-field')).toBe(true);
    // The sliders own their class so the transport-bar sizing cannot leak in.
    [document.getElementById('watermark-size'), document.getElementById('watermark-opacity')].forEach(slider => {
      expect(slider.classList.contains('watermark-slider')).toBe(true);
      expect(slider.classList.contains('volume-slider')).toBe(false);
      expect(slider.parentElement.classList.contains('watermark-field')).toBe(true);
      expect(slider.previousElementSibling.classList.contains('watermark-slider-head')).toBe(true);
    });
    // The picked image is one contained chip, and its icons are inline SVG:
    // the MDL2 codepoints originally used here were unverified and rendered as
    // tofu boxes in the visual check.
    const chip = document.querySelector('.watermark-file-row');
    expect(chip).toBeTruthy();
    expect(chip.querySelector('svg.watermark-file-icon')).toBeTruthy();
    expect(chip.contains(document.getElementById('watermark-file-name'))).toBe(true);
    const removeBtn = document.getElementById('watermark-remove-btn');
    expect(removeBtn.classList.contains('watermark-remove')).toBe(true);
    expect(removeBtn.querySelector('svg')).toBeTruthy();

    // Both transports carry a speed control (Trim and Merge).
    expect(document.querySelectorAll('select.speed-select').length).toBe(2);

    // The restore prompt exists with both choices, hidden until a saved merge.
    const restoreModal = document.getElementById('restore-merge-modal');
    expect(restoreModal).toBeTruthy();
    expect(restoreModal.style.display).toBe('none');
    expect(document.getElementById('restore-merge-yes-btn').textContent).toBe('Restore');
    expect(document.getElementById('restore-merge-fresh-btn').textContent).toBe('Start Fresh');
  });

  test('a merge edit autosaves the clip list and trims to main', async () => {
    await loadMergeClips();
    await new Promise(resolve => setTimeout(resolve, 650));

    expect(window.clipSend.saveMergeSession).toHaveBeenCalled();
    const calls = window.clipSend.saveMergeSession.mock.calls;
    const saved = calls[calls.length - 1][0];
    expect(saved.clips.map(clip => clip.filePath)).toEqual(['C:\\replay-a.mp4', 'C:\\replay-b.mp4']);
    expect(saved.clips[0].trimIn).toBe(0);
    expect(saved.clips[0].trimOut).toBe(60);
    expect(saved.exportSettings.format).toBe('mp4');

    // Removing every clip clears the saved session instead of storing an empty one.
    // Earlier tests also call clearMergeSession, so reset it or this passes
    // without proving anything. Click the live list each time: a click
    // re-renders it, and a button captured before that still holds its old
    // index, so it would remove nothing and leave a clip behind.
    window.clipSend.clearMergeSession.mockClear();
    for (let i = 0; i < 10 && document.querySelector('.merge-clip-remove'); i++) {
      document.querySelector('.merge-clip-remove').click();
    }
    expect(document.querySelector('.merge-clip-remove')).toBeNull();
    await new Promise(resolve => setTimeout(resolve, 650));
    expect(window.clipSend.clearMergeSession).toHaveBeenCalled();
  });

  test('a typed handle becomes a text watermark and can be removed', () => {
    const fakeCtx = new Proxy({}, {
      get(target, prop) {
        if (prop === 'canvas') return target.canvas;
        if (prop === 'measureText') return (text) => ({ width: String(text).length * 60 });
        if (typeof prop === 'string' && !(prop in target)) target[prop] = () => {};
        return target[prop];
      },
      set(target, prop, value) {
        target[prop] = value;
        return true;
      }
    });
    const originalGetContext = window.HTMLCanvasElement.prototype.getContext;
    const originalToDataURL = window.HTMLCanvasElement.prototype.toDataURL;
    window.HTMLCanvasElement.prototype.getContext = () => fakeCtx;
    window.HTMLCanvasElement.prototype.toDataURL = () => 'data:image/png;base64,AAA';
    try {
      const input = document.getElementById('watermark-text-input');
      const btn = document.getElementById('watermark-text-btn');
      const name = document.getElementById('watermark-file-name');

      // Whitespace-only text never enables the button.
      input.value = '   ';
      input.dispatchEvent(new window.Event('input', { bubbles: true }));
      expect(btn.disabled).toBe(true);

      input.value = '  @clip_send  ';
      input.dispatchEvent(new window.Event('input', { bubbles: true }));
      expect(btn.disabled).toBe(false);
      btn.click();

      expect(document.getElementById('watermark-controls').style.display).toBe('');
      expect(name.textContent).toBe('@clip_send');
      expect(btn.textContent).toBe('Update Text');
      expect(document.getElementById('watermark-preview').getAttribute('src')).toContain('data:image/png');

      // Enter in the field updates the same watermark instead of adding a second.
      input.value = 'fresh handle';
      input.dispatchEvent(new window.Event('input', { bubbles: true }));
      input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      expect(name.textContent).toBe('fresh handle');

      document.getElementById('watermark-remove-btn').click();
      expect(document.getElementById('watermark-controls').style.display).toBe('none');
      expect(input.value).toBe('');
      expect(btn.disabled).toBe(true);
      expect(btn.textContent).toBe('Use Text');
    } finally {
      window.HTMLCanvasElement.prototype.getContext = originalGetContext;
      window.HTMLCanvasElement.prototype.toDataURL = originalToDataURL;
    }
  });

  test('sidebar collapsible panels act as an accordion (Cropping closes Audio Settings)', () => {
    const audioPanel = document.getElementById('audio-settings-panel');
    const cropPanel = document.getElementById('cropping-settings-panel');
    const silencePanel = document.getElementById('silence-settings-panel');
    const audioHeader = audioPanel.querySelector('.collapsible-header');
    const cropHeader = cropPanel.querySelector('.collapsible-header');

    // Initial state: Audio expanded; Cropping and Silence Analysis collapsed.
    expect(audioPanel.classList.contains('collapsed')).toBe(false);
    expect(cropPanel.classList.contains('collapsed')).toBe(true);
    expect(silencePanel.classList.contains('collapsed')).toBe(true);
    expect(silencePanel.querySelector(':scope > .panel-content').style.display).toBe('none');

    // Opening Cropping must collapse Audio so Export Settings stays visible.
    cropHeader.click();
    expect(cropPanel.classList.contains('collapsed')).toBe(false);
    expect(audioPanel.classList.contains('collapsed')).toBe(true);
    // Expanded content falls back to the stylesheet (inline display cleared);
    // collapsed content is hidden inline.
    expect(cropPanel.querySelector(':scope > .panel-content').style.display).toBe('');
    expect(audioPanel.querySelector(':scope > .panel-content').style.display).toBe('none');

    // Opening Audio again collapses Cropping.
    audioHeader.click();
    expect(audioPanel.classList.contains('collapsed')).toBe(false);
    expect(cropPanel.classList.contains('collapsed')).toBe(true);
  });

  test('merge compatibility warnings surface in the title-bar warnings badge', async () => {
    await loadMergeClips();
    window.clipSend.checkMergeCompat.mockResolvedValue({
      success: true,
      compatible: false,
      reason: 'Frame rate mismatch: clip 1 is 60fps, clip 2 is 120fps'
    });
    window.clipSend.startMerge.mockResolvedValue({
      success: true,
      filePath: 'C:\\merged.mp4',
      finalSizeMB: 4.2,
      strategy: 'concat_filter'
    });

    const warningBtn = document.getElementById('titlebar-warning-btn');
    const countEl = document.getElementById('titlebar-warning-count');
    expect(warningBtn.style.display).toBe('none');

    document.getElementById('export-merged-btn').click();
    await flushAsync();

    // Merge warnings go to the same title-bar warnings section as trim plan
    // warnings: badge + modal content (the sidebar box was removed).
    expect(warningBtn.style.display).not.toBe('none');
    expect(countEl.textContent).toBe('1');
    expect(document.getElementById('warnings-modal-content').textContent).toContain('merge will re-encode');
    expect(document.getElementById('warnings-modal-content').textContent).toContain('Frame rate mismatch');

    // Switching to Trim hides merge warnings (no stale badge across modes).
    document.getElementById('mode-trim-btn').click();
    expect(warningBtn.style.display).toBe('none');
  });

  test('failed merge surfaces through the in-app error modal (no blocking alert)', async () => {
    const modal = document.getElementById('error-modal');
    expect(modal).toBeTruthy();

    await loadMergeClips();
    window.clipSend.checkMergeCompat.mockResolvedValue({ success: true, compatible: true });
    window.clipSend.startMerge.mockResolvedValue({
      success: false,
      error: 'boom',
      details: 'ffmpeg tail'
    });

    document.getElementById('export-merged-btn').click();
    await flushAsync();

    // The failure must render in the app's own modal, with the raw ffmpeg
    // tail available under "Technical details", never a native alert.
    expect(modal.style.display).toBe('flex');
    expect(document.getElementById('error-modal-title').textContent).toBe('Merge failed');
    expect(document.getElementById('error-modal-message').textContent).toBe('boom');
    expect(document.getElementById('error-modal-details').style.display).toBe('block');
    expect(document.getElementById('error-modal-details-text').textContent).toBe('ffmpeg tail');

    // OK dismisses it and the export button re-enables.
    document.getElementById('error-modal-ok-btn').click();
    expect(modal.style.display).toBe('none');
    expect(document.getElementById('export-merged-btn').disabled).toBe(false);
  });

  test('merge estimate row exists and hides with no clips', async () => {
    document.getElementById('mode-merge-btn').click();
    const estimate = document.getElementById('merge-estimate');
    expect(estimate).toBeTruthy();
    expect(estimate.style.display).toBe('none');
  });

  // The format-change handler used to hide the custom-size input on every
  // format change, even while the Custom preset was still the selected one,
  // so the field disappeared and the size could not be edited.
  test('changing format keeps the custom size input while Custom is selected', () => {
    const preset = document.getElementById('preset-select');
    const format = document.getElementById('format-select');
    const container = document.getElementById('custom-size-input-container');

    preset.value = 'custom-size';
    preset.dispatchEvent(new window.Event('change', { bubbles: true }));
    expect(container.style.display).toBe('block');

    format.value = 'webm';
    format.dispatchEvent(new window.Event('change', { bubbles: true }));
    expect(container.style.display).toBe('block');

    preset.value = 'discord-free';
    preset.dispatchEvent(new window.Event('change', { bubbles: true }));
    expect(container.style.display).toBe('none');
  });

  // A merged GIF runs through the palette encoder, which has no size loop. The
  // shared preset dropdown must not promise a cap that export will not chase,
  // and the renderer must not send one.
  test('merge GIF disables the size target and exports without one', async () => {
    await loadMergeClips();
    const format = document.getElementById('format-select');
    format.value = 'gif';
    format.dispatchEvent(new window.Event('change', { bubbles: true }));

    expect(document.getElementById('preset-select').disabled).toBe(true);
    // The explanation is visible, not just a title on a hidden native select.
    expect(document.getElementById('merge-estimate').style.display).toBe('flex');
    expect(document.getElementById('merge-estimate-label').textContent).toBe('Merged GIF:');
    expect(document.getElementById('merge-estimate-value').textContent).toBe('no size target');

    window.clipSend.checkMergeCompat.mockResolvedValue({ success: true, compatible: true });
    window.clipSend.startMerge.mockResolvedValue({
      success: true,
      filePath: 'C:\\merged.gif',
      finalSizeMB: 1.2,
      strategy: 'concat_demuxer + GIF convert'
    });
    document.getElementById('export-merged-btn').click();
    await flushAsync();

    const options = window.clipSend.startMerge.mock.calls.pop()[3];
    expect(options.format).toBe('gif');
    expect(options.targetSizeMB).toBeNull();

    const dragTarget = document.getElementById('export-drag-target');
    expect(dragTarget.draggable).toBe(true);
    dragTarget.dispatchEvent(new window.Event('dragstart', { bubbles: true, cancelable: true }));
    expect(window.clipSend.startFileDrag).toHaveBeenCalledWith('C:\\merged.gif');

    document.getElementById('close-export-btn').click();
    expect(dragTarget.draggable).toBe(false);
  });

  test('export panel deletes the export only after an inline confirmation', async () => {
    await loadMergeClips();
    window.clipSend.checkMergeCompat.mockResolvedValue({ success: true, compatible: true });
    window.clipSend.startMerge.mockResolvedValue({
      success: true,
      filePath: 'C:\\Exports\\clip.mp4',
      finalSizeMB: 2.5,
      strategy: 'concat_demuxer'
    });
    window.clipSend.deleteExportedFile.mockResolvedValue({ success: true });

    document.getElementById('export-merged-btn').click();
    await flushAsync();

    const deleteBtn = document.getElementById('export-delete-btn');
    const confirm = document.getElementById('export-delete-confirm');
    expect(confirm.style.display).toBe('none');

    // First press only asks, and the question names the file and its folder.
    deleteBtn.click();
    expect(confirm.style.display).toBe('flex');
    expect(document.getElementById('export-delete-name').textContent).toBe('clip.mp4');
    expect(document.getElementById('export-delete-folder').textContent).toBe('in C:\\Exports');
    expect(window.clipSend.deleteExportedFile).not.toHaveBeenCalled();

    document.getElementById('export-delete-confirm-btn').click();
    await flushAsync();

    expect(window.clipSend.deleteExportedFile).toHaveBeenCalledWith('C:\\Exports\\clip.mp4');
    // The panel says the file is gone and stops offering actions that would fail.
    expect(deleteBtn.style.display).toBe('none');
    expect(document.getElementById('export-open-folder-btn').disabled).toBe(true);
    expect(document.getElementById('export-drag-target').draggable).toBe(false);
    expect(document.getElementById('export-delete-status').textContent)
      .toBe('Deleted clip.mp4 from C:\\Exports.');

    document.getElementById('close-export-btn').click();
  });

  test('a locked export stays put and the panel shows the reason', async () => {
    await loadMergeClips();
    window.clipSend.checkMergeCompat.mockResolvedValue({ success: true, compatible: true });
    window.clipSend.startMerge.mockResolvedValue({
      success: true,
      filePath: 'C:\\Exports\\locked.mp4',
      finalSizeMB: 2.5,
      strategy: 'concat_demuxer'
    });
    window.clipSend.deleteExportedFile.mockResolvedValue({
      success: false,
      error: 'The file is open in another app. Close it, then try again.'
    });

    document.getElementById('export-merged-btn').click();
    await flushAsync();

    document.getElementById('export-delete-btn').click();
    document.getElementById('export-delete-confirm-btn').click();
    await flushAsync();

    const deleteBtn = document.getElementById('export-delete-btn');
    const status = document.getElementById('export-delete-status');
    // Not deleted: the button stays, the other actions stay usable, and the
    // reason is on screen instead of a silent no-op.
    expect(deleteBtn.style.display).toBe('');
    expect(deleteBtn.disabled).toBe(false);
    expect(document.getElementById('export-open-folder-btn').disabled).toBe(false);
    expect(status.style.display).toBe('block');
    expect(status.textContent).toContain('Could not delete locked.mp4');
    expect(status.textContent).toContain('The file is open in another app.');

    document.getElementById('close-export-btn').click();
  });

  test('removing the last merge clip restores the styled empty timeline', async () => {
    await loadMergeClips();
    while (document.querySelector('.merge-clip-remove')) {
      document.querySelector('.merge-clip-remove').click();
      await flushAsync();
    }
    const empty = document.getElementById('merge-empty-timeline');
    expect(empty).toBeTruthy();
    expect(empty.getAttribute('style')).toBeNull();
    expect(empty.style.border).toBe('');
    expect(empty.style.borderRadius).toBe('');
    expect(empty.textContent.trim()).toBe('Timeline will appear here');
  });

  test('merge sidebar no longer forces full height so export settings stay visible', () => {
    document.getElementById('mode-merge-btn').click();
    const mergeSidebar = document.getElementById('merge-sidebar');
    // height:100% removed from markup and flex:1 no longer forced on switch
    expect(mergeSidebar.style.height).toBe('');
    expect(mergeSidebar.style.flex).toBe('');
    // The shared export panel follows the merge sidebar in the DOM flow
    const formatPanel = document.getElementById('format-select').closest('.panel');
    const sidebarContent = document.querySelector('.sidebar-content');
    const children = [...sidebarContent.children];
    expect(children.indexOf(formatPanel)).toBeGreaterThan(children.indexOf(mergeSidebar));
  });

  // Merge timeline block gestures: a plain click must seek to the exact
  // position clicked (not drag the clip around), and a drag past a small
  // threshold reorders. This replaced the old native HTML5 drag on the whole
  // block, which hijacked simple clicks and only jumped to the clip start.
  function flushAsync() {
    return new Promise(resolve => setTimeout(resolve, 0));
  }

  function pointerEvent(type, clientX, pointerId = 1) {
    const ev = new window.Event(type, { bubbles: true, cancelable: true });
    ev.clientX = clientX;
    ev.clientY = 30;
    ev.button = 0;
    ev.pointerId = pointerId;
    return ev;
  }

  /**
   * Load clips through the mocked bridge so merge blocks render. Defaults to
   * two 1080p clips; pass a clips array to exercise other source sizes.
   */
  async function loadMergeClips(clips) {
    window.clipSend.openMultipleFiles.mockResolvedValue({
      success: true,
      clips: clips || [
        { filePath: 'C:\\replay-a.mp4', thumbnailPath: '', mediaInfo: { duration: 60, width: 1920, height: 1080 } },
        { filePath: 'C:\\replay-b.mp4', thumbnailPath: '', mediaInfo: { duration: 30, width: 1920, height: 1080 } }
      ]
    });
    document.getElementById('mode-merge-btn').click();
    document.getElementById('add-clips-btn').click();
    await flushAsync();

    // Simulate layout geometry (jsdom computes none): strip at origin, 12px
    // padding-left, 200px blocks with a 6px gap.
    const strip = document.getElementById('merge-timeline-strip');
    Object.defineProperty(strip, 'getBoundingClientRect', {
      value: () => ({ left: 0, top: 0, right: 430, bottom: 60, width: 430, height: 60 }),
      configurable: true
    });
    Object.defineProperty(strip, 'scrollLeft', { value: 0, configurable: true });
    Object.defineProperty(strip, 'scrollWidth', { value: 430, configurable: true });
    strip.querySelectorAll('.merge-timeline-block').forEach((b, i) => {
      Object.defineProperty(b, 'offsetLeft', { value: 12 + i * 206, configurable: true });
      Object.defineProperty(b, 'offsetWidth', { value: 200, configurable: true });
    });
    return strip;
  }

  test('removing a merge clip during a merge export stays undoable', async () => {
    await loadMergeClips();
    window.clipSend.checkMergeCompat.mockResolvedValue({ success: true, compatible: true });
    let resolveMerge;
    window.clipSend.startMerge = jest.fn(() => new Promise((resolve) => {
      resolveMerge = resolve;
    }));

    document.getElementById('export-merged-btn').click();
    await flushAsync();
    expect(window.clipSend.startMerge).toHaveBeenCalled();
    expect(document.querySelectorAll('.merge-clip-remove').length).toBe(2);

    document.querySelector('.merge-clip-remove').click();
    await flushAsync();
    expect(document.querySelectorAll('.merge-clip-remove').length).toBe(1);

    document.dispatchEvent(new window.KeyboardEvent('keydown', {
      key: 'z', code: 'KeyZ', ctrlKey: true, bubbles: true
    }));
    await flushAsync();
    expect(document.querySelectorAll('.merge-clip-remove').length).toBe(2);

    resolveMerge({ success: false, error: 'stop' });
    await flushAsync();
  });

  test('merge blocks: a plain click seeks to the exact position clicked', async () => {
    await loadMergeClips();
    const strip = document.getElementById('merge-timeline-strip');
    const blocks = strip.querySelectorAll('.merge-timeline-block');
    expect(blocks.length).toBe(2);

    // Click block 2 (starts at global 60s) halfway in -> seek to 75s
    // (60s + half of the 30s clip).
    const clickX = 218 + 100;
    blocks[1].dispatchEvent(pointerEvent('pointerdown', clickX));
    window.dispatchEvent(pointerEvent('pointerup', clickX));

    expect(document.getElementById('merge-timecode').textContent).toBe('01:15 / 01:30');
    expect(document.getElementById('merge-clip-indicator').textContent).toBe('Clip 2 / 2');
    expect(blocks[1].classList.contains('active-clip')).toBe(true);
    expect(blocks[0].classList.contains('active-clip')).toBe(false);
  });

  test('merge blocks: dragging past the threshold reorders instead of seeking', async () => {
    await loadMergeClips();
    const strip = document.getElementById('merge-timeline-strip');
    let blocks = strip.querySelectorAll('.merge-timeline-block');

    // Press block 1, move well past the 6px threshold, release after block 2.
    blocks[0].dispatchEvent(pointerEvent('pointerdown', 12 + 100));
    window.dispatchEvent(pointerEvent('pointermove', 12 + 100 + 40));
    expect(blocks[0].classList.contains('dragging')).toBe(true);
    window.dispatchEvent(pointerEvent('pointerup', 430));
    await flushAsync();

    blocks = strip.querySelectorAll('.merge-timeline-block');
    const labels = [...blocks].map(b => b.querySelector('.merge-timeline-duration').textContent);
    // 30s clip first, 60s clip second: the reorder happened, not a seek.
    expect(labels[0]).toBe('0:30');
    expect(labels[1]).toBe('1:00');
    // Ghost/caret state fully cleaned up after the gesture.
    blocks.forEach(b => {
      expect(b.classList.contains('dragging')).toBe(false);
      expect(b.classList.contains('drag-over-left')).toBe(false);
      expect(b.classList.contains('drag-over-right')).toBe(false);
    });
  });

  // --- Resolution list follows the clips being merged -----------------------
  // Reported: merging 1440p clips offered only 720p/480p. The shared dropdown
  // was never rebuilt for merge clips, so it kept whatever Trim mode last
  // loaded, and a 1080p source's tier list is exactly 720p/480p (tiers key off
  // the short edge and skip anything at or above it).
  // Tiers track the source aspect: 480p of a 16:9 1440p (or 1080p) source is
  // 854x480, the nearest even pixel to the exact 853.33 fit.
  const mergeClip = (name, duration, width, height) => ({
    filePath: name + '.mp4',
    thumbnailPath: '',
    mediaInfo: { duration, width, height }
  });

  const optionValues = () =>
    [...document.getElementById('resolution-select').options].map(o => o.value);

  /** What loadTrimFileFromResult leaves behind for a 1920x1080 source. */
  function staleListFrom1080p() {
    const select = document.getElementById('resolution-select');
    select.innerHTML = '';
    const add = (value, label) => {
      const opt = document.createElement('option');
      opt.value = value;
      opt.textContent = label;
      select.appendChild(opt);
    };
    add('native', 'Native (1920x1080)');
    add('1280x720', '720p (1280x720)');
    add('854x480', '480p (854x480)');
    select.value = 'native';
    return select;
  }

  test('merge mode rebuilds the resolution list from the first clip', async () => {
    const select = staleListFrom1080p();
    expect(optionValues()).toEqual(['native', '1280x720', '854x480']);

    await loadMergeClips([mergeClip('a', 60, 2560, 1440), mergeClip('b', 30, 2560, 1440)]);

    expect(optionValues()).toEqual(['native', '1920x1080', '1280x720', '854x480']);
    expect([...select.options].map(o => o.textContent)[0]).toBe('Native (2560x1440)');
    expect(select.value).toBe('native');
  });

  test('a deliberate resolution pick survives an unrelated clip update', async () => {
    await loadMergeClips([mergeClip('a', 60, 2560, 1440)]);
    const select = document.getElementById('resolution-select');
    select.value = '1280x720';
    select.dispatchEvent(new window.Event('change', { bubbles: true }));
    expect(select.value).toBe('1280x720');

    // The new clip rebuilds an identical list, so the choice has to still be
    // there rather than snapping back to Native.
    window.clipSend.openMultipleFiles.mockResolvedValue({
      success: true,
      clips: [mergeClip('b', 30, 2560, 1440)]
    });
    document.getElementById('add-clips-btn').click();
    await flushAsync();

    expect(select.value).toBe('1280x720');
    expect(optionValues()).toEqual(['native', '1920x1080', '1280x720', '854x480']);
  });

  test('the first clip sets the native size, so reordering rebuilds the tiers', async () => {
    // 1440p first, 1080p second: the merge normalizes both clips to 1440p.
    await loadMergeClips([mergeClip('a', 60, 2560, 1440), mergeClip('b', 30, 1920, 1080)]);
    const select = document.getElementById('resolution-select');
    expect(optionValues()).toEqual(['native', '1920x1080', '1280x720', '854x480']);

    select.value = '1920x1080';
    select.dispatchEvent(new window.Event('change', { bubbles: true }));

    // Drag the 1080p clip to the front. It becomes the merge's native size, so
    // a 1080p tier would only restate Native and the option goes away.
    const strip = document.getElementById('merge-timeline-strip');
    const blocks = strip.querySelectorAll('.merge-timeline-block');
    blocks[0].dispatchEvent(pointerEvent('pointerdown', 12 + 100));
    window.dispatchEvent(pointerEvent('pointermove', 12 + 100 + 40));
    window.dispatchEvent(pointerEvent('pointerup', 430));
    await flushAsync();

    expect(optionValues()).toEqual(['native', '1280x720', '854x480']);
    expect(select.value).toBe('native');
  });

  test('a tier rounds the long edge to the nearest even pixel, keeping the aspect', async () => {
    await loadMergeClips([mergeClip('a', 60, 2560, 1440)]);
    const select = document.getElementById('resolution-select');
    const p480 = [...select.options].find(o => o.value === '854x480');
    expect(p480).toBeTruthy();
    expect(p480.textContent).toBe('480p (854x480)');
    // 2560 * 480 / 1440 is 853.33, so 854 is the closest even pixel. The old
    // round-then-step-down-to-even gave 852, which is wider than 16:9.
    const [w] = p480.value.split('x').map(Number);
    expect(w % 2).toBe(0);
    expect(Math.abs(w - (2560 * 480) / 1440)).toBeLessThan(1);
  });

  test('portrait sources get portrait tiers on the same rule', async () => {
    await loadMergeClips([mergeClip('a', 60, 1080, 1920)]);
    const select = document.getElementById('resolution-select');
    expect(select.options[0].textContent).toBe('Native (1080x1920)');
    expect(optionValues()).toEqual(['native', '720x1280', '480x854']);
    const [, h] = select.options[2].value.split('x').map(Number);
    expect(h % 2).toBe(0);
    expect(Math.abs(h - (1920 * 480) / 1080)).toBeLessThan(1);
  });

  test('Trim mode builds the same aspect-preserving tiers from the loaded file', async () => {
    // The tier math is shared, so this covers the other half of the rule: a
    // loaded file repopulates the list on its own aspect ratio, and a new file
    // resets the pick to Native.
    window.clipSend.openFile = jest.fn(async () => ({
      success: true,
      mediaInfo: {
        filePath: 'trim-source.mp4',
        width: 2560,
        height: 1440,
        duration: 120,
        frameRate: 30,
        videoDuration: 120,
        audioTracks: []
      }
    }));
    const select = document.getElementById('resolution-select');
    select.value = '1280x720';

    document.getElementById('open-file-btn').click();
    await flushAsync();

    expect(select.options[0].textContent).toBe('Native (2560x1440)');
    expect(optionValues()).toEqual(['native', '1920x1080', '1280x720', '854x480']);
    expect(select.value).toBe('native');
  });

  test('switching modes without a trim file leaves the merge list intact', async () => {
    await loadMergeClips([mergeClip('a', 60, 2560, 1440)]);
    expect(optionValues()).toEqual(['native', '1920x1080', '1280x720', '854x480']);

    document.getElementById('mode-trim-btn').click();
    expect(optionValues()).toEqual(['native', '1920x1080', '1280x720', '854x480']);

    document.getElementById('mode-merge-btn').click();
    expect(optionValues()).toEqual(['native', '1920x1080', '1280x720', '854x480']);
  });

  test('merge audio picker follows the active clip and exports the chosen track', async () => {
    const multiTrack = (name) => {
      const clip = mergeClip(name, 30, 1920, 1080);
      clip.mediaInfo.audioTracks = [
        { audioOrdinal: 0, codec: 'aac', channels: 2 },
        { audioOrdinal: 1, codec: 'aac', channels: 2 }
      ];
      return clip;
    };
    await loadMergeClips([multiTrack('mic-a'), multiTrack('mic-b')]);

    const select = document.getElementById('merge-audio-select');
    expect(select.disabled).toBe(false);
    expect(select.options).toHaveLength(2);
    expect(select.value).toBe('0');
    expect(document.getElementById('merge-audio-clip-label').textContent).toBe('Clip 1');

    select.value = '1';
    select.dispatchEvent(new window.Event('change', { bubbles: true }));
    await flushAsync();

    expect(select.value).toBe('1');
    expect(document.getElementById('merge-clip-list').textContent).toContain('Audio 2/2');

    window.clipSend.checkMergeCompat.mockResolvedValue({ success: true, compatible: true });
    window.clipSend.startMerge.mockResolvedValue({
      success: true,
      filePath: 'C:\\merged-audio.mp4',
      finalSizeMB: 10,
      strategy: 'concat_filter (per-clip audio)'
    });
    document.getElementById('export-merged-btn').click();
    await flushAsync();

    expect(window.clipSend.startMerge).toHaveBeenCalled();
    expect(window.clipSend.startMerge.mock.calls[0][2][0].audioOrdinal).toBe(1);
  });

  test('every multi-track clip row has an audio shortcut', async () => {
    const multiTrack = (name) => {
      const clip = mergeClip(name, 30, 1920, 1080);
      clip.mediaInfo.audioTracks = [
        { audioOrdinal: 0, codec: 'aac', channels: 2 },
        { audioOrdinal: 1, codec: 'aac', channels: 2 }
      ];
      return clip;
    };
    await loadMergeClips([multiTrack('row-a'), multiTrack('row-b')]);

    const badges = document.querySelectorAll('.merge-clip-audio');
    expect(badges).toHaveLength(2);
    badges[1].click();
    await flushAsync();

    expect(document.getElementById('merge-clip-indicator').textContent).toBe('Clip 2 / 2');
    expect(document.getElementById('merge-audio-clip-label').textContent).toBe('Clip 2');
    expect(document.getElementById('merge-audio-select').value).toBe('0');
  });

  test('returning to a clip with a missing audio preview retries it', async () => {
    const multiTrack = (name) => {
      const clip = mergeClip(name, 30, 1920, 1080);
      clip.mediaInfo.audioTracks = [
        { audioOrdinal: 0, codec: 'aac', channels: 2 },
        { audioOrdinal: 1, codec: 'aac', channels: 2 }
      ];
      return clip;
    };
    await loadMergeClips([multiTrack('retry-a'), multiTrack('retry-b')]);
    window.clipSend.generatePreviewRemux.mockResolvedValue({ success: false, error: 'no remux' });

    const select = document.getElementById('merge-audio-select');
    select.value = '1';
    select.dispatchEvent(new window.Event('change', { bubbles: true }));
    await flushAsync();
    expect(window.clipSend.generatePreviewRemux).toHaveBeenCalledTimes(1);

    document.querySelectorAll('.merge-clip-audio')[1].click();
    await flushAsync();
    document.querySelectorAll('.merge-clip-audio')[0].click();
    await flushAsync();

    expect(window.clipSend.generatePreviewRemux).toHaveBeenCalledTimes(2);
    expect(window.clipSend.generatePreviewRemux.mock.calls[1]).toEqual(['retry-a.mp4', 1]);
  });

  test('merge Remove Dead Air scans the selected audio track', async () => {
    const clip = mergeClip('dead-air', 30, 1920, 1080);
    clip.filePath = 'C:\\dead-air.mp4';
    clip.mediaInfo.filePath = 'C:\\dead-air.mp4';
    clip.mediaInfo.audioTracks = [
      { audioOrdinal: 0, codec: 'aac', channels: 2 },
      { audioOrdinal: 1, codec: 'aac', channels: 2 }
    ];
    await loadMergeClips([clip, mergeClip('dead-air-b', 30, 1920, 1080)]);

    const select = document.getElementById('merge-audio-select');
    select.value = '1';
    select.dispatchEvent(new window.Event('change', { bubbles: true }));
    await flushAsync();

    window.clipSend.detectDeadAir.mockResolvedValue({
      success: true,
      result: {
        segments: [{ startSec: 2, endSec: 5 }, { startSec: 7, endSec: 9 }],
        gaps: [{ startSec: 0, endSec: 2 }, { startSec: 5, endSec: 7 }, { startSec: 9, endSec: 10 }],
        removedSec: 4,
        hasSilence: true,
        allSilent: false
      }
    });
    document.getElementById('merge-remove-dead-air-btn').click();
    await flushAsync();

    expect(window.clipSend.detectDeadAir).toHaveBeenCalledWith(
      'C:\\dead-air.mp4',
      1,
      30,
      expect.objectContaining({ startSec: 0, endSec: 30 })
    );
  });

  test('one Windows open path goes to Trim, a batch goes to Merge', async () => {
    expect(typeof openFilesHandler).toBe('function');
    window.clipSend.openSpecificFile.mockResolvedValue({ success: false, error: 'not a video' });

    openFilesHandler(['C:\\incoming.mp4']);
    await flushAsync();
    expect(window.clipSend.openSpecificFile).toHaveBeenCalledWith('C:\\incoming.mp4');
    expect(document.getElementById('mode-trim-btn').classList.contains('active')).toBe(true);

    const clips = [mergeClip('batch-a', 10, 1920, 1080), mergeClip('batch-b', 10, 1920, 1080)];
    window.clipSend.openSpecificMultipleFiles.mockResolvedValue({ success: true, clips });
    openFilesHandler(['C:\\batch-a.mp4', 'C:\\batch-b.mp4']);
    await flushAsync();
    expect(window.clipSend.openSpecificMultipleFiles).toHaveBeenCalledWith(['C:\\batch-a.mp4', 'C:\\batch-b.mp4']);
    expect(document.getElementById('mode-merge-btn').classList.contains('active')).toBe(true);
    expect(document.getElementById('merge-clip-list').textContent).toContain('batch-a.mp4');
  });

  test('reopening a replaced recent file does not restore a stale trim', async () => {
    const videoPath = 'C:\\clips\\replaced.mp4';
    window.clipSend.getRecentFiles.mockResolvedValue([
      { path: videoPath, name: 'replaced.mp4', state: { trimIn: 1, trimOut: 9 } }
    ]);
    // The file at that path is not the one the trim was saved for: it now runs
    // five seconds, so a 1..9 trim is past its end.
    window.clipSend.openSpecificFile.mockResolvedValue({
      success: true,
      mediaInfo: {
        filePath: videoPath,
        width: 1280,
        height: 720,
        duration: 5,
        videoDuration: 5,
        frameRate: 30,
        audioTracks: []
      }
    });

    document.getElementById('recent-files-btn').click();
    await flushAsync();
    const row = document.querySelector('.recent-file-option');
    expect(row).toBeTruthy();
    row.click();
    await flushAsync();

    const video = document.getElementById('main-video');
    Object.defineProperty(video, 'duration', { value: 5, configurable: true });
    video.dispatchEvent(new window.Event('loadedmetadata'));
    await flushAsync();

    // The stale range was rejected, not clamped to 1..5.
    expect(document.getElementById('trim-in-display').textContent).toBe('00:00:00:00');
    expect(document.getElementById('trim-out-display').textContent).toBe('00:00:05:00');
  });

  test('overlapping Open With batches leave Add Clips enabled', async () => {
    document.getElementById('mode-merge-btn').click();
    const button = document.getElementById('add-clips-btn');
    let finishSecond;
    const secondBatch = new Promise((resolve) => { finishSecond = resolve; });

    window.clipSend.openSpecificMultipleFiles
      .mockResolvedValueOnce({
        success: true,
        clips: [mergeClip('first-a', 10, 1920, 1080), mergeClip('first-b', 10, 1920, 1080)]
      })
      .mockReturnValueOnce(secondBatch);

    // Two files per launch route to Merge, which is where the probe button lives.
    openFilesHandler(['C:\\first-a.mp4', 'C:\\first-b.mp4']);
    openFilesHandler(['C:\\second-a.mp4', 'C:\\second-b.mp4']);
    await flushAsync();
    // The first batch finished while the second is still probing.

    finishSecond({
      success: true,
      clips: [mergeClip('second-a.mp4', 10, 1920, 1080), mergeClip('second-b.mp4', 10, 1920, 1080)]
    });
    await flushAsync();
    await flushAsync();
    expect(window.clipSend.openSpecificMultipleFiles).toHaveBeenCalledTimes(2);

    // The race used to restore the state the second call saved, leaving the
    // button disabled for good.
    expect(button.disabled).toBe(false);
    expect(button.textContent).not.toBe('Probing...');
    expect(document.getElementById('merge-clip-list').textContent).toContain('second-a.mp4');
  });

  test('pasting a copied video file opens it', async () => {
    window.clipSend.openSpecificFile.mockResolvedValue({ success: false, error: 'not a video' });
    const event = new window.Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', {
      value: { files: [new window.File(['x'], 'pasted.mp4', { type: 'video/mp4' })], getData: () => '' }
    });

    document.dispatchEvent(event);
    await flushAsync();

    expect(window.clipSend.openSpecificFile).toHaveBeenCalledWith('C:\\file.mp4');
  });

  test('pasting an Explorer file-drop list falls back to the main-process reader', async () => {
    window.clipSend.openSpecificFile.mockClear();
    window.clipSend.openSpecificFile.mockResolvedValue({ success: false, error: 'not a video' });
    window.clipSend.readClipboardFiles.mockResolvedValue({
      success: true,
      filePaths: ['C:\\clips\\from-explorer.mp4']
    });
    const event = new window.Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', {
      value: { files: [], getData: () => '' }
    });

    document.dispatchEvent(event);
    await flushAsync();

    expect(window.clipSend.readClipboardFiles).toHaveBeenCalled();
    expect(window.clipSend.openSpecificFile).toHaveBeenCalledWith('C:\\clips\\from-explorer.mp4');
  });

  test('pasting a quoted Copy as path entry opens the video', async () => {
    window.clipSend.openSpecificFile.mockClear();
    window.clipSend.openSpecificFile.mockResolvedValue({ success: false, error: 'not a video' });
    const event = new window.Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', {
      value: { files: [], getData: () => '"C:\\clips\\game clip.mp4"' }
    });

    document.dispatchEvent(event);
    await flushAsync();

    expect(window.clipSend.openSpecificFile).toHaveBeenCalledWith('C:\\clips\\game clip.mp4');
  });

  test('all three modes switch, one at a time, and trim comes back clean', () => {
    const stage = (id) => document.getElementById(id);
    const shown = (id) => stage(id).style.display;

    const pairs = [
      ['mode-merge-btn', 'merge-stage', 'merge-sidebar'],
      ['mode-timelapse-btn', 'timelapse-stage', 'timelapse-sidebar'],
      ['mode-trim-btn', 'trim-stage', 'trim-sidebar'],
      ['mode-timelapse-btn', 'timelapse-stage', 'timelapse-sidebar'],
      ['mode-merge-btn', 'merge-stage', 'merge-sidebar'],
      ['mode-trim-btn', 'trim-stage', 'trim-sidebar']
    ];

    for (const [buttonId, stageId, sidebarId] of pairs) {
      document.getElementById(buttonId).click();

      // Exactly one button is active, and it is the one clicked.
      for (const id of ['mode-trim-btn', 'mode-merge-btn', 'mode-timelapse-btn']) {
        expect(document.getElementById(id).classList.contains('active')).toBe(id === buttonId);
      }
      // Exactly one stage and one sidebar are visible.
      for (const id of ['trim-stage', 'merge-stage', 'timelapse-stage']) {
        expect(shown(id) !== 'none').toBe(id === stageId);
      }
      for (const id of ['trim-sidebar', 'merge-sidebar', 'timelapse-sidebar']) {
        expect(shown(id) !== 'none').toBe(id === sidebarId);
      }
      // The shared Trim/Merge panels are hidden only in Timelapse.
      const shared = ['watermark-panel', 'silence-settings-panel', 'export-settings-panel'];
      for (const id of shared) {
        expect(shown(id) !== 'none').toBe(buttonId !== 'mode-timelapse-btn');
      }
    }
  });

  test('a single-audio MP4 previews the source itself, with no temp remux', async () => {
    await loadTrimForDeadAir();

    expect(window.clipSend.generatePreviewRemux).not.toHaveBeenCalled();
    expect(document.getElementById('main-video').src).toContain('dead-air-source.mp4');
  });

  test('a second audio track still remuxes, so the picker means something', async () => {
    window.clipSend.openFile = jest.fn(async () => ({
      success: true,
      mediaInfo: {
        filePath: 'two-tracks.mp4',
        width: 1280,
        height: 720,
        duration: 10,
        frameRate: 30,
        audioTracks: [
          { audioOrdinal: 0, codec: 'aac' },
          { audioOrdinal: 1, codec: 'aac' }
        ]
      }
    }));
    document.getElementById('open-file-btn').click();
    await flushAsync();

    expect(window.clipSend.generatePreviewRemux).toHaveBeenCalledWith('two-tracks.mp4', 0);
  });

  test('timelapse crops with its own instance of the crop UI and sends the rectangle', async () => {
    document.getElementById('mode-timelapse-btn').click();
    window.clipSend.openFile = jest.fn(async () => ({
      success: true,
      filePath: 'timelapse-source.mp4',
      mediaInfo: {
        filePath: 'timelapse-source.mp4',
        width: 1920,
        height: 1080,
        duration: 3600,
        frameRate: 30,
        audioTracks: [{ audioOrdinal: 0, codec: 'aac' }]
      }
    }));
    document.getElementById('timelapse-open-btn').click();
    await flushAsync();

    const video = document.getElementById('timelapse-video');
    Object.defineProperty(video, 'videoWidth', { value: 1920, configurable: true });
    Object.defineProperty(video, 'videoHeight', { value: 1080, configurable: true });
    Object.defineProperty(video, 'clientWidth', { value: 960, configurable: true });
    Object.defineProperty(video, 'clientHeight', { value: 540, configurable: true });
    video.dispatchEvent(new window.Event('loadedmetadata'));

    const enable = document.getElementById('tl-crop-enable');
    expect(enable.disabled).toBe(false);
    enable.checked = true;
    enable.dispatchEvent(new window.Event('change', { bubbles: true }));
    document.querySelector('#tl-crop-preset-pills [data-preset="1:1"]').click();

    // The overlay is positioned from the timelapse video (0.5 scale here).
    expect(document.getElementById('tl-crop-overlay-container').style.display).toBe('block');
    expect(document.getElementById('tl-crop-box').style.width).toBe('540px');
    // Trim's own crop is untouched: the two modes hold separate rectangles.
    expect(document.getElementById('crop-overlay-container').style.display).toBe('none');

    window.clipSend.startTimelapse = jest.fn(async () => null);
    document.getElementById('timelapse-start-btn').click();
    await flushAsync();

    expect(window.clipSend.startTimelapse).toHaveBeenCalledWith(expect.objectContaining({
      filePath: 'timelapse-source.mp4',
      crop: expect.objectContaining({ enable: true, x: 420, y: 0, w: 1080, h: 1080 })
    }));
  });

  test('Export Queue runs current Trim jobs in order and continues after a failure', async () => {
    await loadTrimForDeadAir();
    window.clipSend.getSetting.mockImplementation(async (key) => {
      if (key === 'hasSeenOnboarding') return true;
      if (key === 'defaultExportDirectory') return 'C:\\Exports';
      return false;
    });
    document.getElementById('setting-export-dir').value = 'C:\\Exports';
    document.dispatchEvent(new window.CustomEvent('exportdirchange'));
    expect(document.getElementById('batch-queue-destination').textContent).toBe('Jobs save to: C:\\Exports');
    document.querySelector('#batch-queue-panel .collapsible-header').click();
    await flushAsync();
    expect(document.getElementById('batch-queue-panel').classList.contains('collapsed')).toBe(false);
    expect(document.getElementById('batch-queue-destination').textContent).toBe('Jobs save to: C:\\Exports');

    const exportTargets = [];
    window.clipSend.calculatePlan = jest.fn(async ({ settings }) => ({
      success: true,
      plan: {
        outputFormat: settings.outputFormat || 'mp4', encoder: 'libx264', codec: 'h264',
        width: 1280, height: 720, targetSizeMB: settings.targetSizeMB,
        clipDuration: 10, estimatedSizeMB: 1
      }
    }));
    window.clipSend.startExport = jest.fn(async ({ settings }) => {
      exportTargets.push(settings.targetSizeMB);
      if (settings.targetSizeMB === 20) return { success: false, error: 'Encoder failed.' };
      return { success: true, filePath: `C:\\Exports\\clip-${settings.targetSizeMB}.mp4`, finalSizeMB: '1.0' };
    });

    expect(document.getElementById('batch-add-btn').disabled).toBe(false);
    document.getElementById('batch-add-btn').click();
    for (let i = 0; i < 20 && document.querySelectorAll('#batch-queue-list .batch-queue-item').length < 1; i++) {
      await flushAsync();
    }
    expect(document.querySelectorAll('#batch-queue-list .batch-queue-item')).toHaveLength(1);
    expect(document.querySelector('.batch-queue-item-label').textContent).toBe('dead-air-source.mp4 - MP4 - 20 MB');

    const preset = document.getElementById('preset-select');
    preset.value = 'discord-nitro-basic';
    preset.dispatchEvent(new window.Event('change', { bubbles: true }));
    document.getElementById('batch-add-btn').click();
    for (let i = 0; i < 20 && document.querySelectorAll('#batch-queue-list .batch-queue-item').length < 2; i++) {
      await flushAsync();
    }
    expect(document.querySelectorAll('#batch-queue-list .batch-queue-item')).toHaveLength(2);
    expect(document.getElementById('batch-start-btn').disabled).toBe(false);

    document.getElementById('batch-start-btn').click();
    for (let i = 0; i < 40 && document.getElementById('export-modal').style.display !== 'flex'; i++) {
      await flushAsync();
    }

    expect(exportTargets).toEqual([20, 50]);
    const rows = Array.from(document.querySelectorAll('#batch-queue-list .batch-queue-item'));
    expect(rows[0].classList.contains('failed')).toBe(true);
    expect(rows[0].querySelector('.batch-queue-item-status').textContent).toBe('Failed: Encoder failed.');
    expect(rows[1].classList.contains('done')).toBe(true);
    expect(rows[1].querySelector('.batch-queue-item-status').textContent).toBe('Done: clip-50.mp4');
    expect(document.querySelector('.toast-container').textContent).toContain('Queue finished: 1 exported, 1 failed.');
    expect(document.getElementById('export-saved-to').textContent).toContain('clip-50.mp4');

    expect(document.getElementById('batch-clear-btn').disabled).toBe(false);
    document.getElementById('batch-clear-btn').click();
    expect(document.querySelectorAll('#batch-queue-list .batch-queue-item')).toHaveLength(0);
    expect(document.getElementById('batch-queue-empty')).toBeTruthy();
  });

  test('Export Queue retries a CPU fallback and restarts cleanly after Cancel Current', async () => {
    await loadTrimForDeadAir();
    window.clipSend.getSetting.mockImplementation(async (key) => {
      if (key === 'hasSeenOnboarding') return true;
      if (key === 'defaultExportDirectory') return 'C:\\Exports';
      return false;
    });
    window.clipSend.calculatePlan = jest.fn(async ({ settings }) => ({
      success: true,
      plan: {
        outputFormat: settings.outputFormat || 'mp4', encoder: 'libx264', codec: 'h264',
        width: 1280, height: 720, targetSizeMB: settings.targetSizeMB,
        clipDuration: 10, estimatedSizeMB: 1
      }
    }));
    const exportCalls = [];
    let firstJobAttempts = 0;
    let releaseSecondJob = null;
    window.clipSend.startExport = jest.fn(async ({ settings }) => {
      exportCalls.push({ target: settings.targetSizeMB, hwAccel: settings.hwAccel });
      if (settings.targetSizeMB === 20) {
        if (firstJobAttempts++ === 0) return { success: false, fallbackToCpu: true, error: 'Hardware encoder failed.' };
        return { success: true, filePath: 'C:\\Exports\\clip-20.mp4', finalSizeMB: '1.0' };
      }
      if (settings.targetSizeMB === 50) {
        return new Promise(resolve => { releaseSecondJob = resolve; });
      }
      return { success: true, filePath: `C:\\Exports\\clip-${settings.targetSizeMB}.mp4`, finalSizeMB: '1.0' };
    });
    window.clipSend.cancelExport = jest.fn(() => {
      if (releaseSecondJob) {
        const resolve = releaseSecondJob;
        releaseSecondJob = null;
        resolve({ success: false, cancelled: true });
      }
    });

    await flushAsync();
    expect(document.getElementById('batch-add-btn').disabled).toBe(false);
    document.getElementById('batch-add-btn').click();
    for (let i = 0; i < 20 && document.querySelectorAll('#batch-queue-list .batch-queue-item').length < 1; i++) {
      await flushAsync();
    }
    const preset = document.getElementById('preset-select');
    for (const value of ['discord-nitro-basic', 'discord-nitro']) {
      const countBefore = document.querySelectorAll('#batch-queue-list .batch-queue-item').length;
      preset.value = value;
      preset.dispatchEvent(new window.Event('change', { bubbles: true }));
      document.getElementById('batch-add-btn').click();
      for (let i = 0; i < 20 && document.querySelectorAll('#batch-queue-list .batch-queue-item').length < countBefore + 1; i++) {
        await flushAsync();
      }
    }
    let rows = Array.from(document.querySelectorAll('#batch-queue-list .batch-queue-item'));
    expect(rows).toHaveLength(3);
    expect(rows[2].querySelector('.batch-queue-item-label').textContent).toBe('dead-air-source.mp4 - MP4 - 1000 MB');

    document.getElementById('batch-start-btn').click();
    for (let i = 0; i < 40 && exportCalls.length < 3; i++) await flushAsync();
    expect(exportCalls).toHaveLength(3);
    expect(exportCalls[0].target).toBe(20);
    expect(exportCalls[1]).toMatchObject({ target: 20, hwAccel: 'cpu' });
    expect(exportCalls[2].target).toBe(50);
    expect(document.getElementById('batch-cancel-btn').style.display).not.toBe('none');

    document.getElementById('batch-cancel-btn').click();
    for (let i = 0; i < 40 && document.getElementById('batch-start-btn').disabled; i++) await flushAsync();
    expect(window.clipSend.cancelExport).toHaveBeenCalledTimes(1);
    const rowState = (row) => row.className.replace('batch-queue-item', '').trim();
    rows = Array.from(document.querySelectorAll('#batch-queue-list .batch-queue-item'));
    expect(rows.map(rowState)).toEqual(['done', 'cancelled', 'queued']);
    expect(Array.from(document.querySelectorAll('.toast-container .toast')).pop().textContent).toBe('Queue stopped.');

    expect(document.getElementById('batch-start-btn').disabled).toBe(false);
    document.getElementById('batch-start-btn').click();
    const thirdRow = () => document.querySelectorAll('#batch-queue-list .batch-queue-item')[2];
    for (let i = 0; i < 40 && thirdRow() && !thirdRow().classList.contains('done'); i++) await flushAsync();
    expect(exportCalls.map(call => call.target)).toEqual([20, 20, 50, 1000]);
    rows = Array.from(document.querySelectorAll('#batch-queue-list .batch-queue-item'));
    expect(rows[2].classList.contains('done')).toBe(true);
    expect(Array.from(document.querySelectorAll('.toast-container .toast')).pop().textContent).toBe('Queue finished: 1 exported.');
    expect(document.getElementById('export-saved-to').textContent).toContain('clip-1000.mp4');
  });

  test('Start Queue asks for a default export folder instead of prompting per file', async () => {
    await loadTrimForDeadAir();
    document.querySelector('#batch-queue-panel .collapsible-header').click();
    window.clipSend.calculatePlan = jest.fn(async ({ settings }) => ({
      success: true,
      plan: {
        outputFormat: settings.outputFormat || 'mp4', encoder: 'libx264', codec: 'h264',
        width: 1280, height: 720, targetSizeMB: settings.targetSizeMB,
        clipDuration: 10, estimatedSizeMB: 1
      }
    }));
    await flushAsync();

    document.getElementById('batch-add-btn').click();
    for (let i = 0; i < 20 && document.querySelectorAll('#batch-queue-list .batch-queue-item').length < 1; i++) {
      await flushAsync();
    }
    window.clipSend.startExport = jest.fn(async () => ({ success: true, filePath: 'C:\\out.mp4', finalSizeMB: '1.0' }));

    document.getElementById('batch-start-btn').click();
    await flushAsync();
    await flushAsync();

    expect(document.getElementById('error-modal').style.display).toBe('flex');
    expect(document.getElementById('error-modal-title').textContent).toBe('Set an export folder');
    expect(window.clipSend.startExport).not.toHaveBeenCalled();
    expect(document.querySelector('#batch-queue-list .batch-queue-item').classList.contains('queued')).toBe(true);
  });

  test('Export Queue joins a multi-range Trim job through merge:export', async () => {
    await loadTrimForDeadAir();
    window.clipSend.getSetting.mockImplementation(async (key) => {
      if (key === 'hasSeenOnboarding') return true;
      if (key === 'defaultExportDirectory') return 'C:\\Exports';
      return false;
    });
    document.getElementById('setting-export-dir').value = 'C:\\Exports';
    window.clipSend.detectDeadAir.mockResolvedValue({
      success: true,
      result: {
        segments: [{ startSec: 2, endSec: 5 }, { startSec: 7, endSec: 9 }],
        gaps: [{ startSec: 5, endSec: 7 }],
        removedSec: 2,
        hasSilence: true,
        allSilent: false
      }
    });
    document.getElementById('remove-dead-air-btn').click();
    await flushAsync();
    document.getElementById('dead-air-apply-btn').click();
    await flushAsync();
    expect(document.getElementById('multi-trim-enable').checked).toBe(true);

    window.clipSend.calculatePlan = jest.fn(async ({ settings, trimIn, trimOut }) => ({
      success: true,
      plan: {
        outputFormat: settings.outputFormat || 'mp4', encoder: 'libx264', codec: 'h264',
        width: 1280, height: 720, targetSizeMB: settings.targetSizeMB,
        audioBitrateKbps: 128, clipDuration: (trimOut - trimIn) || 10, estimatedSizeMB: 1
      }
    }));
    window.clipSend.getTempPath = jest.fn(async () => 'C:\\Temp');
    window.clipSend.resolveMergeDestination = jest.fn(async () => 'C:\\out-merged.mp4');
    window.clipSend.startExport = jest.fn(async ({ outputPath }) => ({
      success: true, filePath: outputPath, finalSizeMB: '0.1'
    }));
    window.clipSend.startMerge = jest.fn(async () => ({
      success: true, filePath: 'C:\\out-merged.mp4', finalSizeMB: '0.2', strategy: 'concat_demuxer'
    }));
    window.clipSend.cleanupFiles = jest.fn(async () => ({}));

    expect(document.getElementById('batch-add-btn').disabled).toBe(false);
    document.getElementById('batch-add-btn').click();
    for (let i = 0; i < 20 && document.querySelectorAll('#batch-queue-list .batch-queue-item').length < 1; i++) {
      await flushAsync();
    }
    expect(document.querySelector('.batch-queue-item-label').textContent)
      .toBe('dead-air-source.mp4 (2 ranges) - MP4 - 20 MB');

    document.getElementById('batch-start-btn').click();
    for (let i = 0; i < 40 && document.getElementById('export-modal').style.display !== 'flex'; i++) {
      await flushAsync();
    }

    expect(window.clipSend.startExport).toHaveBeenCalledTimes(2);
    const segmentPaths = window.clipSend.startExport.mock.calls.map(call => call[0].outputPath);
    for (const segmentPath of segmentPaths) {
      expect(segmentPath.startsWith('C:\\Temp\\clipsend-seg-')).toBe(true);
    }
    expect(window.clipSend.startMerge).toHaveBeenCalledTimes(1);
    const [mergePaths, mergeDest, mergeTrims, mergeOptions] = window.clipSend.startMerge.mock.calls[0];
    expect(mergePaths).toEqual(segmentPaths);
    expect(mergeDest).toBe('C:\\out-merged.mp4');
    expect(mergeTrims).toEqual([]);
    expect(mergeOptions).toMatchObject({ skipConvert: true, format: 'mp4' });
    expect(window.clipSend.cleanupFiles).toHaveBeenCalledWith(segmentPaths);
    expect(document.querySelector('.batch-queue-item').classList.contains('done')).toBe(true);
    expect(document.getElementById('export-saved-to').textContent).toContain('out-merged.mp4');
  });

  test('Export Queue runs jobs from two clips and a Merge job in one queue', async () => {
    await loadTrimForDeadAir();
    window.clipSend.getSetting.mockImplementation(async (key) => {
      if (key === 'hasSeenOnboarding') return true;
      if (key === 'defaultExportDirectory') return 'C:\\Exports';
      return false;
    });
    document.getElementById('setting-export-dir').value = 'C:\\Exports';
    window.clipSend.calculatePlan = jest.fn(async ({ settings, trimIn, trimOut }) => ({
      success: true,
      plan: {
        outputFormat: settings.outputFormat || 'mp4', encoder: 'libx264', codec: 'h264',
        width: 1280, height: 720, targetSizeMB: settings.targetSizeMB,
        audioBitrateKbps: 128, clipDuration: (trimOut - trimIn) || 10, estimatedSizeMB: 1
      }
    }));
    window.clipSend.startExport = jest.fn(async ({ mediaInfo }) => ({
      success: true, filePath: `C:\\Exports\\${mediaInfo.filePath.replace('.mp4', '-out.mp4')}`, finalSizeMB: '0.5'
    }));
    window.clipSend.startMerge = jest.fn(async () => ({
      success: true, filePath: 'C:\\Exports\\merged-out.mp4', finalSizeMB: '1.2', strategy: 'concat_demuxer'
    }));

    document.getElementById('batch-add-btn').click();
    for (let i = 0; i < 20 && document.querySelectorAll('#batch-queue-list .batch-queue-item').length < 1; i++) {
      await flushAsync();
    }

    window.clipSend.openFile = jest.fn(async () => ({
      success: true,
      mediaInfo: {
        filePath: 'second-clip.mp4',
        width: 1280,
        height: 720,
        duration: 8,
        frameRate: 30,
        videoDuration: 8,
        audioTracks: [{ audioOrdinal: 0, codec: 'aac', channels: 2, language: 'und', title: '', startSec: 0, durationSec: 8 }]
      }
    }));
    document.getElementById('open-file-btn').click();
    await flushAsync();
    const video = document.getElementById('main-video');
    Object.defineProperty(video, 'duration', { value: 8, configurable: true });
    video.dispatchEvent(new window.Event('loadedmetadata'));
    await flushAsync();

    document.getElementById('batch-add-btn').click();
    for (let i = 0; i < 20 && document.querySelectorAll('#batch-queue-list .batch-queue-item').length < 2; i++) {
      await flushAsync();
    }

    await loadMergeClips();
    expect(document.getElementById('batch-add-btn').textContent).toBe('Add Merge to Queue');
    expect(document.getElementById('batch-add-btn').disabled).toBe(false);
    document.getElementById('batch-add-btn').click();
    for (let i = 0; i < 20 && document.querySelectorAll('#batch-queue-list .batch-queue-item').length < 3; i++) {
      await flushAsync();
    }

    const labels = Array.from(document.querySelectorAll('.batch-queue-item-label')).map(el => el.textContent);
    expect(labels).toEqual([
      'dead-air-source.mp4 - MP4 - 20 MB',
      'second-clip.mp4 - MP4 - 20 MB',
      'Merge of 2 clips - MP4 - 20 MB'
    ]);

    document.getElementById('batch-start-btn').click();
    for (let i = 0; i < 40 && document.getElementById('export-modal').style.display !== 'flex'; i++) {
      await flushAsync();
    }

    expect(window.clipSend.startExport.mock.calls.map(call => call[0].mediaInfo.filePath))
      .toEqual(['dead-air-source.mp4', 'second-clip.mp4']);
    expect(window.clipSend.startMerge).toHaveBeenCalledTimes(1);
    const [filePaths, outputPath, trims, options] = window.clipSend.startMerge.mock.calls[0];
    expect(filePaths).toEqual(['C:\\replay-a.mp4', 'C:\\replay-b.mp4']);
    expect(outputPath).toBeUndefined();
    expect(trims).toHaveLength(2);
    expect(options).toMatchObject({ format: 'mp4', targetSizeMB: 20, totalDurationSec: 90 });
    expect(Array.from(document.querySelectorAll('.batch-queue-item')).every(row => row.classList.contains('done'))).toBe(true);
    expect(document.getElementById('export-saved-to').textContent).toContain('merged-out.mp4');
  });

  test('Fast cut enables for a compatible Auto trim and queued job keeps stream copy', async () => {
    await loadTrimForDeadAir();
    window.clipSend.calculatePlan = jest.fn(async ({ settings, trimIn, trimOut }) => ({
      success: true,
      plan: {
        streamCopy: settings.fastCut === true,
        outputFormat: 'mp4',
        encoder: settings.fastCut ? 'copy' : 'libx264',
        codec: 'h264',
        width: 1280,
        height: 720,
        targetSizeMB: settings.targetSizeMB,
        audioBitrateKbps: 128,
        clipDuration: (trimOut - trimIn) || 10,
        estimatedSizeMB: 1
      }
    }));
    const toggle = document.getElementById('fast-cut-toggle');
    const hint = document.getElementById('fast-cut-hint');
    const preset = document.getElementById('preset-select');
    expect(toggle.disabled).toBe(true);
    expect(hint.textContent).toContain('Auto (Best Quality)');

    preset.value = 'auto-crf';
    preset.dispatchEvent(new window.Event('change', { bubbles: true }));
    expect(toggle.disabled).toBe(false);
    expect(hint.textContent).toContain('nearest keyframe');
    expect(hint.textContent).toContain('not the exact frame');

    toggle.click();
    expect(toggle.checked).toBe(true);
    document.getElementById('calculate-btn').click();
    for (let i = 0; i < 20; i++) await flushAsync();
    expect(window.clipSend.calculatePlan.mock.calls.some(call => call[0].settings.fastCut === true)).toBe(true);

    document.getElementById('batch-add-btn').click();
    for (let i = 0; i < 20 && document.querySelectorAll('#batch-queue-list .batch-queue-item').length < 1; i++) {
      await flushAsync();
    }
    expect(document.querySelector('.batch-queue-item-label').textContent)
      .toBe('dead-air-source.mp4 - MP4 - Fast cut (keyframe)');

    // Muting keeps Fast cut active but changes the copy request to drop audio,
    // so the plan must be recomputed with the new audio setting.
    const calcMock = window.clipSend.calculatePlan;
    const beforeMute = calcMock.mock.calls.length;
    document.getElementById('mute-btn').click();
    document.getElementById('calculate-btn').click();
    for (let i = 0; i < 20; i++) await flushAsync();
    expect(calcMock.mock.calls.slice(beforeMute).some(call =>
      call[0].settings.fastCut === true && call[0].settings.audio.muted === true
    )).toBe(true);
    expect(toggle.disabled).toBe(false);
    expect(toggle.checked).toBe(true);

    const beforeUnmute = calcMock.mock.calls.length;
    document.getElementById('mute-btn').click();
    document.getElementById('calculate-btn').click();
    for (let i = 0; i < 20; i++) await flushAsync();
    expect(calcMock.mock.calls.slice(beforeUnmute).some(call =>
      call[0].settings.fastCut === true && call[0].settings.audio.muted === false
    )).toBe(true);

    preset.value = 'discord-free';
    preset.dispatchEvent(new window.Event('change', { bubbles: true }));
    expect(toggle.disabled).toBe(true);
    expect(toggle.checked).toBe(false);
  });
});

