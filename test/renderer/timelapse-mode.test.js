/**
 * @jest-environment jsdom
 *
 * Timelapse source changes: a crop measured on one file must never reach
 * `startTimelapse` for the next one, and a source the video element cannot
 * decode must still get a frame to crop on.
 *
 * The controller is driven through its real DOM wiring; `window.clipSend` is a
 * stub, and CropManager is the real class so the ids and the maths are the
 * ones the app uses.
 */
const { createTimelapseMode } = require('../../renderer/timelapse.js');
const CropManager = require('../../renderer/crop-manager.js').default;

const CROP_IDS = {
  video: 'timelapse-video',
  container: 'tl-crop-overlay-container',
  box: 'tl-crop-box',
  enable: 'tl-crop-enable',
  controls: 'tl-crop-controls',
  recenter: 'tl-crop-recenter-btn',
  pills: 'tl-crop-preset-pills'
};

function mountDom() {
  document.body.innerHTML = `
    <video id="timelapse-video"></video>
    <div id="tl-crop-overlay-container" style="display: none"><div id="tl-crop-box"></div></div>
    <input type="checkbox" id="tl-crop-enable" disabled>
    <div id="tl-crop-controls"></div>
    <button id="tl-crop-recenter-btn"></button>
    <div id="tl-crop-preset-pills">
      <button class="crop-preset-pill" data-preset="none"></button>
      <button class="crop-preset-pill" data-preset="16:9"></button>
      <button class="crop-preset-pill" data-preset="9:16"></button>
      <button class="crop-preset-pill" data-preset="1:1"></button>
      <button class="crop-preset-pill" data-preset="4:3"></button>
    </div>
    <button id="tl-open"></button>
    <button id="tl-start" disabled></button>
    <button id="tl-cancel"></button>
    <input id="tl-speed" value="60">
    <div id="tl-pills"></div>
    <input type="checkbox" id="tl-audio">
    <span id="tl-source"></span>
    <span id="tl-output"></span>
    <div id="tl-empty"></div>
    <div id="tl-loaded" style="display: none"></div>
    <div id="tl-progress" style="display: none"></div>
    <div id="tl-progress-fill"></div>
    <span id="tl-progress-text"></span>
    <span id="tl-file"></span>
    <span id="tl-note"></span>
    <div id="tl-stage"></div>
    <div id="tl-drop" style="display: none"></div>
  `;
}

const flush = async () => {
  for (let i = 0; i < 6; i++) await Promise.resolve();
};

function setVideoSize(video, width, height) {
  for (const key of ['videoWidth', 'clientWidth']) {
    Object.defineProperty(video, key, { value: width, configurable: true });
  }
  for (const key of ['videoHeight', 'clientHeight']) {
    Object.defineProperty(video, key, { value: height, configurable: true });
  }
}

function build() {
  mountDom();
  const cropManager = new CropManager(CROP_IDS);
  const api = {
    getSetting: jest.fn(async () => null),
    setSetting: jest.fn(async () => {}),
    openFile: jest.fn(),
    openSpecificFile: jest.fn(),
    startTimelapse: jest.fn(async () => null),
    generatePreviewRemux: jest.fn(async () => ({ success: true, tempPath: 'C:/Temp/copy.mp4' })),
    cleanupPreviewRemux: jest.fn(),
    onTimelapseProgress: jest.fn()
  };
  const elements = {
    openBtn: document.getElementById('tl-open'),
    startBtn: document.getElementById('tl-start'),
    cancelBtn: document.getElementById('tl-cancel'),
    speedInput: document.getElementById('tl-speed'),
    speedPills: document.getElementById('tl-pills'),
    keepAudio: document.getElementById('tl-audio'),
    sourceLength: document.getElementById('tl-source'),
    outputLength: document.getElementById('tl-output'),
    stageSource: document.getElementById('tl-source'),
    stageSpeed: document.getElementById('tl-speed'),
    stageOutput: document.getElementById('tl-output'),
    stageNote: document.getElementById('tl-note'),
    fileName: document.getElementById('tl-file'),
    emptyState: document.getElementById('tl-empty'),
    loadedState: document.getElementById('tl-loaded'),
    progress: document.getElementById('tl-progress'),
    progressFill: document.getElementById('tl-progress-fill'),
    progressText: document.getElementById('tl-progress-text'),
    dropZone: document.getElementById('tl-stage'),
    dropOverlay: document.getElementById('tl-drop'),
    video: document.getElementById('timelapse-video'),
    cropManager
  };
  const onNotice = jest.fn();
  const mode = createTimelapseMode({ api, elements, onNotice });
  return { api, elements, cropManager, mode, onNotice };
}

