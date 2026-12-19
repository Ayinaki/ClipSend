import { VideoPreview } from './video-preview.js';
import { needsPreviewRemux } from './utils/preview-source.js';
import { ControlBar, setPlayButtonState } from './control-bar.js';
import { Timeline } from './timeline.js';
import { MergePlayer } from './merge-player.js';
import CropManager from './crop-manager.js';
import { formatTimecode } from './utils/timecode.js';
import { createEstimateBar, createProgressUI, createWarningsUI, initWindowControls, initTitlebarActions, initTitlebarTooltips } from './titlebar.js';
import { createSettingsController } from './settings.js';
import { buildPlanWarnings, fastCutBlockedReason, isTrimPastVideoEnd } from './export-flow.js';
import { createBatchQueue, formatQueueJobLabel, summarizeQueueJobs } from './batch-queue.js';
import {
  resolveExportMode,
  classifyExportResult,
  buildSegmentPlan,
  buildSegmentSettings,
  segmentOutputPath,
  buildMergeDestination,
  buildMergeTrims,
  buildMergeOptions,
  buildMergeModeOptions,
  summarizeResults,
  describeMergeStrategy,
  trimPlanWindow,
  separateExportNote
} from './export-runner.js';
import { createPlanScheduler } from './plan-controller.js';
import { createTimelapseMode } from './timelapse.js';
import {
  keptDurationForClip,
  matchesCleanedRangeBounds,
  cleanupSegmentsWithEdgeFades,
  cleanupEdgeFadeSec,
  cleanupSegmentEdgeFades
} from './kept-ranges.js';
import { openModal, closeModal, closeAllModals } from './utils/modals.js';
import { toast, clearToasts } from './utils/toast.js';
import { createOnboardingController } from './onboarding.js';
import { createUndoManager } from './utils/undo-manager.js';
import { enhanceAllSelects, refreshSelect, placePopupMenu, attachPopupDismiss } from './utils/dropdown.js';
import { audioTracksForClip, normalizeClipAudioOrdinal, audioTrackLabel } from './merge-audio.js';
import { reconcileSavedMerge } from './utils/merge-session.js';
import { normalizeWatermarkText, wrapWatermarkText } from './utils/watermark-text.js';
import { ALLOWED_EXTENSIONS } from './video-extensions.js';
import { DEFAULT_BINDINGS, matchAction, bindingLabel, valueToBinding } from './utils/keymap.js';
import { sanitizeReleaseNotes } from './utils/release-notes.js';
import { buildUpdateModalView } from './update-view.js';

