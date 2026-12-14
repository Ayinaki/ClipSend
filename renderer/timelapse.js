// Timelapse mode: one long recording in, one short file out.
//
// The mode owns its own small UI (speed presets, free speed field, keep-audio
// toggle, length estimate and progress) and calls one IPC channel. Main probes
// the file, resolves the destination and runs the shared Encoder, so nothing
// here builds FFmpeg arguments or writes files.
//
// `formatClock` and `estimateOutputSeconds` are pure and unit-tested; the
// controller only touches the DOM through the elements it is given. Cropping
// is Trim's crop UI and CropManager instance, handed in as an element: the
// rectangle it reports travels to main with the start request.

import { toFileUrl } from './utils/file-url.js';

export const TIMELAPSE_SPEEDS = [10, 30, 60, 120];
export const DEFAULT_TIMELAPSE_SPEED = 60;
export const MIN_TIMELAPSE_SPEED = 2;
export const MAX_TIMELAPSE_SPEED = 1000;

/**
 * Whole seconds as "m:ss" or "h:mm:ss". Used for both the source length and
 * the estimated output length, so one formatter keeps the two comparable.
 *
 * @param {number} totalSeconds
 * @returns {string}
 */
export function formatClock(totalSeconds) {
  const total = Math.max(0, Math.round(Number(totalSeconds) || 0));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${minutes}:${pad(seconds)}`;
}

/**
 * The length the timelapse will have: source duration divided by the speed.
 * Mirrors main/timelapse.js on purpose: the estimate shown before the run and
 * the value main measures progress against must be the same arithmetic.
 *
 * @param {number} sourceDurationSec
 * @param {number} speed
 * @returns {number|null}
 */
export function estimateOutputSeconds(sourceDurationSec, speed) {
  const duration = Number(sourceDurationSec);
  const rate = Number(speed);
  if (!(duration > 0) || !(rate >= MIN_TIMELAPSE_SPEED)) return null;
  return duration / rate;
}

/**
 * A usable whole speed, or null when the number field holds nothing legal.
 *
 * @param {*} value
 * @returns {number|null}
 */
export function parseSpeed(value) {
  const speed = Number(value);
  if (!Number.isFinite(speed)) return null;
  const rounded = Math.round(speed);
  if (rounded < MIN_TIMELAPSE_SPEED || rounded > MAX_TIMELAPSE_SPEED) return null;
  return rounded;
}

/**
 * Build the timelapse controller. All element lookups happen once here, so a
 * missing id in the page fails at startup instead of mid-export.
 *
 * @param {object} opts
 * @param {object} opts.api - window.clipSend
 * @param {object} opts.elements - DOM nodes (see the keys used below)
 * @param {(message: string, details?: string) => void} [opts.onError]
 * @param {(result: object) => void} [opts.onDone]
 * @param {(message: string) => void} [opts.onNotice]
 * @returns {{ reset: () => void, isRunning: () => boolean }}
 */
export function createTimelapseMode({ api, elements, onError, onDone, onNotice } = {}) {
  const els = elements || {};
  let source = null; // { filePath, mediaInfo }
  let speed = DEFAULT_TIMELAPSE_SPEED;
  let running = false;
  // Length the finished file really came out at. It wins over the estimate
  // until the source or the speed changes.
  let finishedOutputSec = null;
  // Playable copy of a source the video element could not open, and its
  // cleanup handle. Trim's preview:remux makes it; nothing here builds one.
  let previewTempPath = null;
  let previewToken = 0;
  let previewFallbackTried = false;
  // A source error that arrived mid-export; retried when the run ends so the
  // preview does not stay blank until the file is opened again.
  let pendingPreviewRetry = false;

  const fail = (message, details) => {
    if (onError) onError(message, details);
  };
  const notice = (message) => {
    if (onNotice) onNotice(message);
  };

  /** Reflect the current speed in the pills and the number field. */
  function paintSpeed() {
    if (els.speedInput) els.speedInput.value = String(speed);
    const pills = els.speedPills ? els.speedPills.querySelectorAll('[data-speed]') : [];
    Array.from(pills).forEach((pill) => {
      const active = Number(pill.dataset.speed) === speed;
      pill.classList.toggle('active', active);
      pill.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
  }

  /** Fill every place the lengths are shown. */
  function paintLengths() {
    const sourceDuration = source && source.mediaInfo ? Number(source.mediaInfo.duration) : 0;
    const estimated = estimateOutputSeconds(sourceDuration, speed);
    const sourceText = sourceDuration > 0 ? formatClock(sourceDuration) : '--';
    const outputText = finishedOutputSec != null
      ? formatClock(finishedOutputSec)
      : estimated != null ? formatClock(estimated) : '--';

    if (els.sourceLength) els.sourceLength.textContent = sourceText;
    if (els.outputLength) els.outputLength.textContent = outputText;
    if (els.stageSource) els.stageSource.textContent = sourceText;
    if (els.stageSpeed) els.stageSpeed.textContent = `${speed}x`;
    if (els.stageOutput) els.stageOutput.textContent = outputText;

    if (els.stageNote) {
      if (finishedOutputSec != null) {
        els.stageNote.textContent = `Finished at ${formatClock(finishedOutputSec)}.`;
      } else if (source) {
        els.stageNote.textContent = els.keepAudio && els.keepAudio.checked
          ? 'Audio is kept and sped up to match.'
          : 'Audio is dropped. Untick that only if you want the sped-up track.';
      } else {
        els.stageNote.textContent = 'Pick a video and a speed to see how long the result will be.';
      }
    }

    if (els.startBtn) {
      els.startBtn.disabled = running || !source || estimated == null;
      els.startBtn.textContent = running ? 'Timelapsing...' : 'Start Timelapse';
    }
  }

  async function rememberPrefs() {
    try {
      await api.setSetting('timelapseSpeed', speed);
      await api.setSetting('timelapseKeepAudio', !!(els.keepAudio && els.keepAudio.checked));
    } catch (error) {
      // A failed preference write must never block the export.
    }
  }

  /** Drop the preview copy made for a source the video element could not open. */
  function releasePreviewCopy() {
    if (previewTempPath && api.cleanupPreviewRemux) {
      api.cleanupPreviewRemux(previewTempPath);
    }
    previewTempPath = null;
  }

  /**
   * Give the crop box a frame for a container the video element cannot decode
   * (AVI, some MKVs). Trim's preview:remux already turns those into a playable
   * copy, so this reuses it; without it the box could never be enabled on a
   * file the picker accepts.
   */
  async function loadPreviewCopy(filePath, mediaInfo) {
    if (previewFallbackTried || !api.generatePreviewRemux) return;
    previewFallbackTried = true;
    const token = previewToken;
    const tracks = mediaInfo && Array.isArray(mediaInfo.audioTracks) ? mediaInfo.audioTracks : [];
    const audioOrdinal = tracks.length > 0 ? tracks[0].audioOrdinal : null;

    try {
      const result = await api.generatePreviewRemux(filePath, audioOrdinal);
      if (token !== previewToken) {
        // A newer source arrived while the copy was being made.
        if (result && result.success && api.cleanupPreviewRemux) {
          api.cleanupPreviewRemux(result.tempPath);
        }
        return;
      }
      if (!result || !result.success) {
        notice('This file cannot be shown here, so cropping stays off for it. The timelapse itself still works.');
        return;
      }
      releasePreviewCopy();
      previewTempPath = result.tempPath;
      els.video.src = toFileUrl(result.tempPath);
      els.video.load();
    } catch (error) {
      notice('This file cannot be shown here, so cropping stays off for it. The timelapse itself still works.');
    }
  }

  /** Show a loaded source in the stage and enable Start. */
  function showSource(filePath, mediaInfo) {
    source = { filePath, mediaInfo };
    previewToken += 1;
    previewFallbackTried = false;
    pendingPreviewRetry = false;
    releasePreviewCopy();
    if (els.fileName) {
      els.fileName.textContent = String(filePath).split(/[\\/]/).pop();
    }
    // The crop box needs the frame behind it. The source is played as it is:
    // same reasoning as Trim's preview, and the stage only needs one frame.
    if (els.video) {
      if (els.cropManager) {
        els.cropManager.reset(els.video);
        // A rectangle measured on the previous file must not survive into
        // this one: Start could send it before loadedmetadata replaces it.
        els.cropManager.applyCropState({ enable: false, preset: 'none', x: 0, y: 0, w: 0, h: 0 });
      }
      els.video.src = toFileUrl(filePath);
      els.video.load();
    }
    if (els.emptyState) els.emptyState.style.display = 'none';
    if (els.loadedState) els.loadedState.style.display = 'flex';
    if (els.stageNote) els.stageNote.textContent = '';
    finishedOutputSec = null;
    paintLengths();
  }

  /** Probe one path through the shared open-file channel. */
  async function loadPath(filePath) {
    if (!filePath) return;
    try {
      const result = await api.openSpecificFile(filePath);
      if (result && result.success && result.mediaInfo) {
        showSource(result.filePath || filePath, result.mediaInfo);
      } else {
        fail((result && result.error) || 'ClipSend could not read that file.',
          null);
      }
    } catch (error) {
      fail(error.message);
    }
  }

  async function pickFile() {
    try {
      const result = await api.openFile();
      if (result && result.success && result.mediaInfo) {
        showSource(result.filePath, result.mediaInfo);
      } else if (result && result.error) {
        fail(result.error);
      }
    } catch (error) {
      fail(error.message);
    }
  }

  function setSpeed(next) {
    const parsed = parseSpeed(next);
    if (parsed == null) {
      paintSpeed(); // put the field back on the last good value
      notice(`Speed must be a whole number from ${MIN_TIMELAPSE_SPEED}x to ${MAX_TIMELAPSE_SPEED}x.`);
      return;
    }
    speed = parsed;
    finishedOutputSec = null;
    paintSpeed();
    paintLengths();
    rememberPrefs();
  }

  async function start() {
    if (running || !source) return;
    running = true;
    finishedOutputSec = null;
    if (els.progress) els.progress.style.display = 'flex';
    paintProgress(0, 'Starting...');
    paintLengths();

    try {
      const result = await api.startTimelapse({
        filePath: source.filePath,
        speed,
        keepAudio: !!(els.keepAudio && els.keepAudio.checked),
        crop: els.cropManager ? els.cropManager.getCropSettings() : { enable: false }
      });

      if (!result) return; // The save dialog was dismissed.
      if (result.cancelled) {
        notice('Timelapse cancelled.');
        return;
      }
      if (!result.success) {
        fail(result.error || 'The timelapse failed.', result.details);
        return;
      }
      // A failed output probe arrives as null, which must stay unknown rather
      // than read as a zero-length file.
      const realLength = Number(result.outputDurationSec);
      if (Number.isFinite(realLength) && realLength > 0) finishedOutputSec = realLength;
      paintLengths();
      if (onDone) onDone(result);
    } catch (error) {
      fail(error.message);
    } finally {
      running = false;
      if (els.progress) els.progress.style.display = 'none';
      paintLengths();
      if (pendingPreviewRetry && source) {
        pendingPreviewRetry = false;
        loadPreviewCopy(source.filePath, source.mediaInfo);
      }
    }
  }

  function paintProgress(percent, status) {
    const value = Math.max(0, Math.min(100, Number(percent) || 0));
    if (els.progressFill) els.progressFill.style.transform = `scaleX(${value / 100})`;
    if (els.progressText) {
      els.progressText.textContent = status ? `${status} (${Math.round(value)}%)` : `${Math.round(value)}%`;
    }
  }

  // --- Wiring ---

  // A new file means a new frame size: enable the crop box and, if cropping
  // was left on, start it from a centred half-size rectangle.
  if (els.video && els.cropManager) {
    els.video.addEventListener('loadedmetadata', () => {
      els.cropManager.reset(els.video);
      els.cropManager.onVideoLoaded();
    });
  }

  // A source the element cannot decode fires `error`. The copy attempt is
  // one-shot per source, so a copy that fails too cannot loop.
  if (els.video) {
    els.video.addEventListener('error', () => {
      if (!source) return;
      // An export owns the machine: remember the failure and retry when it
      // ends instead of dropping the preview for good.
      if (running) {
        pendingPreviewRetry = true;
        return;
      }
      if (previewFallbackTried) {
        // The copy did not play either. preview:remux copies the streams, so
        // a codec the element cannot decode survives the remux unchanged.
        if (previewTempPath) {
          notice('This file cannot be shown here, so cropping stays off for it. The timelapse itself still works.');
        }
        return;
      }
      loadPreviewCopy(source.filePath, source.mediaInfo);
    });
  }

  els.openBtn && els.openBtn.addEventListener('click', pickFile);
  els.emptyOpenBtn && els.emptyOpenBtn.addEventListener('click', pickFile);
  els.startBtn && els.startBtn.addEventListener('click', start);
  els.cancelBtn && els.cancelBtn.addEventListener('click', async () => {
    els.cancelBtn.disabled = true;
    try {
      await api.cancelTimelapse();
    } finally {
      els.cancelBtn.disabled = false;
    }
  });

  if (els.speedInput) {
    els.speedInput.addEventListener('change', () => setSpeed(els.speedInput.value));
    // Enter commits without waiting for blur.
    els.speedInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') els.speedInput.blur();
    });
  }
  if (els.speedPills) {
    els.speedPills.addEventListener('click', (e) => {
      const pill = e.target.closest('[data-speed]');
      if (pill) setSpeed(pill.dataset.speed);
    });
  }
  els.keepAudio && els.keepAudio.addEventListener('change', () => {
    paintLengths();
    rememberPrefs();
  });

  // Drag and drop straight onto the stage, gated on the mode being visible so
  // a drop while Trim is open still loads into Trim.
  if (els.dropZone && els.dropOverlay) {
    let depth = 0;
    const hasFiles = (e) => !!(e.dataTransfer && e.dataTransfer.types
      && Array.from(e.dataTransfer.types).includes('Files'));

    els.dropZone.addEventListener('dragenter', (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth++;
      els.dropOverlay.style.display = 'flex';
    });
    els.dropZone.addEventListener('dragover', (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
    });
    els.dropZone.addEventListener('dragleave', () => {
      depth = Math.max(0, depth - 1);
      if (depth === 0) els.dropOverlay.style.display = 'none';
    });
    els.dropZone.addEventListener('drop', (e) => {
      e.preventDefault();
      depth = 0;
      els.dropOverlay.style.display = 'none';
      const file = e.dataTransfer && e.dataTransfer.files ? e.dataTransfer.files[0] : null;
      if (!file) return;
      const path = api.getPathForFile(file);
      if (path) loadPath(path);
    });
  }

  // Progress arrives on its own channel; the controller only paints it.
  if (api.onTimelapseProgress) {
    api.onTimelapseProgress((data) => {
      if (!running || !data) return;
      paintProgress(data.percent, data.status);
    });
  }

  // Restore the remembered speed and audio choice.
  Promise.all([
    api.getSetting ? api.getSetting('timelapseSpeed') : null,
    api.getSetting ? api.getSetting('timelapseKeepAudio') : null
  ]).then(([savedSpeed, savedKeepAudio]) => {
    const restored = parseSpeed(savedSpeed);
    if (restored != null) speed = restored;
    if (els.keepAudio && typeof savedKeepAudio === 'boolean') els.keepAudio.checked = savedKeepAudio;
    paintSpeed();
    paintLengths();
  }).catch(() => {
    paintSpeed();
    paintLengths();
  });

  return {
    reset() {
      source = null;
      finishedOutputSec = null;
      if (els.emptyState) els.emptyState.style.display = 'flex';
      if (els.loadedState) els.loadedState.style.display = 'none';
      if (els.video) {
        els.video.removeAttribute('src');
        els.video.load();
      }
      if (els.cropManager) {
        els.cropManager.applyCropState({ enable: false, preset: 'none', x: 0, y: 0, w: 0, h: 0 });
      }
      releasePreviewCopy();
      paintLengths();
    },
    isRunning: () => running
  };
}