describe('timelapse source changes', () => {
  beforeEach(() => {
    global.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  });

  test('a crop from the previous file is not sent with the next one', async () => {
    const { api, elements, cropManager } = build();
    await flush();

    api.openFile.mockResolvedValueOnce({
      success: true,
      filePath: 'C:/clips/first.mp4',
      mediaInfo: { width: 1920, height: 1080, duration: 60, audioTracks: [{ audioOrdinal: 0 }] }
    });
    elements.openBtn.click();
    await flush();
    const video = document.getElementById('timelapse-video');
    setVideoSize(video, 1920, 1080);
    video.dispatchEvent(new window.Event('loadedmetadata'));

    const enable = document.getElementById('tl-crop-enable');
    enable.checked = true;
    enable.dispatchEvent(new window.Event('change', { bubbles: true }));
    document.querySelector('#tl-crop-preset-pills [data-preset="1:1"]').click();
    expect(cropManager.getCropSettings()).toMatchObject({ enable: true, w: 1080, h: 1080 });

    // Second source, smaller frame. Start is pressed before its metadata lands.
    api.openFile.mockResolvedValueOnce({
      success: true,
      filePath: 'C:/clips/second.mp4',
      mediaInfo: { width: 1280, height: 720, duration: 60, audioTracks: [] }
    });
    elements.openBtn.click();
    await flush();
    expect(cropManager.getCropSettings().enable).toBe(false);

    elements.startBtn.click();
    await flush();

    expect(api.startTimelapse).toHaveBeenCalledTimes(1);
    expect(api.startTimelapse.mock.calls[0][0]).toMatchObject({
      filePath: 'C:/clips/second.mp4',
      crop: expect.objectContaining({ enable: false })
    });
  });

  test('a source the element cannot decode gets Trim\'s playable copy for the box', async () => {
    const { api, elements } = build();
    await flush();

    api.openFile.mockResolvedValueOnce({
      success: true,
      filePath: 'C:/clips/capture.avi',
      mediaInfo: { width: 640, height: 480, duration: 60, audioTracks: [{ audioOrdinal: 0 }] }
    });
    elements.openBtn.click();
    await flush();

    const video = document.getElementById('timelapse-video');
    video.dispatchEvent(new window.Event('error'));
    await flush();

    expect(api.generatePreviewRemux).toHaveBeenCalledWith('C:/clips/capture.avi', 0);
    expect(video.src).toContain('copy.mp4');

    // The copy is playable, so the crop box opens on it.
    setVideoSize(video, 640, 480);
    video.dispatchEvent(new window.Event('loadedmetadata'));
    expect(document.getElementById('tl-crop-enable').disabled).toBe(false);
  });

  test('a copy that also fails leaves cropping off without touching the export', async () => {
    const { api, elements, onNotice } = build();
    await flush();

    api.generatePreviewRemux.mockResolvedValue({ success: false, error: 'FFmpeg exited with code 1' });
    api.openFile.mockResolvedValueOnce({
      success: true,
      filePath: 'C:/clips/broken.avi',
      mediaInfo: { width: 640, height: 480, duration: 60, audioTracks: [] }
    });
    elements.openBtn.click();
    await flush();

    document.getElementById('timelapse-video').dispatchEvent(new window.Event('error'));
    await flush();

    // No odd track was asked for a silent file.
    expect(api.generatePreviewRemux).toHaveBeenCalledWith('C:/clips/broken.avi', null);
    expect(onNotice).toHaveBeenCalledWith(expect.stringContaining('cropping stays off'));
    expect(document.getElementById('tl-start').disabled).toBe(false);
  });

  test('a copy that does not play says why the box is empty, without a second remux', async () => {
    const { api, elements, onNotice } = build();
    await flush();

    api.openFile.mockResolvedValueOnce({
      success: true,
      filePath: 'C:/clips/capture.avi',
      mediaInfo: { width: 640, height: 480, duration: 60, audioTracks: [] }
    });
    elements.openBtn.click();
    await flush();

    const video = document.getElementById('timelapse-video');
    video.dispatchEvent(new window.Event('error'));
    await flush();
    expect(api.generatePreviewRemux).toHaveBeenCalledTimes(1);

    // The copy itself cannot play either: a one-shot remux must not loop, but
    // the user needs to know why the box stays empty.
    video.dispatchEvent(new window.Event('error'));
    await flush();
    expect(api.generatePreviewRemux).toHaveBeenCalledTimes(1);
    expect(onNotice).toHaveBeenCalledWith(expect.stringContaining('cropping stays off'));
  });

  test('an error that lands mid-export is retried when the run ends', async () => {
    const { api, elements } = build();
    await flush();

    let finishStart;
    api.startTimelapse = jest.fn(() => new Promise((resolve) => { finishStart = resolve; }));
    api.openFile.mockResolvedValueOnce({
      success: true,
      filePath: 'C:/clips/capture.avi',
      mediaInfo: { width: 640, height: 480, duration: 60, audioTracks: [{ audioOrdinal: 0 }] }
    });
    elements.openBtn.click();
    await flush();

    elements.startBtn.click();
    await flush();
    document.getElementById('timelapse-video').dispatchEvent(new window.Event('error'));
    await flush();
    expect(api.generatePreviewRemux).not.toHaveBeenCalled();

    finishStart(null);
    await flush();
    expect(api.generatePreviewRemux).toHaveBeenCalledWith('C:/clips/capture.avi', 0);
  });
});