document.addEventListener('DOMContentLoaded', () => {
  // Replace native <select> controls with custom dropdowns before anything
  // reads them: the native Windows popup can't be themed, so every dropdown
  // would otherwise open as a stock OS menu. The native selects stay in the
  // DOM as the value/options source: all existing getElementById reads,
  // option population, and change listeners keep working untouched.
  enhanceAllSelects();

  // Disable browser media session action handlers so hardware media keys do not trigger video playback
  if ('mediaSession' in navigator) {
    ['play', 'pause', 'previoustrack', 'nexttrack', 'seekbackward', 'seekforward'].forEach(action => {
      try {
        navigator.mediaSession.setActionHandler(action, null);
      } catch (e) {}
    });
  }

  const openFileBtn = document.getElementById('open-file-btn');
  const initialState = document.getElementById('initial-state');
  const errorState = document.getElementById('error-state');
  const readyState = document.getElementById('ready-state');
  const probeDataDisplay = document.getElementById('probe-data');
  const errorMessageDisplay = document.getElementById('error-message');
  
  const appVersionSpan = document.getElementById('app-version');
  if (appVersionSpan && window.clipSend.getVersion) {
    window.clipSend.getVersion().then(version => {
      appVersionSpan.textContent = `v${version}`;
    });
  }
  
  const videoElement = document.getElementById('main-video');
  const controlBarElement = document.getElementById('control-bar');
  const timelineCanvas = document.getElementById('timeline-canvas');

  // Trim info display elements
  const trimInDisplay = document.getElementById('trim-in-display');
  const trimOutDisplay = document.getElementById('trim-out-display');
  const trimDurationDisplay = document.getElementById('trim-duration-display');
  const audioTrackSelect = document.getElementById('audio-track-select');

  let videoPreview = null;
  let controlBar = null;
  let timeline = null;
  // Which mode is active. Declared with the other state so format-control
  // syncing can read it during init, before the merge section runs.
  let currentMergeMode = false;
  // Timelapse is a third mode with its own sidebar and stage; it shares the
  // window but no trim/merge state.
  let currentTimelapseMode = false;
  let cropManager = new CropManager();
  // Crop edits: snapshot for undo before each mutation, invalidate the plan
  // after it (the plan embeds crop coordinates, so it must be recalculated).
  cropManager.on('change-start', () => recordUndo('Edit crop'))
    // Cropping changes where the output frame is, so the watermark preview
    // has to follow it (the logo sits inside the cropped area).
    .on('change', () => { invalidateExportPlan(); updateWatermarkPreview(); });
  let fps = 30;
  
  // App state to pass to export planner later
  const exportState = {
    selectedAudioTrackIndex: 0,
    playbackSpeed: 1, // 0.5x-3x playback/export speed (1 = normal)
    // Watermark overlay applied to Trim AND Merge exports: the live state
    // object (see the watermark section below) or null. Kept on exportState
    // so every existing planner call already carries it.
    watermark: null
  };
  // Watermark state is declared here, not beside the watermark controls, so
  // the early export-plan sync hooks can read it without a TDZ error.
  let watermarkState = null;

  // --- Undo/redo history (trim trims, multi-trim segments, crop, merge ops) ---
  // One undo history per editor mode: Trim and Merge are separate projects,
  // and a shared stack would let one mode's entries block (or mutate) the
  // other's history. Each manager only ever holds its own mode's snapshots.
  const undoHistory = {
    trim: createUndoManager(50),
    merge: createUndoManager(50)
  };
  // Assigned once the queue panel is wired below. Kept here so startup UI sync
  // (updateMergeUI calls refreshBatchQueueControls) can bail out safely.
  let batchQueue = null;
  const activeUndo = () => undoHistory[currentMergeMode ? 'merge' : 'trim'];
  const captureCurrentState = () => (currentMergeMode ? captureMergeState() : captureTrimState());

  function cloneMergeClips(clips) {
    return (clips || []).map(c => {
      const copy = { ...c };
      // Preview-remux bookkeeping belongs to the live object, not an undo
      // snapshot; restoring a stale pending flag would block a retry.
      delete copy._audioPreviewToken;
      delete copy._audioPreviewPending;
      delete copy._audioPreviewOrdinal;
      if (c.mediaInfo) {
        copy.mediaInfo = {
          ...c.mediaInfo,
          audioTracks: (c.mediaInfo.audioTracks || []).map(t => ({ ...t }))
        };
      }
      if (Array.isArray(c.segments)) {
        copy.segments = c.segments.map(segment => ({ ...segment }));
      }
      return copy;
    });
  }

  /** Snapshot the current edit state so undo/redo can restore it later. */
  function captureTrimState() {
    return {
      mode: 'trim',
      label: 'Edit trim',
      segments: timeline ? timeline.getSegments() : [],
      activeSegmentId: timeline ? timeline.activeSegmentId : null,
      multiTrim: timeline ? timeline.isMultiTrim : false,
      deadAirPaddingSec: timeline ? timeline.deadAirPaddingSec : null,
      crop: cropManager ? cropManager.getCropSettings() : { enable: false },
      watermark: snapshotWatermark()
    };
  }

  function captureMergeState() {
    return {
      mode: 'merge',
      label: 'Edit clips',
      clips: cloneMergeClips(mergeClips),
      currentClipIndex: mergePlayer ? mergePlayer.currentClipIndex : 0,
      watermark: snapshotWatermark()
    };
  }

  // Set synchronously when Start Export is clicked, before the first await.
  // exportProgressState.isActive only flips after settings/merge destination
  // lookups, and an audio scan can complete inside that window.
  let exportStarting = false;

  /**
   * True while a trim export is using the current edit. Merge exports are not
   * included: their edits stay undoable, and the merge pipeline captures the
   * clip list it needs before starting.
   */
  function exportInProgress() {
    return exportStarting || !!(exportProgressState && exportProgressState.isActive);
  }

  /** Push a snapshot captured before an edit, unless a trim export is active. */
  function pushUndoSnapshot(snapshot) {
    if (exportInProgress()) return;
    activeUndo().push(snapshot);
  }

  /** Push the pre-edit state onto the undo stack (call BEFORE mutating). */
  function recordUndo(label) {
    pushUndoSnapshot(captureCurrentState());
  }

  /** Restore a snapshot captured by captureTrimState/captureMergeState. */
  function applySnapshot(snap) {
    if (!snap) return;
    // The watermark is mode-independent state, so it restores in both modes.
    if ('watermark' in snap) applyWatermarkState(snap.watermark || null);
    if (snap.mode === 'trim') {
      if (timeline) timeline.restoreState(snap);
      // The checkbox is a second copy of timeline.isMultiTrim, so undo has to
      // restore both or the next click reads the wrong state.
      if (multiTrimEnable) multiTrimEnable.checked = !!snap.multiTrim;
      if (cropManager) cropManager.applyCropState(snap.crop);
      updateTrimDisplay(); // re-reads trims + clears the stale plan
    } else if (snap.mode === 'merge') {
      mergeClips = cloneMergeClips(snap.clips);
      if (mergePlayer) {
        mergePlayer.currentClipIndex = Math.max(0, Math.min(snap.currentClipIndex || 0, Math.max(0, mergeClips.length - 1)));
      }
      updateMergeUI();
      showMergeWarnings([]); // the warning names clip indices; they may be stale now
    }
  }

  // Each mode has its own history (see undoHistory above), so no mode guard
  // is needed: undo/redo only ever touch the active mode's snapshots.
  function undo() {
    const mgr = activeUndo();
    const peek = mgr.peekUndo();
    if (!peek) {
      toast('Nothing to undo');
      return;
    }
    // Pass the current state so undo can store it for redo: redo must
    // restore the edited state, not re-apply the pre-edit one.
    const snap = mgr.undo(captureCurrentState());
    applySnapshot(snap);
    toast(`Undid: ${snap.label || 'edit'}`);
  }

  function redo() {
    const mgr = activeUndo();
    const peek = mgr.peekRedo();
    if (!peek) {
      toast('Nothing to redo');
      return;
    }
    const snap = mgr.redo(captureCurrentState());
    applySnapshot(snap);
    toast(`Redid: ${snap.label || 'edit'}`);
  }

  function undoToastAction(snapshot) {
    return {
      label: 'Undo',
      onClick: () => {
        // Only undo when this cleanup is still the latest edit; an older
        // toast must not undo a newer change made after it appeared.
        if (!snapshot || activeUndo().peekUndo() !== snapshot) {
          toast('That edit is no longer the latest change, so Undo did not run.');
          return;
        }
        undo();
      }
    };
  }

  function showState(stateElement) {
    [initialState, errorState, readyState].forEach(el => el.classList.remove('active'));
    stateElement.classList.add('active');
  }

  function populateAudioTracks(audioTracks) {
    audioTrackSelect.innerHTML = '';
    
    if (!audioTracks || audioTracks.length === 0) {
      const option = document.createElement('option');
      option.value = '';
      option.textContent = 'No audio tracks found';
      audioTrackSelect.appendChild(option);
      audioTrackSelect.disabled = true;
      return;
    }
    
    audioTrackSelect.disabled = false;
    
    audioTracks.forEach(track => {
      const option = document.createElement('option');
      // Use the audio ordinal to generate -map 0:a:<n> safely
      option.value = track.audioOrdinal;
      option.textContent = audioTrackLabel(track);
      audioTrackSelect.appendChild(option);
    });
    
    // Default to first track
    exportState.selectedAudioTrackIndex = audioTracks[0].audioOrdinal;
    audioTrackSelect.value = exportState.selectedAudioTrackIndex;
  }
  
  let currentPreviewPath = null;

  /** Remove the preview temp file, if one is in use, and hide its spinner. */
  function clearPreviewRemux() {
    if (currentPreviewPath) {
      window.clipSend.cleanupPreviewRemux(currentPreviewPath);
      currentPreviewPath = null;
    }
    const overlay = document.getElementById('preview-loading-overlay');
    if (overlay) overlay.style.display = 'none';
  }

  /**
   * Play the source file itself. A file Chromium can decode needs no copy, so
   * its first frame is one load away. The remux below writes a second copy of
   * the whole source into %TEMP% first, which for a long VOD is tens of GB and
   * leaves the stage empty until it finishes (or forever, if it fails).
   */
  function showSourcePreview(filePath) {
    clearPreviewRemux();
    if (videoPreview) videoPreview.load(filePath);
  }

  async function loadPreviewRemux(inputPath, audioOrdinal) {
    if (!inputPath || audioOrdinal == null) return;
    
    const previewLoadingOverlay = document.getElementById('preview-loading-overlay');
    if (previewLoadingOverlay) previewLoadingOverlay.style.display = 'flex';
    
    // Save playback state
    const wasPlaying = videoPreview ? videoPreview.isPlaying() : false;
    const currentTime = videoElement.currentTime || 0;
    
    try {
      const result = await window.clipSend.generatePreviewRemux(inputPath, audioOrdinal);
      if (result.success) {
        const oldTempPath = currentPreviewPath;
        currentPreviewPath = result.tempPath;
        
        // Wait for loadedmetadata to restore state
        videoElement.addEventListener('loadedmetadata', () => {
          videoElement.currentTime = currentTime;
          if (wasPlaying) {
            videoPreview.play();
          } else if (currentTime > 0) {
            // Force a frame update when paused so the new source isn't blank
            videoPreview.pause();
          }
          if (previewLoadingOverlay) previewLoadingOverlay.style.display = 'none';
        }, { once: true });
        
        videoPreview.load(currentPreviewPath);
        
        if (oldTempPath) {
          window.clipSend.cleanupPreviewRemux(oldTempPath);
        }
      } else {
        console.error("Preview remux failed:", result.error);
        if (previewLoadingOverlay) previewLoadingOverlay.style.display = 'none';
      }
    } catch (err) {
      console.error("Preview remux error:", err);
      if (previewLoadingOverlay) previewLoadingOverlay.style.display = 'none';
    }
  }

  const waveformLoadingOverlay = document.getElementById('waveform-loading-overlay');
  const waveformLoadingText = document.getElementById('waveform-loading-text');
  const waveformCancelBtn = document.getElementById('waveform-cancel-btn');
  let waveformRequestToken = 0;
  let waveformScanCounter = 0;
  let activeWaveformScanId = null;
  let waveformCancelRequested = false;

  function setWaveformLoadingText(text) {
    if (waveformLoadingText) waveformLoadingText.textContent = text;
    else if (waveformLoadingOverlay) waveformLoadingOverlay.textContent = text;
  }

  function cancelPreviousWaveformScan() {
    if (!activeWaveformScanId) return;
    const previousId = activeWaveformScanId;
    activeWaveformScanId = null;
    if (window.clipSend.cancelScan) {
      try {
        Promise.resolve(window.clipSend.cancelScan(previousId)).catch(() => {});
      } catch (err) {}
    }
  }

  async function cancelActiveWaveformScan() {
    const scanId = activeWaveformScanId;
    if (!scanId || waveformCancelRequested) return;
    waveformCancelRequested = true;
    if (waveformCancelBtn) waveformCancelBtn.disabled = true;
    setWaveformLoadingText('Cancelling...');
    try {
      if (window.clipSend.cancelScan) await window.clipSend.cancelScan(scanId);
    } catch (err) {}
  }

  waveformCancelBtn?.addEventListener('click', () => {
    cancelActiveWaveformScan();
  });

  async function loadWaveform(filePath, audioIndex) {
    if (!timeline) return;
    const token = ++waveformRequestToken;
    cancelPreviousWaveformScan();
    waveformCancelRequested = false;
    const showWaveformSetting = document.getElementById('setting-show-waveform');
    if (showWaveformSetting && !showWaveformSetting.checked) {
      timeline.setWaveformData(null);
      if (waveformLoadingOverlay) waveformLoadingOverlay.style.display = 'none';
      return;
    }

    const info = currentMediaInfo;
    const track = info && Array.isArray(info.audioTracks)
      ? info.audioTracks.find(t => t.audioOrdinal === audioIndex)
      : null;
    const timing = track ? audioTimingForTrack(track, info && info.duration) : null;
    const scanId = `waveform-${Date.now()}-${++waveformScanCounter}`;
    activeWaveformScanId = scanId;
    const durationSec = timing && Number(timing.audioDurationSec) > 0
      ? timing.audioDurationSec
      : (info && Number(info.duration) > 0 ? info.duration : undefined);

    if (waveformCancelBtn) waveformCancelBtn.disabled = false;
    setWaveformLoadingText('Extracting waveform...');
    if (waveformLoadingOverlay) waveformLoadingOverlay.style.display = 'flex';
    try {
      const data = await window.clipSend.getWaveformData(filePath, audioIndex, { scanId, durationSec });
      // A slower earlier request must not paint over the clip or track the
      // user has since selected.
      if (token !== waveformRequestToken) return;
      if (activeWaveformScanId === scanId) activeWaveformScanId = null;
      if (waveformCancelRequested) {
        timeline.setWaveformData(null);
        return;
      }
      // The timeline owns the final duration (the video element can disagree
      // with the container), so hand it the raw peaks and the timing instead
      // of aligning against a duration that may change a moment later.
      timeline.setWaveformData(data, timing);
    } catch (err) {
      if (token !== waveformRequestToken) return;
      if (activeWaveformScanId === scanId) activeWaveformScanId = null;
      if (waveformCancelRequested) {
        timeline.setWaveformData(null);
        return;
      }
      console.error('Waveform load error:', err);
      timeline.setWaveformData(null);
    } finally {
      if (token === waveformRequestToken && waveformLoadingOverlay) {
        if (activeWaveformScanId === scanId) activeWaveformScanId = null;
        if (waveformCancelBtn) waveformCancelBtn.disabled = false;
        setWaveformLoadingText('Extracting waveform...');
        waveformLoadingOverlay.style.display = 'none';
      }
    }
  }

  audioTrackSelect.addEventListener('change', (e) => {
    exportState.selectedAudioTrackIndex = parseInt(e.target.value, 10);
    invalidateExportPlan();
    if (currentMediaInfo && currentMediaInfo.filePath) {
      loadPreviewRemux(currentMediaInfo.filePath, exportState.selectedAudioTrackIndex);
      loadWaveform(currentMediaInfo.filePath, exportState.selectedAudioTrackIndex);
    }
  });

  // --- Export Settings UI ---
  const presetSelect = document.getElementById('preset-select');
  const resolutionSelect = document.getElementById('resolution-select');
  const calculateBtn = document.getElementById('calculate-btn');
  const exportBtn = document.getElementById('export-btn');
  const fastCutToggle = document.getElementById('fast-cut-toggle');
  const fastCutHint = document.getElementById('fast-cut-hint');

  const estimateBar = createEstimateBar({
    bar: document.getElementById('export-estimate-bar'),
    vbrLabel: document.getElementById('plan-vbr-label'),
    vbr: document.getElementById('plan-vbr'),
    res: document.getElementById('plan-res'),
    resItem: document.getElementById('plan-res-item'),
    size: document.getElementById('plan-size')
  });

  const progressUI = createProgressUI({
    container: document.getElementById('progress-container'),
    fill: document.getElementById('progress-fill'),
    text: document.getElementById('progress-text'),
    phase: document.getElementById('progress-phase'),
    eta: document.getElementById('progress-eta'),
    cancelBtn: document.getElementById('cancel-btn')
  });

  const warningsUI = createWarningsUI({
    button: document.getElementById('titlebar-warning-btn'),
    modal: document.getElementById('warnings-modal'),
    closeBtn: document.getElementById('close-warnings-btn'),
    content: document.getElementById('warnings-modal-content'),
    countEl: document.getElementById('titlebar-warning-count')
  }, { onAction: handleWarningAction });

  /**
   * Run a warning card's action button. Today the only action is "Trim to fit":
   * the planner refused a size-capped plan and reported the longest clip the
   * target can hold, so pull the Out point to that length (undoable) instead of
   * making the user read the sentence and drag the handle themselves.
   */
  function handleWarningAction(action) {
    if (!action || action.kind !== 'trimToFit' || !action.seconds || !timeline || !currentMediaInfo) return;
    const inPoint = timeline.getTrimIn();
    const maxOut = typeof currentMediaInfo.duration === 'number' && currentMediaInfo.duration > 0
      ? currentMediaInfo.duration
      : inPoint + action.seconds;
    const outPoint = Math.min(inPoint + action.seconds, maxOut);
    if (!(outPoint > inPoint)) return;

    recordUndo('Trim to fit');
    timeline.setTrimIn(inPoint);
    timeline.setTrimOut(outPoint);
    updateTrimDisplay();
    const warningsModal = document.getElementById('warnings-modal');
    if (warningsModal) closeModal(warningsModal);
    toast(`Trimmed to ${formatTrimDur(outPoint - inPoint)} so the clip fits the target size.`);
    invalidateExportPlan();
  }

  let currentPlan = null;
  // The exact settings object that produced currentPlan. Export sends the
  // inputs, not the plan, and main recomputes it; reusing these settings is
  // what makes the recomputed plan identical to the one the estimate shows.
  let currentPlanSettings = null;
  let lastPlanOptions = null; // options used for the last shown plan (re-shown after a mode switch back to Trim)
  let lastWarnings = [];      // warnings tied to the last shown plan
  let lastMergeWarnings = []; // warnings tied to the merge clips (titlebar badge/modal in Merge mode)
  let currentMediaInfo = null;
  let loopEnabled = false;   // loop playback toggle (trim mode)

  const customSizeInputContainer = document.getElementById('custom-size-input-container');
  const customSizeInput = document.getElementById('custom-size-input');

  // Hardcode presets to match presets.js (normally we'd IPC this, but hardcoding for simplicity in UI)
  const presets = [
    { id: 'discord-free', label: '20 MB - Discord (Free)', sizeMB: 20, mode: 'size-limit' },
    { id: 'discord-nitro-basic', label: '50 MB - Discord (Nitro Basic)', sizeMB: 50, mode: 'size-limit' },
    { id: 'discord-nitro', label: '1 GB - Discord (Nitro)', sizeMB: 1000, mode: 'size-limit' },
    { id: 'discord-boost-3', label: '100 MB - Discord (Boost Level 3)', sizeMB: 100, mode: 'size-limit' },
    { id: 'x', label: '512 MB - X', sizeMB: 512, mode: 'size-limit' },
    { id: 'slack', label: '1 GB - Slack', sizeMB: 1024, mode: 'size-limit' },
    { id: 'telegram', label: '2 GB - Telegram', sizeMB: 2048, mode: 'size-limit' },
    { id: 'whatsapp', label: '2 GB - WhatsApp', sizeMB: 2048, mode: 'size-limit' },
    { id: 'custom-size', label: 'Custom Target Size', mode: 'size-limit', isCustom: true },
    { id: 'auto-crf', label: 'Auto (Best Quality)', mode: 'auto', crfValue: 19 }
  ];

  /**
   * Resolved target size (MB) for a preset, or null when the Custom Target
   * Size field does not hold a usable number.
   *
   * Shared by the plan preview and the multi-segment export loop: the loop
   * used to read `preset.sizeMB` directly, which is undefined for the custom
   * preset, so a custom-size multi-trim export silently planned every segment
   * at the planner's 10 MB default instead of the size the user typed.
   */
  function presetTargetSizeMB(preset) {
    if (!preset) return null;
    if (!preset.isCustom) return preset.sizeMB;
    const customVal = parseFloat(customSizeInput ? customSizeInput.value : '');
    return (isNaN(customVal) || customVal <= 0) ? null : customVal;
  }

  // Tighten and Remove Dead Air both run waveform analysis. One lock keeps
  // them from racing each other, and the format reconciler reads it so a
  // trim/preset/format update cannot re-enable either button mid-scan. The
  // active scan's own button stays enabled so a click cancels the scan.
  let audioAnalysisBusy = false;
  let activeAudioScan = null;
  let audioScanCounter = 0;

  function nextAudioScanId() {
    return `scan-${Date.now()}-${++audioScanCounter}`;
  }

  function beginAudioScan(button, busyLabel, kind) {
    const scan = {
      id: nextAudioScanId(),
      button: button || null,
      label: button ? button.textContent : '',
      title: button ? button.title : '',
      kind,
      cancelRequested: false,
      percent: 0
    };
    activeAudioScan = scan;
    audioAnalysisBusy = true;
    syncExportControlsForFormat();
    if (scan.button) {
      scan.button.textContent = busyLabel;
      scan.button.title = 'Click to cancel';
    }
    return scan;
  }

  function updateAudioScanProgress({ scanId, percent } = {}) {
    if (!activeAudioScan || activeAudioScan.id !== scanId) return;
    const pct = Math.max(0, Math.min(100, Math.round(Number(percent) || 0)));
    activeAudioScan.percent = pct;
    if (activeAudioScan.button && !activeAudioScan.cancelRequested) {
      // Keep the progress label shorter than the idle label so the transport
      // bar does not wrap onto a second line while a scan runs.
      const base = activeAudioScan.kind === 'tighten' ? 'Tighten' : 'Gaps';
      activeAudioScan.button.textContent = `${base} ${pct}%`;
    }
  }

  async function cancelActiveAudioScan() {
    const scan = activeAudioScan;
    if (!scan || scan.cancelRequested) return;
    scan.cancelRequested = true;
    if (scan.button) {
      scan.button.textContent = 'Cancelling...';
      scan.button.disabled = true;
    }
    try {
      if (window.clipSend.cancelScan) await window.clipSend.cancelScan(scan.id);
    } catch (err) {}
  }

  function endAudioScan(scan) {
    if (activeAudioScan === scan) activeAudioScan = null;
    audioAnalysisBusy = false;
    if (scan && scan.button) {
      scan.button.textContent = scan.label;
      scan.button.title = scan.title;
      scan.button.disabled = false;
    }
    syncExportControlsForFormat();
  }

  if (typeof window.clipSend.onScanProgress === 'function') {
    window.clipSend.onScanProgress((data) => {
      if (!data || !data.scanId) return;
      if (activeAudioScan && activeAudioScan.id === data.scanId) {
        updateAudioScanProgress(data);
        return;
      }
      if (data.scanId === activeWaveformScanId && !waveformCancelRequested) {
        const pct = Math.max(0, Math.min(100, Math.round(Number(data.percent) || 0)));
        setWaveformLoadingText(`Extracting waveform... ${pct}%`);
      }
    });
  }

  const silencePresetSelect = document.getElementById('silence-preset-select');
  const silencePaddingInput = document.getElementById('silence-padding');

  /**
   * The detector settings shared by Trim and Merge cleanup. The main process
   * owns the preset behavior; the renderer sends the chosen name plus the
   * visible padding value, so both modes and the input agree on the cut.
   */
  // Keep the visible padding in step with the preset the way the detector
  // does. The main process still owns the numbers; this only mirrors the
  // preset's starting value so picking podcast does not silently keep natural
  // padding in the input. A later hand edit still wins.
  const PRESET_PADDING_SEC = { natural: 0.08, podcast: 0.12, aggressive: 0.04, auto: 0.08 };
  silencePresetSelect?.addEventListener('change', () => {
    if (!silencePaddingInput) return;
    const next = PRESET_PADDING_SEC[silencePresetSelect.value];
    if (Number.isFinite(next)) silencePaddingInput.value = String(next);
  });

  function silenceAnalysisOptions() {
    const padding = parseFloat(silencePaddingInput ? silencePaddingInput.value : '');
    return {
      preset: silencePresetSelect ? silencePresetSelect.value : 'natural',
      paddingSec: Number.isFinite(padding) ? Math.min(0.25, Math.max(0, padding)) : 0.08
    };
  }

  /**
   * Fade inside the room tone that the cleanup actually kept. The fade is
   * capped by that stored padding (not the live control), so changing padding
   * after Apply cannot quietly reramp a cut that was already reviewed. Zero
   * padding means no fade: there is no room tone to spend on it, and a forced
   * ramp would eat the first/last audio frame of speech.
   */
  function exportEdgeFadeSec(paddingSec = null) {
    return cleanupEdgeFadeSec(paddingSec);
  }

  /** Shortest padding across cleaned merge clips, so no clip fades into speech. */
  function mergeEdgeFadeSec() {
    const paddings = mergeClips
      .filter(clip => clip.deadAirRemoved)
      .map(clip => Number(clip.deadAirPaddingSec) || 0);
    return paddings.length > 0 ? exportEdgeFadeSec(Math.min(...paddings)) : 0;
  }

  // A scanned result waits here while the review modal is open. Nothing is
  // applied until Apply, and the captured edit is checked again at that point.
  let pendingDeadAir = null;
  const deadAirModal = document.getElementById('dead-air-modal');
  const deadAirSummary = document.getElementById('dead-air-summary');
  const deadAirPreview = document.getElementById('dead-air-preview');
  const deadAirGapList = document.getElementById('dead-air-gap-list');
  const deadAirApplyBtn = document.getElementById('dead-air-apply-btn');
  const deadAirHint = document.getElementById('dead-air-hint');
  const deadAirCancelBtn = document.getElementById('dead-air-cancel-btn');
  const closeDeadAirModalBtn = document.getElementById('close-dead-air-modal-btn');

  function closeDeadAirReview() {
    pendingDeadAir = null;
    if (timeline) timeline.setPreviewGaps([]);
    if (deadAirPreview) deadAirPreview.innerHTML = '';
    if (deadAirModal) closeModal(deadAirModal);
  }

  /** The parts of the scan that will actually be removed, after padding. */
  function removedRangesBetween(segments, startSec, endSec) {
    const removed = [];
    let cursor = startSec;
    for (const segment of segments) {
      if (segment.startSec > cursor) removed.push({ startSec: cursor, endSec: segment.startSec });
      cursor = Math.max(cursor, segment.endSec);
    }
    if (cursor < endSec) removed.push({ startSec: cursor, endSec });
    return removed;
  }

  /** Draw the whole trimmed clip with its removed spans in red. */
  function renderDeadAirPreview(sections, startSec, endSec) {
    if (!deadAirPreview) return;
    deadAirPreview.innerHTML = '';
    const span = Math.max(0, endSec - startSec);
    if (span <= 0) return;
    for (const gap of removedRangesBetween(sections, startSec, endSec)) {
      const band = document.createElement('div');
      band.className = 'dead-air-preview-gap';
      band.style.left = `${((gap.startSec - startSec) / span) * 100}%`;
      band.style.width = `${((gap.endSec - gap.startSec) / span) * 100}%`;
      deadAirPreview.appendChild(band);
    }
  }

  function showDeadAirReview(pending) {
    pendingDeadAir = pending;
    const { result, mode, source } = pending;
    const gaps = Array.isArray(result.gaps) ? result.gaps : [];
    const sections = Array.isArray(result.segments) ? result.segments : [];
    const gapLabel = gaps.length === 1 ? 'gap' : 'gaps';
    const removedLabel = result.removedSec >= 1
      ? formatTrimDur(result.removedSec)
      : `${result.removedSec.toFixed(1)}s`;

    if (deadAirSummary) {
      const where = mode === 'merge'
        ? `clip ${source.clipIndex + 1}`
        : `the ${formatTrimDur(source.trimIn)}-${formatTrimDur(source.trimOut)} range`;
      deadAirSummary.textContent =
        `Found ${gaps.length} ${gapLabel} in ${where}. ` +
        `Applying keeps ${sections.length} audible ${sections.length === 1 ? 'section' : 'sections'} ` +
        `and removes ${removedLabel}.`;
    }

    if (deadAirGapList) {
      deadAirGapList.innerHTML = '';
      // Sub-second pauses are common; m:ss would render both ends as 0:00.
      const gapTime = (seconds) => seconds < 1
        ? `${Number(seconds).toFixed(2)}s`
        : formatTrimDur(seconds);
      gaps.slice(0, 8).forEach((gap) => {
        const row = document.createElement('div');
        row.textContent = `${gapTime(gap.startSec)} - ${gapTime(gap.endSec)}`;
        deadAirGapList.appendChild(row);
      });
      if (gaps.length > 8) {
        const more = document.createElement('div');
        more.textContent = `+ ${gaps.length - 8} more`;
        deadAirGapList.appendChild(more);
      }
    }

    // Show the padded cut, not the raw silent run: the kept room tone should
    // not look like it is about to disappear. The modal bar is the only
    // pre-Apply view in Merge Mode, where the clip strip sits behind it.
    renderDeadAirPreview(sections, source.trimIn, source.trimOut);
    if (mode === 'trim' && timeline) {
      timeline.setPreviewGaps(removedRangesBetween(sections, source.trimIn, source.trimOut));
    }
    if (deadAirHint) {
      deadAirHint.textContent = mode === 'merge'
        ? 'Applying keeps the listed ranges; the merge preview and export will skip the removed gaps. This records an undo step.'
        : 'The red bands on the timeline show what will be removed. Applying still records an undo step.';
    }
    if (deadAirModal) openModal(deadAirModal);
  }

  function pendingEditStillValid() {
    if (!pendingDeadAir) return false;
    if (exportInProgress()) return false;
    if (pendingDeadAir.mode === 'trim') return !audioEditChanged(pendingDeadAir.source);
    const { source } = pendingDeadAir;
    const clipIn = typeof source.clip.trimIn === 'number' ? source.clip.trimIn : 0;
    const clipOut = typeof source.clip.trimOut === 'number'
      ? source.clip.trimOut
      : (source.clip.mediaInfo && source.clip.mediaInfo.duration) || 0;
    return currentMergeMode &&
      mergeClips[source.clipIndex] === source.clip &&
      clipIn === source.trimIn &&
      clipOut === source.trimOut &&
      normalizeClipAudioOrdinal(source.clip) === source.audioIndex &&
      (formatSelect ? formatSelect.value : 'mp4') === source.format;
  }

  function applyTrimDeadAir(pending) {
    const { source, result } = pending;
    // Capture first, push only after the timeline accepts the ranges. A
    // rejected apply must not leave an identical snapshot on the undo stack.
    const undoSnapshot = captureCurrentState();
    const cleanedSegments = cleanupSegmentsWithEdgeFades(result);
    const applied = timeline.setSegmentsFromRanges(cleanedSegments, result.paddingSec);
    if (!applied) {
      toast('No usable audible sections found.');
      return;
    }
    pushUndoSnapshot(undoSnapshot);
    if (multiTrimEnable) multiTrimEnable.checked = true;
    timeline.resetView();

    const first = cleanedSegments[0];
    timeline.setPlayhead(first.startSec);
    if (videoPreview) {
      videoPreview.pause();
      videoPreview.seekTo(first.startSec);
    }
    if (controlBar) controlBar.updateTimecode(first.startSec);
    updateTrimDisplay();
    invalidateExportPlan();

    const rangeLabel = `${formatTrimDur(source.trimIn)}-${formatTrimDur(source.trimOut)}`;
    const removedLabel = result.removedSec >= 1
      ? formatTrimDur(result.removedSec)
      : `${result.removedSec.toFixed(1)}s`;
    const gapLabel = result.gaps.length === 1 ? 'gap' : 'gaps';
    toast(
      `Removed ${removedLabel} of dead air from ${rangeLabel} across ${result.gaps.length} ${gapLabel}.`,
      'success',
      { action: undoToastAction(undoSnapshot) }
    );
  }

  function applyMergeDeadAir(pending) {
    const { source, result } = pending;
    const undoSnapshot = captureCurrentState();
    pushUndoSnapshot(undoSnapshot);
    const cleanedSegments = cleanupSegmentsWithEdgeFades(result);
    source.clip.segments = cleanedSegments.map(segment => ({ ...segment }));
    source.clip.trimIn = cleanedSegments[0].startSec;
    source.clip.trimOut = result.segments[result.segments.length - 1].endSec;
    source.clip.deadAirRemoved = true;
    source.clip.deadAirPaddingSec = Number(result.paddingSec) || 0;
    updateMergeUI();
    const removedLabel = result.removedSec >= 1
      ? formatTrimDur(result.removedSec)
      : `${result.removedSec.toFixed(1)}s`;
    toast(
      `Removed ${removedLabel} of dead air from clip ${source.clipIndex + 1}.`,
      'success',
      { action: undoToastAction(undoSnapshot) }
    );
  }

  deadAirApplyBtn?.addEventListener('click', () => {
    if (!pendingDeadAir) return;
    if (!pendingEditStillValid()) {
      closeDeadAirReview();
      toast('The edit changed while the gaps were under review, so nothing was applied.');
      return;
    }
    const pending = pendingDeadAir;
    closeDeadAirReview();
    if (pending.mode === 'merge') applyMergeDeadAir(pending);
    else applyTrimDeadAir(pending);
  });
  deadAirCancelBtn?.addEventListener('click', closeDeadAirReview);
  closeDeadAirModalBtn?.addEventListener('click', closeDeadAirReview);
  deadAirModal?.addEventListener('click', (e) => {
    if (e.target === deadAirModal) closeDeadAirReview();
  });

  /**
   * Enable or disable Fast cut from the current edit, and keep its helper text
   * honest about why it is unavailable or what it changes about the cut.
   */
  function syncFastCutControl() {
    if (!fastCutToggle) return;
    const format = formatSelect ? formatSelect.value : 'mp4';
    const preset = presets.find(p => p.id === (presetSelect ? presetSelect.value : ''));
    const segments = timeline && timeline.getSegments ? timeline.getSegments() : [];
    const isMultiTrim = !!(timeline && timeline.isMultiTrim && segments.length > 1);
    const paddingSec = timeline ? timeline.deadAirPaddingSec : null;
    const edgeFadeSec = timeline && timeline.isMultiTrim ? exportEdgeFadeSec(paddingSec) : 0;
    const firstEdgeFades = cleanupSegmentEdgeFades(segments[0], paddingSec);
    const reason = fastCutBlockedReason({
      mediaInfo: currentMediaInfo,
      format,
      presetMode: preset ? (preset.mode || 'size-limit') : 'size-limit',
      isCustom: !!(preset && preset.isCustom),
      isMerge: currentMergeMode,
      isMultiTrim,
      resolution: resolutionSelect ? resolutionSelect.value : 'native',
      cropEnabled: !!(cropManager && cropManager.getCropSettings && cropManager.getCropSettings().enable),
      hasWatermark: !!watermarkState,
      playbackSpeed: exportState.playbackSpeed,
      audioVolume: playbackVolume(),
      audioMuted: playbackMuted(),
      edgeFadeSec: Math.max(edgeFadeSec, firstEdgeFades.inSec || 0, firstEdgeFades.outSec || 0),
      selectedAudioTrackIndex: exportState.selectedAudioTrackIndex
    });
    fastCutToggle.disabled = !!reason;
    fastCutToggle.title = reason || 'Copies video and audio without re-encoding; the cut lands on the nearest keyframe.';
    if (fastCutHint) {
      fastCutHint.textContent = reason || 'Copies video and audio without re-encoding. The cut lands on the nearest keyframe, not the exact frame.';
    }
    if (reason && fastCutToggle.checked) fastCutToggle.checked = false;
  }

  /**
   * Reconcile the shared Export Settings controls with the current format and
   * mode. This used to be three partial copies (format change, trim display,
   * mode switch) that drifted: GIF showed a "Merged" output option its export
   * ignores, and changing format hid the custom-size input while the Custom
   * preset was still selected. One owner, one rule.
   */
  function syncExportControlsForFormat() {
    const format = formatSelect ? formatSelect.value : 'mp4';
    const isMp3 = format === 'mp3';
    const isGif = format === 'gif';
    const isMerge = currentMergeMode;
    const preset = presets.find(p => p.id === (presetSelect ? presetSelect.value : ''));
    const isCustom = !!(preset && preset.isCustom);

    const audioControl = document.getElementById('audio-track-control');
    if (audioControl) {
      // GIF is video-only. Lock only the track picker: Multi-Trim lives in the
      // same panel and GIF still writes one file per kept segment.
      audioControl.style.opacity = isGif ? '0.5' : '1';
      audioControl.style.pointerEvents = isGif ? 'none' : 'auto';
    }

    if (presetSelect) {
      // Merged GIFs go through the palette encoder, which has no size loop;
      // offering a cap it will not chase is a false promise.
      const presetIgnored = isMp3 || (isMerge && isGif);
      presetSelect.disabled = presetIgnored;
      presetSelect.title = isMp3
        ? 'Audio-only exports have no size target'
        : (isMerge && isGif ? 'Merged GIFs ignore the size target' : '');
    }
    if (resolutionSelect) resolutionSelect.disabled = isMp3;

    // Remove Dead Air creates several kept spans. MP4/WebM and MP3 can join
    // those spans into one file; GIF cannot, so it keeps the separate-file
    // guard. After a multi-trim exists there is no single range left to scan.
    const currentSegments = timeline && timeline.getSegments ? timeline.getSegments() : [];
    const hasMultiTrimSegments = !!(timeline && timeline.isMultiTrim && currentSegments.length > 1);
    const activeScanButton = activeAudioScan ? activeAudioScan.button : null;
    const activeScanCancelling = !!(activeAudioScan && activeAudioScan.cancelRequested);
    const deadAirBtn = document.getElementById('remove-dead-air-btn');
    if (deadAirBtn) {
      const deadAirBlocked = isGif || hasMultiTrimSegments;
      deadAirBtn.disabled = activeScanButton === deadAirBtn
        ? activeScanCancelling
        : (deadAirBlocked || audioAnalysisBusy);
      deadAirBtn.title = activeScanButton === deadAirBtn && !activeScanCancelling
        ? 'Click to cancel'
        : (isGif
          ? 'Remove Dead Air is available for MP4, WebM, and MP3, which merge the segments back into one file'
          : (hasMultiTrimSegments
            ? 'Turn off Multi-Trim to scan a single trim range'
            : 'Cut silent gaps inside the current trim and keep the audible parts'));
    }

    // Tighten changes the active segment's In/Out points. On a multi-trim edit
    // that would silently rewrite one segment, so require a single trim first.
    const tightenBtn = document.getElementById('tighten-btn');
    if (tightenBtn) {
      tightenBtn.disabled = activeScanButton === tightenBtn
        ? activeScanCancelling
        : (audioAnalysisBusy || hasMultiTrimSegments);
      tightenBtn.title = activeScanButton === tightenBtn && !activeScanCancelling
        ? 'Click to cancel'
        : (hasMultiTrimSegments
          ? 'Turn off Multi-Trim to use Tighten'
          : 'Trim silent lead-in and tail (dead air) from the clip');
    }

    const mergeDeadAirBtn = document.getElementById('merge-remove-dead-air-btn');
    if (mergeDeadAirBtn) {
      mergeDeadAirBtn.disabled = activeScanButton === mergeDeadAirBtn
        ? activeScanCancelling
        : audioAnalysisBusy;
    }

    if (customSizeInputContainer) {
      customSizeInputContainer.style.display =
        (isCustom && !isMp3 && !(isMerge && isGif)) ? 'block' : 'none';
    }

    const multiExportModeContainer = document.getElementById('multi-export-mode-container');
    if (multiExportModeContainer) {
      // GIF writes one file per segment; MP3 always joins, so neither offers a
      // choice. Video formats keep the explicit Output Mode selector.
      multiExportModeContainer.style.display =
        (!isMerge && !isMp3 && !isGif && currentSegments.length > 1) ? 'block' : 'none';
    }
    syncFastCutControl();
  }

  /**
   * Track timing for audio analysis. Use the encoded duration when it is
   * available; otherwise estimate the remaining clip span so a track is never
   * rejected merely for missing metadata. The signed start is always preserved
   * so audio that begins before or after the video stays correctly placed.
   */
  function audioTimingForTrack(track, clipDurationSec) {
    if (!track) return { audioStartSec: undefined, audioDurationSec: undefined };

    const parsedStart = Number(track.startSec);
    const startSec = Number.isFinite(parsedStart) ? parsedStart : 0;
    let durationSec = Number(track.durationSec);

    // Preserve the start offset even when the container does not report a
    // duration. The remaining clip span is the safest available estimate; use
    // the signed start so a track beginning before the video covers the end of
    // the clip instead of stopping short.
    if (!Number.isFinite(durationSec) || durationSec <= 0) {
      const clipDuration = Number(clipDurationSec);
      durationSec = Number.isFinite(clipDuration) && clipDuration > 0
        ? Math.max(0, clipDuration - startSec)
        : undefined;
    }

    return {
      audioStartSec: startSec,
      audioDurationSec: Number.isFinite(durationSec) && durationSec > 0 ? durationSec : undefined
    };
  }

  /** Capture the edit that an async audio analysis belongs to. */
  function captureAudioEdit() {
    const tracks = currentMediaInfo && Array.isArray(currentMediaInfo.audioTracks)
      ? currentMediaInfo.audioTracks
      : [];
    const track = tracks.find(t => t.audioOrdinal === exportState.selectedAudioTrackIndex);
    return {
      info: currentMediaInfo,
      timeline,
      format: formatSelect ? formatSelect.value : 'mp4',
      mergeMode: currentMergeMode,
      audioIndex: exportState.selectedAudioTrackIndex,
      ...audioTimingForTrack(track, currentMediaInfo && currentMediaInfo.duration),
      trimIn: timeline ? timeline.getTrimIn() : 0,
      trimOut: timeline ? timeline.getTrimOut() : 0
    };
  }

  /** True when the clip, mode, format, track or trim changed during the await. */
  function audioEditChanged(source) {
    return currentMediaInfo !== source.info ||
      !currentMediaInfo || currentMediaInfo.filePath !== source.info.filePath ||
      timeline !== source.timeline || currentMergeMode !== source.mergeMode ||
      exportState.selectedAudioTrackIndex !== source.audioIndex ||
      !timeline ||
      timeline.getTrimIn() !== source.trimIn || timeline.getTrimOut() !== source.trimOut ||
      (formatSelect ? formatSelect.value : 'mp4') !== source.format;
  }

  presets.forEach(p => {
    const opt = document.createElement('option');
    opt.value = p.id;
    opt.textContent = p.label;
    presetSelect.appendChild(opt);
  });
  
  // Set default to 20 MB Discord Free
  presetSelect.value = 'discord-free';

  presetSelect.addEventListener('change', () => {
    invalidateExportPlan();
    syncExportControlsForFormat();
    updateMergeEstimate();
    scheduleMergeSessionSave();
  });

  fastCutToggle?.addEventListener('change', () => {
    invalidateExportPlan();
  });

  customSizeInput?.addEventListener('input', () => {
    invalidateExportPlan();
    updateMergeEstimate();
    scheduleMergeSessionSave();
  });

  function clearExportPlan() {
    currentPlan = null;
    currentPlanSettings = null;
    estimateBar.hide();
    showWarnings([]);
  }

  /**
   * Fill the Resolution dropdown for a source with these dimensions.
   *
   * Tiers key off the SHORT edge so portrait and landscape sources get the
   * same list, and a tier equal to the source's own short edge is skipped:
   * it would only restate Native. The long edge follows the source's aspect
   * ratio, rounded to the nearest even pixel.
   *
   * @param {Object} mediaInfo - probed source (width/height)
   * @param {Object} [opts]
   * @param {boolean} [opts.preserveSelection] - keep the current pick when the
   *        rebuilt list still offers it. Merge mode rebuilds this list whenever
   *        the clip set changes, and a deliberate choice has to survive an
   *        unrelated update; without the option the list resets to Native.
   */
  function populateResolutions(mediaInfo, { preserveSelection = false } = {}) {
    const previousValue = resolutionSelect.value;
    resolutionSelect.innerHTML = '';
    const nativeOpt = document.createElement('option');
    nativeOpt.value = 'native';
    nativeOpt.textContent = `Native (${mediaInfo.width}x${mediaInfo.height})`;
    resolutionSelect.appendChild(nativeOpt);

    const isPortrait = mediaInfo.height > mediaInfo.width;
    const shortEdge = Math.min(mediaInfo.width, mediaInfo.height);
    const longEdge = Math.max(mediaInfo.width, mediaInfo.height);
    
    const STANDARD_HEIGHTS = [
      { label: '1440p', size: 1440 },
      { label: '1080p', size: 1080 },
      { label: '720p', size: 720 },
      { label: '480p', size: 480 }
    ];

    STANDARD_HEIGHTS.forEach(preset => {
      if (preset.size < shortEdge) {
        const scale = preset.size / shortEdge;
        // Round the long edge to the nearest EVEN pixel. H.264 and AV1 need
        // even dimensions, and rounding first and stepping down to even after
        // always lands on the value below the exact fit: 480p of a 2560x1440
        // source came out 852x480, a hair wider than 16:9, when 854x480 is the
        // exact fit and is the size the planner's own 480p quality floor uses.
        // Halving before rounding keeps whichever even value is actually
        // closest to the source's aspect ratio.
        const newLong = Math.round((longEdge * scale) / 2) * 2;
        
        const w = isPortrait ? preset.size : newLong;
        const h = isPortrait ? newLong : preset.size;
        
        const opt = document.createElement('option');
        opt.value = `${w}x${h}`;
        opt.textContent = `${preset.label} (${w}x${h})`;
        resolutionSelect.appendChild(opt);
      }
    });

    const stillOffered = preserveSelection && previousValue &&
      !!resolutionSelect.querySelector(`option[value="${previousValue}"]`);
    resolutionSelect.value = stillOffered ? previousValue : 'native';
  }

  /**
   * Rebuild the Resolution list for whichever source the active mode exports.
   *
   * The dropdown is shared by both modes, so it has to follow the mode you are
   * in. Merge mode used to leave it on whatever Trim mode last loaded, which
   * offered resolutions unrelated to the clips being merged. A 1080p file's
   * list is only 720p/480p (tiers are capped below the source's short edge),
   * and could even offer a size above the clips.
   *
   * Merge mode uses the FIRST clip, because that is what the merge natively
   * produces: merger._runConcatFilter scales and pads every clip to
   * clips[0].width/height/fps, so a smaller first clip really does pull the
   * whole merge down to its size.
   */
  function syncResolutionOptions() {
    const reference = currentMergeMode
      ? (mergeClips[0] && mergeClips[0].mediaInfo)
      : currentMediaInfo;
    // Nothing measurable is loaded: leave the list alone rather than blanking
    // options the other mode may still be using.
    if (!reference || !reference.width || !reference.height) return;
    populateResolutions(reference, { preserveSelection: true });
  }

  resolutionSelect.addEventListener('change', invalidateExportPlan);
  resolutionSelect.addEventListener('change', scheduleMergeSessionSave);

  function showWarnings(warnings) {
    lastWarnings = warnings || [];
    // Only trim-mode warnings claim the title-bar badge while in Trim mode;
    // merge warnings take over while in Merge mode (mode switches restore the
    // right set in updateExportPanelForMode).
    if (!currentMergeMode) warningsUI.show(lastWarnings);
  }

  // --- Non-blocking error dialog ---
  // window.alert() is a native modal that is known to leave Electron's
  // frameless windows unresponsive after dismissal, and it can't show the
  // raw ffmpeg tail behind an error. All error paths route through this
  // in-app modal instead (same overlay manager as every other dialog).
  const errorModal = document.getElementById('error-modal');
  const errorModalTitle = document.getElementById('error-modal-title');
  const errorModalMessage = document.getElementById('error-modal-message');
  const errorModalDetails = document.getElementById('error-modal-details');
  const errorModalDetailsText = document.getElementById('error-modal-details-text');
  const closeErrorModalBtn = document.getElementById('close-error-modal-btn');
  const errorModalOkBtn = document.getElementById('error-modal-ok-btn');

  function showErrorDialog(message, { title = 'Error', details = '' } = {}) {
    if (!errorModal) {
      alert(message); // last-resort fallback (no modal in DOM)
      return;
    }
    if (errorModalTitle) errorModalTitle.textContent = title;
    if (errorModalMessage) errorModalMessage.textContent = message;
    if (errorModalDetails && errorModalDetailsText) {
      const hasDetails = !!(details && details.trim());
      errorModalDetails.style.display = hasDetails ? 'block' : 'none';
      if (hasDetails) {
        errorModalDetailsText.textContent = details;
        // Expanded by default so the raw tail is visible even when the
        // message is a short summary (e.g. "FFmpeg exited with code 69.").
        errorModalDetails.open = true;
      }
    }
    openModal(errorModal);
  }
  function closeErrorDialog() {
    closeModal(errorModal);
  }
  closeErrorModalBtn?.addEventListener('click', closeErrorDialog);
  errorModalOkBtn?.addEventListener('click', closeErrorDialog);
  errorModal?.addEventListener('click', (e) => {
    if (e.target === errorModal) closeErrorDialog();
  });

  const formatSelect = document.getElementById('format-select');
  if (formatSelect) {
    formatSelect.addEventListener('change', () => {
      invalidateExportPlan();
      syncExportControlsForFormat();
      updateMergeEstimate();
      scheduleMergeSessionSave();
    });
  }

  // --- Live export estimates ---
  // Planning is pure arithmetic in the main process, so the estimate updates
  // itself on every relevant change instead of waiting for the button. The
  // scheduler coalesces bursts (a trim drag fires many change events); the
  // token guards against an out-of-order IPC reply painting a stale plan.
  let planRunToken = 0;
  const planScheduler = createPlanScheduler({ run: () => computePlanNow() });

  /**
   * Drop the current plan and queue a fresh one. Used everywhere a setting
   * change makes the existing estimate wrong (trim, preset, format, speed,
   * crop, watermark, audio track).
   */
  function invalidateExportPlan() {
    syncFastCutControl();
    currentPlan = null;
    currentPlanSettings = null;
    estimateBar.hide();
    showWarnings([]);
    planScheduler.schedule();
    // Every path that changes the plan also changes what reopening this clip
    // should restore, so this is the natural hook for the debounced save.
    scheduleResumeSave();
  }

  /** Current export audio gain (the preview volume slider). */
  function playbackVolume() {
    const state = settings && settings.getPlaybackState ? settings.getPlaybackState() : null;
    return state && typeof state.volume === 'number' ? state.volume : 1;
  }

  /** Whether the transport is muted (drops the audio stream on export). */
  function playbackMuted() {
    const state = settings && settings.getPlaybackState ? settings.getPlaybackState() : null;
    return !!(state && state.muted);
  }

  /**
   * Assemble the plan request from current UI state, or null when it cannot be
   * answered yet (nothing loaded). An invalid custom size comes back as
   * `{ invalid }` so the caller can warn without an IPC round trip.
   */
  async function buildTrimPlanRequest() {
    if (!currentMediaInfo || !timeline) return null;

    const selectedFormat = formatSelect ? formatSelect.value : 'mp4';
    const isMp3 = selectedFormat === 'mp3';
    const preset = presets.find(p => p.id === presetSelect.value);

    let targetSizeMB = preset ? presetTargetSizeMB(preset) : 20;
    let mode = preset ? (preset.mode || 'size-limit') : 'size-limit';

    if (preset && preset.isCustom && !isMp3) {
      if (targetSizeMB == null) {
        return { invalid: 'Please enter a valid target size in MB (greater than 0).' };
      }
      mode = 'size-limit';
    }

    let manualResolution = null;
    if (resolutionSelect.value !== 'native') {
      const parts = resolutionSelect.value.split('x');
      manualResolution = {
        width: parseInt(parts[0], 10),
        height: parseInt(parts[1], 10)
      };
    }

    const segments = timeline.getSegments();
    const cleanupPaddingSec = timeline.deadAirPaddingSec;
    const edgeFadeSec = timeline.isMultiTrim ? exportEdgeFadeSec(cleanupPaddingSec) : 0;
    const firstEdgeFades = cleanupSegmentEdgeFades(segments[0], cleanupPaddingSec);

    const fastCut = !!(fastCutToggle && fastCutToggle.checked && !fastCutToggle.disabled);
    const settings = {
      mode: mode,
      targetSizeMB: fastCut ? undefined : targetSizeMB,
      crfValue: preset ? preset.crfValue : undefined,
      fastCut,
      selectedAudioTrackIndex: exportState.selectedAudioTrackIndex,
      hwAccel: document.getElementById('setting-hw-accel').value,
      videoCodec: currentVideoCodec(),
      encoders: encoderCaps,
      manualResolution,
      disableAutoDownscale: document.getElementById('setting-disable-downscale').checked,
      crop: cropManager ? cropManager.getCropSettings() : { enable: false },
      outputFormat: selectedFormat,
      maxQuality: await window.clipSend.getSetting('maxQuality'),
      playbackSpeed: exportState.playbackSpeed,
      watermark: await watermarkForExport(),
      // Multi-segment exports are usually cut at silence boundaries; a very
      // short ramp keeps the joins from clicking without changing the sound.
      // Cleanup ranges can lose the room tone at one edge, so each edge has
      // its own fade length rather than fading speech that starts at 0.
      audioEdgeFadeSec: edgeFadeSec,
      audioEdgeFadeInSec: firstEdgeFades.inSec,
      audioEdgeFadeOutSec: firstEdgeFades.outSec,
      // Export audio: the preview volume slider and mute button now reach the
      // file, so what you hear in the app is what the export sounds like.
      audio: { volume: playbackVolume(), muted: playbackMuted() }
    };

    const exportModeSelect = document.getElementById('export-mode-select');

    // Plan the same window the export will write. GIF stays separate and
    // writes one file per segment, so planning its full span can fail a limit
    // that each segment fits. MP4/WebM/MP3 join the spans and plan the whole
    // selection.
    const { trimIn: calcTrimIn, trimOut: calcTrimOut } = trimPlanWindow({
      segments,
      selectedMode: exportModeSelect ? exportModeSelect.value : 'separate',
      outputFormat: selectedFormat,
      trimIn: timeline.getTrimIn(),
      trimOut: timeline.getTrimOut(),
      totalDuration: timeline.getTrimDuration()
    });

    return { settings, isMp3, calcTrimIn, calcTrimOut };
  }

  /**
   * Turn a refused plan into a warning card, attaching the one-click fix when
   * the planner reported what would work (export-planner's buildPlanFix).
   */
  function planFailureWarning(result) {
    const warning = { id: 'error', title: 'Plan generation failed', body: result.error };
    const fix = result.planFix;
    if (fix && fix.maximumClipDurationSec > 0) {
      warning.action = {
        kind: 'trimToFit',
        seconds: fix.maximumClipDurationSec,
        label: `Trim to ${formatTrimDur(fix.maximumClipDurationSec)} to fit`
      };
    }
    return warning;
  }

  /** Recompute the plan and paint the estimate bar plus warnings. */
  async function computePlanNow() {
    const request = await buildTrimPlanRequest();
    if (!request) return;
    if (request.invalid) {
      showWarnings([{ id: 'error', title: 'Invalid target size', body: request.invalid }]);
      return;
    }
    const { settings, isMp3, calcTrimIn, calcTrimOut } = request;
    const token = ++planRunToken;
    try {
      const result = await window.clipSend.calculatePlan({
        mediaInfo: currentMediaInfo,
        trimIn: calcTrimIn,
        trimOut: calcTrimOut,
        settings
      });
      if (token !== planRunToken) return; // a newer request already won

      if (result.success) {
        currentPlan = result.plan;
        currentPlanSettings = settings;
        lastPlanOptions = { isMp3, outputFormat: settings.outputFormat, mode: settings.mode };
        // A plan that lands while Timelapse is open stays cached without
        // painting: the Trim estimate bar and its Start Export button belong to
        // Trim only and are restored on the switch back.
        if (currentTimelapseMode) return;
        estimateBar.show(currentPlan, lastPlanOptions);
        const allWarnings = buildPlanWarnings(currentPlan, {
          isVFR: currentMediaInfo.isVFR,
          outputFormat: settings.outputFormat,
          trimDuration: timeline.getTrimDuration(),
          targetSizeMB: settings.targetSizeMB,
          trimIn: calcTrimIn,
          videoDuration: currentMediaInfo.videoDuration,
          duration: currentMediaInfo.duration
        });
        showWarnings(allWarnings);
      } else if (!currentTimelapseMode) {
        showWarnings([planFailureWarning(result)]);
      }
    } catch (err) {
      if (token !== planRunToken) return;
      showWarnings([{ id: 'error', title: 'Plan generation error', body: err.message }]);
    }
  }

  /** The explicit Recalculate button: run now instead of waiting the debounce. */
  calculateBtn.addEventListener('click', () => {
    if (!currentMediaInfo || !timeline) return;
    calculateBtn.disabled = true;
    calculateBtn.textContent = 'Calculating...';
    Promise.resolve(planScheduler.flush()).finally(() => {
      calculateBtn.disabled = false;
      calculateBtn.textContent = 'Recalculate';
    });
  });

  async function executeExportWithRetry(basePlan, fallback = false) {
    const exportModeSelect = document.getElementById('export-mode-select');
    const segments = timeline.getSegments().sort((a, b) => a.in - b.in);
    const isMulti = timeline.isMultiTrim && segments.length > 1;
    // Format/mode rules (GIF stays separate, MP3 joins, merged needs multiple
    // segments) live in export-runner.js so they can be tested on their own.
    const { isMp3, exportMode, isMerged } = resolveExportMode({
      outputFormat: basePlan.outputFormat,
      isMultiTrim: isMulti,
      selectedMode: exportModeSelect ? exportModeSelect.value : 'separate'
    });

    // Resolved before the segments encode, so it is held outside the try: an
    // abort anywhere still hands the destination back (see the finally).
    let mergedFinalDest = null;

    try {
      const hwAccel = fallback ? 'cpu' : (await window.clipSend.getSetting('hwAccel') || 'auto');
      const encoderName = fallback ? 'libx264' : (basePlan.encoder || 'libx264');
      
      if (isMerged) {
        // Pass the source clip's context so the trim filename template can
        // render ({name}, {res}, {size}, {codec}) for the merged file name.
        mergedFinalDest = await window.clipSend.resolveMergeDestination(
          buildMergeDestination({ mediaInfo: currentMediaInfo, plan: basePlan })
        );
        if (!mergedFinalDest) {
          progressUI.hide();
          return;
        }
        // Segments and the final merge follow the format picker (WebM segments
        // pre-encode as VP9/Opus webm; AV1-in-MP4 stays MP4).
      }

      let generatedTempFiles = [];
      
      exportProgressState.isActive = true;
      exportProgressState.totalSegments = segments.length;
      exportProgressState.durations = segments.map(s => s.out - s.in);
      exportProgressState.totalDuration = exportProgressState.durations.reduce((sum, d) => sum + d, 0);
      exportProgressState.accumulatedDuration = 0;
      exportProgressState.segmentIndex = 0;

      const segmentResults = [];
      
      const doCleanup = async () => {
        if (generatedTempFiles.length > 0) {
          await window.clipSend.cleanupFiles(generatedTempFiles);
          generatedTempFiles = [];
        }
      };

      // Hoisted so the merge phase below can read the last segment's plan:
      // declared inside the loop it is out of scope after it, and referencing
      // it there throws "segPlan is not defined" (this broke every multi-trim
      // merged export, WebM and MP4 alike). All segments are pre-encoded with
      // the same settings, so the final segment's plan represents the whole
      // set's format and codec.
      let segPlan = null;
      // Sum of the per-segment output durations (already speed-adjusted by the
      // planner). The merge handler needs this to verify the joined file
      // against the size cap: a target-size re-encode without a duration has
      // no bitrate to aim at.
      let totalSegmentDurationSec = 0;

      for (let i = 0; i < segments.length; i++) {
        exportProgressState.segmentIndex = i;
        const seg = segments[i];
        segPlan = buildSegmentPlan(basePlan, seg, encoderName);
        let segSettings = currentPlanSettings;
        
        // Re-plan per segment for multi-trim, and also on a hardware-encoder
        // CPU fallback: the original plan's args still point at the failed
        // hardware encoder, so rebuilding them with hwAccel='cpu' is what
        // actually makes the retry use libx264/libsvtav1.
        if (isMulti || fallback) {
          const presetId = presetSelect.value;
          const preset = presets.find(p => p.id === presetId);
          
          let manualResolution = null;
          if (resolutionSelect && resolutionSelect.value !== 'native') {
            const parts = resolutionSelect.value.split('x');
            manualResolution = {
              width: parseInt(parts[0], 10),
              height: parseInt(parts[1], 10)
            };
          }
          
          // Mode/target rules (fallback rebuild, MP3 default, custom target,
          // merged bitrate) live in export-runner.js; the settings around them
          // are still gathered here from the live controls.
          const settings = buildSegmentSettings({
            basePlan,
            preset,
            isMp3,
            exportMode,
            fallback,
            context: {
              selectedAudioTrackIndex: exportState.selectedAudioTrackIndex,
              hwAccel: hwAccel,
              videoCodec: currentVideoCodec(),
              encoders: encoderCaps,
              disableAutoDownscale: document.getElementById('setting-disable-downscale').checked,
              crop: cropManager ? cropManager.getCropSettings() : { enable: false },
              manualResolution: manualResolution,
              outputFormat: document.getElementById('format-select') ? document.getElementById('format-select').value : 'mp4',
              maxQuality: await window.clipSend.getSetting('maxQuality'),
              playbackSpeed: exportState.playbackSpeed,
              watermark: await watermarkForExport(),
              audioEdgeFadeSec: timeline && timeline.isMultiTrim ? exportEdgeFadeSec(timeline.deadAirPaddingSec) : 0,
              audio: { volume: playbackVolume(), muted: playbackMuted() },
              fastCut: !!(!isMulti && fastCutToggle && fastCutToggle.checked && !fastCutToggle.disabled)
            }
          });

          // A cleaned span may have room tone on only one side. The per-chain
          // fade lengths travel with the segment so the planner does not ramp
          // into speech at the other edge. Stale fields are ignored once the
          // timeline drops the cleanup padding after a manual edit.
          const edgeFades = cleanupSegmentEdgeFades(seg, timeline && timeline.deadAirPaddingSec);
          settings.audioEdgeFadeInSec = edgeFades.inSec;
          settings.audioEdgeFadeOutSec = edgeFades.outSec;
          segSettings = settings;
          
          console.log(`[Export] Calculating plan for segment ${i+1}/${segments.length}: in=${seg.in}, out=${seg.out}, mode=${settings.mode}`);
          
          const result = await window.clipSend.calculatePlan({
            mediaInfo: currentMediaInfo,
            trimIn: seg.in,
            trimOut: seg.out,
            settings
          });
          
          if (result.success) {
            segPlan = result.plan;
          } else {
            throw new Error(`Plan generation failed for segment ${i + 1}: ${result.error}`);
          }
        }
        
        let segOutputPath = null;
        if (isMerged) {
          const tempDir = await window.clipSend.getTempPath();
          // Segments are pre-encoded in the picked container (WebM segments
          // must not be named .mp4: ffmpeg picks the output muxer from the
          // extension, and VP9/Opus can't mux into MP4).
          segOutputPath = segmentOutputPath({ tempDir, index: i, outputFormat: segPlan.outputFormat });
          generatedTempFiles.push(segOutputPath);
        }

        // The plan itself is never trusted across the boundary: main rebuilds
        // it from these inputs. A single segment reuses the exact settings
        // behind the shown plan; multi-segment and CPU-fallback segments were
        // just re-planned above with their own settings.
        if (!segSettings) {
          throw new Error('The export settings are out of date. Recalculate the plan and try again.');
        }
        const result = await window.clipSend.startExport({
          mediaInfo: currentMediaInfo,
          trimIn: seg.in,
          trimOut: seg.out,
          settings: segSettings,
          outputPath: segOutputPath
        });

        const outcome = classifyExportResult(result);
        if (outcome === 'dismissed' || outcome === 'cancelled') {
          await doCleanup();
          progressUI.hide();
          exportProgressState.isActive = false;
          return;
        }
        if (outcome === 'cpu-fallback') {
          await doCleanup();
          // Hand back the reserved merged name before the retry resolves its
          // destination again, or the retry would take `name (1)` while `name`
          // is free and only deleted afterwards.
          if (mergedFinalDest) {
            try {
              await window.clipSend.releaseMergeDestination(mergedFinalDest);
            } catch (e) {
              // The retry's own destination still resolves; only the name hand
              // back failed.
            }
            mergedFinalDest = null;
          }
          console.warn("Hardware encoder failed to initialize; retrying with CPU encoding.");
          showWarnings(["Hardware encoding failed to initialize. Retrying export with CPU encoding..."]);
          exportProgressState.isActive = false;
          await executeExportWithRetry(basePlan, true);
          return;
        }
        if (outcome === 'failed') {
          await doCleanup();
          exportProgressState.isActive = false;
          const exportErr = new Error(result.error);
          if (result.details) exportErr.details = result.details;
          throw exportErr;
        }
        
        exportProgressState.accumulatedDuration += exportProgressState.durations[i];
        totalSegmentDurationSec += Number(segPlan && segPlan.clipDuration) || 0;
        segmentResults.push(result);
      }
      
      exportProgressState.isActive = false;
      const summary = summarizeResults(segmentResults);

      if (isMerged) {
        progressUI.setPercent(0, 'Merging...');
        // Route the titlebar cancel to the merge pipeline during this phase
        // too (the same mergeExportActive flag the merge-mode export uses).
        mergeExportActive = true;
        // Segments are pre-encoded in the final codec/container, so the merge
        // must know them: the concat-filter fallback re-encodes in that codec
        // (H.264 can't mux into a .webm destination), and the handler must not
        // schedule a redundant post-conversion on top of the already-final
        // segments (skipConvert).
        let mergeResult;
        try {
          mergeResult = await window.clipSend.startMerge(generatedTempFiles, mergedFinalDest, [], buildMergeOptions({
            outputFormat: segPlan.outputFormat,
            codec: segPlan.codec,
            targetSizeMB: basePlan.targetSizeMB,
            totalDurationSec: totalSegmentDurationSec,
            // Derived from what was actually encoded, not the live preview
            // controls: muting during the last segment must not make the
            // final re-encode drop audio that is already in the file.
            hasAudio: Number(segPlan.audioBitrateKbps) > 0
          }));
        } finally {
          // A rejected IPC call must not leave the cancel button routed at a
          // merge that is no longer running.
          mergeExportActive = false;
        }
        
        await doCleanup();
        
        if (!mergeResult) {
          progressUI.hide();
          return;
        }
        if (mergeResult.cancelled) {
          // Cancelling the final MP3 join is a user action, not a failure.
          progressUI.hide();
          return;
        }
        
        if (mergeResult.success) {
          // mergeResult.warning is the final-size verdict (still over target,
          // shrink failed/cancelled, duration unavailable). It belongs in the
          // modal with the per-segment warnings, not just in the main log.
          const mergeWarnings = mergeResult.warning
            ? [...summary.warnings, mergeResult.warning]
            : summary.warnings;
          showExportModal(mergeResult.filePath, mergeResult.finalSizeMB, mergeResult.strategy || null, true, mergeWarnings);
        } else {
          const mergeErr = new Error(mergeResult.error);
          if (mergeResult.details) mergeErr.details = mergeResult.details;
          throw mergeErr;
        }
      } else if (segments.length > 1) {
        // Separate Clips: every segment became its own file. The modal can
        // point at only one of them, so show the last file's real size and
        // state the total alongside the path (never the sum as one file's size).
        showExportModal(summary.finalFilePath, summary.lastFileSizeMB, null, true, [
          ...summary.warnings,
          separateExportNote({ count: segments.length, totalFinalSizeMB: summary.totalFinalSizeMB })
        ]);
      } else {
        showExportModal(summary.finalFilePath, summary.lastFileSizeMB, null, true, summary.warnings);
      }
      
      progressUI.hide();

    } catch (err) {
      showErrorDialog(err.message, { title: 'Export failed', details: err.details });
      progressUI.hide();
      exportProgressState.isActive = false;
    } finally {
      if (mergedFinalDest) {
        // Main removes only the empty placeholder it reserved for this export.
        // A finished merge left a real file there, so this is a no-op.
        try {
          await window.clipSend.releaseMergeDestination(mergedFinalDest);
        } catch (e) {
          // Never let the hand-back mask the export's own outcome.
        }
      }
      if (!fallback || !progressUI.isVisible()) {
        exportBtn.disabled = false;
        calculateBtn.disabled = false;
        // Re-apply the format rules instead of blanket-enabling: an MP3 export
        // must not hand back a size-preset control the format cannot use.
        syncExportControlsForFormat();
      }
    }
  }

  const exportModal = document.getElementById('export-modal');
  const closeExportBtn = document.getElementById('close-export-btn');
  const exportOkBtn = document.getElementById('export-ok-btn');
  const exportOpenFolderBtn = document.getElementById('export-open-folder-btn');
  const exportCopyClipboardBtn = document.getElementById('export-copy-clipboard-btn');
  const exportAnotherSizeBtn = document.getElementById('export-another-size-btn');
  const exportDragTarget = document.getElementById('export-drag-target');
  const exportSavedTo = document.getElementById('export-saved-to');
  const exportFinalSize = document.getElementById('export-final-size');

  let currentExportFilePath = null;
  let exportDragResetTimer = null;

  function clearExportDragState() {
    if (exportDragResetTimer) {
      clearTimeout(exportDragResetTimer);
      exportDragResetTimer = null;
    }
    if (exportDragTarget) exportDragTarget.classList.remove('dragging');
  }

  function hideExportModal() {
    closeModal(exportModal);
    currentExportFilePath = null;
    if (exportDragTarget) exportDragTarget.draggable = false;
    clearExportDragState();
  }

  /**
   * Put keyboard focus on the target size control and open its dropdown, so
   * "Export Another Size" lands the user straight on the one setting they are
   * about to change. The trim, format and everything else stay as they are.
   */
  function focusTargetSizeControl() {
    const panel = document.getElementById('export-settings-panel');
    if (panel) {
      try {
        panel.scrollIntoView({ block: 'center' });
      } catch (e) {
        // jsdom has no layout; the real window scrolls the sidebar.
      }
    }
    if (presetSelect && presetSelect.value === 'custom-size' && customSizeInput) {
      customSizeInput.focus();
      if (typeof customSizeInput.select === 'function') customSizeInput.select();
      return;
    }
    // The native select is hidden by the custom dropdown wrapper; open the
    // visible trigger next to it instead.
    const wrapper = presetSelect ? presetSelect.nextElementSibling : null;
    const trigger = wrapper && wrapper.querySelector ? wrapper.querySelector('.cs-dropdown-btn') : null;
    if (trigger) {
      trigger.focus();
      if (trigger.getAttribute('aria-expanded') !== 'true') trigger.click();
    } else if (presetSelect) {
      try { presetSelect.focus(); } catch (e) { /* no-op */ }
    }
  }

  if (closeExportBtn) closeExportBtn.addEventListener('click', hideExportModal);
  if (exportOkBtn) exportOkBtn.addEventListener('click', hideExportModal);
  if (exportAnotherSizeBtn) {
    exportAnotherSizeBtn.addEventListener('click', () => {
      hideExportModal();
      focusTargetSizeControl();
    });
  }
  if (exportModal) {
    exportModal.addEventListener('click', (e) => {
      if (e.target === exportModal) hideExportModal();
    });
  }

  if (exportOpenFolderBtn) {
    exportOpenFolderBtn.addEventListener('click', () => {
      if (currentExportFilePath) {
        window.clipSend.showItemInFolder(currentExportFilePath);
      }
    });
  }

  // Delete the export this panel points at. Deleting is destructive, so the
  // first click opens an in-panel confirmation that names the file and its
  // folder; nothing touches disk until the second press. The loaded source is
  // never a candidate, and the reply carries the real reason on failure.
  const exportDeleteBtn = document.getElementById('export-delete-btn');
  const exportDeleteConfirm = document.getElementById('export-delete-confirm');
  const exportDeleteName = document.getElementById('export-delete-name');
  const exportDeleteFolder = document.getElementById('export-delete-folder');
  const exportDeleteConfirmBtn = document.getElementById('export-delete-confirm-btn');
  const exportDeleteCancelBtn = document.getElementById('export-delete-cancel-btn');
  const exportDeleteStatus = document.getElementById('export-delete-status');
  let exportDeleted = false;

  /** File name and folder of a path, for the confirmation and the result line. */
  function splitExportPath(filePath) {
    const full = String(filePath || '');
    const cut = Math.max(full.lastIndexOf('\\'), full.lastIndexOf('/'));
    return cut > 0 && cut < full.length - 1
      ? { name: full.slice(cut + 1), folder: full.slice(0, cut) }
      : { name: full, folder: full };
  }

  function hideDeleteConfirm() {
    if (exportDeleteConfirm) exportDeleteConfirm.style.display = 'none';
  }

  /** One line of result inside the panel. Never claims a delete it did not do. */
  function setDeleteStatus(message, failed) {
    if (!exportDeleteStatus) return;
    exportDeleteStatus.textContent = message || '';
    exportDeleteStatus.style.display = message ? 'block' : 'none';
    exportDeleteStatus.style.color = failed ? 'var(--error-color)' : 'var(--text-secondary)';
  }

  /** Fresh panel: delete offered again, nothing claimed about the last file. */
  function resetDeleteState() {
    exportDeleted = false;
    hideDeleteConfirm();
    setDeleteStatus('', false);
    if (exportDeleteBtn) {
      exportDeleteBtn.style.display = '';
      exportDeleteBtn.disabled = false;
    }
    if (exportOpenFolderBtn) exportOpenFolderBtn.disabled = false;
    if (exportCopyClipboardBtn) exportCopyClipboardBtn.disabled = false;
    if (exportDragTarget) {
      exportDragTarget.classList.remove('deleted');
      exportDragTarget.draggable = !!currentExportFilePath;
    }
  }

  function openDeleteConfirm() {
    if (!currentExportFilePath || exportDeleted) return;
    const { name, folder } = splitExportPath(currentExportFilePath);
    if (exportDeleteName) exportDeleteName.textContent = name;
    if (exportDeleteFolder) exportDeleteFolder.textContent = `in ${folder}`;
    setDeleteStatus('', false);
    if (exportDeleteConfirm) exportDeleteConfirm.style.display = 'flex';
    if (exportDeleteConfirmBtn) exportDeleteConfirmBtn.focus();
  }

  async function deleteExportedFile() {
    const filePath = currentExportFilePath;
    if (!filePath || exportDeleted) return;
    const { name, folder } = splitExportPath(filePath);
    // Saving an export over the loaded clip would make one path both files, and
    // the source video is the one thing this panel must never remove.
    if (currentMediaInfo && currentMediaInfo.filePath === filePath) {
      hideDeleteConfirm();
      setDeleteStatus('That path is the video you have open, so it was not deleted.', true);
      return;
    }
    if (exportDeleteConfirmBtn) {
      exportDeleteConfirmBtn.disabled = true;
      exportDeleteConfirmBtn.textContent = 'Deleting...';
    }
    if (exportDeleteBtn) exportDeleteBtn.disabled = true;
    try {
      const res = await window.clipSend.deleteExportedFile(filePath);
      if (!res || !res.success) {
        hideDeleteConfirm();
        setDeleteStatus(`Could not delete ${name}: ${(res && res.error) || 'the file is still there.'}`, true);
        if (exportDeleteBtn) exportDeleteBtn.disabled = false;
        return;
      }
      exportDeleted = true;
      hideDeleteConfirm();
      // The file is gone, so the rest of the panel would fail if pressed.
      if (exportDeleteBtn) exportDeleteBtn.style.display = 'none';
      if (exportOpenFolderBtn) exportOpenFolderBtn.disabled = true;
      if (exportCopyClipboardBtn) exportCopyClipboardBtn.disabled = true;
      if (exportDragTarget) {
        exportDragTarget.draggable = false;
        exportDragTarget.classList.add('deleted');
      }
      setDeleteStatus(`Deleted ${name} from ${folder}.`, false);
      toast('Export deleted', 'success');
    } catch (err) {
      hideDeleteConfirm();
      setDeleteStatus(`Could not delete ${name}: ${err.message}`, true);
      if (exportDeleteBtn) exportDeleteBtn.disabled = false;
    } finally {
      if (exportDeleteConfirmBtn) {
        exportDeleteConfirmBtn.disabled = false;
        exportDeleteConfirmBtn.textContent = 'Delete File';
      }
    }
  }

  exportDeleteBtn?.addEventListener('click', openDeleteConfirm);
  exportDeleteCancelBtn?.addEventListener('click', hideDeleteConfirm);
  exportDeleteConfirmBtn?.addEventListener('click', deleteExportedFile);

  if (exportDragTarget) {
    exportDragTarget.addEventListener('dragstart', (e) => {
      e.preventDefault();
      if (!currentExportFilePath || !window.clipSend.startFileDrag) return;
      exportDragTarget.classList.add('dragging');
      // Main starts the real OS drag; this renderer never carries file data.
      window.clipSend.startFileDrag(currentExportFilePath);
      // A native drag started from main does not reliably deliver dragend
      // back to the page, so clear the pressed state on a short timer too.
      if (exportDragResetTimer) clearTimeout(exportDragResetTimer);
      exportDragResetTimer = setTimeout(clearExportDragState, 1200);
    });
    exportDragTarget.addEventListener('dragend', clearExportDragState);
  }

  if (exportCopyClipboardBtn) {
    exportCopyClipboardBtn.addEventListener('click', async () => {
      if (!currentExportFilePath) return;
      
      exportCopyClipboardBtn.disabled = true;
      const originalText = exportCopyClipboardBtn.textContent;
      exportCopyClipboardBtn.textContent = 'Copying...';
      
      try {
        const result = await window.clipSend.copyFileToClipboard(currentExportFilePath);
        if (result.success) {
          exportCopyClipboardBtn.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align: middle; margin-right: 4px;"><polyline points="20 6 9 17 4 12"></polyline></svg> Copied!';
          toast('Copied to clipboard', 'success');
          setTimeout(() => {
            exportCopyClipboardBtn.innerHTML = originalText;
            exportCopyClipboardBtn.disabled = false;
          }, 2000);
        } else {
          exportCopyClipboardBtn.textContent = 'Failed';
          setTimeout(() => {
            exportCopyClipboardBtn.textContent = originalText;
            exportCopyClipboardBtn.disabled = false;
          }, 2000);
          showErrorDialog(`Copy failed: ${result.error}`, { title: 'Copy failed' });
        }
      } catch (err) {
        exportCopyClipboardBtn.textContent = 'Failed';
        setTimeout(() => {
          exportCopyClipboardBtn.textContent = originalText;
          exportCopyClipboardBtn.disabled = false;
        }, 2000);
        showErrorDialog(`Copy failed: ${err.message}`, { title: 'Copy failed' });
      }
    });
  }

  function showExportModal(filePath, sizeMB, mergeStrategy = null, withCopyButton = false, warnings = []) {
    currentExportFilePath = filePath;
    resetDeleteState();
    if (exportDragTarget) exportDragTarget.draggable = !!filePath;
    if (exportSavedTo) exportSavedTo.textContent = `Saved to: ${filePath}`;
    if (exportFinalSize) exportFinalSize.textContent = `Final size: ${sizeMB} MB`;
    const warningsEl = document.getElementById('export-warnings');
    if (warningsEl) {
      if (warnings && warnings.length > 0) {
        // Warnings are one-line strings, plain text (never HTML), e.g. a
        // size-cap miss from the retry loop or the GIF best-effort export.
        warningsEl.textContent = '';
        for (const w of warnings) {
          const line = document.createElement('div');
          line.textContent = String(w);
          warningsEl.appendChild(line);
        }
        warningsEl.style.display = 'flex';
      } else {
        warningsEl.style.display = 'none';
      }
    }
    const strategyEl = document.getElementById('export-strategy');
    if (strategyEl) {
      if (mergeStrategy && typeof mergeStrategy === 'string') {
        strategyEl.textContent = `Strategy: ${describeMergeStrategy(mergeStrategy)}`;
        strategyEl.style.display = 'block';
      } else {
        strategyEl.style.display = 'none';
      }
    }
    
    // The Copy-to-Clipboard button is shown for trim exports AND merge
    // exports (clipboard:copyFile works on any exported file).
    if (exportCopyClipboardBtn) {
      exportCopyClipboardBtn.style.display = withCopyButton ? 'block' : 'none';
    }

    // Only formats that chase a size target can export another size, and the
    // shared Export Settings panel is hidden in Timelapse mode. This mirrors
    // the preset rule in syncExportControlsForFormat, without reading the
    // select's temporary disabled state: the export loop disables it until
    // its finally block runs after this dialog opens.
    if (exportAnotherSizeBtn) {
      const format = formatSelect ? formatSelect.value : 'mp4';
      const targetIgnored = format === 'mp3' || (currentMergeMode && format === 'gif');
      const canPickAnotherSize = !currentTimelapseMode && !!presetSelect && !targetIgnored;
      exportAnotherSizeBtn.style.display = canPickAnotherSize ? '' : 'none';
    }

    if (exportModal) openModal(exportModal);
  }

  initTitlebarActions({
    exportBtn,
    cancelBtn: document.getElementById('cancel-btn'),
    onStartExport: async () => {
      if (batchQueue.isRunning() || !currentPlan) return;

      // Fail fast when the trim starts past the end of the video track: the
      // encode would produce zero video frames and die with a cryptic ffmpeg
      // error (audio-outlasts-video files). The predicate is gated on the
      // video track being meaningfully shorter than the container, so a trim
      // to the very end of a normal file is never wrongly blocked.
      if (currentMediaInfo && timeline && isTrimPastVideoEnd(timeline.getTrimIn(), currentMediaInfo.videoDuration, currentMediaInfo.duration)) {
        showErrorDialog('The trim In point is past the end of the video track, so this export would contain no video. Move the trim In earlier or pick a shorter range, then try again.', { title: 'Export has no video frames' });
        return;
      }

      exportStarting = true;
      refreshBatchQueueControls();
      exportBtn.disabled = true;
      calculateBtn.disabled = true;
      presetSelect.disabled = true;
      if (typeof resolutionSelect !== 'undefined' && resolutionSelect) resolutionSelect.disabled = true;
      // Swap the estimate cluster out for the progress cluster
      estimateBar.hide();
      progressUI.show();
      progressUI.setPercent(0);

      try {
        await executeExportWithRetry(currentPlan);
      } finally {
        exportStarting = false;
        refreshBatchQueueControls();
      }
    },
    onCancel: () => {
      progressUI.disableCancel();
      if (batchQueue.isRunning()) batchQueue.cancelCurrent();
      // A merge export is cancelled through the merge pipeline (which handles
      // per-clip trim temp files + concat), not the encoder cancel.
      if (mergeExportActive) {
        window.clipSend.cancelMerge();
      } else {
        window.clipSend.cancelExport();
      }
    }
  });

  let exportProgressState = {
    isActive: false,
    segmentIndex: 0,
    totalSegments: 1,
    durations: [],
    totalDuration: 0,
    accumulatedDuration: 0
  };

  window.clipSend.onExportProgress((data) => {
    let { percent, status } = data;
    if (batchQueue && batchQueue.isRunning()) batchQueue.reportProgress(percent);

    if (exportProgressState.isActive && exportProgressState.totalSegments > 1) {
      const segDur = exportProgressState.durations[exportProgressState.segmentIndex];
      const percentOfTotal = (segDur / exportProgressState.totalDuration) * 100;
      const basePercent = (exportProgressState.accumulatedDuration / exportProgressState.totalDuration) * 100;
      percent = basePercent + (percent * (percentOfTotal / 100));
    }
    progressUI.setPercent(percent, status);
    progressUI.enableCancel();
  });

  /** Update the trim info row beneath the timeline. */
  function updateTrimDisplay() {
    if (!timeline) return;
    trimInDisplay.textContent = formatTimecode(timeline.getTrimIn(), fps);
    trimOutDisplay.textContent = formatTimecode(timeline.getTrimOut(), fps);
    trimDurationDisplay.textContent = formatTimecode(timeline.getTrimDuration(), fps);
    
    const segments = timeline.getSegments();
    syncExportControlsForFormat(); // multi-segment visibility + format rules

    // Timeline header: total duration vs kept (trimmed) duration
    const trimTimelineInfo = document.getElementById('trim-timeline-info');
    if (trimTimelineInfo) {
      const total = timeline.duration || 0;
      const trimmed = timeline.getTrimDuration();
      const isTrimmed = segments && (segments.length > 1 || trimmed < total - 0.05);
      trimTimelineInfo.textContent = isTrimmed
        ? `${formatTrimDur(total)} \u2022 Trimmed ${formatTrimDur(trimmed)}`
        : formatTrimDur(total);
    }

    refreshBatchQueueControls();

    // Segment indicator (multi-trim only)
    const segIndicator = document.getElementById('trim-segment-indicator');
    if (segIndicator) {
      if (segments && segments.length > 1) {
        const active = timeline.getActiveSegment();
        const idx = segments.findIndex(s => s.id === active.id) + 1;
        segIndicator.textContent = `Segment ${idx} / ${segments.length}`;
        segIndicator.style.display = 'inline-block';
      } else {
        segIndicator.style.display = 'none';
      }
    }
    
    invalidateExportPlan(); // plan follows the trim
  }

  const multiTrimEnable = document.getElementById('multi-trim-enable');
  if (multiTrimEnable) {
    multiTrimEnable.addEventListener('change', (e) => {
      if (timeline) {
        recordUndo('Toggle multi-trim');
        timeline.setMultiTrim(e.target.checked);
        updateTrimDisplay();
      }
    });
  }

  const trimResetBtn = document.getElementById('trim-reset-btn');
  trimResetBtn?.addEventListener('click', () => {
    if (!timeline) return;
    recordUndo('Reset trim');
    timeline.resetAll();
    // Reset also exits multi-trim so the checkbox and timeline agree
    if (multiTrimEnable) {
      multiTrimEnable.checked = false;
      timeline.setMultiTrim(false);
    }
    updateTrimDisplay();
    toast('Trims reset to the full clip', 'success');
  });

  async function loadTrimFileFromResult(result, resumeState = null) {
    // A review belongs to the file that was scanned. Opening another clip must
    // not leave its gaps hovering over the new timeline.
    closeDeadAirReview();
    if (!result) return;
    if (result.success) {
      currentMediaInfo = result.mediaInfo;
      // Held until loadedmetadata, when the timeline knows the real duration:
      // applying trim points before that would be clamped against a stale end.
      pendingResumeState = resumeState;
      restoredResumeState = false;
      fps = result.mediaInfo.frameRate || 30;

      // A new source file starts a fresh edit session. No history to undo
      // into. Both modes reset so neither carries stale snapshots across.
      undoHistory.trim.clear();
      undoHistory.merge.clear();
      
      populateAudioTracks(result.mediaInfo.audioTracks);
      populateResolutions(result.mediaInfo);
      
      presetSelect.value = 'discord-free';
      
      const multiTrimEnable = document.getElementById('multi-trim-enable');
      if (multiTrimEnable) {
        multiTrimEnable.checked = false;
        multiTrimEnable.disabled = false;
      }
      
      invalidateExportPlan(); // a freshly loaded clip plans itself
      progressUI.hide();
      
      showState(readyState);

      if (!videoPreview) {
        videoPreview = new VideoPreview(
          videoElement,
          (time) => {
            if (controlBar) controlBar.updateTimecode(time);
            if (timeline) timeline.setPlayhead(time);
            // Loop playback: when the playhead crosses the trim out-point
            // while playing, jump back to the in-point and keep going. Gated
            // on isPlaying so scrubbing/frame-stepping near the end doesn't
            // yank a paused playhead, and on a minimum range so a tiny trim
            // can't thrash the seek.
            if (loopEnabled && timeline) {
              const ti = timeline.getTrimIn();
              const to = timeline.getTrimOut();
              if (to - ti > 0.1 && videoPreview.isPlaying() && time >= to - 0.05) {
                videoPreview.seekTo(ti);
              }
            }
          }
        );
        
        videoPreview.onPlayStateChange((isPlaying) => {
          if (controlBar) controlBar.setPlayState(isPlaying);
          if (timeline) timeline.setPlaying(isPlaying);
        });

        // Loop the trimmed range (or full video when untrimmed) on natural end.
        videoElement.addEventListener('ended', () => {
          if (loopEnabled && timeline) {
            const ti = timeline.getTrimIn();
            videoElement.currentTime = ti;
            videoElement.play();
          }
        });
      }
      
      settings.syncVolumeUI();
      
      if (!controlBar) {
        controlBar = new ControlBar(
          controlBarElement,
          fps,
          {
            onPlayToggle: () => videoPreview.togglePlay(),
            onSeek: (seconds) => {
              videoPreview.seekTo(seconds);
              if (timeline) timeline.setPlayhead(seconds);
            },
            onFrameStep: (frames) => videoPreview.frameStep(frames, fps),
            onJumpIn: () => trimJumpIn(),
            onSetIn: () => trimSetIn(),

            onSetOut: () => trimSetOut(),
            onJumpOut: () => trimJumpOut()
          }
        );
      } else {
        controlBar.fps = fps;
      }

      if (!timeline) {
        timeline = new Timeline(timelineCanvas, {
          onSeek: (seconds) => {
            videoPreview.pause();
            videoPreview.seekTo(seconds);
            controlBar.updateTimecode(seconds);
          },
          onSegmentChange: (segments, activeId) => {
            // Find active segment to update timecode to current edge if needed, but timeline handles that internally via onSeek.
            // We just need to update the trim display.
            updateTrimDisplay();
          },
          onZoomChange: (percent) => {
            const readout = document.getElementById('timeline-zoom-readout');
            if (readout) readout.textContent = `${percent}%`;
          },
          onBeforeEdit: () => recordUndo('Edit trim')
        });
      }

      cropManager.reset(videoElement);

      const trimTimelineTitle = document.getElementById('trim-timeline-title');
      if (trimTimelineTitle && result.mediaInfo && result.mediaInfo.filePath) {
        const name = result.mediaInfo.filePath.split('\\').pop().split('/').pop();
        trimTimelineTitle.textContent = name;
        trimTimelineTitle.title = name;
      }

      // Always show the source itself first: it is one frame away. The remux
      // is only needed to honour an audio-track choice or to open an MKV.
      showSourcePreview(result.mediaInfo.filePath);
      if (needsPreviewRemux(result.mediaInfo)) {
        loadPreviewRemux(result.mediaInfo.filePath, exportState.selectedAudioTrackIndex);
      }
      loadWaveform(result.mediaInfo.filePath, exportState.selectedAudioTrackIndex);

      videoElement.addEventListener('loadedmetadata', () => {
        timeline.setDuration(videoElement.duration);
        if (pendingResumeState) {
          restoredResumeState = applyResumeState(pendingResumeState);
          pendingResumeState = null;
          // The toast lives here, not at the call site: loadedmetadata fires
          // after the load promise settles, so the caller cannot know yet.
          if (restoredResumeState) toast('Restored your last edit on this clip.');
        }
        updateTrimDisplay();
        if (cropManager) cropManager.onVideoLoaded();
        updateWatermarkPreview(); // a new frame means a new watermark rect
      }, { once: true });

      controlBar.updateTimecode(0);
    } else {
      errorMessageDisplay.textContent = result.error;
      showState(errorState);
    }
  }

  openFileBtn.addEventListener('click', async () => {
    openFileBtn.disabled = true;
    openFileBtn.textContent = 'Probing...';
    
    try {
      const result = await window.clipSend.openFile();
      await loadTrimFileFromResult(result);
    } catch (err) {
      errorMessageDisplay.textContent = err.message;
      showState(errorState);
    } finally {
      openFileBtn.disabled = false;
      openFileBtn.textContent = 'Open File...';
    }
  });

  // The empty-state "Browse" card button is an alias for the sidebar button.
  document.getElementById('empty-open-btn')?.addEventListener('click', () => openFileBtn.click());

  // --- Recent files ---
  // A popup built from the custom dropdown's own classes, so it inherits the
  // exact surface/border/hover/theme tokens as every other app menu instead of
  // looking like a stock Windows context menu. Paths come from the main
  // process (electron-store), which also prunes entries whose file is gone.
  const recentFilesBtn = document.getElementById('recent-files-btn');
  let recentMenuEl = null;
  let recentMenuCleanup = null;

  function closeRecentMenu() {
    if (recentMenuEl) { recentMenuEl.remove(); recentMenuEl = null; }
    if (recentMenuCleanup) { recentMenuCleanup(); recentMenuCleanup = null; }
    recentFilesBtn?.setAttribute('aria-expanded', 'false');
  }

  /** Open one recent file in whichever mode is active, restoring its last edit. */
  async function openRecentFile(filePath, resumeState = null) {
    closeRecentMenu();
    if (currentMergeMode) {
      await addMergeClipsFromPaths([filePath]);
      return;
    }
    openFileBtn.disabled = true;
    openFileBtn.textContent = 'Probing...';
    try {
      const result = await window.clipSend.openSpecificFile(filePath);
      await loadTrimFileFromResult(result, resumeState);
    } catch (err) {
      errorMessageDisplay.textContent = err.message;
      showState(errorState);
    } finally {
      openFileBtn.disabled = false;
      openFileBtn.textContent = 'Open File...';
    }
  }

  // One probe state for every way clips arrive: Open With / Send To, a drop,
  // and the Add Clips picker. Requests can overlap, so count them and restore
  // the button once, after the last one; restoring what a racing call saved
  // left the button stuck on Probing.
  let pendingClipProbes = 0;
  let addClipsIdleLabel = 'Add Clips...';
  let addClipsWasDisabled = false;

  function beginClipProbe() {
    const btn = document.getElementById('add-clips-btn');
    if (pendingClipProbes === 0) {
      addClipsIdleLabel = btn ? btn.textContent : 'Add Clips...';
      addClipsWasDisabled = btn ? btn.disabled : false;
    }
    pendingClipProbes++;
    if (btn) {
      btn.disabled = true;
      btn.textContent = 'Probing...';
    }
  }

  function endClipProbe() {
    const btn = document.getElementById('add-clips-btn');
    pendingClipProbes = Math.max(0, pendingClipProbes - 1);
    if (btn && pendingClipProbes === 0) {
      btn.disabled = addClipsWasDisabled;
      btn.textContent = addClipsIdleLabel;
    }
  }

  /** Add one or more files to Merge mode through the normal probe path. */
  async function addMergeClipsFromPaths(paths) {
    if (!Array.isArray(paths) || paths.length === 0) return false;
    beginClipProbe();
    try {
      const result = await window.clipSend.openSpecificMultipleFiles(paths);
      if (result && result.success) {
        recordUndo('Add clips');
        mergeClips.push(...result.clips);
        // New clips can change compatibility (and the warning names indices).
        showMergeWarnings([]);
        updateMergeUI();
        const n = result.clips.length;
        toast(`Added ${n} clip${n === 1 ? '' : 's'}`, 'success');
        return true;
      }
      if (result && result.error) {
        showErrorDialog('Error adding clips: ' + result.error, { title: 'Error adding clips' });
      }
      return false;
    } catch (err) {
      showErrorDialog('Failed to add clips: ' + err.message, { title: 'Failed to add clips' });
      return false;
    } finally {
      endClipProbe();
    }
  }

  /**
   * Route files from Windows (Open With / Send To / second instance) or a
   * paste. One file opens in Trim; several become a Merge batch.
   */
  async function handleSystemOpenPaths(paths) {
    // Opening a file replaces the edit, so do not pull the rug out from under
    // an export that is already using it.
    if (exportInProgress() || mergeExportActive) {
      toast('Wait for the current export to finish before opening another file.', 'info');
      return;
    }

    const unique = [];
    const seen = new Set();
    for (const raw of Array.isArray(paths) ? paths : [paths]) {
      if (typeof raw !== 'string') continue;
      const key = raw.toLowerCase();
      if (!raw || seen.has(key)) continue;
      seen.add(key);
      unique.push(raw);
    }
    if (unique.length === 0) return;

    if (unique.length > 1) {
      if (!currentMergeMode) modeMergeBtn?.click();
      await addMergeClipsFromPaths(unique);
      return;
    }

    if (currentMergeMode) modeTrimBtn?.click();
    openFileBtn.disabled = true;
    openFileBtn.textContent = 'Probing...';
    try {
      const result = await window.clipSend.openSpecificFile(unique[0]);
      await loadTrimFileFromResult(result);
    } catch (err) {
      showErrorDialog(err.message, { title: 'Could not open file' });
    } finally {
      openFileBtn.disabled = false;
      openFileBtn.textContent = 'Open File...';
    }
  }

  function recentMenuRow(label, title) {
    const row = document.createElement('div');
    row.className = 'cs-dropdown-option recent-file-option';
    row.setAttribute('role', 'menuitem');
    row.title = title || label;
    const textEl = document.createElement('span');
    textEl.className = 'cs-dropdown-option-text';
    textEl.textContent = label; // textContent only: filenames are data, not markup
    row.appendChild(textEl);
    return row;
  }

  async function openRecentMenu() {
    if (!recentFilesBtn) return;
    let files = [];
    try {
      files = (await window.clipSend.getRecentFiles()) || [];
    } catch (e) {
      files = []; // a settings read failure must not wedge the button
    }
    const menu = document.createElement('div');
    menu.className = 'cs-dropdown-menu';
    menu.setAttribute('role', 'menu');

    if (files.length === 0) {
      const empty = recentMenuRow('No recent files');
      empty.classList.add('disabled'); // message row, not a choice
      menu.appendChild(empty);
    } else {
      files.forEach(entry => {
        const row = recentMenuRow(entry.name || entry.path, entry.path);
        // The file already loaded is this menu's current value, so it gets the
        // same teal selection state as the value in every other dropdown.
        if (currentMediaInfo && entry.path === currentMediaInfo.filePath) row.classList.add('selected');
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'transport-btn recent-file-remove';
        remove.title = 'Remove from this list';
        remove.innerHTML = '&#xE74D;'; // Segoe MDL2 delete, matching the other icon buttons
        remove.addEventListener('click', async (e) => {
          e.stopPropagation();
          await window.clipSend.removeRecentFile(entry.path);
          closeRecentMenu();
          openRecentMenu(); // re-render without the removed row
        });
        row.appendChild(remove);
        row.addEventListener('click', () => openRecentFile(entry.path, entry.state || null));
        menu.appendChild(row);
      });
      const clearRow = recentMenuRow('Clear list');
      clearRow.addEventListener('click', async () => {
        await window.clipSend.clearRecentFiles();
        closeRecentMenu();
        toast('Recent files cleared');
      });
      menu.appendChild(clearRow);
    }

    document.body.appendChild(menu);
    recentMenuEl = menu;
    // Placement and dismissal come from the shared dropdown helpers, so this
    // popup lands and closes exactly like every other menu in the app. In
    // particular, scrolling this list is not a dismissal.
    placePopupMenu(menu, recentFilesBtn);
    recentFilesBtn.setAttribute('aria-expanded', 'true');
    recentMenuCleanup = attachPopupDismiss(menu, recentFilesBtn, closeRecentMenu);
  }

  recentFilesBtn?.addEventListener('click', () => {
    if (recentMenuEl) closeRecentMenu();
    else openRecentMenu();
  });

  // --- Trim Drag and Drop ---
  const dropTrimStage = document.getElementById('trim-stage');
  const trimDropOverlay = document.getElementById('trim-drop-overlay');
  const dropModeTrimBtn = document.getElementById('mode-trim-btn');

  // Depth counter: dragenter/dragleave bubble, so moving between the stage's
  // children fires spurious dragleaves. Counting entries keeps the overlay
  // visible until the drag truly leaves the stage - instead of staying stuck
  // forever when the user drags away without dropping. (The overlay itself
  // has pointer-events: none, so its own dragleave can never fire.)
  let trimDragDepth = 0;

  /** True when the drag carries OS files (vs. the app's own block reorders). */
  function isFileDrag(e) {
    return !!(e.dataTransfer && e.dataTransfer.types && Array.from(e.dataTransfer.types).includes('Files'));
  }

  dropTrimStage.addEventListener('dragenter', (e) => {
    if (!dropModeTrimBtn.classList.contains('active')) return;
    if (!isFileDrag(e)) return; // ignore internal drags (e.g. block reorder)
    e.preventDefault();
    trimDragDepth++;
    trimDropOverlay.style.display = 'flex';
  });

  dropTrimStage.addEventListener('dragover', (e) => {
    if (!dropModeTrimBtn.classList.contains('active')) return;
    e.preventDefault();
  });

  dropTrimStage.addEventListener('dragleave', () => {
    trimDragDepth = Math.max(0, trimDragDepth - 1);
    if (trimDragDepth === 0) trimDropOverlay.style.display = 'none';
  });

  dropTrimStage.addEventListener('drop', async (e) => {
    if (!dropModeTrimBtn.classList.contains('active')) return;
    e.preventDefault();
    trimDragDepth = 0;
    trimDropOverlay.style.display = 'none';

    const files = e.dataTransfer.files;
    if (!files || files.length === 0) return;

    let targetFile = null;
    for (const file of files) {
      const ext = file.name.split('.').pop().toLowerCase();
      if (ALLOWED_EXTENSIONS.includes(ext)) {
        targetFile = file;
        break;
      }
    }

    if (!targetFile) {
      errorMessageDisplay.textContent = "Invalid file type. Please drop a valid video file (.mp4, .mkv, .mov, .avi, .webm).";
      showState(errorState);
      return;
    }

    if (files.length > 1) {
      console.log('Only the first file was loaded. Trim Mode supports one file at a time');
    }

    openFileBtn.disabled = true;
    openFileBtn.textContent = 'Probing...';
    
    try {
      const actualPath = window.clipSend.getPathForFile(targetFile);
      if (!actualPath) {
        throw new Error("Unable to resolve absolute file path from the dropped file. This may be due to Electron security restrictions.");
      }
      console.log("Resolved drop path:", actualPath);
      const result = await window.clipSend.openSpecificFile(actualPath);
      await loadTrimFileFromResult(result);
    } catch (err) {
      errorMessageDisplay.textContent = err.message;
      showState(errorState);
    } finally {
      openFileBtn.disabled = false;
      openFileBtn.textContent = 'Open File...';
    }
  });

  // --- Merge Drag and Drop ---
  const dropMergeStage = document.getElementById('merge-stage');
  const dropMergeSidebar = document.getElementById('merge-sidebar');
  const mergeDropOverlay = document.getElementById('merge-drop-overlay');
  const mergeSidebarDropOverlay = document.getElementById('merge-sidebar-drop-overlay');
  const dropModeMergeBtn = document.getElementById('mode-merge-btn');

  function showMergeDropOverlays() {
    if (mergeDropOverlay) mergeDropOverlay.style.display = 'flex';
    if (mergeSidebarDropOverlay) mergeSidebarDropOverlay.style.display = 'flex';
  }

  function hideMergeDropOverlays() {
    if (mergeDropOverlay) mergeDropOverlay.style.display = 'none';
    if (mergeSidebarDropOverlay) mergeSidebarDropOverlay.style.display = 'none';
  }

  // Shared depth counter across both merge zones (same reasoning as the trim
  // drop zone: a counter is the only reliable way to know the drag really
  // left instead of crossing a child or zone boundary).
  let mergeDragDepth = 0;

  function handleMergeDragEnter(e) {
    if (!dropModeMergeBtn.classList.contains('active')) return;
    if (!isFileDrag(e)) return; // ignore internal drags (e.g. block reorder)
    e.preventDefault();
    mergeDragDepth++;
    showMergeDropOverlays();
  }

  function handleMergeDragOver(e) {
    if (!dropModeMergeBtn.classList.contains('active')) return;
    e.preventDefault();
  }

  function handleMergeDragLeave() {
    mergeDragDepth = Math.max(0, mergeDragDepth - 1);
    if (mergeDragDepth === 0) hideMergeDropOverlays();
  }

  async function handleMergeDrop(e) {
    if (!dropModeMergeBtn.classList.contains('active')) return;
    e.preventDefault();
    mergeDragDepth = 0;
    hideMergeDropOverlays();

    // One probe at a time: a drop waits for the request already in flight, and
    // a disabled button means an export has claimed the clip list.
    const addClipsBtn = document.getElementById('add-clips-btn');
    if (pendingClipProbes > 0 || (addClipsBtn && addClipsBtn.disabled)) return;

    const files = e.dataTransfer.files;
    if (!files || files.length === 0) return;

    const validPaths = [];
    let skippedCount = 0;

    for (const file of files) {
      const ext = file.name.split('.').pop().toLowerCase();
      if (ALLOWED_EXTENSIONS.includes(ext)) {
        const actualPath = window.clipSend.getPathForFile(file);
        if (actualPath) {
          validPaths.push(actualPath);
        } else {
          skippedCount++;
        }
      } else {
        skippedCount++;
      }
    }

    if (skippedCount > 0) {
      console.log(`${skippedCount} file(s) skipped: unsupported format or unresolvable path`);
    }

    if (validPaths.length === 0) {
      return; // No valid files dropped
    }

    beginClipProbe();

    try {
      const result = await window.clipSend.openSpecificMultipleFiles(validPaths);
      if (result && result.success) {
        recordUndo('Add clips');
        mergeClips.push(...result.clips);
        // New clips can change compatibility (and the warning names indices).
        showMergeWarnings([]);
        updateMergeUI();
        const n = result.clips.length;
        toast(`Added ${n} clip${n === 1 ? '' : 's'}`, 'success');
      } else if (result && result.error) {
        showErrorDialog('Error adding clips: ' + result.error, { title: 'Error adding clips' });
      }
    } catch (err) {
      showErrorDialog('Failed to add clips: ' + err.message, { title: 'Failed to add clips' });
    } finally {
      endClipProbe();
    }
  }

  [dropMergeStage, dropMergeSidebar].forEach(el => {
    if (el) {
      el.addEventListener('dragenter', handleMergeDragEnter);
      el.addEventListener('dragover', handleMergeDragOver);
      el.addEventListener('dragleave', handleMergeDragLeave);
      el.addEventListener('drop', handleMergeDrop);
    }
  });

  // Safety net 1: if an internal drag ends or is cancelled while an overlay
  // is showing, reset both drop overlays.
  window.addEventListener('dragend', () => {
    trimDragDepth = 0;
    mergeDragDepth = 0;
    if (trimDropOverlay) trimDropOverlay.style.display = 'none';
    hideMergeDropOverlays();
  });

  // Safety net 2: OS file drags never fire dragend in the page, so an Esc
  // cancel (or a missed final dragleave) could leave a counter > 0. A
  // document-level dragleave with no relatedTarget only happens when the
  // drag leaves the window entirely - reset there too.
  document.addEventListener('dragleave', (e) => {
    if (e.relatedTarget) return;
    trimDragDepth = 0;
    mergeDragDepth = 0;
    if (trimDropOverlay) trimDropOverlay.style.display = 'none';
    hideMergeDropOverlays();
  });


  // --- Window Controls ---
  initWindowControls({
    minBtn: document.getElementById('win-min'),
    closeBtn: document.getElementById('win-close'),
    api: window.clipSend
  });

  // --- Custom animated tooltips (replaces native title bubbles) ---
  initTitlebarTooltips(document);

  // --- Settings Modal & Playback State ---
  // Detected encoder capabilities ({ nvenc/qsv/amf: {h264, av1}, ... }); fed
  // into every calculatePlan call so the planner picks a working encoder.
  let encoderCaps = {};

  /** The user's selected video codec ('h264' | 'av1') from the Settings modal. */
  function currentVideoCodec() {
    const el = document.getElementById('setting-video-codec');
    return el && el.value === 'av1' ? 'av1' : 'h264';
  }

  const settings = createSettingsController({
    api: window.clipSend,
    elements: {
      modal: document.getElementById('settings-modal'),
      openBtn: document.getElementById('settings-btn'),
      closeBtn: document.getElementById('close-settings-btn'),
      exportDir: document.getElementById('setting-export-dir'),
      browseBtn: document.getElementById('browse-export-dir-btn'),
      clearBtn: document.getElementById('clear-export-dir-btn'),
      hwAccel: document.getElementById('setting-hw-accel'),
      videoCodec: document.getElementById('setting-video-codec'),
      disableDownscale: document.getElementById('setting-disable-downscale'),
      showWaveform: document.getElementById('setting-show-waveform'),
      maxQuality: document.getElementById('setting-max-quality'),
      loudnessMatch: document.getElementById('setting-loudness-match'),
      theme: document.getElementById('setting-theme'),
      font: document.getElementById('setting-font'),
      filenameTemplateTrim: document.getElementById('setting-filename-template-trim'),
      filenameTemplateMerge: document.getElementById('setting-filename-template-merge'),
      silencePreset: silencePresetSelect,
      silencePadding: silencePaddingInput,
      volumeSlider: document.getElementById('volume-slider'),
      muteBtn: document.getElementById('mute-btn'),
      mergeVolumeSlider: document.getElementById('merge-volume-slider'),
      mergeMuteBtn: document.getElementById('merge-mute-btn'),
      shortcutsBtn: document.getElementById('setting-shortcuts-btn'),
      shortcutsModal: document.getElementById('shortcut-editor-modal'),
      shortcutsCloseBtn: document.getElementById('shortcut-editor-close-btn'),
      shortcutsDoneBtn: document.getElementById('shortcut-editor-done-btn'),
      shortcutsResetBtn: document.getElementById('shortcut-reset-btn'),
      shortcutsList: document.getElementById('shortcut-editor-list')
    },
    timeline,
    onShortcutsApplied: applyShortcutOverrides,
    onEncodersDetected: (caps) => { encoderCaps = caps || {}; },
    onPlanInvalidated: invalidateExportPlan,
    onShowWaveformChange: (checked) => {
      if (timeline) {
        timeline.setShowWaveform(checked);
        if (checked && currentMediaInfo && currentMediaInfo.filePath && !timeline.waveformPeaks) {
          loadWaveform(currentMediaInfo.filePath, exportState.selectedAudioTrackIndex);
        }
      }
    },
    onApplyVolumeToPlayers: (volume, muted) => {
      if (videoPreview) {
        videoPreview.setVolume(volume);
        videoPreview.setMuted(muted);
      }
      if (mergePlayer) {
        mergePlayer.setVolume(volume);
        mergePlayer.setMuted(muted);
      }
      // Fast cut stays valid when only muting, but the copy request changes
      // (audio mapped or dropped), so the shown plan and currentPlanSettings
      // must be rebuilt on any volume/mute change while it is active.
      const wasFastCut = !!(fastCutToggle && fastCutToggle.checked);
      syncFastCutControl();
      if (wasFastCut) invalidateExportPlan();
    }
  });

  // --- Keyboard shortcut remapping ---
  // The active binding map starts as the defaults and is updated whenever
  // Settings persists an override (startup load + live editor changes). The
  // help modal's kbd labels are re-rendered from it so users see their real
  // keys, not the defaults.
  const activeBindings = Object.fromEntries(
    Object.entries(DEFAULT_BINDINGS).map(([key, binding]) => [key, { ...binding }])
  );
  function renderShortcutsModal() {
    document.querySelectorAll('[data-shortcut-action]').forEach((kbd) => {
      const binding = activeBindings[kbd.dataset.shortcutAction];
      kbd.textContent = binding ? bindingLabel(binding) : '';
    });
  }
  function applyShortcutOverrides(overrides) {
    for (const [action, value] of Object.entries(overrides || {})) {
      if (activeBindings[action] === undefined) continue; // unknown action
      const binding = valueToBinding(value);
      if (binding) activeBindings[action] = binding;
      else delete activeBindings[action]; // 'None' unbinds the action
    }
    renderShortcutsModal();
  }

  settings.load();

  // --- Feedback ---
  const feedbackBtn = document.getElementById('feedback-btn');
  const feedbackModal = document.getElementById('feedback-modal');
  const closeFeedbackBtn = document.getElementById('close-feedback-btn');
  const cancelFeedbackBtn = document.getElementById('cancel-feedback-btn');
  const sendFeedbackBtn = document.getElementById('send-feedback-btn');
  const feedbackType = document.getElementById('feedback-type');
  const feedbackMessage = document.getElementById('feedback-message');
  const feedbackContact = document.getElementById('feedback-contact');
  const feedbackCharCount = document.getElementById('feedback-char-count');
  const feedbackStatus = document.getElementById('feedback-status');
  
  let lastFeedbackTime = 0;

  function closeFeedbackModal() {
    closeModal(feedbackModal);
    feedbackStatus.textContent = '';
    feedbackMessage.value = '';
    feedbackContact.value = '';
    updateFeedbackUI();
  }

  function updateFeedbackUI() {
    const rawLen = feedbackMessage.value.length;
    const trimmedLen = feedbackMessage.value.trim().length;
    
    if (rawLen > 0 && trimmedLen < 10) {
      feedbackCharCount.textContent = `${rawLen} / 1000 (min 10)`;
      feedbackCharCount.style.color = 'var(--error-color)';
    } else {
      feedbackCharCount.textContent = `${rawLen} / 1000`;
      feedbackCharCount.style.color = 'rgba(255, 255, 255, 0.3)';
    }

    if (trimmedLen < 10 || rawLen > 1000) {
      sendFeedbackBtn.disabled = true;
    } else {
      sendFeedbackBtn.disabled = false;
    }
  }

  feedbackBtn?.addEventListener('click', () => {
    openModal(feedbackModal);
    updateFeedbackUI();
  });

  closeFeedbackBtn?.addEventListener('click', closeFeedbackModal);
  cancelFeedbackBtn?.addEventListener('click', closeFeedbackModal);

  feedbackMessage?.addEventListener('input', updateFeedbackUI);

  sendFeedbackBtn?.addEventListener('click', async () => {
    const now = Date.now();
    if (now - lastFeedbackTime < 15000) {
      feedbackStatus.style.color = 'var(--error-color)';
      feedbackStatus.textContent = 'Please wait before sending more feedback.';
      return;
    }

    sendFeedbackBtn.disabled = true;
    feedbackStatus.style.color = 'var(--text-primary)';
    feedbackStatus.textContent = 'Sending...';

    const payload = {
      type: feedbackType.value,
      message: feedbackMessage.value,
      contact: feedbackContact.value
    };

    try {
      const result = await window.clipSend.submitFeedback(payload);
      if (result.success) {
        lastFeedbackTime = Date.now();
        feedbackStatus.style.color = 'var(--accent-color)';
        feedbackStatus.textContent = '✓ Thanks for your feedback!';
        setTimeout(() => {
          closeFeedbackModal();
        }, 1500);
      } else {
        sendFeedbackBtn.disabled = false;
        feedbackStatus.style.color = 'var(--error-color)';
        feedbackStatus.textContent = `Error: ${result.error}`;
      }
    } catch (err) {
      sendFeedbackBtn.disabled = false;
      feedbackStatus.style.color = 'var(--error-color)';
      feedbackStatus.textContent = `Error: ${err.message}`;
    }
  });

  feedbackModal?.addEventListener('click', (e) => {
    if (e.target === feedbackModal) closeFeedbackModal();
  });

  const openGithubIssueBtn = document.getElementById('open-github-issue-btn');
  openGithubIssueBtn?.addEventListener('click', () => {
    if (window.clipSend.openExternalUrl) {
      window.clipSend.openExternalUrl('https://github.com/Ayinaki/ClipSend/issues/new/choose');
    }
  });

  // --- Changelog ---
  const changelogBtn = document.getElementById('changelog-btn');
  const changelogModal = document.getElementById('changelog-modal');
  const closeChangelogBtn = document.getElementById('close-changelog-btn');
  const changelogContent = document.getElementById('changelog-content');

  function renderChangelog() {
    if (!window.changelogData) return;
    
    changelogContent.innerHTML = '';
    const timeline = document.createElement('div');
    timeline.className = 'timeline';

    window.changelogData.forEach(entry => {
      const entryDiv = document.createElement('div');
      entryDiv.className = 'timeline-entry';
      
      const marker = document.createElement('div');
      marker.className = 'timeline-marker';
      
      const header = document.createElement('div');
      header.className = 'timeline-header';
      
      const version = document.createElement('div');
      version.className = 'timeline-version';
      version.textContent = entry.version;
      
      const date = document.createElement('div');
      date.className = 'timeline-date';
      date.textContent = entry.date;
      
      header.appendChild(version);
      header.appendChild(date);
      
      const changesList = document.createElement('ul');
      changesList.className = 'timeline-changes';
      
      entry.changes.forEach(change => {
        const li = document.createElement('li');
        li.textContent = change;
        changesList.appendChild(li);
      });
      
      entryDiv.appendChild(marker);
      entryDiv.appendChild(header);
      entryDiv.appendChild(changesList);
      timeline.appendChild(entryDiv);
    });
    
    changelogContent.appendChild(timeline);
  }

  function closeChangelogModal() {
    closeModal(changelogModal);
  }

  changelogBtn?.addEventListener('click', () => {
    if (!changelogContent.querySelector('.timeline')) {
      renderChangelog();
    }
    openModal(changelogModal);
  });

  closeChangelogBtn?.addEventListener('click', closeChangelogModal);

  changelogModal?.addEventListener('click', (e) => {
    if (e.target === changelogModal) closeChangelogModal();
  });

  // --- Onboarding (first-run tour) ---
  const onboarding = createOnboardingController({
    api: window.clipSend,
    elements: {
      modal: document.getElementById('onboarding-modal'),
      closeBtn: document.getElementById('onboarding-close-btn'),
      skipBtn: document.getElementById('onboarding-skip-btn'),
      prevBtn: document.getElementById('onboarding-prev-btn'),
      nextBtn: document.getElementById('onboarding-next-btn'),
      dots: document.getElementById('onboarding-dots'),
      stepTitle: document.getElementById('onboarding-title'),
      stepBody: document.getElementById('onboarding-copy'),
      stepVisual: document.getElementById('onboarding-visual')
    }
  });
  onboarding.init();

  // The tour is never lost to a skipped first run: replay it from Settings.
  document.getElementById('replay-onboarding-btn')?.addEventListener('click', () => onboarding.show());

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      // Escape used to hide the review modal without clearing pendingDeadAir,
      // leaving stale red bands and an Apply that could still fire later.
      if (pendingDeadAir) closeDeadAirReview();
      // Dismissing the restore offer keeps the saved session for the next
      // launch; only the explicit Start Fresh button clears it.
      if (pendingRestoreSession) closeRestorePrompt(false);
      closeAllModals();
    }
  });

  // --- Collapsible sidebar panels (accordion) ---
  // Audio Settings and Cropping are collapsible; opening one collapses the
  // other so a tall section (Cropping with its presets) can't push the Export
  // Settings panel below the fold of the sidebar.
  document.querySelector('.sidebar-content')?.addEventListener('click', (e) => {
    const header = e.target.closest('.collapsible-header');
    if (!header) return;
    const panel = header.parentElement;
    const content = header.nextElementSibling;
    const chevron = header.querySelector('.chevron');
    if (!content || !chevron) return;
    const opening = panel.classList.contains('collapsed');
    // Close every other collapsible panel in the same sidebar column.
    panel.parentElement.querySelectorAll('.panel.collapsible').forEach(other => {
      if (other === panel) return;
      other.classList.add('collapsed');
      const otherContent = other.querySelector(':scope > .panel-content');
      if (otherContent) otherContent.style.display = 'none';
      const otherChevron = other.querySelector('.collapsible-header .chevron');
      if (otherChevron) otherChevron.innerHTML = '&#xE70E;';
    });
    panel.classList.toggle('collapsed', !opening);
    // Expanding clears the inline style so the stylesheet's display:flex on
    // .panel-content applies (block vs flex is invisible for stacked children,
    // but keeping the sheet's layout wins for any future flex-dependent child).
    content.style.display = opening ? '' : 'none';
    chevron.innerHTML = opening ? '&#xE70D;' : '&#xE70E;';
  });

  // --- Mode Toggle (Trim / Merge) ---
  const modeTrimBtn = document.getElementById('mode-trim-btn');
  const modeMergeBtn = document.getElementById('mode-merge-btn');
  const trimSidebar = document.getElementById('trim-sidebar');
  const mergeSidebar = document.getElementById('merge-sidebar');
  const trimStage = document.getElementById('trim-stage');
  const mergeStage = document.getElementById('merge-stage');

  /** Replay the fade/slide transition when a stage becomes visible. */
  function animateStage(el) {
    if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    el.style.animation = 'none';
    void el.offsetWidth; // restart the CSS animation
    el.style.animation = 'stage-in 0.18s ease-out';
  }

  const modeTimelapseBtn = document.getElementById('mode-timelapse-btn');
  const timelapseSidebar = document.getElementById('timelapse-sidebar');
  const timelapseStage = document.getElementById('timelapse-stage');

  /**
   * The watermark, silence and export-settings panels belong to Trim and
   * Merge. Timelapse has its own speed controls, so those panels are hidden
   * while it is open instead of showing trim options that do nothing there.
   */
  function updateSharedSidebarPanels() {
    ['watermark-panel', 'silence-settings-panel', 'batch-queue-panel', 'export-settings-panel'].forEach((id) => {
      const panel = document.getElementById(id);
      if (panel) panel.style.display = currentTimelapseMode ? 'none' : '';
    });
  }

  modeTrimBtn?.addEventListener('click', () => {
    closeDeadAirReview();
    currentMergeMode = false;
    currentTimelapseMode = false;
    modeTrimBtn.classList.add('active');
    modeMergeBtn.classList.remove('active');
    modeTimelapseBtn?.classList.remove('active');
    modeTrimBtn.setAttribute('aria-pressed', 'true');
    modeMergeBtn.setAttribute('aria-pressed', 'false');
    modeTimelapseBtn?.setAttribute('aria-pressed', 'false');
    trimSidebar.style.display = 'block';
    mergeSidebar.style.display = 'none';
    if (timelapseSidebar) timelapseSidebar.style.display = 'none';
    trimStage.style.display = 'flex';
    mergeStage.style.display = 'none';
    if (timelapseStage) timelapseStage.style.display = 'none';
    updateSharedSidebarPanels();
    animateStage(trimStage);
    clearToasts(); // stale toasts from the other mode shouldn't linger
    updateExportPanelForMode();
    refreshBatchQueueControls();
    // Force resize to ensure timeline canvas renders correctly now that it's visible
    window.dispatchEvent(new Event('resize'));
  });

  modeMergeBtn?.addEventListener('click', () => {
    closeDeadAirReview();
    currentMergeMode = true;
    currentTimelapseMode = false;
    modeMergeBtn.classList.add('active');
    modeTrimBtn.classList.remove('active');
    modeTimelapseBtn?.classList.remove('active');
    modeMergeBtn.setAttribute('aria-pressed', 'true');
    modeTrimBtn.setAttribute('aria-pressed', 'false');
    modeTimelapseBtn?.setAttribute('aria-pressed', 'false');
    updateSharedSidebarPanels();
    updateExportPanelForMode();
    refreshBatchQueueControls();
    mergeSidebar.style.display = 'flex';
    mergeSidebar.style.flexDirection = 'column';
    trimSidebar.style.display = 'none';
    if (timelapseSidebar) timelapseSidebar.style.display = 'none';
    mergeStage.style.display = 'flex';
    trimStage.style.display = 'none';
    if (timelapseStage) timelapseStage.style.display = 'none';
    animateStage(mergeStage);
    clearToasts();
    // Force resize to ensure scrubber canvas renders correctly now that it's visible
    window.dispatchEvent(new Event('resize'));
  });

  modeTimelapseBtn?.addEventListener('click', () => {
    if (batchQueue.isRunning() || queueStarting) {
      toast('Wait for the export queue to finish, or cancel the current job, before switching to Timelapse.');
      return;
    }
    closeDeadAirReview();
    // Trim's transport would otherwise keep playing (and sounding) under a
    // hidden stage while Timelapse is open.
    if (videoPreview) videoPreview.pause();
    currentMergeMode = false;
    currentTimelapseMode = true;
    modeTimelapseBtn.classList.add('active');
    modeTrimBtn.classList.remove('active');
    modeMergeBtn.classList.remove('active');
    modeTimelapseBtn.setAttribute('aria-pressed', 'true');
    modeTrimBtn.setAttribute('aria-pressed', 'false');
    modeMergeBtn.setAttribute('aria-pressed', 'false');
    updateSharedSidebarPanels();
    updateExportPanelForMode();
    refreshBatchQueueControls();
    if (timelapseSidebar) timelapseSidebar.style.display = 'block';
    trimSidebar.style.display = 'none';
    mergeSidebar.style.display = 'none';
    if (timelapseStage) {
      timelapseStage.style.display = 'flex';
      animateStage(timelapseStage);
    }
    trimStage.style.display = 'none';
    mergeStage.style.display = 'none';
    clearToasts();
    window.dispatchEvent(new Event('resize'));
  });

  // --- Merge Mode Logic ---
  let mergeClips = [];
  const mergeClipList = document.getElementById('merge-clip-list');
  const mergeTimelineStrip = document.getElementById('merge-timeline-strip');
  const exportMergedBtn = document.getElementById('export-merged-btn');
  const mergeEmptyStage = document.getElementById('merge-empty-stage');
  const mergeVideoEl = document.getElementById('merge-video');
  const mergePlayBtn = document.getElementById('merge-play-btn');
  const mergeClipIndicator = document.getElementById('merge-clip-indicator');
  const mergeAudioSelect = document.getElementById('merge-audio-select');
  const mergeAudioClipLabel = document.getElementById('merge-audio-clip-label');

  // Reorder drag helpers: a shared insertion caret element that shows exactly
  // where the dragged block will land, plus a ghosted block while dragging.
  let mergeDropIndicator = null;
  function ensureDropIndicator() {
    if (!mergeDropIndicator) {
      mergeDropIndicator = document.createElement('div');
      mergeDropIndicator.className = 'merge-drop-indicator';
    }
    mergeTimelineStrip.appendChild(mergeDropIndicator); // re-attach after strip rebuilds
  }
  function positionDropIndicator(x) {
    if (!mergeDropIndicator) return;
    mergeDropIndicator.style.left = `${x}px`;
    mergeDropIndicator.classList.add('visible');
  }
  function hideDropIndicator() {
    if (mergeDropIndicator) mergeDropIndicator.classList.remove('visible');
  }

  // --- Block gestures: click = seek, drag = reorder ---
  // Native HTML5 drag made the whole block draggable, so a plain click (or a
  // tiny mouse jiggle while aiming) hijacked into a reorder, and a click only
  // ever jumped to the clip's trim start, never the position clicked. Blocks
  // now use pointer events: a click (no movement past a small threshold)
  // seeks to the exact position clicked, and a drag reorders with the same
  // insertion caret. Trim handles keep their own mousedown gesture and are
  // excluded in the block's pointerdown handler.
  const MERGE_DRAG_THRESHOLD_PX = 6;
  let blockDrag = null; // { block, index, startX, startY, active, pointerId }

  function clearBlockDragClasses() {
    mergeTimelineStrip.querySelectorAll('.merge-timeline-block').forEach(b =>
      b.classList.remove('dragging', 'drag-over-left', 'drag-over-right'));
    hideDropIndicator();
  }

  /** Abort a gesture (pointercancel, window blur, Esc) without seeking. */
  function cancelBlockDrag() {
    if (!blockDrag) return;
    blockDrag = null;
    clearBlockDragClasses();
  }

  /** Finish a gesture: reorder if it became a drag, otherwise seek. */
  function endBlockDrag(e) {
    if (!blockDrag) return;
    const drag = blockDrag;
    blockDrag = null;
    clearBlockDragClasses();

    if (!drag.active) {
      // Plain click: seek to the exact position clicked, mapped through the
      // clip's trim window (same mapping as the scrubber, so both surfaces
      // land on the same frame). Keep playing if the sequence was playing.
      const globalSec = mergePlayer.globalSecondsForClientX(e.clientX);
      mergePlayer.seekToGlobal(globalSec, mergePlayer.isPlaying);
      updateMergeTrimDisplay();
      return;
    }

    // Reorder drag: insert at the slot under the release point.
    const targetIdx = mergeSlotFromClientX(e.clientX).index;
    let idx = targetIdx;
    if (drag.index < idx) idx--;
    if (idx !== drag.index) {
      recordUndo('Reorder clips');
      const [movedItem] = mergeClips.splice(drag.index, 1);
      mergeClips.splice(idx, 0, movedItem);
      // Reordering can change compatibility (the warning names clip indices),
      // so drop any stale badge from the previous clip order.
      showMergeWarnings([]);
      updateMergeUI();
    }
  }

  window.addEventListener('pointermove', (e) => {
    if (!blockDrag || (e.pointerId ?? 0) !== blockDrag.pointerId) return;
    const dx = e.clientX - blockDrag.startX;
    const dy = e.clientY - blockDrag.startY;
    if (!blockDrag.active) {
      // Crossing the threshold turns the press into a reorder drag.
      if (Math.hypot(dx, dy) < MERGE_DRAG_THRESHOLD_PX) return;
      blockDrag.active = true;
      blockDrag.block.classList.add('dragging');
      ensureDropIndicator();
      positionDropIndicator(blockDrag.block.offsetLeft);
    }
    // Edge auto-scroll: keep dragging past the visible edge working. Native
    // HTML5 drag scrolled the horizontally-scrollable strip for free; a
    // pointer drag needs it explicitly. The scrubber area stays aligned via
    // MergePlayer's scroll-sync.
    const stripRect = mergeTimelineStrip.getBoundingClientRect();
    const EDGE_ZONE = 40;
    const SCROLL_STEP = 12;
    if (e.clientX < stripRect.left + EDGE_ZONE) {
      mergeTimelineStrip.scrollLeft = Math.max(0, mergeTimelineStrip.scrollLeft - SCROLL_STEP);
    } else if (e.clientX > stripRect.right - EDGE_ZONE) {
      const maxScroll = (mergeTimelineStrip.scrollWidth || 0) - (mergeTimelineStrip.clientWidth || 0);
      mergeTimelineStrip.scrollLeft = Math.min(maxScroll, mergeTimelineStrip.scrollLeft + SCROLL_STEP);
    }

    // The caret follows the slot under the cursor (gaps and trailing space
    // included, matching the old strip-level dragover behavior).
    const slot = mergeSlotFromClientX(e.clientX);
    clearBlockDragClasses();
    blockDrag.block.classList.add('dragging');
    const target = mergeTimelineStrip.querySelectorAll('.merge-timeline-block')[slot.index];
    if (target && target !== blockDrag.block) {
      const rect = target.getBoundingClientRect();
      const before = e.clientX < rect.left + rect.width / 2;
      target.classList.add(before ? 'drag-over-left' : 'drag-over-right');
    }
    positionDropIndicator(slot.x);
  });

  window.addEventListener('pointerup', (e) => {
    if (!blockDrag || (e.pointerId ?? 0) !== blockDrag.pointerId) return;
    endBlockDrag(e);
  });

  window.addEventListener('pointercancel', cancelBlockDrag);
  window.addEventListener('blur', cancelBlockDrag);
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && blockDrag) cancelBlockDrag();
  });

  // Dragging onto the strip's gaps or trailing empty space means "insert at
  // that slot" (a natural move-to-end gesture): the caret follows the cursor
  // there too, and dropping inserts/appends at the computed slot.
  function mergeSlotFromClientX(clientX) {
    const blocks = mergeTimelineStrip.querySelectorAll('.merge-timeline-block');
    if (!blocks.length) return { index: 0, x: 12 };
    let index = blocks.length;
    for (let i = 0; i < blocks.length; i++) {
      const rect = blocks[i].getBoundingClientRect();
      if (clientX < rect.left + rect.width / 2) { index = i; break; }
    }
    if (index >= blocks.length) {
      const last = blocks[blocks.length - 1];
      return { index, x: last.offsetLeft + last.offsetWidth + 3 };
    }
    return { index, x: blocks[index].offsetLeft };
  }

  // (OS file drops are handled by the merge stage/sidebar overlay handlers
  // via bubbling: the strip no longer registers its own internal-reorder
  // dragover/drop, which the pointer-based block gestures replaced.)

  // Instantiate MergePlayer
  const mergePlayer = new MergePlayer({
    videoElement: document.getElementById('merge-video'),
    preloadElement: document.getElementById('merge-preload-video'),
    scrubberCanvas: document.getElementById('merge-scrubber-canvas'),
    timecodeDisplay: document.getElementById('merge-timecode'),
    onPlayStateChange: (isPlaying) => {
      setPlayButtonState(mergePlayBtn, isPlaying);
      // Update clip indicator
      if (mergeClipIndicator && mergeClips.length > 0) {
        mergeClipIndicator.textContent = `Clip ${mergePlayer.currentClipIndex + 1} / ${mergeClips.length}`;
      }
      updateMergeTrimDisplay();
    },
    onClipChange: (index) => {
      if (mergeTimelineStrip) {
        const blocks = mergeTimelineStrip.querySelectorAll('.merge-timeline-block');
        blocks.forEach((block, i) => {
          if (i === index) block.classList.add('active-clip');
          else block.classList.remove('active-clip');
        });
        // Keep the active block in view when the timeline is scrolled
        const activeBlock = blocks[index];
        if (activeBlock && typeof activeBlock.scrollIntoView === 'function') {
          try {
            activeBlock.scrollIntoView({ behavior: 'smooth', inline: 'nearest', block: 'nearest' });
          } catch (e) { /* jsdom-safe */ }
        }
      }
      if (mergeClipIndicator && mergeClips.length > 0) {
        mergeClipIndicator.textContent = `Clip ${index + 1} / ${mergeClips.length}`;
      }
      updateMergeAudioPicker(index);
      updateMergeTrimDisplay();
    }
  });

  mergePlayBtn?.addEventListener('click', () => mergePlayer.togglePlay());

  /**
   * Build a preview remux for a non-default audio track. The original file
   * stays the source for track 0; a remuxed temp gives the player the selected
   * track without changing what the merge exports. Old remuxes are left for
   * the startup temp sweep so an undo snapshot does not point at a deleted
   * file.
   */
  async function previewMergeClipAudio(clip, ordinal) {
    if (!clip || ordinal === 0 || !window.clipSend.generatePreviewRemux) return;
    // A request for the same track is already in flight. A request for a
    // different track supersedes it; the token check discards the old result.
    if (clip._audioPreviewPending && clip._audioPreviewOrdinal === ordinal) return;
    const token = (clip._audioPreviewToken || 0) + 1;
    clip._audioPreviewToken = token;
    clip._audioPreviewPending = true;
    clip._audioPreviewOrdinal = ordinal;
    try {
      const result = await window.clipSend.generatePreviewRemux(clip.filePath, ordinal);
      if (token !== clip._audioPreviewToken) {
        if (result && result.success && result.tempPath && window.clipSend.cleanupPreviewRemux) {
          window.clipSend.cleanupPreviewRemux(result.tempPath);
        }
        return;
      }
      if (result && result.success && result.tempPath) {
        clip.previewPath = result.tempPath;
        mergePlayer.setClips(mergeClips);
      } else {
        toast('Could not preview that audio track. The export will still use it.', 'error');
      }
    } catch (err) {
      if (token === clip._audioPreviewToken) {
        toast('Could not preview that audio track. The export will still use it.', 'error');
      }
    } finally {
      if (token === clip._audioPreviewToken) {
        clip._audioPreviewPending = false;
        clip._audioPreviewOrdinal = null;
      }
    }
  }

  function applyMergeClipAudio(index, ordinal) {
    const clip = mergeClips[index];
    if (!clip) return;
    const next = Number(ordinal);
    if (!audioTracksForClip(clip).some(track => Number(track.audioOrdinal) === next)) return;
    if (normalizeClipAudioOrdinal(clip) === next) return;

    recordUndo('Change clip audio');
    // Drop any stale preview before the player reloads; a new remux replaces
    // it once the requested track is ready.
    clip.previewPath = null;
    clip._audioPreviewToken = (clip._audioPreviewToken || 0) + 1;
    clip._audioPreviewPending = false;
    clip._audioPreviewOrdinal = null;
    clip.audioOrdinal = next;
    showMergeWarnings([]);
    updateMergeUI();
  }

  mergeAudioSelect?.addEventListener('change', (e) => {
    applyMergeClipAudio(mergePlayer.currentClipIndex, Number(e.target.value));
  });

  // Track mode for keyboard shortcuts
  // The shared Export Settings panel is mostly trim machinery (plan estimate,
  // multi-trim output mode); hide those bits while in Merge mode so they can't
  // show a stale trim plan or an irrelevant "Output Mode" dropdown.
  function updateExportPanelForMode() {
    const isMerge = currentMergeMode;
    const isTimelapse = currentTimelapseMode;
    if (calculateBtn) calculateBtn.style.display = (isMerge || isTimelapse) ? 'none' : '';
    // The title-bar plan (and its warnings) belongs to Trim mode. Hiding it on
    // a switch to Merge or Timelapse stops a stale trim plan from lingering
    // above the stage; switching back restores it if a plan still exists.
    if (isTimelapse) {
      estimateBar.hide();
      warningsUI.show([]);
    } else if (isMerge) {
      estimateBar.hide();
      warningsUI.show(lastMergeWarnings);
    } else if (currentPlan && lastPlanOptions) {
      estimateBar.show(currentPlan, lastPlanOptions);
      warningsUI.show(lastWarnings);
    } else {
      // No trim plan -> no badge; otherwise stale merge warnings would linger.
      warningsUI.show([]);
    }
    syncExportControlsForFormat();
    // The watermark preview belongs to the stage that just became visible.
    updateWatermarkPreview();
    // The shared Resolution list follows the source this mode exports: the
    // first merge clip in Merge mode, the loaded file in Trim mode.
    syncResolutionOptions();
  }

  // --- Timelapse mode ---
  // Timelapse crops with Trim's own crop UI, drag handles and maths: a second
  // CropManager bound to the timelapse stage, so the two modes keep separate
  // rectangles and neither sees the other's.
  const timelapseCropManager = new CropManager({
    video: 'timelapse-video',
    container: 'tl-crop-overlay-container',
    box: 'tl-crop-box',
    enable: 'tl-crop-enable',
    controls: 'tl-crop-controls',
    recenter: 'tl-crop-recenter-btn',
    pills: 'tl-crop-preset-pills'
  });

  // Its own controller owns the speed, the estimate and the progress bar; the
  // app only hands it the elements and the shared result modal.
  createTimelapseMode({
    api: window.clipSend,
    elements: {
      openBtn: document.getElementById('timelapse-open-btn'),
      emptyOpenBtn: document.getElementById('timelapse-empty-open-btn'),
      startBtn: document.getElementById('timelapse-start-btn'),
      cancelBtn: document.getElementById('timelapse-cancel-btn'),
      speedInput: document.getElementById('timelapse-speed-input'),
      speedPills: document.getElementById('timelapse-speed-pills'),
      keepAudio: document.getElementById('timelapse-keep-audio'),
      sourceLength: document.getElementById('timelapse-source-length'),
      outputLength: document.getElementById('timelapse-output-length'),
      stageSource: document.getElementById('timelapse-stage-source'),
      stageSpeed: document.getElementById('timelapse-stage-speed'),
      stageOutput: document.getElementById('timelapse-stage-output'),
      stageNote: document.getElementById('timelapse-stage-note'),
      fileName: document.getElementById('timelapse-file-name'),
      emptyState: document.getElementById('timelapse-empty'),
      loadedState: document.getElementById('timelapse-loaded'),
      progress: document.getElementById('timelapse-progress'),
      progressFill: document.getElementById('timelapse-progress-fill'),
      progressText: document.getElementById('timelapse-progress-text'),
      dropZone: document.getElementById('timelapse-stage'),
      dropOverlay: document.getElementById('timelapse-drop-overlay'),
      video: document.getElementById('timelapse-video'),
      cropManager: timelapseCropManager
    },
    onError: (message, details) => showErrorDialog(message, {
      title: 'Timelapse failed',
      details: details || ''
    }),
    onNotice: (message) => toast(message),
    onDone: (result) => {
      // The same completion panel every other export uses: copy, drag out,
      // open folder, delete, plus any color warning the export produced.
      showExportModal(result.filePath, result.finalSizeMB, null, true, result.warnings || []);
      toast('Timelapse finished', 'success');
    }
  });

  function updateMergeUI() {
    // Normalize per-clip trims (defaults to the full clip) and make sure the
    // selected audio ordinal still exists after a probe or an undo.
    mergeClips.forEach(c => {
      if (typeof c.trimIn !== 'number') c.trimIn = 0;
      if (typeof c.trimOut !== 'number') c.trimOut = (c.mediaInfo && c.mediaInfo.duration) || 0;
      c.audioOrdinal = normalizeClipAudioOrdinal(c);
    });
    // The output-size estimate must follow clip add/remove/reorder too; it
    // starts hidden and is only refreshed by preset/trim/format hooks.
    updateMergeEstimate();
    // Resolution tiers follow the first clip (the merge normalizes to it), so
    // adding, removing, or reordering clips rebuilds the list.
    syncResolutionOptions();

    // 0. Toggle empty state vs video visibility
    if (mergeEmptyStage && mergeVideoEl) {
      if (mergeClips.length === 0) {
        mergeEmptyStage.style.display = 'flex';
        mergeVideoEl.style.display = 'none';
      } else {
        mergeEmptyStage.style.display = 'none';
        mergeVideoEl.style.display = 'block';
      }
    }

    // 1. Clip List
    if (!mergeClipList) return;
    const clipListHeader = document.getElementById('merge-clip-list-header');
    if (clipListHeader) {
      clipListHeader.textContent = mergeClips.length > 0 ? `Clip List (${mergeClips.length})` : 'Clip List';
    }
    mergeClipList.innerHTML = '';
    
    if (mergeClips.length === 0) {
      mergeClipList.innerHTML = `
        <div id="merge-empty-list" class="drop-zone-hint" style="display: flex; justify-content: center; align-items: center; height: 100%; flex-direction: column; text-align: center;">
          <span class="icon" style="font-family: 'Segoe MDL2 Assets', sans-serif; font-size: 24px; margin-bottom: 8px; color: var(--text-secondary);">&#xE8E5;</span>
          <span style="color: var(--text-secondary); font-size: 13px;">Drag & drop clips here<br>or click Add Clips</span>
        </div>`;
    } else {
      mergeClips.forEach((clip, index) => {
        const item = document.createElement('div');
        item.className = 'merge-clip-item';
        
        const indexBadge = document.createElement('span');
        indexBadge.className = 'merge-clip-index';
        indexBadge.textContent = index + 1;
        
        const img = document.createElement('img');
        if (clip.thumbnailPath) img.src = clip.thumbnailPath;
        
        const info = document.createElement('div');
        info.className = 'merge-clip-info';
        
        const title = document.createElement('div');
        title.className = 'merge-clip-filename';
        const parsedPath = clip.filePath.split('\\').pop().split('/').pop();
        title.textContent = parsedPath;
        title.title = parsedPath;
        
        const meta = document.createElement('div');
        meta.className = 'merge-clip-meta';
        
        const min = Math.floor(clip.mediaInfo.duration / 60).toString().padStart(2, '0');
        const sec = Math.floor(clip.mediaInfo.duration % 60).toString().padStart(2, '0');
        const durStr = `${min}:${sec}`;
        
        meta.textContent = `${durStr} • ${clip.mediaInfo.width}x${clip.mediaInfo.height}`;
        
        // Show the trim range when this clip is trimmed
        const fullDur = clip.mediaInfo.duration;
        const tIn = typeof clip.trimIn === 'number' ? clip.trimIn : 0;
        const tOut = typeof clip.trimOut === 'number' ? clip.trimOut : fullDur;
        if (tIn > 0.05 || tOut < fullDur - 0.05) {
          meta.textContent += ` • ✂ ${formatTrimDur(tIn)}-${formatTrimDur(tOut)}`;
        }
        if (clip.deadAirRemoved) {
          meta.textContent += Array.isArray(clip.segments) && clip.segments.length > 1
            ? ` • ${clip.segments.length} cleaned parts`
            : ' • cleaned';
        }
        const clipAudioTracks = audioTracksForClip(clip);
        if (clipAudioTracks.length > 1) {
          meta.appendChild(document.createTextNode(' • '));
          const audioBtn = document.createElement('button');
          audioBtn.type = 'button';
          audioBtn.className = 'merge-clip-audio';
          audioBtn.textContent = `Audio ${normalizeClipAudioOrdinal(clip) + 1}/${clipAudioTracks.length}`;
          audioBtn.title = 'Choose the audio track for this clip';
          audioBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            activateMergeClipForAudio(index);
          });
          meta.appendChild(audioBtn);
        }
        // Full info on hover (the line itself may be ellipsized)
        meta.title = meta.textContent;
        
        info.appendChild(title);
        info.appendChild(meta);
        
        const removeBtn = document.createElement('button');
        removeBtn.className = 'merge-clip-remove';
        removeBtn.innerHTML = '&#xE8BB;';
        removeBtn.title = 'Remove';
        removeBtn.onclick = () => {
          const removed = mergeClips[index];
          recordUndo('Remove clip');
          mergePlayer.removeClipAtIndex(index);
          mergeClips.splice(index, 1);
          // Note: the thumbnail temp file is intentionally left in place:
          // undo may restore this clip, and its thumbnail must still exist.
          // The main process cleans thumbnails on quit and sweeps stale ones
          // at startup, so removed clips don't linger forever.
          // The compatibility warning described a different clip set. Clear it.
          showMergeWarnings([]);
          updateMergeUI();
          toast('Clip removed');
        };
        
        item.appendChild(indexBadge);
        item.appendChild(img);
        item.appendChild(info);
        item.appendChild(removeBtn);
        mergeClipList.appendChild(item);
      });
    }

    // 2. Timeline Strip
    if (!mergeTimelineStrip) return;
    mergeTimelineStrip.innerHTML = '';
    
    if (mergeClips.length === 0) {
      mergeTimelineStrip.innerHTML = `
        <div id="merge-empty-timeline">
          <span>Timeline will appear here</span>
        </div>`;
    } else {
      mergeClips.forEach((clip, index) => {
        const full = (clip.mediaInfo && clip.mediaInfo.duration) || 0;
        const tin = typeof clip.trimIn === 'number' ? Math.max(0, Math.min(clip.trimIn, full)) : 0;
        const tout = typeof clip.trimOut === 'number' ? Math.max(0, Math.min(clip.trimOut, full)) : full;
        // Read from the clip itself, not mergePlayer.clips: after undo/redo the
        // redrawn blocks are clones that the player has not adopted yet.
        const dur = keptDurationForClip(clip, tin, tout);
        const inPct = full > 0 ? (tin / full) * 100 : 0;
        const outPct = full > 0 ? (tout / full) * 100 : 100;
        const isTrimmed = tin > 0.05 || tout < full - 0.05;

        const block = document.createElement('div');
        block.className = 'merge-timeline-block';
        if (index === mergePlayer.currentClipIndex) {
          block.classList.add('active-clip');
        }
        if (clip.thumbnailPath) {
          block.style.backgroundImage = `url("${clip.thumbnailPath}")`;
        }
        
        // Blocks are sized by the clip's FULL source duration so the timeline
        // stays fixed in place: trims are shown as dimmed regions inside the
        // block instead of resizing it (which would shift every later clip).
        const flexRatio = Math.max(full, 0.01);
        block.style.flexGrow = flexRatio;
        block.style.flexBasis = '0';
        // Generous min width keeps thumbnails usable with many clips; the strip
        // scrolls horizontally instead of squashing blocks into nothing.
        block.style.minWidth = '120px';
        block.style.flexShrink = '0';
        
        // Trim dim overlays + draggable handles
        const dimLeft = document.createElement('div');
        dimLeft.className = 'merge-trim-dim merge-trim-dim-left';
        dimLeft.style.left = '0';
        dimLeft.style.width = `${inPct}%`;
        
        const dimRight = document.createElement('div');
        dimRight.className = 'merge-trim-dim merge-trim-dim-right';
        dimRight.style.right = '0';
        dimRight.style.width = `${Math.max(0, 100 - outPct)}%`;
        
        // Bright window outlining exactly the kept (exported) portion, so it's
        // obvious where the crop is. Hidden when the clip isn't trimmed.
        const keepWin = document.createElement('div');
        keepWin.className = 'merge-trim-keep';
        keepWin.style.left = `${inPct}%`;
        keepWin.style.width = `${Math.max(0, outPct - inPct)}%`;
        if (!isTrimmed) keepWin.style.display = 'none';

        // Show the gaps removed from a cleaned clip inside the keep window.
        // The block is still one clip, so without this the red gaps would only
        // exist in the review modal and then vanish from the timeline.
        const keptRanges = Array.isArray(clip.segments) && clip.segments.length > 1
          ? clip.segments.map(segment => ({
            startSec: Math.max(tin, Number(segment.startSec)),
            endSec: Math.min(tout, Number(segment.endSec))
          }))
          : [];
        if (keptRanges.length > 0) {
          for (const gap of removedRangesBetween(keptRanges, tin, tout)) {
            const gapEl = document.createElement('div');
            gapEl.className = 'merge-trim-gap';
            gapEl.style.left = `${full > 0 ? (gap.startSec / full) * 100 : 0}%`;
            gapEl.style.width = `${full > 0 ? ((gap.endSec - gap.startSec) / full) * 100 : 0}%`;
            block.appendChild(gapEl);
          }
        }
        
        const handleIn = document.createElement('div');
        handleIn.className = 'merge-trim-handle merge-trim-handle-in';
        handleIn.style.left = `${inPct}%`;
        handleIn.title = 'Drag to set trim in';
        
        const handleOut = document.createElement('div');
        handleOut.className = 'merge-trim-handle merge-trim-handle-out';
        handleOut.style.left = `${outPct}%`;
        handleOut.title = 'Drag to set trim out';
        
        handleIn.addEventListener('mousedown', (e) => beginTrimDrag(e, block, clip, 'in'));
        handleOut.addEventListener('mousedown', (e) => beginTrimDrag(e, block, clip, 'out'));
        
        const indexChip = document.createElement('span');
        indexChip.className = 'merge-timeline-index';
        indexChip.textContent = index + 1;
        indexChip.title = `Clip ${index + 1} of ${mergeClips.length}`;
        
        const durLabel = document.createElement('div');
        durLabel.className = 'merge-timeline-duration';
        durLabel.textContent = isTrimmed ? `✂ ${formatTrimDur(dur)}` : formatTrimDur(dur);
        
        block.appendChild(dimLeft);
        block.appendChild(dimRight);
        block.appendChild(keepWin);
        block.appendChild(handleIn);
        block.appendChild(handleOut);
        block.appendChild(indexChip);
        block.appendChild(durLabel);
        
        // Pointer gesture: a plain click seeks to the exact position clicked
        // within this clip; dragging past a small threshold reorders the
        // clip. (Native HTML5 drag on the whole block hijacked simple clicks
        // and only ever jumped to the clip's trim start.)
        block.dataset.index = index;
        block.addEventListener('pointerdown', (e) => {
          if (e.button !== 0) return; // primary button only
          if (e.target.closest && e.target.closest('.merge-trim-handle')) return; // trim handles own their gesture
          e.preventDefault();
          blockDrag = {
            block, index,
            startX: e.clientX, startY: e.clientY,
            active: false,
            pointerId: e.pointerId ?? 0
          };
          // Capture the pointer so the gesture survives the cursor leaving
          // the block (or window) mid-drag.
          if (typeof block.setPointerCapture === 'function') {
            try { block.setPointerCapture(blockDrag.pointerId); } catch (err) {}
          }
        });
        
        mergeTimelineStrip.appendChild(block);
      });
    }

    // 3. Export button state
    if (exportMergedBtn) exportMergedBtn.disabled = mergeClips.length < 2;

    // 4. Clip indicator (hidden entirely when no clips are loaded, so the
    //    chip doesn't render as an empty box)
    if (mergeClipIndicator) {
      if (mergeClips.length > 0) {
        mergeClipIndicator.textContent = `Clip ${mergePlayer.currentClipIndex + 1} / ${mergeClips.length}`;
        mergeClipIndicator.style.display = '';
      } else {
        mergeClipIndicator.textContent = '';
        mergeClipIndicator.style.display = 'none';
      }
    }

    // 5. Sync player with current clip list
    mergePlayer.setClips(mergeClips);
    updateMergeAudioPicker(mergePlayer.currentClipIndex);
    updateMergeTrimDisplay();
    scheduleMergeSessionSave();
    refreshBatchQueueControls();
  }

  /** Select a merge clip and open the shared audio picker on it. */
  function activateMergeClipForAudio(index) {
    const boundary = mergePlayer && mergePlayer.boundaries ? mergePlayer.boundaries[index] : null;
    if (boundary) mergePlayer.seekToGlobal(boundary.start);
    const dropdownButton = mergeAudioSelect && mergeAudioSelect.nextElementSibling
      ? mergeAudioSelect.nextElementSibling.querySelector('.cs-dropdown-btn')
      : null;
    if (dropdownButton) dropdownButton.click();
    else if (mergeAudioSelect) mergeAudioSelect.focus();
  }

  /**
   * Populate the active clip's audio picker. A single stable select (instead of
   * one per clip row) keeps the custom dropdown from being recreated and its
   * body-level menu from leaking on every list render. Every multi-track row
   * gets an Audio badge that selects the clip and opens this picker.
   */
  function updateMergeAudioPicker(index) {
    if (!mergeAudioSelect) return;
    const clipIndex = Number.isInteger(index) ? index : (mergePlayer ? mergePlayer.currentClipIndex : 0);
    const clip = mergeClips[clipIndex];
    const tracks = audioTracksForClip(clip);

    mergeAudioSelect.innerHTML = '';
    if (!clip) {
      const option = document.createElement('option');
      option.value = '';
      option.textContent = 'No clip selected';
      mergeAudioSelect.appendChild(option);
      mergeAudioSelect.disabled = true;
      mergeAudioSelect.title = 'Select a clip to choose its audio track';
      if (mergeAudioClipLabel) mergeAudioClipLabel.textContent = '';
      refreshSelect(mergeAudioSelect);
      return;
    }

    if (tracks.length === 0) {
      const option = document.createElement('option');
      option.value = '';
      option.textContent = 'No audio';
      mergeAudioSelect.appendChild(option);
      mergeAudioSelect.disabled = true;
      mergeAudioSelect.title = 'This clip has no audio track';
      if (mergeAudioClipLabel) mergeAudioClipLabel.textContent = `Clip ${clipIndex + 1}`;
      refreshSelect(mergeAudioSelect);
      return;
    }

    tracks.forEach(track => {
      const option = document.createElement('option');
      option.value = String(track.audioOrdinal);
      option.textContent = audioTrackLabel(track);
      mergeAudioSelect.appendChild(option);
    });
    mergeAudioSelect.value = String(normalizeClipAudioOrdinal(clip));
    mergeAudioSelect.disabled = tracks.length < 2;
    mergeAudioSelect.title = tracks.length < 2
      ? 'This clip has only one audio track'
      : 'Audio track used when merging this clip';
    if (mergeAudioClipLabel) mergeAudioClipLabel.textContent = `Clip ${clipIndex + 1}`;
    refreshSelect(mergeAudioSelect);

    const selectedOrdinal = normalizeClipAudioOrdinal(clip);
    if (selectedOrdinal > 0 && !clip.previewPath &&
        !(clip._audioPreviewPending && clip._audioPreviewOrdinal === selectedOrdinal)) {
      previewMergeClipAudio(clip, selectedOrdinal);
    }
  }

  // --- Merge dead-air cleanup ---
  // Each merge clip keeps its own audible ranges. The merger expands those
  // ranges into one pre-encoded temp per range, so a cleaned clip can drop
  // several gaps without becoming several clips in the timeline.
  const mergeRemoveDeadAirBtn = document.getElementById('merge-remove-dead-air-btn');
  mergeRemoveDeadAirBtn?.addEventListener('click', async () => {
    if (activeAudioScan && activeAudioScan.button === mergeRemoveDeadAirBtn) {
      await cancelActiveAudioScan();
      return;
    }
    if (!currentMergeMode || audioAnalysisBusy || exportInProgress()) return;
    const clipIndex = mergePlayer.currentClipIndex;
    const clip = mergeClips[clipIndex];
    const info = clip && clip.mediaInfo;
    if (!clip || !info || !info.filePath) return;
    // Clean the track the merge will actually export. Reading audioTracks[0]
    // here would analyse the game track while the user picked the mic.
    const selectedOrdinal = normalizeClipAudioOrdinal(clip);
    const track = audioTracksForClip(clip)
      .find(candidate => Number(candidate.audioOrdinal) === selectedOrdinal) || null;
    if (!track) {
      toast('This clip has no audio track to clean.');
      return;
    }
    const duration = Number(info.duration) || 0;
    const trimIn = typeof clip.trimIn === 'number' ? clip.trimIn : 0;
    const trimOut = typeof clip.trimOut === 'number' ? clip.trimOut : duration;
    if (!(duration > 0) || !(trimOut > trimIn)) return;

    const source = {
      clip,
      clipIndex,
      trimIn,
      trimOut,
      info,
      format: formatSelect ? formatSelect.value : 'mp4',
      audioIndex: track.audioOrdinal,
      ...audioTimingForTrack(track, info.duration)
    };

    const scan = beginAudioScan(mergeRemoveDeadAirBtn, 'Finding gaps...', 'dead-air');
    try {
      const res = await window.clipSend.detectDeadAir(
        info.filePath,
        source.audioIndex,
        duration,
        {
          ...silenceAnalysisOptions(),
          startSec: trimIn,
          endSec: trimOut,
          audioStartSec: source.audioStartSec,
          audioDurationSec: source.audioDurationSec,
          scanId: scan.id
        }
      );
      if (scan.cancelRequested || (res && res.cancelled)) return;
      if (exportInProgress() || !currentMergeMode || mergeClips[clipIndex] !== clip ||
          clip.trimIn !== trimIn || clip.trimOut !== trimOut ||
          normalizeClipAudioOrdinal(clip) !== source.audioIndex) {
        toast('The merge changed while scanning, so dead air was not applied.');
        return;
      }
      if (!res || !res.success) {
        showErrorDialog((res && res.error) || 'Could not analyse this clip\'s audio.', { title: 'Remove Dead Air failed' });
        return;
      }
      const result = res.result;
      if (!result || result.allSilent) {
        toast('This clip has no audible sections to keep.');
        return;
      }
      if (!Array.isArray(result.gaps) || result.gaps.length === 0) {
        toast('No dead air found in the active clip.');
        return;
      }
      if (!Array.isArray(result.segments) || result.segments.length === 0) {
        toast('No usable audible sections found.');
        return;
      }
      showDeadAirReview({ source, result, mode: 'merge' });
    } catch (err) {
      if (scan.cancelRequested) return;
      showErrorDialog(err.message, { title: 'Remove Dead Air failed' });
    } finally {
      endAudioScan(scan);
    }
  });

  // --- Merge trim helpers ---

  /** Format seconds as m:ss for the merge trim readout. */
  function formatTrimDur(seconds) {
    const s = Math.max(0, seconds || 0);
    const m = Math.floor(s / 60);
    const sec = Math.floor(s % 60).toString().padStart(2, '0');
    return `${m}:${sec}`;
  }

  /** What a merge clip actually contributes, after any removed gaps. */
  /** Update the In / Out / Dur readout for the active clip. */
  function updateMergeTrimDisplay() {
    updateMergeEstimate();
    const inEl = document.getElementById('merge-trim-in');
    const outEl = document.getElementById('merge-trim-out');
    const durEl = document.getElementById('merge-trim-dur');
    const clip = mergeClips[mergePlayer.currentClipIndex];
    if (!clip) {
      if (inEl) inEl.textContent = '0:00';
      if (outEl) outEl.textContent = '0:00';
      if (durEl) durEl.textContent = '0:00';
      return;
    }
    const full = clip.mediaInfo.duration;
    const tin = typeof clip.trimIn === 'number' ? clip.trimIn : 0;
    const tout = typeof clip.trimOut === 'number' ? clip.trimOut : full;
    if (inEl) inEl.textContent = formatTrimDur(tin);
    if (outEl) outEl.textContent = formatTrimDur(tout);
    if (durEl) durEl.textContent = formatTrimDur(keptDurationForClip(clip, tin, tout));
  }

  /** Update a block's dim overlays/handles/duration label without rebuilding. */
  function applyTrimOverlay(blockEl, clip) {
    const full = (clip.mediaInfo && clip.mediaInfo.duration) || 0;
    const tin = typeof clip.trimIn === 'number' ? Math.max(0, Math.min(clip.trimIn, full)) : 0;
    const tout = typeof clip.trimOut === 'number' ? Math.max(0, Math.min(clip.trimOut, full)) : full;
    const inPct = full > 0 ? (tin / full) * 100 : 0;
    const outPct = full > 0 ? (tout / full) * 100 : 100;

    // A manual trim after cleaning invalidates the kept-ranges list. Clearing
    // it here means the export falls back to the visible single range instead
    // of silently merging audio the user cannot see selected.
    if (!matchesCleanedRangeBounds(clip, tin, tout)) {
      delete clip.segments;
      delete clip.deadAirRemoved;
      delete clip.deadAirPaddingSec;
    }
    const dur = keptDurationForClip(clip, tin, tout);

    const dimL = blockEl.querySelector('.merge-trim-dim-left');
    const dimR = blockEl.querySelector('.merge-trim-dim-right');
    const keep = blockEl.querySelector('.merge-trim-keep');
    const hIn = blockEl.querySelector('.merge-trim-handle-in');
    const hOut = blockEl.querySelector('.merge-trim-handle-out');
    const label = blockEl.querySelector('.merge-timeline-duration');

    const isTrimmed = tin > 0.05 || tout < full - 0.05;

    if (dimL) dimL.style.width = `${inPct}%`;
    if (dimR) dimR.style.width = `${Math.max(0, 100 - outPct)}%`;
    if (keep) {
      keep.style.display = isTrimmed ? 'block' : 'none';
      keep.style.left = `${inPct}%`;
      keep.style.width = `${Math.max(0, outPct - inPct)}%`;
    }
    if (hIn) hIn.style.left = `${inPct}%`;
    if (hOut) hOut.style.left = `${outPct}%`;
    if (label) {
      label.textContent = isTrimmed ? `✂ ${formatTrimDur(dur)}` : formatTrimDur(dur);
      label.title = isTrimmed ? `Trim ${formatTrimDur(tin)} - ${formatTrimDur(tout)}` : '';
    }
  }

  /** Start dragging a block's trim handle. Live-updates overlays, commits on mouseup. */
  function beginTrimDrag(e, blockEl, clip, edge) {
    e.preventDefault();
    e.stopPropagation();
    recordUndo('Edit clip trim');
    const full = (clip.mediaInfo && clip.mediaInfo.duration) || 0;
    const rect = blockEl.getBoundingClientRect();

    const onMove = (ev) => {
      const frac = Math.max(0, Math.min(1, (ev.clientX - rect.left) / Math.max(1, rect.width)));
      const sec = frac * full;
      if (edge === 'in') {
        const tOut = typeof clip.trimOut === 'number' ? clip.trimOut : full;
        clip.trimIn = Math.max(0, Math.min(sec, tOut - 0.5));
      } else {
        const tIn = typeof clip.trimIn === 'number' ? clip.trimIn : 0;
        clip.trimOut = Math.min(full, Math.max(sec, tIn + 0.5));
      }
      applyTrimOverlay(blockEl, clip);
      updateMergeTrimDisplay();
    };

    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      mergePlayer.setClips(mergeClips);
      updateMergeUI();
    };

    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  }

  // --- Trim set-in/out & jump helpers (shared with the I/O keyboard shortcuts) ---
  function trimSetIn() {
    if (!timeline || !videoPreview) return;
    recordUndo('Edit trim');
    timeline.setTrimIn(videoPreview.getCurrentTime());
    updateTrimDisplay();
    toast(`In set to ${formatTimecode(timeline.getTrimIn(), fps)}`);
  }

  function trimSetOut() {
    if (!timeline || !videoPreview) return;
    recordUndo('Edit trim');
    timeline.setTrimOut(videoPreview.getCurrentTime());
    updateTrimDisplay();
    toast(`Out set to ${formatTimecode(timeline.getTrimOut(), fps)}`);
  }

  function trimJumpIn() {
    if (!timeline || !videoPreview || !controlBar) return;
    const ti = timeline.getTrimIn();
    videoPreview.seekTo(ti);
    timeline.setPlayhead(ti);
    controlBar.updateTimecode(ti);
  }

  function trimJumpOut() {
    if (!timeline || !videoPreview || !controlBar) return;
    const to = timeline.getTrimOut();
    videoPreview.seekTo(to);
    timeline.setPlayhead(to);
    controlBar.updateTimecode(to);
  }

  // --- Loop playback toggle (Trim) ---
  const trimLoopBtn = document.getElementById('trim-loop-btn');
  function setTrimLoop(on) {
    loopEnabled = on;
    trimLoopBtn?.classList.toggle('active', on);
    trimLoopBtn?.setAttribute('title', on ? 'Loop on - click to disable' : 'Loop playback (I / O to set range)');
    toast(on ? 'Loop on - plays the trimmed range' : 'Loop off', on ? 'success' : undefined);
  }
  trimLoopBtn?.addEventListener('click', () => setTrimLoop(!loopEnabled));

  // --- Watermark overlay (shared by Trim and Merge exports) ---
  // The picked image is drawn in a corner of the OUTPUT frame. The slim
  // bundled FFmpeg ships `overlay` but no alpha-scaling filter, so opacity is
  // baked into the image's pixels on a canvas at export time. The on-screen
  // preview uses CSS opacity instead: visually identical, and no temp file is
  // written until you actually export.
  const wmChooseBtn = document.getElementById('watermark-choose-btn');
  const wmTextInput = document.getElementById('watermark-text-input');
  const wmTextBtn = document.getElementById('watermark-text-btn');
  const wmRemoveBtn = document.getElementById('watermark-remove-btn');
  const wmControls = document.getElementById('watermark-controls');
  const wmFileName = document.getElementById('watermark-file-name');
  const wmSizeInput = document.getElementById('watermark-size');
  const wmOpacityInput = document.getElementById('watermark-opacity');
  const wmSizeValue = document.getElementById('watermark-size-value');
  const wmOpacityValue = document.getElementById('watermark-opacity-value');
  const wmPositionPills = document.getElementById('watermark-position-pills');
  const wmPreviewTrim = document.getElementById('watermark-preview');
  const wmPreviewMerge = document.getElementById('watermark-preview-merge');

  // Single source of truth: { kind, name, dataUrl, naturalWidth, naturalHeight,
  // position, sizePct, opacity, bakedPath } plus `path` for an image or `text`
  // for a typed handle. `bakedPath` caches the opacity-baked temp PNG so
  // re-planning or a hardware retry reuses the file instead of re-baking it.

  /** Load a data URL into an <img> so its natural size is known. */
  function loadWatermarkImage(dataUrl) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('Could not decode the watermark image.'));
      img.src = dataUrl;
    });
  }

  /** Flat copy for the undo history (null when no watermark is set). */
  function snapshotWatermark() {
    return watermarkState ? { ...watermarkState } : null;
  }

  /** Restore a snapshot (undo/redo); null clears the watermark. */
  function applyWatermarkState(wm) {
    watermarkState = wm ? { ...wm } : null;
    if (watermarkState) {
      // The sliders are the UI's view of the state, so put them back in step:
      // the next drag then starts from the restored value, not the pre-undo one.
      if (wmSizeInput) wmSizeInput.value = String(watermarkState.sizePct);
      if (wmOpacityInput) wmOpacityInput.value = String(Math.round(watermarkState.opacity * 100));
    }
    if (wmTextInput) wmTextInput.value = watermarkState && watermarkState.kind === 'text' ? watermarkState.text : '';
    updateWatermarkUI();
  }

  /** Push watermarkState into the panel (name, sliders, pills, previews). */
  function updateWatermarkUI() {
    const has = !!watermarkState;
    const isText = has && watermarkState.kind === 'text';
    if (wmControls) wmControls.style.display = has ? '' : 'none';
    if (wmChooseBtn) wmChooseBtn.textContent = has && !isText ? 'Change Image...' : 'Choose Image...';
    if (wmTextBtn) wmTextBtn.textContent = isText ? 'Update Text' : 'Use Text';
    if (wmTextBtn) wmTextBtn.disabled = !normalizeWatermarkText(wmTextInput ? wmTextInput.value : '');
    if (wmFileName) wmFileName.textContent = has ? (isText ? watermarkState.text : watermarkState.name) : '';
    if (wmSizeValue && has) wmSizeValue.textContent = watermarkState.sizePct + '%';
    if (wmOpacityValue && has) wmOpacityValue.textContent = Math.round(watermarkState.opacity * 100) + '%';
    if (wmPositionPills && has) {
      wmPositionPills.querySelectorAll('[data-position]').forEach(btn => {
        const on = btn.dataset.position === watermarkState.position;
        btn.classList.toggle('active', on);
        btn.setAttribute('aria-pressed', on ? 'true' : 'false');
      });
    }
    updateWatermarkPreview();
  }

  /**
   * The rendered video rect inside its letterboxed container, in CSS pixels
   * relative to that container. Same object-fit: contain math CropManager
   * uses, so the two overlays always agree on where the frame is.
   */
  function renderedVideoRect(videoEl) {
    const vw = videoEl.videoWidth;
    const vh = videoEl.videoHeight;
    const cw = videoEl.clientWidth;
    const ch = videoEl.clientHeight;
    if (!vw || !vh || !cw || !ch) return null;
    const scale = Math.min(cw / vw, ch / vh);
    const width = vw * scale;
    const height = vh * scale;
    return { left: (cw - width) / 2, top: (ch - height) / 2, width, height, scale };
  }

  /**
   * Where the watermark may sit: the exported frame. With cropping on that is
   * the crop rect (the export is cropped to it), otherwise the whole frame.
   */
  function watermarkFrameRect(videoEl) {
    const rect = renderedVideoRect(videoEl);
    if (!rect) return null;
    const crop = cropManager ? cropManager.getCropSettings() : null;
    if (crop && crop.enable && crop.w > 0 && crop.h > 0) {
      return {
        left: rect.left + crop.x * rect.scale,
        top: rect.top + crop.y * rect.scale,
        width: crop.w * rect.scale,
        height: crop.h * rect.scale
      };
    }
    return rect;
  }

  /**
   * Position one preview overlay. Mirrors watermarkFilterParts in
   * export-planner.js: 2% edge margin, width as a share of the frame width,
   * so what the preview shows is what gets burned into the file.
   */
  function positionWatermarkOverlay(imgEl, videoEl) {
    if (!imgEl) return;
    const frame = watermarkFrameRect(videoEl);
    if (!frame || !watermarkState || !watermarkState.naturalWidth) {
      imgEl.style.display = 'none';
      return;
    }
    const margin = Math.max(8, Math.round(frame.width * 0.02));
    const width = Math.max(16, Math.round(frame.width * (watermarkState.sizePct / 100)));
    const height = Math.max(1, Math.round(width * (watermarkState.naturalHeight / watermarkState.naturalWidth)));
    const left = watermarkState.position === 'tl' || watermarkState.position === 'bl'
      ? frame.left + margin
      : frame.left + frame.width - width - margin;
    const top = watermarkState.position === 'tl' || watermarkState.position === 'tr'
      ? frame.top + margin
      : frame.top + frame.height - height - margin;
    imgEl.style.display = 'block';
    imgEl.style.left = Math.round(left) + 'px';
    imgEl.style.top = Math.round(top) + 'px';
    imgEl.style.width = width + 'px';
    imgEl.style.height = height + 'px';
    imgEl.style.opacity = String(watermarkState.opacity);
  }

  /** Show the overlay on the visible stage and hide the other one. */
  function updateWatermarkPreview() {
    if (wmPreviewTrim) {
      if (!currentMergeMode && watermarkState) {
        if (wmPreviewTrim.getAttribute('src') !== watermarkState.dataUrl) wmPreviewTrim.src = watermarkState.dataUrl;
        positionWatermarkOverlay(wmPreviewTrim, videoElement);
      } else {
        wmPreviewTrim.style.display = 'none';
      }
    }
    if (wmPreviewMerge) {
      if (currentMergeMode && watermarkState) {
        if (wmPreviewMerge.getAttribute('src') !== watermarkState.dataUrl) wmPreviewMerge.src = watermarkState.dataUrl;
        positionWatermarkOverlay(wmPreviewMerge, mergeVideoEl);
      } else {
        wmPreviewMerge.style.display = 'none';
      }
    }
  }

  /**
   * The payload the planner and merger consume. At opacity 1 the original file
   * is already correct; below that the first call bakes the opacity into a temp
   * PNG and every later segment, retry, and re-plan reuses it. Resolves to null
   * when there is no watermark or the bake failed.
   */
  async function watermarkForExport() {
    const wm = watermarkState;
    if (!wm) return null;
    let wmPath = wm.path;
    // A text watermark has no source image: its canvas PNG is always written
    // through the same opacity bake, at full opacity included.
    if (wm.kind === 'text' || wm.opacity < 1) {
      if (!wm.bakedPath) {
        try {
          const img = await loadWatermarkImage(wm.dataUrl);
          const canvas = document.createElement('canvas');
          canvas.width = img.naturalWidth || 1;
          canvas.height = img.naturalHeight || 1;
          const ctx = canvas.getContext('2d');
          ctx.globalAlpha = wm.opacity;
          ctx.drawImage(img, 0, 0);
          const base64 = canvas.toDataURL('image/png').split(',')[1];
          const res = await window.clipSend.writeTempImage(base64);
          if (!res || !res.success) throw new Error((res && res.error) || 'Could not prepare the watermark image.');
          wm.bakedPath = res.filePath;
        } catch (err) {
          showErrorDialog(err.message, { title: 'Watermark failed' });
          return null;
        }
      }
      wmPath = wm.bakedPath;
    }
    return { path: wmPath, position: wm.position, sizePct: wm.sizePct, opacity: wm.opacity };
  }

  /** Forget the watermark and re-enable the panel's defaults. */
  function clearWatermark() {
    watermarkState = null;
    if (wmSizeInput) wmSizeInput.value = '15';
    if (wmOpacityInput) wmOpacityInput.value = '85';
    if (wmTextInput) wmTextInput.value = '';
    updateWatermarkUI();
    invalidateExportPlan();
  }

  /** Shared runtime gate: a build without overlay cannot burn any watermark. */
  function watermarkUnavailable() {
    // encoderCaps.overlay is the runtime probe of the bundled FFmpeg. Blocking
    // here means the user hears about a missing overlay filter before an
    // export starts, not from a cryptic "No such filter" mid-encode.
    if (encoderCaps && encoderCaps.overlay === false) {
      showErrorDialog(
        'This FFmpeg build does not ship the overlay filter, so watermarks are unavailable.',
        { title: 'Watermark unavailable' }
      );
      return true;
    }
    return false;
  }

  // Draw a typed handle onto a transparent PNG canvas. Export then reuses the
  // image overlay path, so no drawtext filter or extra FFmpeg build is needed.
  function renderTextWatermark(text) {
    const lines = wrapWatermarkText(text);
    const canvas = document.createElement('canvas');
    let ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Could not create the text watermark image.');
    const fontPx = 128;
    const font = `700 ${fontPx}px "Segoe UI", Tahoma, Geneva, Verdana, sans-serif`;
    const lineHeight = Math.round(fontPx * 1.15);
    const pad = Math.round(fontPx * 0.22);
    ctx.font = font;
    const widths = lines.map(line => {
      const metrics = ctx.measureText(line);
      return metrics && typeof metrics.width === 'number' ? Math.ceil(metrics.width) : 0;
    });
    // Size the canvas before drawing: resizing resets the context state.
    canvas.width = Math.max(1, Math.max(...widths)) + pad * 2;
    canvas.height = lines.length * lineHeight + pad * 2;
    ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Could not create the text watermark image.');
    ctx.font = font;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.lineJoin = 'round';
    ctx.lineWidth = Math.max(6, Math.round(fontPx * 0.09));
    // A dark outline keeps white text readable over bright footage.
    ctx.strokeStyle = 'rgba(0, 0, 0, 0.55)';
    ctx.fillStyle = '#ffffff';
    lines.forEach((line, i) => {
      const y = pad + lineHeight * i + lineHeight / 2;
      ctx.strokeText(line, canvas.width / 2, y);
      ctx.fillText(line, canvas.width / 2, y);
    });
    return {
      dataUrl: canvas.toDataURL('image/png'),
      naturalWidth: canvas.width,
      naturalHeight: canvas.height
    };
  }

  wmChooseBtn?.addEventListener('click', async () => {
    if (watermarkUnavailable()) return;
    try {
      const filePath = await window.clipSend.openImage();
      if (!filePath) return; // dialog cancelled
      const read = await window.clipSend.readImage(filePath);
      if (!read || !read.success) throw new Error((read && read.error) || 'Could not read the image.');
      const img = await loadWatermarkImage(read.dataUrl);
      recordUndo(watermarkState ? 'Change watermark' : 'Add watermark');
      // Replacing the image keeps the current look; the first one takes the
      // panel defaults (the sliders' markup values, parsed as numbers).
      watermarkState = {
        kind: 'image',
        path: filePath,
        name: filePath.split('\\').pop().split('/').pop(),
        dataUrl: read.dataUrl,
        naturalWidth: img.naturalWidth,
        naturalHeight: img.naturalHeight,
        position: watermarkState ? watermarkState.position : 'br',
        sizePct: watermarkState ? watermarkState.sizePct : (Number(wmSizeInput && wmSizeInput.value) || 15),
        opacity: watermarkState ? watermarkState.opacity : (Number(wmOpacityInput && wmOpacityInput.value) || 85) / 100,
        bakedPath: null // a different image invalidates any baked copy
      };
      if (wmTextInput) wmTextInput.value = '';
      updateWatermarkUI();
      invalidateExportPlan();
      toast('Watermark added', 'success');
    } catch (err) {
      showErrorDialog(err.message, { title: 'Watermark failed' });
    }
  });

  /** Turn the typed handle into the active watermark, reusing the shared controls. */
  function applyTextWatermark() {
    if (watermarkUnavailable()) return;
    const text = normalizeWatermarkText(wmTextInput ? wmTextInput.value : '');
    if (!text) return;
    try {
      const rendered = renderTextWatermark(text);
      recordUndo(watermarkState ? 'Change watermark' : 'Add watermark');
      // Replacing a watermark keeps its current look; the first one takes the
      // panel defaults, exactly like picking an image.
      watermarkState = {
        kind: 'text',
        text,
        name: text,
        dataUrl: rendered.dataUrl,
        naturalWidth: rendered.naturalWidth,
        naturalHeight: rendered.naturalHeight,
        position: watermarkState ? watermarkState.position : 'br',
        sizePct: watermarkState ? watermarkState.sizePct : (Number(wmSizeInput && wmSizeInput.value) || 15),
        opacity: watermarkState ? watermarkState.opacity : (Number(wmOpacityInput && wmOpacityInput.value) || 85) / 100,
        bakedPath: null
      };
      if (wmTextInput) wmTextInput.value = text;
      updateWatermarkUI();
      invalidateExportPlan();
      toast('Text watermark added', 'success');
    } catch (err) {
      showErrorDialog(err.message, { title: 'Watermark failed' });
    }
  }

  wmTextInput?.addEventListener('input', () => {
    if (wmTextBtn) wmTextBtn.disabled = !normalizeWatermarkText(wmTextInput.value);
  });
  wmTextInput?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      if (!wmTextBtn || !wmTextBtn.disabled) applyTextWatermark();
    }
  });
  wmTextBtn?.addEventListener('click', applyTextWatermark);

  wmRemoveBtn?.addEventListener('click', () => {
    if (!watermarkState) return;
    recordUndo('Remove watermark');
    clearWatermark();
    toast('Watermark removed');
  });

  wmPositionPills?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-position]');
    if (!btn || !watermarkState || !wmPositionPills.contains(btn)) return;
    recordUndo('Move watermark');
    watermarkState.position = btn.dataset.position;
    updateWatermarkUI();
    invalidateExportPlan();
  });

  // Sliders: dragging fires 'input' continuously, so the undo snapshot is
  // taken once on pointerdown instead of once per frame.
  [[wmSizeInput, 'size'], [wmOpacityInput, 'opacity']].forEach(([input, kind]) => {
    if (!input) return;
    input.addEventListener('pointerdown', () => {
      if (watermarkState) recordUndo(kind === 'size' ? 'Resize watermark' : 'Watermark opacity');
    });
    input.addEventListener('input', () => {
      if (!watermarkState) return;
      if (kind === 'size') {
        watermarkState.sizePct = Number(input.value) || 15;
        if (wmSizeValue) wmSizeValue.textContent = watermarkState.sizePct + '%';
      } else {
        watermarkState.opacity = (Number(input.value) || 85) / 100;
        watermarkState.bakedPath = null; // new pixels, new bake
        if (wmOpacityValue) wmOpacityValue.textContent = Math.round(watermarkState.opacity * 100) + '%';
      }
      updateWatermarkPreview();
    });
    // Committing a drag invalidates a plan computed at the old value.
    input.addEventListener('change', () => { if (watermarkState) invalidateExportPlan(); });
  });

  mergeVideoEl?.addEventListener('loadedmetadata', updateWatermarkPreview);
  window.addEventListener('resize', updateWatermarkPreview);

  // --- Playback speed (applies to preview AND the export plan) ---
  const speedSelect = document.getElementById('speed-select');
  function setPlaybackSpeed(speed) {
    exportState.playbackSpeed = Number(speed) || 1;
    if (videoPreview) videoPreview.setPlaybackRate(exportState.playbackSpeed);
    // One speed for the whole app: the trim preview, the merge preview, and
    // both transport dropdowns stay in step, and the value applies to every
    // export (the planner retimes trim exports, the merger retimes merges).
    const mvEl = document.getElementById('merge-video');
    const mpEl = document.getElementById('merge-preload-video');
    if (mvEl) mvEl.playbackRate = exportState.playbackSpeed;
    if (mpEl) mpEl.playbackRate = exportState.playbackSpeed;
    const asText = String(exportState.playbackSpeed);
    const mergeSpeedSelect = document.getElementById('merge-speed-select');
    if (mergeSpeedSelect && mergeSpeedSelect.value !== asText) mergeSpeedSelect.value = asText;
    if (speedSelect && speedSelect.value !== asText) speedSelect.value = asText;
    // The custom dropdown buttons mirror the native selects; a programmatic
    // .value write does not fire change, so refresh both labels by hand.
    refreshSelect(mergeSpeedSelect);
    refreshSelect(speedSelect);
    updateMergeEstimate(); // the merged size follows the sped-up duration
    scheduleMergeSessionSave();
  }
  speedSelect?.addEventListener('change', (e) => {
    setPlaybackSpeed(e.target.value);
    invalidateExportPlan(); // plan bitrates/durations change with speed
  });
  // The merge transport's own speed dropdown drives the same knob, so picking
  // a speed there is enough to retime the merged export.
  document.getElementById('merge-speed-select')?.addEventListener('change', (e) => {
    setPlaybackSpeed(e.target.value);
    invalidateExportPlan();
  });

  // --- Tighten: trim silent lead-in and tail ---
  // The audio analysis runs in the main process on the same PCM the waveform
  // uses, so this costs no extra decode and shares the peaks cache. The result
  // is applied as ordinary trim points, so it is undoable like any other edit.
  const tightenBtn = document.getElementById('tighten-btn');
  tightenBtn?.addEventListener('click', async () => {
    if (activeAudioScan && activeAudioScan.button === tightenBtn) {
      await cancelActiveAudioScan();
      return;
    }
    if (!currentMediaInfo || !timeline || !currentMediaInfo.filePath || audioAnalysisBusy) return;
    if (exportInProgress()) {
      toast('Wait for the current export to finish before editing.');
      return;
    }
    if (timeline.isMultiTrim && timeline.getSegments().length > 1) return;
    const duration = currentMediaInfo.duration || 0;
    if (!(duration > 0)) return;

    const source = captureAudioEdit();
    const scan = beginAudioScan(tightenBtn, 'Tightening...', 'tighten');
    try {
      const res = await window.clipSend.detectSilence(
        source.info.filePath,
        source.audioIndex,
        duration,
        {
          ...silenceAnalysisOptions(),
          audioStartSec: source.audioStartSec,
          audioDurationSec: source.audioDurationSec,
          scanId: scan.id
        }
      );
      if (scan.cancelRequested || (res && res.cancelled)) return;
      if (exportInProgress()) {
        toast('The export started while analysing, so Tighten was not applied.');
        return;
      }
      if (audioEditChanged(source)) {
        toast('The clip changed while analysing, so Tighten was not applied.');
        return;
      }
      if (!res || !res.success) {
        showErrorDialog((res && res.error) || 'Could not analyse this clip\'s audio.', { title: 'Tighten failed' });
        return;
      }
      const bounds = res.bounds;
      if (!bounds || !bounds.hasSilence) {
        toast('No silent lead-in or tail found.');
        return;
      }
      const undoSnapshot = captureCurrentState();
      pushUndoSnapshot(undoSnapshot);
      timeline.setTrimIn(bounds.startSec);
      timeline.setTrimOut(bounds.endSec);
      updateTrimDisplay();
      toast(
        `Tightened: removed ${formatTrimDur(bounds.trimmedSec)} of silence.`,
        'success',
        { action: undoToastAction(undoSnapshot) }
      );
      invalidateExportPlan();
    } catch (err) {
      if (scan.cancelRequested) return;
      showErrorDialog(err.message, { title: 'Tighten failed' });
    } finally {
      endAudioScan(scan);
    }
  });

  // --- Remove Dead Air: turn audible spans into multi-trim segments ---
  // Tighten only handles the head and tail. This uses the same waveform cache
  // to find every silent gap inside the current In/Out range, then replaces
  // the edit with the audible sections so the gaps never reach the export. It
  // is an ordinary undoable edit, and Tighten keeps its existing behavior.
  const removeDeadAirBtn = document.getElementById('remove-dead-air-btn');
  removeDeadAirBtn?.addEventListener('click', async () => {
    if (activeAudioScan && activeAudioScan.button === removeDeadAirBtn) {
      await cancelActiveAudioScan();
      return;
    }
    if (!currentMediaInfo || !timeline || !currentMediaInfo.filePath || audioAnalysisBusy) return;
    if (exportInProgress()) {
      toast('Wait for the current export to finish before removing dead air.');
      return;
    }
    // GIF would turn this into one file per segment; MP4/WebM/MP3 all have a
    // single-file export path. Re-check here in case the format changed during
    // analysis despite the disabled state.
    if (formatSelect && formatSelect.value === 'gif') return;
    // Once the timeline has multiple segments there is no single range to
    // scan. The user can undo or turn Multi-Trim off first.
    if (timeline.isMultiTrim && timeline.getSegments().length > 1) return;
    const duration = currentMediaInfo.duration || 0;
    if (!(duration > 0)) return;

    // The waveform extraction can take a moment. Capture the edit the result
    // belongs to, then reject it if the user opens another clip, switches mode,
    // changes format, or moves the trim before it lands.
    const source = captureAudioEdit();
    const scan = beginAudioScan(removeDeadAirBtn, 'Finding gaps...', 'dead-air');
    try {
      const res = await window.clipSend.detectDeadAir(
        source.info.filePath,
        source.audioIndex,
        duration,
        {
          ...silenceAnalysisOptions(),
          startSec: source.trimIn,
          endSec: source.trimOut,
          audioStartSec: source.audioStartSec,
          audioDurationSec: source.audioDurationSec,
          scanId: scan.id
        }
      );
      if (scan.cancelRequested || (res && res.cancelled)) return;

      // The scan is async. If an export claimed this edit while it ran, the
      // renderer is deliberately not recording undo snapshots. Applying now
      // would replace the trim with no way back, so drop the result instead.
      if (exportInProgress()) {
        toast('The export started while scanning, so dead air was not applied.');
        return;
      }
      if (audioEditChanged(source)) {
        toast('The clip changed while scanning, so dead air was not applied.');
        return;
      }
      if (!res || !res.success) {
        showErrorDialog((res && res.error) || 'Could not analyse this clip\'s audio.', { title: 'Remove Dead Air failed' });
        return;
      }

      const result = res.result;
      if (!result) {
        toast('No dead air found.');
        return;
      }
      if (result.allSilent) {
        toast('This clip has no audible sections to keep.');
        return;
      }
      const gapCount = Array.isArray(result.gaps) ? result.gaps.length : 0;
      if (gapCount === 0) {
        toast('No dead air found.');
        return;
      }
      if (!Array.isArray(result.segments) || result.segments.length === 0) {
        toast('No usable audible sections found.');
        return;
      }

      // Review before applying. The result stays pending until Apply, and the
      // edit is checked again then in case a shortcut or mode switch moved it.
      showDeadAirReview({ source, result, mode: 'trim' });
    } catch (err) {
      if (scan.cancelRequested) return;
      showErrorDialog(err.message, { title: 'Remove Dead Air failed' });
    } finally {
      // Re-apply format rules instead of blanket-enabling: GIF must stay
      // disabled if the user changed format during analysis.
      endAudioScan(scan);
    }
  });

  // --- Diagnostics report ---
  // Builds a plain-text support bundle in the main process and reveals it in
  // Explorer. Nothing is uploaded; the user attaches it themselves.
  const diagnosticsBtn = document.getElementById('export-diagnostics-btn');
  diagnosticsBtn?.addEventListener('click', async () => {
    diagnosticsBtn.disabled = true;
    const originalLabel = diagnosticsBtn.textContent;
    diagnosticsBtn.textContent = 'Collecting...';
    try {
      const res = await window.clipSend.exportDiagnostics();
      if (!res || !res.success) {
        showErrorDialog((res && res.error) || 'Could not build the diagnostics report.', { title: 'Diagnostics failed' });
        return;
      }
      toast('Diagnostics report saved.', 'success');
      window.clipSend.showItemInFolder(res.filePath);
    } catch (err) {
      showErrorDialog(err.message, { title: 'Diagnostics failed' });
    } finally {
      diagnosticsBtn.disabled = false;
      diagnosticsBtn.textContent = originalLabel;
    }
  });

  // --- Resume where you left off ---
  // Each recent entry carries the trim points, preset, format, resolution and
  // speed that file was last edited with, so reopening it from Open Recent
  // lands on the same edit instead of a fresh default trim.
  let resumeSaveTimer = null;
  // Set by loadTrimFileFromResult, consumed on loadedmetadata (see above).
  let pendingResumeState = null;
  let restoredResumeState = false;

  function captureResumeState() {
    if (!currentMediaInfo || !timeline) return null;
    return {
      trimIn: timeline.getTrimIn(),
      trimOut: timeline.getTrimOut(),
      presetId: presetSelect ? presetSelect.value : null,
      format: formatSelect ? formatSelect.value : 'mp4',
      resolution: resolutionSelect ? resolutionSelect.value : 'native',
      speed: exportState.playbackSpeed
    };
  }

  /** Debounced: trim watchers fire on every drag frame, the store write should not. */
  function scheduleResumeSave() {
    if (!currentMediaInfo || !currentMediaInfo.filePath) return;
    if (resumeSaveTimer) clearTimeout(resumeSaveTimer);
    resumeSaveTimer = setTimeout(() => {
      resumeSaveTimer = null;
      const state = captureResumeState();
      if (state) window.clipSend.saveRecentState(currentMediaInfo.filePath, state);
    }, 600);
  }

  /**
   * Re-apply a saved state after a file loads. Values are validated against the
   * freshly probed media, so a re-encoded source (shorter now) cannot produce a
   * trim range past its end. Returns true when anything was restored.
   */
  function applyResumeState(state) {
    if (!state || typeof state !== 'object' || !timeline || !currentMediaInfo) return false;
    let restored = false;
    const duration = currentMediaInfo.duration || 0;

    if (typeof state.trimIn === 'number' && typeof state.trimOut === 'number' &&
        state.trimOut > state.trimIn && state.trimIn >= 0 &&
        (!(duration > 0) || state.trimOut <= duration + 0.05)) {
      timeline.setTrimIn(state.trimIn);
      timeline.setTrimOut(state.trimOut);
      restored = true;
    }
    if (state.presetId && presetSelect && presetSelect.querySelector(`option[value="${state.presetId}"]`)) {
      presetSelect.value = state.presetId;
      restored = true;
    }
    if (state.format && formatSelect && formatSelect.querySelector(`option[value="${state.format}"]`)) {
      formatSelect.value = state.format;
      restored = true;
    }
    if (state.resolution && resolutionSelect && resolutionSelect.querySelector(`option[value="${state.resolution}"]`)) {
      resolutionSelect.value = state.resolution;
      restored = true;
    }
    if (state.speed) {
      setPlaybackSpeed(state.speed);
      restored = true;
    }
    return restored;
  }

  // --- Timeline zoom controls (Ctrl+wheel on the canvas, +/- buttons, click readout to reset) ---
  const zoomInBtn = document.getElementById('timeline-zoom-in');
  const zoomOutBtn = document.getElementById('timeline-zoom-out');
  const zoomReadout = document.getElementById('timeline-zoom-readout');
  zoomInBtn?.addEventListener('click', () => { if (timeline) timeline.zoomBy(1.5); });
  zoomOutBtn?.addEventListener('click', () => { if (timeline) timeline.zoomBy(1 / 1.5); });
  zoomReadout?.addEventListener('click', () => { if (timeline) timeline.resetView(); });

  // --- Merge trim transport buttons ---
  const mergeSetInBtn = document.getElementById('merge-set-in-btn');
  const mergeSetOutBtn = document.getElementById('merge-set-out-btn');
  const mergeJumpInBtn = document.getElementById('merge-jump-in-btn');
  const mergeJumpOutBtn = document.getElementById('merge-jump-out-btn');
  const mergeResetTrimBtn = document.getElementById('merge-reset-trim-btn');

  // Named helpers shared by the transport buttons and the I/O keyboard shortcuts.
  function mergeSetTrimIn() {
    const idx = mergePlayer.currentClipIndex;
    const clip = mergeClips[idx];
    if (!clip) return;
    const full = clip.mediaInfo.duration;
    const tout = typeof clip.trimOut === 'number' ? clip.trimOut : full;
    const cur = mergeVideoEl.currentTime || 0;
    const tin = Math.max(0, Math.min(cur, tout - 0.5));
    recordUndo('Set clip trim');
    mergePlayer.setTrimForClip(idx, tin, tout);
    updateMergeUI();
    toast(`In set to ${formatTrimDur(mergeClips[idx].trimIn)}`, 'success');
  }

  function mergeSetTrimOut() {
    const idx = mergePlayer.currentClipIndex;
    const clip = mergeClips[idx];
    if (!clip) return;
    const full = clip.mediaInfo.duration;
    const tin = typeof clip.trimIn === 'number' ? clip.trimIn : 0;
    const cur = mergeVideoEl.currentTime || 0;
    const tout = Math.min(full, Math.max(cur, tin + 0.5));
    recordUndo('Set clip trim');
    mergePlayer.setTrimForClip(idx, tin, tout);
    updateMergeUI();
    toast(`Out set to ${formatTrimDur(mergeClips[idx].trimOut)}`, 'success');
  }

  function mergeJumpTrimIn() {
    const idx = mergePlayer.currentClipIndex;
    if (!mergeClips[idx] || !mergePlayer.boundaries[idx]) return;
    mergePlayer.seekToGlobal(mergePlayer.boundaries[idx].start);
  }

  function mergeJumpTrimOut() {
    const idx = mergePlayer.currentClipIndex;
    const b = mergePlayer.boundaries[idx];
    if (!mergeClips[idx] || !b) return;
    mergePlayer.seekToGlobal(Math.max(b.start, b.end - 0.01));
  }

  mergeSetInBtn?.addEventListener('click', mergeSetTrimIn);
  mergeSetOutBtn?.addEventListener('click', mergeSetTrimOut);
  mergeJumpInBtn?.addEventListener('click', mergeJumpTrimIn);
  mergeJumpOutBtn?.addEventListener('click', mergeJumpTrimOut);

  // --- Loop playback toggle (Merge) ---
  const mergeLoopBtn = document.getElementById('merge-loop-btn');
  function setMergeLoop(on) {
    mergePlayer.setLoop(on);
    mergeLoopBtn?.classList.toggle('active', on);
    mergeLoopBtn?.setAttribute('title', on ? 'Loop on - click to disable' : 'Loop playback (I / O to set range)');
    toast(on ? 'Loop on - repeats the merged sequence' : 'Loop off', on ? 'success' : undefined);
  }
  mergeLoopBtn?.addEventListener('click', () => setMergeLoop(!mergePlayer.loop));

  mergeResetTrimBtn?.addEventListener('click', () => {
    const idx = mergePlayer.currentClipIndex;
    const clip = mergeClips[idx];
    if (!clip) return;
    recordUndo('Reset clip trim');
    mergePlayer.setTrimForClip(idx, 0, clip.mediaInfo.duration);
    updateMergeUI();
    toast('Trim reset for this clip', 'success');
  });

  const addClipsBtn = document.getElementById('add-clips-btn');
  addClipsBtn?.addEventListener('click', async () => {
    beginClipProbe();
    try {
      const result = await window.clipSend.openMultipleFiles();
      if (result && result.success) {
        recordUndo('Add clips');
        mergeClips.push(...result.clips);
        // New clips can change compatibility (and the warning names indices).
        showMergeWarnings([]);
        updateMergeUI();
        const n = result.clips.length;
        toast(`Added ${n} clip${n === 1 ? '' : 's'}`, 'success');
      } else if (result && result.error) {
        showErrorDialog('Error adding clips: ' + result.error, { title: 'Error adding clips' });
      }
    } catch (e) {
      showErrorDialog('Failed to add clips: ' + e.message, { title: 'Failed to add clips' });
    } finally {
      endClipProbe();
    }
  });

  // The empty-stage "Add Clips" card button is an alias for the sidebar button.
  document.getElementById('merge-empty-open-btn')?.addEventListener('click', () => addClipsBtn?.click());

  // Merge mode export logic
  // True while a merge export runs: the titlebar cancel button routes to
  // cancelMerge() instead of cancelExport() during that window.
  let mergeExportActive = false;

  // Merge warnings live in the same title-bar warnings badge/modal as the
  // trim-mode plan warnings: one canonical place to look. Kept separate from
  // lastWarnings so a mode switch restores the right set.
  function showMergeWarnings(warnings) {
    lastMergeWarnings = warnings || [];
    warningsUI.show(lastMergeWarnings);
  }

  // Live estimate of the merged output size, shown under Export Merged Video.
  // Size-capped presets report the target; the default lossless merge sums the
  // source sizes scaled by each clip's kept trim.
  const mergeEstimateEl = document.getElementById('merge-estimate');
  const mergeEstimateLabel = document.getElementById('merge-estimate-label');
  const mergeEstimateValue = document.getElementById('merge-estimate-value');

  function updateMergeEstimate() {
    if (!mergeEstimateEl || !mergeEstimateValue) return;
    if (mergeClips.length === 0) {
      mergeEstimateEl.style.display = 'none';
      return;
    }
    const fmt = formatSelect ? formatSelect.value : 'mp4';
    if (fmt === 'gif') {
      // Merged GIFs are palette encodes with no size loop. The preset dropdown
      // is disabled for them, so say why instead of leaving a dead control.
      if (mergeEstimateLabel) mergeEstimateLabel.textContent = 'Merged GIF:';
      mergeEstimateValue.textContent = 'no size target';
      mergeEstimateEl.style.display = 'flex';
      return;
    }
    if (mergeEstimateLabel) mergeEstimateLabel.textContent = 'Estimated size:';
    if (fmt !== 'mp4') { // WebM/MP3 re-encode; can't predict from source sizes
      mergeEstimateEl.style.display = 'none';
      return;
    }
    // Size-capped preset -> the encoder aims for that size. The selected
    // preset always applies to merge exports (the dropdown is shared and
    // visible, so what you see is what you get); "Auto (Best Quality)"
    // (mode 'auto') keeps the lossless merge path.
    const exportPreset = presets.find(p => p.id === (presetSelect ? presetSelect.value : ''));
    // Same resolver the plan and export paths use, so the estimate can never
    // diverge from the target the encoder actually chases.
    const cappedMB = exportPreset && (exportPreset.isCustom || exportPreset.mode === 'size-limit')
      ? presetTargetSizeMB(exportPreset)
      : null;
    if (cappedMB) {
      mergeEstimateValue.textContent = `≈ ${cappedMB} MB (target)`;
      mergeEstimateEl.style.display = 'flex';
      return;
    }
    // Lossless merge: sum of the probed source sizes (already in memory from
    // probeFile -> mediaInfo.fileSize), scaled by each clip's kept trim.
    // Fully synchronous - no IPC, debounce, or staleness guard needed.
    let totalBytes = 0;
    let clipsWithSize = 0;
    mergeClips.forEach(c => {
      const fileSize = Number(c.mediaInfo && c.mediaInfo.fileSize) || 0;
      if (fileSize > 0) clipsWithSize++;
      const dur = (c.mediaInfo && c.mediaInfo.duration) || 0;
      const tin = typeof c.trimIn === 'number' ? c.trimIn : 0;
      const tout = typeof c.trimOut === 'number' ? c.trimOut : dur;
      const keptSec = keptDurationForClip(c, tin, tout);
      const keep = dur > 0 ? Math.min(1, Math.max(0, keptSec / dur)) : 1;
      totalBytes += fileSize * keep;
    });
    if (clipsWithSize === 0) {
      // No clip reported a usable size (probe parse edge) - hide rather than
      // show a misleading "≈ 0.0 MB" readout.
      mergeEstimateEl.style.display = 'none';
      return;
    }
    const mb = totalBytes / (1024 * 1024);
    mergeEstimateValue.textContent = mb >= 100
      ? `≈ ${Math.round(mb)} MB (lossless)`
      : `≈ ${mb.toFixed(1)} MB (lossless)`;
    mergeEstimateEl.style.display = 'flex';
  }

  exportMergedBtn?.addEventListener('click', async () => {
    if (mergeClips.length < 2 || batchQueue.isRunning()) return;

    exportMergedBtn.disabled = true;
    addClipsBtn.disabled = true;
    showMergeWarnings([]);

    try {
      const filePaths = mergeClips.map(c => c.filePath);
      
      // 1. Pre-export compatibility check. Compare the audio track each clip
      // will actually export, not always track 0.
      const mergeWarns = [];
      const compatCheck = await window.clipSend.checkMergeCompat(
        filePaths,
        mergeClips.map(c => normalizeClipAudioOrdinal(c))
      );
      if (compatCheck && compatCheck.success) {
        if (!compatCheck.compatible) {
          mergeWarns.push({ id: 'merge-reencode', title: 'Merge will re-encode', body: `Clips have different formats - merge will re-encode (slower). Reason: ${compatCheck.reason}` });
        }
      } else if (compatCheck && !compatCheck.success) {
        showErrorDialog(compatCheck.error, { title: 'Failed to check compatibility' });
        exportMergedBtn.disabled = false;
        addClipsBtn.disabled = false;
        return;
      }

      // 1b. Pre-flight: a clip whose trim In starts at/past the end of its
      // video track contributes zero frames to the merge (the music-file
      // shape: audio outlasts the video). That fails mid-encode with a cryptic
      // ffmpeg error, so catch it here and let the user fix the trim first.
      const noVideoClips = mergeClips.filter(c => {
        const info = c.mediaInfo || {};
        return isTrimPastVideoEnd(typeof c.trimIn === 'number' ? c.trimIn : 0, info.videoDuration, info.duration);
      });
      if (noVideoClips.length > 0) {
        noVideoClips.forEach(c => {
          const name = (c.filePath || '').split('\\').pop().split('/').pop();
          mergeWarns.push({ id: 'merge-no-video', title: 'Clip has no video frames', body: `Clip "${name}" is trimmed to start after its video track ends: it has no video frames to merge. Move its trim In earlier.` });
        });
        showMergeWarnings(mergeWarns);
        showErrorDialog('One or more clips are trimmed to start after their video track ends, so the merge would contain no video. Move each clip\'s trim In earlier and try again.', { title: 'Merge has no video frames' });
        exportMergedBtn.disabled = false;
        addClipsBtn.disabled = false;
        return;
      }

      if (mergeWarns.length > 0) showMergeWarnings(mergeWarns);

      // 2. Start Export: pass per-clip trims so each clip is trimmed before
      // merging. Progress uses the same titlebar cluster as trim exports.
      mergeExportActive = true;
      refreshBatchQueueControls();
      progressUI.show();
      progressUI.setPercent(0, 'Merging...');
      progressUI.disableCancel();

      const trims = buildMergeTrims(mergeClips);

      // Export settings from the shared panel. The selected preset always
      // applies (the dropdown is visible); "Auto (Best Quality)" (mode
      // 'auto') keeps the lossless fast merge path.
      const exportFormat = formatSelect ? formatSelect.value : 'mp4';
      const exportResolution = resolutionSelect ? resolutionSelect.value : 'native';
      const exportPreset = presets.find(p => p.id === (presetSelect ? presetSelect.value : ''));
      // One resolver for the preset -> MB mapping (custom input included), so
      // the estimate, the trim plan, and this merge call cannot disagree.
      const exportTargetSizeMB = exportPreset && (exportPreset.isCustom || exportPreset.mode === 'size-limit')
        ? presetTargetSizeMB(exportPreset)
        : null;

      const keptDurationSec = mergeClips.reduce((sum, c) => {
        const clipDur = (c.mediaInfo && c.mediaInfo.duration) || 0;
        const tin = typeof c.trimIn === 'number' ? c.trimIn : 0;
        const tout = typeof c.trimOut === 'number' ? c.trimOut : clipDur;
        return sum + keptDurationForClip(c, tin, tout);
      }, 0);

      const result = await window.clipSend.startMerge(filePaths, undefined, trims, buildMergeModeOptions({
        outputFormat: exportFormat,
        resolution: exportResolution,
        targetSizeMB: exportTargetSizeMB,
        totalDurationSec: keptDurationSec,
        // The transport speed applies to the merged export too: the merge
        // retimes the joined output (setpts/atempo) instead of taking the
        // lossless copy path.
        speed: exportState.playbackSpeed,
        watermark: await watermarkForExport(),
        // Same export audio as the trim path: the merged file matches the
        // transport's volume and mute state.
        muted: playbackMuted(),
        volume: playbackVolume(),
        // Cleaned merge clips get short edge ramps on every kept range.
        audioEdgeFadeSec: mergeEdgeFadeSec()
      }));
      
      if (!result) {
        // Cancelled via save dialog
        progressUI.hide();
        exportMergedBtn.disabled = false;
        addClipsBtn.disabled = false;
        return;
      }

      if (result.success) {
        // The shared export modal hides its Copy button unless asked. Merged
        // files paste into Discord/Slack/Explorer just like trim exports, so
        // offer the same copy affordance here. A best-effort size-cap miss
        // (merge retry loop) surfaces as a modal warning.
        // Color warnings are known only now: the merge picks its path late, and
        // a compatible lossless copy keeps the source color untouched.
        if (Array.isArray(result.warnings) && result.warnings.length > 0) {
          mergeWarns.push(...result.warnings);
          showMergeWarnings(mergeWarns);
        }
        showExportModal(result.filePath, result.finalSizeMB, result.strategy, true, result.warning ? [result.warning] : []);
      } else if (result.cancelled) {
        // Suppress
      } else {
        showErrorDialog(result.error, { title: 'Merge failed', details: result.details });
      }

    } catch (e) {
      showErrorDialog(e.message, { title: 'Merge failed', details: e.details });
    } finally {
      mergeExportActive = false;
      progressUI.hide();
      // Enable buttons again
      exportMergedBtn.disabled = mergeClips.length < 2;
      addClipsBtn.disabled = false;
      refreshBatchQueueControls();
    }
  });

  window.clipSend.onMergeProgress((data) => {
    const { percent, status } = data;
    if (batchQueue && batchQueue.isRunning()) batchQueue.reportProgress(percent);
    // Drive the shared titlebar progress cluster (same as trim exports).
    progressUI.setPercent(percent, status);
    progressUI.enableCancel();
  });

  // --- Open With / Send To / paste ---
  // Main validates and queues Windows launch paths; this is the one renderer
  // entry point for them. A single file opens in Trim, several form a merge.
  if (window.clipSend.onOpenFiles) {
    window.clipSend.onOpenFiles((paths) => {
      handleSystemOpenPaths(paths);
    });
  }

  function isEditablePasteTarget(target) {
    return !!(target && target.closest && target.closest(
      'input, textarea, select, [contenteditable="true"], [contenteditable=""]'
    ));
  }

  function hasVisibleModal() {
    return Array.from(document.querySelectorAll('.modal-overlay'))
      .some(el => el.style.display === 'flex');
  }

  document.addEventListener('paste', async (e) => {
    if (e.defaultPrevented || isEditablePasteTarget(e.target) || hasVisibleModal()) return;
    if (exportInProgress() || mergeExportActive) return;

    const clipboard = e.clipboardData;
    if (!clipboard) return;

    const paths = [];
    const files = clipboard.files ? Array.from(clipboard.files) : [];
    for (const file of files) {
      try {
        const filePath = window.clipSend.getPathForFile(file);
        if (filePath) paths.push(filePath);
      } catch (err) {
        // A clipboard image or virtual file has no path; ignore it.
      }
    }

    // Explorer copies a file as CF_HDROP; "Copy as path" and pasted paths are
    // the other common shape. Windows quotes Copy as path entries, so strip
    // the quotes before handing the path to the probe. One path per line also
    // covers a copied multi-selection.
    const clipboardText = String(clipboard.getData('text/plain') || '').trim();
    if (paths.length === 0 && clipboardText) {
      const textPaths = clipboardText.split(/\r?\n/)
        .map(line => line.trim().replace(/^"|"$/g, '').trim())
        // Copy as path gives an absolute path. A bare filename cannot be
        // resolved against the app directory, so leave it for the main-process
        // clipboard reader below.
        .filter(line => (/^[A-Za-z]:[\\/]/.test(line) || /^\\\\/.test(line)) &&
          ALLOWED_EXTENSIONS.includes(line.split('.').pop().toLowerCase()));
      if (textPaths.length > 0) paths.push(...textPaths.slice(0, 20));
    }

    // Chromium can hand pasted files to the page without a usable path and
    // Explorer's CF_HDROP copy may not expose any File at all. Ask main to read
    // the Windows file-drop list before giving up. preventDefault must happen
    // before the await or the browser may perform the default paste first.
    const textLooksLikeAFile = !clipboardText ||
      new RegExp(`\\.(${ALLOWED_EXTENSIONS.join('|')})$`, 'i').test(clipboardText);
    if (paths.length === 0 && textLooksLikeAFile && window.clipSend.readClipboardFiles) {
      e.preventDefault();
      try {
        const result = await window.clipSend.readClipboardFiles();
        if (result && result.success && Array.isArray(result.filePaths)) {
          paths.push(...result.filePaths);
        }
      } catch (err) {
        // A text/image clipboard is not an error the user needs to see.
      }
    }

    if (paths.length === 0) return;
    e.preventDefault();
    await handleSystemOpenPaths(paths);
  });

  // --- Merge session autosave and recovery ---
  // Setting up a multi-clip merge takes real time, so the clip list and its
  // trims are saved after each edit. On launch, offer to restore the last one:
  // closing the window hides to the tray, so this only appears after a real
  // exit, a Windows shutdown, or a crash.
  const restoreMergeModal = document.getElementById('restore-merge-modal');
  const restoreMergeSummary = document.getElementById('restore-merge-summary');
  const restoreMergeYesBtn = document.getElementById('restore-merge-yes-btn');
  const restoreMergeFreshBtn = document.getElementById('restore-merge-fresh-btn');
  const closeRestoreMergeBtn = document.getElementById('close-restore-merge-btn');
  let mergeSessionReady = false;
  let mergeSessionSaveTimer = null;
  let pendingRestoreSession = null;

  function captureMergeSessionState() {
    const exportSettings = {};
    if (presetSelect && presetSelect.value) exportSettings.presetId = presetSelect.value;
    if (formatSelect && formatSelect.value) exportSettings.format = formatSelect.value;
    if (resolutionSelect && resolutionSelect.value) exportSettings.resolution = resolutionSelect.value;
    if (exportState && Number.isFinite(exportState.playbackSpeed)) exportSettings.speed = exportState.playbackSpeed;
    if (customSizeInput && customSizeInput.value !== '' && Number.isFinite(Number(customSizeInput.value))) {
      exportSettings.customSize = Number(customSizeInput.value);
    }
    return {
      clips: mergeClips.map(clip => {
        const saved = {
          filePath: clip.filePath,
          trimIn: typeof clip.trimIn === 'number' ? clip.trimIn : 0,
          trimOut: typeof clip.trimOut === 'number' ? clip.trimOut : ((clip.mediaInfo && clip.mediaInfo.duration) || 0),
          audioOrdinal: normalizeClipAudioOrdinal(clip)
        };
        if (Array.isArray(clip.segments) && clip.segments.length > 0) {
          saved.segments = clip.segments.map(segment => {
            const copy = { startSec: segment.startSec, endSec: segment.endSec };
            if (Number.isFinite(Number(segment.fadeInSec))) copy.fadeInSec = Number(segment.fadeInSec);
            if (Number.isFinite(Number(segment.fadeOutSec))) copy.fadeOutSec = Number(segment.fadeOutSec);
            return copy;
          });
        }
        if (clip.deadAirRemoved) saved.deadAirRemoved = true;
        if (typeof clip.deadAirPaddingSec === 'number') saved.deadAirPaddingSec = clip.deadAirPaddingSec;
        return saved;
      }),
      currentClipIndex: mergePlayer ? mergePlayer.currentClipIndex : 0,
      exportSettings
    };
  }

  /** Debounced: clip edits fire on every drag frame, the store write should not. */
  function scheduleMergeSessionSave() {
    if (!mergeSessionReady) return;
    if (mergeSessionSaveTimer) clearTimeout(mergeSessionSaveTimer);
    mergeSessionSaveTimer = setTimeout(() => {
      mergeSessionSaveTimer = null;
      if (!mergeSessionReady) return;
      if (mergeClips.length === 0) {
        if (window.clipSend.clearMergeSession) window.clipSend.clearMergeSession();
      } else if (window.clipSend.saveMergeSession) {
        window.clipSend.saveMergeSession(captureMergeSessionState());
      }
    }, 600);
  }

  async function restoreMergeSession(saved) {
    if (!saved || !Array.isArray(saved.clips) || saved.clips.length === 0) return;
    const paths = saved.clips.map(clip => clip.filePath);
    beginClipProbe();
    let result = null;
    try {
      result = await window.clipSend.openSpecificMultipleFiles(paths);
    } catch (err) {
      result = { success: false, error: err.message };
    } finally {
      endClipProbe();
    }
    if (!result || !result.success || !Array.isArray(result.clips)) {
      showErrorDialog(
        (result && result.error) || 'The files from your last merge could not be opened, so there is nothing to restore.',
        { title: 'Merge not restored' }
      );
      if (window.clipSend.clearMergeSession) window.clipSend.clearMergeSession();
      return;
    }

    const reconciled = reconcileSavedMerge(saved, result.clips);
    if (reconciled.clips.length === 0) {
      showErrorDialog('The files from your last merge could not be found, so there was nothing to restore.', { title: 'Merge not restored' });
      if (window.clipSend.clearMergeSession) window.clipSend.clearMergeSession();
      return;
    }

    if (!currentMergeMode) modeMergeBtn?.click();
    const settings = saved.exportSettings && typeof saved.exportSettings === 'object' ? saved.exportSettings : {};
    const hasOption = (select, value) => !!select && Array.from(select.options).some(option => option.value === value);
    if (hasOption(formatSelect, settings.format)) formatSelect.value = settings.format;
    if (hasOption(presetSelect, settings.presetId)) presetSelect.value = settings.presetId;
    refreshSelect(formatSelect);
    refreshSelect(presetSelect);
    if (Number.isFinite(Number(settings.customSize)) && customSizeInput) {
      customSizeInput.value = String(Number(settings.customSize));
    }
    if (Number.isFinite(Number(settings.speed))) setPlaybackSpeed(Number(settings.speed));

    mergeClips = reconciled.clips;
    if (mergePlayer) {
      const savedIndex = Number(saved.currentClipIndex);
      mergePlayer.currentClipIndex = Number.isInteger(savedIndex)
        ? Math.max(0, Math.min(savedIndex, mergeClips.length - 1))
        : 0;
    }
    updateMergeUI();
    // The resolution list is rebuilt from the first restored clip inside
    // updateMergeUI, so the saved pick goes on afterwards.
    if (hasOption(resolutionSelect, settings.resolution)) resolutionSelect.value = settings.resolution;
    refreshSelect(resolutionSelect);
    syncExportControlsForFormat();
    updateMergeEstimate();

    if (reconciled.missing > 0) {
      const label = reconciled.missing === 1 ? 'file' : 'files';
      toast(`Restored last merge. ${reconciled.missing} ${label} could not be found and was left out.`, 'info');
    } else {
      toast('Last merge restored', 'success');
    }
  }

  function closeRestorePrompt(clearSaved) {
    pendingRestoreSession = null;
    closeModal(restoreMergeModal);
    if (clearSaved && window.clipSend.clearMergeSession) window.clipSend.clearMergeSession();
    mergeSessionReady = true;
  }

  async function offerMergeRestore() {
    let saved = null;
    try {
      if (window.clipSend.loadMergeSession) saved = await window.clipSend.loadMergeSession();
    } catch (err) {
      saved = null;
    }
    if (!saved || !Array.isArray(saved.clips) || saved.clips.length === 0 || mergeClips.length > 0) {
      mergeSessionReady = true;
      return;
    }
    pendingRestoreSession = saved;
    const count = saved.clips.length;
    if (restoreMergeSummary) {
      restoreMergeSummary.textContent = `ClipSend still has your last merge of ${count} clip${count === 1 ? '' : 's'}. Restore it to pick up where you left off.`;
    }
    reopenRestorePromptIfPending();
  }

  /**
   * Show the pending restore offer unless another startup dialog (an update
   * report, for example) is still open. The shared modal manager shows one
   * overlay at a time, so the offer waits instead of swapping that dialog out.
   */
  function reopenRestorePromptIfPending() {
    if (!pendingRestoreSession || !restoreMergeModal || restoreMergeModal.style.display !== 'none') return;
    const anotherModalOpen = Array.from(document.querySelectorAll('.modal-overlay'))
      .some(el => el !== restoreMergeModal && el.style.display !== 'none');
    if (anotherModalOpen) return;
    openModal(restoreMergeModal);
    restoreMergeYesBtn?.focus();
  }

  restoreMergeYesBtn?.addEventListener('click', async () => {
    const saved = pendingRestoreSession;
    restoreMergeYesBtn.disabled = true;
    restoreMergeFreshBtn.disabled = true;
    try {
      closeRestorePrompt(false);
      if (saved) await restoreMergeSession(saved);
    } finally {
      restoreMergeYesBtn.disabled = false;
      restoreMergeFreshBtn.disabled = false;
    }
  });
  restoreMergeFreshBtn?.addEventListener('click', () => closeRestorePrompt(true));
  closeRestoreMergeBtn?.addEventListener('click', () => closeRestorePrompt(false));
  restoreMergeModal?.addEventListener('click', (e) => {
    if (e.target === restoreMergeModal) closeRestorePrompt(false);
  });

  // Initial call to set empty states correctly
  updateMergeUI();
  offerMergeRestore();

  // --- Auto Updater UI ---
  const updateBadgeBtn = document.getElementById('update-badge-btn');
  const updateBadgeText = document.getElementById('update-badge-text');
  const updateModal = document.getElementById('update-modal');
  const updateModalTitle = document.getElementById('update-modal-title');
  const closeUpdateModalBtn = document.getElementById('close-update-modal-btn');
  const updateLaterBtn = document.getElementById('update-later-btn');
  const startUpdateBtn = document.getElementById('start-update-btn');
  const updateModalVersionInfo = document.getElementById('update-modal-version-info');
  const updateNotesContainer = document.getElementById('update-notes-container');
  const updateProgressSection = document.getElementById('update-progress-section');
  const updateProgressStatus = document.getElementById('update-progress-status');
  const updateProgressPercent = document.getElementById('update-progress-percent');
  const updateProgressBarFill = document.getElementById('update-progress-bar-fill');

  let activeUpdateData = null;
  let currentUpdateView = null;

  function applyUpdateModalView(view) {
    if (!view) return;
    currentUpdateView = view;
    if (updateModalTitle) updateModalTitle.textContent = view.title;
    if (updateModalVersionInfo) updateModalVersionInfo.textContent = view.versionInfo;

    if (updateNotesContainer) {
      if (view.showReleaseNotes) {
        // GitHub release notes arrive as HTML; render a sanitized subset so
        // the changelog looks like a changelog instead of a wall of markup.
        const notesHtml = sanitizeReleaseNotes(view.releaseNotes);
        updateNotesContainer.innerHTML = notesHtml || '';
        if (!notesHtml) updateNotesContainer.textContent = 'No release notes provided.';
        updateNotesContainer.style.display = '';
      } else {
        // A startup result has no release notes to show. Clearing the pane
        // keeps the previous update's notes from reappearing here.
        updateNotesContainer.innerHTML = '';
        updateNotesContainer.style.display = 'none';
      }
    }

    if (updateProgressSection) {
      updateProgressSection.style.display = view.showProgress ? 'flex' : 'none';
    }
    if (updateProgressStatus) {
      updateProgressStatus.textContent = view.progressStatus || '';
      updateProgressStatus.style.color = view.progressTone === 'success'
        ? 'var(--success-color)'
        : (view.progressTone === 'error' ? 'var(--error-color)' : 'var(--text-secondary)');
    }
    if (updateProgressPercent) updateProgressPercent.textContent = view.progressPercent || '0%';
    if (updateProgressBarFill) {
      const fill = Number.isFinite(view.progressFill) ? view.progressFill : 0;
      updateProgressBarFill.style.transform = `scaleX(${Math.max(0, Math.min(1, fill))})`;
    }

    if (startUpdateBtn) {
      if (view.primaryLabel) {
        startUpdateBtn.style.display = 'flex';
        startUpdateBtn.disabled = false;
        const span = startUpdateBtn.querySelector('span');
        if (span) span.textContent = view.primaryLabel;
      } else {
        // Installed and failed results are reports, not another install offer.
        startUpdateBtn.style.display = 'none';
      }
    }
    if (updateLaterBtn) {
      updateLaterBtn.disabled = false;
      updateLaterBtn.textContent = view.secondaryLabel || 'Later';
    }
  }

  if (window.clipSend.onUpdateAvailable) {
    window.clipSend.onUpdateAvailable((info) => {
      activeUpdateData = info;
      if (updateBadgeBtn) {
        if (updateBadgeText) updateBadgeText.textContent = `Update (${info.version})`;
        updateBadgeBtn.style.display = 'inline-flex';
      }
      // A background check can find a release while the startup result is
      // still open. Replace that report with the actual install offer.
      if (updateModal && updateModal.style.display !== 'none') {
        applyUpdateModalView(buildUpdateModalView({ update: activeUpdateData }));
      }
    });
  }

  function openUpdateModal() {
    const view = buildUpdateModalView({ update: activeUpdateData });
    if (!view) return;
    applyUpdateModalView(view);
    openModal(updateModal);
  }

  function closeUpdateModalAndResumeRestore() {
    if (updateModal) closeModal(updateModal);
    reopenRestorePromptIfPending();
  }

  updateBadgeBtn?.addEventListener('click', openUpdateModal);
  closeUpdateModalBtn?.addEventListener('click', closeUpdateModalAndResumeRestore);
  updateLaterBtn?.addEventListener('click', closeUpdateModalAndResumeRestore);

  // Changelog links (mentions, PR numbers, compare URLs) must open in the
  // default browser: navigating the app window to GitHub would strand the
  // user on a webpage with no way back into the app.
  updateNotesContainer?.addEventListener('click', (e) => {
    const anchor = e.target.closest ? e.target.closest('a') : null;
    if (!anchor) return;
    e.preventDefault();
    const href = anchor.getAttribute('href');
    if (href && window.clipSend.openExternalUrl) {
      window.clipSend.openExternalUrl(href);
    }
  });

  startUpdateBtn?.addEventListener('click', async () => {
    // A failed startup result has no cached update info to download. Run a
    // fresh check instead; an availability event will replace this report with
    // the real offer (and its Download & Install action).
    if (currentUpdateView && currentUpdateView.mode === 'failed') {
      if (startUpdateBtn) {
        startUpdateBtn.disabled = true;
        const span = startUpdateBtn.querySelector('span');
        if (span) span.textContent = 'Checking...';
      }
      try {
        const result = await window.clipSend.checkForUpdates();
        if (currentUpdateView && currentUpdateView.mode === 'failed' && updateProgressStatus) {
          updateProgressStatus.textContent = result && result.error
            ? `Could not check for updates: ${result.error}`
            : 'No newer version was found. Check updater.log for details.';
          updateProgressStatus.style.color = result && result.error
            ? 'var(--error-color)'
            : 'var(--text-secondary)';
        }
      } catch (err) {
        if (currentUpdateView && currentUpdateView.mode === 'failed' && updateProgressStatus) {
          updateProgressStatus.textContent = `Could not check for updates: ${err.message}`;
          updateProgressStatus.style.color = 'var(--error-color)';
        }
      } finally {
        if (currentUpdateView && currentUpdateView.mode === 'failed' && startUpdateBtn) {
          startUpdateBtn.disabled = false;
          const span = startUpdateBtn.querySelector('span');
          if (span) span.textContent = 'Check Again';
        }
      }
      return;
    }

    if (!activeUpdateData || (currentUpdateView && currentUpdateView.mode !== 'available')) return;
    if (startUpdateBtn) {
      startUpdateBtn.disabled = true;
      const span = startUpdateBtn.querySelector('span');
      if (span) span.textContent = 'Downloading...';
    }
    if (updateLaterBtn) updateLaterBtn.disabled = true;
    if (updateProgressSection) updateProgressSection.style.display = 'flex';

    try {
      await window.clipSend.downloadAndInstallUpdate();
    } catch (err) {
      if (updateProgressStatus) updateProgressStatus.textContent = `Error: ${err.message}`;
      if (startUpdateBtn) {
        startUpdateBtn.disabled = false;
        const span = startUpdateBtn.querySelector('span');
        if (span) span.textContent = 'Retry Download';
      }
      if (updateLaterBtn) updateLaterBtn.disabled = false;
    }
  });

  if (window.clipSend.onUpdateProgress) {
    window.clipSend.onUpdateProgress((data) => {
      const pct = data.percent || 0;
      if (updateProgressPercent) updateProgressPercent.textContent = `${pct}%`;
      if (updateProgressBarFill) updateProgressBarFill.style.transform = `scaleX(${pct / 100})`;
      const mbDownloaded = (data.downloadedBytes / (1024 * 1024)).toFixed(1);
      const mbTotal = (data.totalBytes / (1024 * 1024)).toFixed(1);
      if (updateProgressStatus) {
        updateProgressStatus.textContent = `Downloading update (${mbDownloaded} MB / ${mbTotal} MB)...`;
      }
    });
  }

  if (window.clipSend.onUpdateDownloaded) {
    window.clipSend.onUpdateDownloaded(() => {
      if (updateProgressStatus) updateProgressStatus.textContent = 'Download complete! Launching installer to finish the update...';
      if (updateProgressPercent) updateProgressPercent.textContent = '100%';
      if (updateProgressBarFill) updateProgressBarFill.style.transform = 'scaleX(1)';
    });
  }

  if (window.clipSend.onUpdateError) {
    window.clipSend.onUpdateError((errMsg) => {
      if (updateProgressStatus) updateProgressStatus.textContent = `Update Error: ${errMsg}`;
      if (startUpdateBtn) {
        startUpdateBtn.disabled = false;
        const span = startUpdateBtn.querySelector('span');
        if (span) {
          span.textContent = currentUpdateView && currentUpdateView.mode === 'failed'
            ? 'Check Again'
            : 'Retry Download';
        }
      }
      if (updateLaterBtn) updateLaterBtn.disabled = false;
    });
  }

  // Surface the previous install attempt's outcome (read from update-attempt.json on startup).
  if (window.clipSend.onUpdateInstalledResult) {
    window.clipSend.onUpdateInstalledResult((result) => {
      // The release that marker was written for is now installed (or failed).
      // Do not leave its old offer behind as an active update.
      activeUpdateData = null;
      if (updateBadgeBtn) updateBadgeBtn.style.display = 'none';
      applyUpdateModalView(buildUpdateModalView({ installedResult: result || {} }));
      openModal(updateModal);
    });
  }

  // --- Keyboard shortcuts help (?) ---
  const shortcutsModal = document.getElementById('shortcuts-modal');
  const closeShortcutsBtn = document.getElementById('close-shortcuts-btn');
  const shortcutsTrim = document.getElementById('shortcuts-trim-section');
  const shortcutsMerge = document.getElementById('shortcuts-merge-section');

  function toggleShortcutsModal() {
    if (!shortcutsModal) return;
    if (shortcutsModal.style.display !== 'none') {
      closeModal(shortcutsModal);
      return;
    }
    // Highlight the section matching the active mode.
    if (shortcutsTrim) shortcutsTrim.classList.toggle('active', !currentMergeMode);
    if (shortcutsMerge) shortcutsMerge.classList.toggle('active', currentMergeMode);
    openModal(shortcutsModal);
  }
  document.getElementById('help-btn')?.addEventListener('click', toggleShortcutsModal);
  closeShortcutsBtn?.addEventListener('click', () => closeModal(shortcutsModal));
  shortcutsModal?.addEventListener('click', (e) => {
    if (e.target === shortcutsModal) closeModal(shortcutsModal);
  });

  // --- Batch export queue (current Trim clip, multiple jobs) ---
  const batchAddBtn = document.getElementById('batch-add-btn');
  const batchStartBtn = document.getElementById('batch-start-btn');
  const batchCancelBtn = document.getElementById('batch-cancel-btn');
  const batchClearBtn = document.getElementById('batch-clear-btn');
  const batchQueueList = document.getElementById('batch-queue-list');
  const batchDestinationNote = document.getElementById('batch-queue-destination');
  let lastQueueResult = null;
  let addingToQueue = false;
  let queueStarting = false;

  function trimQueueJobSegments(job) {
    if (Array.isArray(job.segments) && job.segments.length > 0) {
      return job.segments.map(seg => ({
        in: seg.in,
        out: seg.out,
        ...(seg.fadeInSec != null ? { fadeInSec: seg.fadeInSec } : {}),
        ...(seg.fadeOutSec != null ? { fadeOutSec: seg.fadeOutSec } : {})
      }));
    }
    return [{ in: job.trimIn, out: job.trimOut }];
  }

  async function runQueuedTrimJob(job, ctx, fallback = false) {
    if (!job || !job.mediaInfo || !job.settings) {
      return { status: 'failed', error: 'This queued job is missing its export data.' };
    }
    if (ctx && ctx.isCancelled()) return { status: 'cancelled' };

    const segments = trimQueueJobSegments(job);
    const settings = job.settings;
    const outputFormat = settings.outputFormat || 'mp4';
    const isMulti = segments.length > 1;

    // Single-range jobs keep the original path: main recomputes the plan from
    // the snapshot settings, and a hardware failure retries with CPU.
    if (!isMulti && !fallback) {
      const args = {
        mediaInfo: job.mediaInfo,
        trimIn: segments[0].in,
        trimOut: segments[0].out,
        settings
      };
      let result = await window.clipSend.startExport(args);
      let outcome = classifyExportResult(result);
      if (outcome === 'cpu-fallback') {
        if (ctx && ctx.isCancelled()) return { status: 'cancelled' };
        result = await window.clipSend.startExport({
          ...args,
          settings: { ...settings, hwAccel: 'cpu' }
        });
        outcome = classifyExportResult(result);
      }
      if (outcome === 'success') {
        return {
          status: 'done',
          filePath: result.filePath,
          sizeMB: result.finalSizeMB,
          warning: result.warning || null
        };
      }
      if (outcome === 'cancelled' || outcome === 'dismissed') return { status: 'cancelled' };
      return { status: 'failed', error: (result && result.error) || 'Export failed.' };
    }

    // Multi-range and CPU-fallback jobs follow the same loop as the
    // interactive multi-trim export: plan each range from the snapshot, join
    // temp segments for merged/MP3 output, or write one file per range for a
    // separate export. Base plan was captured when the job was added.
    const basePlan = job.basePlan;
    if (!basePlan) {
      return { status: 'failed', error: 'This queued job is missing its export plan. Remove it and add it again.' };
    }
    const { isMp3, exportMode, isMerged } = resolveExportMode({
      outputFormat,
      isMultiTrim: isMulti,
      selectedMode: job.exportMode || 'separate'
    });
    const preset = {

      mode: basePlan.crfValue !== undefined ? 'auto' : 'size-limit',
      sizeMB: basePlan.targetSizeMB,
      crfValue: basePlan.crfValue,
      isCustom: false
    };
    let generatedTempFiles = [];
    let mergedFinalDest = null;
    const cleanupTemps = async () => {
      if (generatedTempFiles.length === 0) return;
      try { await window.clipSend.cleanupFiles(generatedTempFiles); } catch (e) { /* best effort */ }
      generatedTempFiles = [];
    };
    const releaseDest = async () => {
      if (!mergedFinalDest) return;
      try { await window.clipSend.releaseMergeDestination(mergedFinalDest); } catch (e) { /* best effort */ }
      mergedFinalDest = null;
    };

    try {
      if (isMerged) {
        mergedFinalDest = await window.clipSend.resolveMergeDestination(
          buildMergeDestination({ mediaInfo: job.mediaInfo, plan: basePlan })
        );
        if (!mergedFinalDest) return { status: 'cancelled' };
      }

      const segmentResults = [];
      let segPlan = null;
      let totalSegmentDurationSec = 0;
      for (let i = 0; i < segments.length; i++) {
        if (ctx && ctx.isCancelled()) {
          await cleanupTemps();
          await releaseDest();
          return { status: 'cancelled' };
        }
        const seg = segments[i];
        const edgeFades = cleanupSegmentEdgeFades(seg, job.deadAirPaddingSec);
        const segSettings = buildSegmentSettings({
          basePlan,
          preset,
          isMp3,
          exportMode,
          fallback,
          context: {
            ...settings,
            hwAccel: fallback ? 'cpu' : settings.hwAccel,
            outputFormat
          }
        });
        segSettings.audioEdgeFadeInSec = edgeFades.inSec;
        segSettings.audioEdgeFadeOutSec = edgeFades.outSec;
        const planResult = await window.clipSend.calculatePlan({
          mediaInfo: job.mediaInfo,
          trimIn: seg.in,
          trimOut: seg.out,
          settings: segSettings
        });
        if (!planResult || !planResult.success) {
          throw new Error(`Plan generation failed for range ${i + 1}: ${(planResult && planResult.error) || 'unknown error'}`);
        }
        segPlan = planResult.plan;
        let segOutputPath = null;
        if (isMerged) {
          const tempDir = await window.clipSend.getTempPath();
          segOutputPath = segmentOutputPath({ tempDir, index: i, outputFormat: segPlan.outputFormat });
          generatedTempFiles.push(segOutputPath);
        }
        const result = await window.clipSend.startExport({
          mediaInfo: job.mediaInfo,
          trimIn: seg.in,
          trimOut: seg.out,
          settings: segSettings,
          outputPath: segOutputPath
        });
        const outcome = classifyExportResult(result);
        if (outcome === 'dismissed' || outcome === 'cancelled') {
          await cleanupTemps();
          await releaseDest();
          return { status: 'cancelled' };
        }
        if (outcome === 'cpu-fallback') {
          await cleanupTemps();
          await releaseDest();
          if (fallback) return { status: 'failed', error: 'Hardware encoding failed again on the CPU retry.' };
          if (ctx && ctx.isCancelled()) return { status: 'cancelled' };
          return runQueuedTrimJob(job, ctx, true);
        }
        if (outcome === 'failed') {
          await cleanupTemps();
          await releaseDest();
          throw new Error((result && result.error) || 'Export failed.');
        }
        totalSegmentDurationSec += Number(segPlan && segPlan.clipDuration) || 0;
        segmentResults.push(result);
      }

      const summary = summarizeResults(segmentResults);
      if (isMerged) {
        progressUI.setPercent(0, 'Merging...');
        // Route the titlebar cancel to the merge pipeline while joining.
        mergeExportActive = true;
        let mergeResult;
        try {
          mergeResult = await window.clipSend.startMerge(generatedTempFiles, mergedFinalDest, [], buildMergeOptions({
            outputFormat: segPlan.outputFormat,
            codec: segPlan.codec,
            targetSizeMB: basePlan.targetSizeMB,
            totalDurationSec: totalSegmentDurationSec,
            hasAudio: Number(segPlan.audioBitrateKbps) > 0
          }));
        } finally {
          mergeExportActive = false;
        }
        await cleanupTemps();
        if (!mergeResult || mergeResult.cancelled) {
          await releaseDest();
          return { status: 'cancelled' };
        }
        if (!mergeResult.success) {
          await releaseDest();
          throw new Error(mergeResult.error || 'Merge failed.');
        }
        await releaseDest();
        const warnings = [
          ...summary.warnings,
          ...(mergeResult.warning ? [mergeResult.warning] : [])
        ];
        return {
          status: 'done',
          filePath: mergeResult.filePath,
          sizeMB: mergeResult.finalSizeMB,
          warning: warnings.length > 0 ? warnings.join(' ') : null
        };
      }

      const warnings = [...summary.warnings];
      if (segments.length > 1) {
        warnings.push(separateExportNote({ count: segments.length, totalFinalSizeMB: summary.totalFinalSizeMB }));
      }
      return {
        status: 'done',
        filePath: summary.finalFilePath,
        sizeMB: summary.lastFileSizeMB,
        warning: warnings.length > 0 ? warnings.join(' ') : null
      };
    } catch (error) {
      await cleanupTemps();
      await releaseDest();
      return { status: 'failed', error: (error && error.message) || 'Export failed.' };
    }
  }

  async function runQueuedMergeJob(job, ctx) {
    if (!job || !Array.isArray(job.filePaths) || job.filePaths.length < 2 || !job.options) {
      return { status: 'failed', error: 'This queued merge job is missing its clip list.' };
    }
    if (ctx && ctx.isCancelled()) return { status: 'cancelled' };
    mergeExportActive = true;
    refreshBatchQueueControls();
    let result;
    try {
      result = await window.clipSend.startMerge(job.filePaths, undefined, job.trims || [], job.options);
    } finally {
      mergeExportActive = false;
      refreshBatchQueueControls();
    }
    if (!result) return { status: 'cancelled' };
    if (result.success) {
      return {
        status: 'done',
        filePath: result.filePath,
        sizeMB: result.finalSizeMB,
        warning: result.warning || null
      };
    }
    if (result.cancelled) return { status: 'cancelled' };
    return { status: 'failed', error: result.error || 'Merge failed.' };
  }

  batchQueue = createBatchQueue({
    runJob: async (job, ctx) => {
      const outcome = job && job.kind === 'merge'
        ? await runQueuedMergeJob(job, ctx)
        : await runQueuedTrimJob(job, ctx);
      if (outcome.status === 'done') lastQueueResult = outcome;
      return outcome;
    },
    onChange: () => renderQueue()
  });

  function refreshQueueDestinationNote() {
    if (!batchDestinationNote) return;
    const input = document.getElementById('setting-export-dir');
    const dir = input && typeof input.value === 'string' ? input.value.trim() : '';
    batchDestinationNote.textContent = dir
      ? `Jobs save to: ${dir}`
      : 'Set a default export directory in Settings before starting a queue.';
    batchDestinationNote.title = batchDestinationNote.textContent;
  }

  function refreshBatchQueueControls() {
    if (!batchQueue) return;
    const running = batchQueue.isRunning();
    const jobs = batchQueue.getJobs();
    const summary = summarizeQueueJobs(jobs);
    const segments = timeline && timeline.getSegments ? timeline.getSegments() : [];
    const hasClip = !!(currentMediaInfo && currentMediaInfo.filePath);
    const isMerge = currentMergeMode;
    let addBlockedReason = '';
    if (running) {
      addBlockedReason = 'Wait for the queue to finish before adding more jobs.';
    } else if (queueStarting) {
      addBlockedReason = 'Wait for the queue to start.';
    } else if (exportInProgress() || mergeExportActive) {
      addBlockedReason = 'Wait for the current export to finish before adding to the queue.';
    } else if (currentTimelapseMode) {
      addBlockedReason = 'Switch to Trim or Merge to add a job from the current clip.';
    } else if (isMerge) {
      if (mergeClips.length < 2) addBlockedReason = 'Add at least two clips in Merge mode first.';
    } else if (!hasClip) {
      addBlockedReason = 'Open a clip in Trim mode first.';
    }
    batchAddBtn.textContent = isMerge ? 'Add Merge to Queue' : 'Add Current Trim to Queue';
    batchAddBtn.disabled = !!addBlockedReason || addingToQueue;
    batchAddBtn.title = addBlockedReason || (isMerge
      ? 'Add the current merge clip list and settings as one queued job'
      : segments.length > 1
        ? 'Add the current multi-range trim and settings as one queued job'
        : 'Add the current Trim range and settings as one queued job');

    const exportBusy = running || queueStarting || exportInProgress() || mergeExportActive;
    if (batchStartBtn) {
      batchStartBtn.disabled = exportBusy || summary.queued === 0;
      batchStartBtn.title = exportBusy ? 'Wait for the current export or queue to finish.' : '';
    }
    if (batchCancelBtn) {
      batchCancelBtn.style.display = running ? '' : 'none';
      batchCancelBtn.disabled = !running;
    }
    if (batchClearBtn) {
      batchClearBtn.disabled = running || (summary.done + summary.failed + summary.cancelled) === 0;
    }
  }

  function renderQueue() {
    if (!batchQueueList) return;
    const jobs = batchQueue.getJobs();
    batchQueueList.textContent = '';
    if (jobs.length === 0) {
      const empty = document.createElement('div');
      empty.id = 'batch-queue-empty';
      empty.className = 'batch-queue-empty';
      empty.textContent = 'No queued jobs';
      batchQueueList.appendChild(empty);
    } else {
      for (const job of jobs) {
        const row = document.createElement('div');
        row.className = `batch-queue-item ${job.status}`;
        row.dataset.jobId = job.id;

        const main = document.createElement('div');
        main.className = 'batch-queue-item-main';
        const label = document.createElement('span');
        label.className = 'batch-queue-item-label';
        label.textContent = job.label || 'Queued export';
        const status = document.createElement('span');
        status.className = 'batch-queue-item-status';
        if (job.status === 'running') {
          status.textContent = `Running... ${Math.round(job.progress || 0)}%`;
        } else if (job.status === 'done') {
          const savedName = job.filePath ? String(job.filePath).split(/[\\/]/).pop() : '';
          status.textContent = savedName ? `Done: ${savedName}` : 'Done';
        } else if (job.status === 'failed') {
          status.textContent = `Failed: ${job.error || 'Export failed.'}`;
        } else if (job.status === 'cancelled') {
          status.textContent = 'Cancelled';
        } else {
          status.textContent = 'Queued';
        }
        main.appendChild(label);
        main.appendChild(status);
        row.appendChild(main);

        if (job.status !== 'running') {
          const remove = document.createElement('button');
          remove.type = 'button';
          remove.className = 'batch-queue-remove';
          remove.textContent = '\u00d7';
          remove.title = 'Remove from queue';
          remove.setAttribute('aria-label', `Remove ${job.label || 'job'} from queue`);
          remove.addEventListener('click', () => { batchQueue.remove(job.id); });
          row.appendChild(remove);
        }
        batchQueueList.appendChild(row);
      }
    }
    refreshBatchQueueControls();
  }

  async function addTrimJobToQueue() {
    if (currentTimelapseMode || !currentMediaInfo || !timeline) return;
    const capturedMediaInfo = currentMediaInfo;
    const capturedTimeline = timeline;
    const segments = capturedTimeline.getSegments().sort((a, b) => a.in - b.in);
    const segmentsKey = (list) => list.map(seg => `${seg.in}:${seg.out}`).join('|');
    const capturedSegmentsKey = segmentsKey(segments);
    const currentExportMode = () => {
      const select = document.getElementById('export-mode-select');
      return select ? select.value : 'separate';
    };
    const capturedExportMode = currentExportMode();
    const clipChanged = () => {
      if (currentMediaInfo !== capturedMediaInfo || timeline !== capturedTimeline) return true;
      if (currentMergeMode || currentTimelapseMode) return true;
      if (currentExportMode() !== capturedExportMode) return true;
      const live = timeline && timeline.getSegments ? timeline.getSegments().sort((a, b) => a.in - b.in) : [];
      return segmentsKey(live) !== capturedSegmentsKey;
    };

    const request = await buildTrimPlanRequest();
    if (!request) return;
    if (clipChanged()) {
      toast('The clip or mode changed, so the job was not added.');
      return;
    }
    if (request.invalid) {
      showErrorDialog(request.invalid, { title: 'Cannot add to queue' });
      return;
    }
    const trimIn = request.calcTrimIn != null ? request.calcTrimIn : (segments[0] ? segments[0].in : capturedTimeline.getTrimIn());
    const trimOut = request.calcTrimOut != null ? request.calcTrimOut : (segments[0] ? segments[0].out : capturedTimeline.getTrimOut());
    const planResult = await window.clipSend.calculatePlan({
      mediaInfo: capturedMediaInfo,
      trimIn,
      trimOut,
      settings: request.settings
    });
    if (clipChanged()) {
      toast('The clip or mode changed, so the job was not added.');
      return;
    }
    if (!planResult || !planResult.success) {
      showErrorDialog(
        (planResult && planResult.error) || 'Could not plan this export, so it was not added to the queue.',
        { title: 'Cannot add to queue' }
      );
      return;
    }
    const fileName = String(capturedMediaInfo.filePath || '').split(/[\\/]/).pop() || 'Current clip';
    const savedSegments = segments.map(seg => ({
      in: seg.in,
      out: seg.out,
      ...(seg.fadeInSec != null ? { fadeInSec: seg.fadeInSec } : {}),
      ...(seg.fadeOutSec != null ? { fadeOutSec: seg.fadeOutSec } : {})
    }));
    const label = formatQueueJobLabel({
      fileName,
      format: request.settings.outputFormat,
      mode: request.settings.mode,
      targetSizeMB: request.settings.targetSizeMB,
      crfValue: request.settings.crfValue,
      streamCopy: !!planResult.plan.streamCopy,
      rangeCount: savedSegments.length
    });
    const added = batchQueue.add({
      kind: 'trim',
      label,
      mediaInfo: capturedMediaInfo,
      trimIn,
      trimOut,
      segments: savedSegments,
      settings: request.settings,
      exportMode: capturedExportMode,
      deadAirPaddingSec: capturedTimeline.deadAirPaddingSec,
      basePlan: planResult.plan
    });
    if (!added.ok) {
      toast(added.error);
      return;
    }
    refreshQueueDestinationNote();
    renderQueue();
    toast('Added to queue', 'success');
  }

  async function addMergeJobToQueue() {
    if (!currentMergeMode || mergeClips.length < 2) return;
    const capturedClips = mergeClips.slice();
    const clipsChanged = () =>
      !currentMergeMode ||
      mergeClips.length !== capturedClips.length ||
      capturedClips.some((clip, index) => mergeClips[index] !== clip);

    const noVideoClips = capturedClips.filter(c => {
      const info = c.mediaInfo || {};
      return isTrimPastVideoEnd(typeof c.trimIn === 'number' ? c.trimIn : 0, info.videoDuration, info.duration);
    });
    if (noVideoClips.length > 0) {
      showErrorDialog(
        'One or more clips are trimmed to start after their video track ends, so the merge would contain no video. Move each clip\'s trim In earlier and try again.',
        { title: 'Merge has no video frames' }
      );
      return;
    }

    const exportFormat = formatSelect ? formatSelect.value : 'mp4';
    const exportResolution = resolutionSelect ? resolutionSelect.value : 'native';
    const exportPreset = presets.find(p => p.id === (presetSelect ? presetSelect.value : ''));
    const exportTargetSizeMB = exportPreset && (exportPreset.isCustom || exportPreset.mode === 'size-limit')
      ? presetTargetSizeMB(exportPreset)
      : null;
    if (exportPreset && exportPreset.isCustom && exportFormat !== 'gif' && !(exportTargetSizeMB > 0)) {
      showErrorDialog('Please enter a valid target size in MB (greater than 0).', { title: 'Cannot add to queue' });
      return;
    }

    const watermark = await watermarkForExport();
    if (clipsChanged()) {
      toast('The clip or mode changed, so the job was not added.');
      return;
    }
    const trims = buildMergeTrims(capturedClips);
    const filePaths = capturedClips.map(c => c.filePath);
    const keptDurationSec = capturedClips.reduce((sum, c) => {
      const clipDur = (c.mediaInfo && c.mediaInfo.duration) || 0;
      const tin = typeof c.trimIn === 'number' ? c.trimIn : 0;
      const tout = typeof c.trimOut === 'number' ? c.trimOut : clipDur;
      return sum + keptDurationForClip(c, tin, tout);
    }, 0);
    const label = formatQueueJobLabel({
      kind: 'merge',
      clipCount: capturedClips.length,
      format: exportFormat,
      mode: exportPreset ? (exportPreset.mode || 'size-limit') : 'size-limit',
      targetSizeMB: exportTargetSizeMB,
      crfValue: exportPreset ? exportPreset.crfValue : undefined
    });
    const added = batchQueue.add({
      kind: 'merge',
      label,
      clipCount: capturedClips.length,
      filePaths,
      trims,
      options: buildMergeModeOptions({
        outputFormat: exportFormat,
        resolution: exportResolution,
        targetSizeMB: exportTargetSizeMB,
        totalDurationSec: keptDurationSec,
        speed: exportState.playbackSpeed,
        watermark,
        muted: playbackMuted(),
        volume: playbackVolume(),
        audioEdgeFadeSec: mergeEdgeFadeSec()
      })
    });
    if (!added.ok) {
      toast(added.error);
      return;
    }
    refreshQueueDestinationNote();
    renderQueue();
    toast('Added to queue', 'success');
  }

  batchAddBtn?.addEventListener('click', async () => {
    if (addingToQueue || queueStarting || batchAddBtn.disabled) return;
    if (batchQueue.isRunning() || exportInProgress() || mergeExportActive) return;
    addingToQueue = true;
    refreshBatchQueueControls();
    try {
      if (currentMergeMode) await addMergeJobToQueue();
      else await addTrimJobToQueue();
    } catch (err) {
      showErrorDialog(err.message, { title: 'Cannot add to queue' });
    } finally {
      addingToQueue = false;
      refreshBatchQueueControls();
    }
  });

  batchStartBtn?.addEventListener('click', async () => {
    if (batchQueue.isRunning() || queueStarting || exportInProgress() || mergeExportActive) return;
    queueStarting = true;
    refreshBatchQueueControls();
    try {
      let exportDir = '';
      try {
        exportDir = await window.clipSend.getSetting('defaultExportDirectory') || '';
      } catch (err) {
        exportDir = '';
      }
      if (batchQueue.isRunning() || exportInProgress() || mergeExportActive) return;
      if (!String(exportDir).trim()) {
        showErrorDialog(
          'Set a default export directory in Settings before starting a queue. Queued jobs save there without a save dialog for each file.',
          { title: 'Set an export folder' }
        );
        return;
      }

      lastQueueResult = null;
      exportBtn.disabled = true;
      calculateBtn.disabled = true;
      if (exportMergedBtn) exportMergedBtn.disabled = true;
      estimateBar.hide();
      progressUI.show();
      progressUI.setPercent(0);
      progressUI.disableCancel();

      const run = batchQueue.start();
      queueStarting = false;
      refreshBatchQueueControls();
      if (!run) {
        progressUI.hide();
        exportBtn.disabled = false;
        calculateBtn.disabled = false;
        if (exportMergedBtn) exportMergedBtn.disabled = mergeClips.length < 2;
        return;
      }
      const summary = await run;
      progressUI.hide();
      exportBtn.disabled = false;
      calculateBtn.disabled = false;
      if (exportMergedBtn) exportMergedBtn.disabled = mergeClips.length < 2;
      if (currentMediaInfo && !currentMergeMode && !currentTimelapseMode) invalidateExportPlan();

      const finished = summary.done || 0;
      const failed = summary.failed || 0;
      if (lastQueueResult) {
        showExportModal(
          lastQueueResult.filePath,
          lastQueueResult.sizeMB,
          null,
          true,
          lastQueueResult.warning ? [lastQueueResult.warning] : []
        );
      }
      if (failed > 0) {
        toast(`Queue finished: ${finished} exported, ${failed} failed.`, finished > 0 ? 'info' : 'error');
      } else if (summary.cancelled > 0) {
        toast('Queue stopped.', 'info');
      } else if (finished > 0) {
        toast(`Queue finished: ${finished} exported.`, 'success');
      }
    } finally {
      queueStarting = false;
      refreshBatchQueueControls();
    }
  });

  batchCancelBtn?.addEventListener('click', () => {
    if (!batchQueue.isRunning()) return;
    batchQueue.cancelCurrent();
    if (batchCancelBtn) batchCancelBtn.disabled = true;
    progressUI.disableCancel();
    window.clipSend.cancelExport();
  });

  batchClearBtn?.addEventListener('click', () => {
    batchQueue.clearFinished();
  });

  document.addEventListener('exportdirchange', refreshQueueDestinationNote);
  document.getElementById('batch-queue-panel')?.querySelector('.collapsible-header')
    ?.addEventListener('click', () => setTimeout(refreshQueueDestinationNote, 0));
  refreshQueueDestinationNote();
  renderQueue();

  // --- Keyboard shortcuts ---
  // No hardcoded switch here: keydown maps to an action via the remappable
  // keymap (renderer/utils/keymap.js), so Settings → Keyboard Shortcuts can
  // move any action to a new key. The help modal (? ) reflects the live map.
  document.addEventListener('keydown', (e) => {
    // Ignore when typing in the timecode field or a form control
    const target = e.target;
    if (target.getAttribute && target.getAttribute('contenteditable') === 'true') return;
    const tag = target.tagName;
    if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;

    // While the shortcut editor is open, its dropdowns own the keyboard:
    // remapping I to something else must not set a trim point underneath.
    const editorModal = document.getElementById('shortcut-editor-modal');
    if (editorModal && editorModal.style.display === 'flex') return;

    const action = matchAction(e, activeBindings);
    if (!action) return;

    // Timelapse has no transport of its own, so a shortcut must not reach the
    // hidden Trim or Merge stage: no playing a hidden preview, no moving a
    // trim nobody can see, no undo of an edit in another mode. Opening the
    // shortcut list stays available.
    if (currentTimelapseMode && action !== 'showShortcuts') return;

    // Global actions work in both modes, before any mode guard.
    switch (action) {
      case 'showShortcuts':
        e.preventDefault();
        toggleShortcutsModal();
        return;
      case 'undo':
        e.preventDefault();
        undo();
        return;
      case 'redo':
        e.preventDefault();
        redo();
        return;
    }

    // Holding the play key fires repeated keydown; don't flip play/pause
    // on every repeat.
    if (action === 'playPause' && e.repeat) return;

    if (currentMergeMode) {
      // Merge mode shortcuts
      if (mergeClips.length === 0) return;
      switch (action) {
        case 'playPause':
          e.preventDefault();
          mergePlayer.togglePlay();
          return;
        case 'setIn':
          e.preventDefault();
          mergeSetTrimIn();
          return;
        case 'setOut':
          e.preventDefault();
          mergeSetTrimOut();
          return;
        case 'jumpIn':
          e.preventDefault();
          mergeJumpTrimIn();
          return;
        case 'jumpOut':
          e.preventDefault();
          mergeJumpTrimOut();
          return;
      }
    } else {
      // Trim mode shortcuts
      if (!videoPreview || !timeline) return;
      switch (action) {
        case 'playPause':
          e.preventDefault();
          videoPreview.togglePlay();
          return;
        case 'frameBack':
          e.preventDefault();
          videoPreview.frameStep(-1, fps);
          return;
        case 'frameForward':
          e.preventDefault();
          videoPreview.frameStep(1, fps);
          return;
        case 'setIn':
          e.preventDefault();
          trimSetIn();
          return;
        case 'setOut':
          e.preventDefault();
          trimSetOut();
          return;
        case 'jumpIn':
          e.preventDefault();
          trimJumpIn();
          return;
        case 'jumpOut':
          e.preventDefault();
          trimJumpOut();
          return;
      }
    }
  });
});
