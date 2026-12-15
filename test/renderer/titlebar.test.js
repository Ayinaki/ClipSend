/**
 * @jest-environment jsdom
 *
 * Smoke tests for the title bar UI: the export estimate must render into the
 * title bar when a plan is calculated, and the title-bar buttons (Start
 * Export, Cancel, minimize, close) must remain clickable.
 */
const fs = require('fs');
const path = require('path');

const {
  createEstimateBar,
  createProgressUI,
  phaseForStatus,
  estimateRemainingSeconds,
  formatRemainingTime,
  createWarningsUI,
  buildWarningCard,
  initWindowControls,
  initTitlebarActions,
  initTitlebarTooltips
} = require('../../renderer/titlebar.js');
const { ControlBar, setPlayButtonState } = require('../../renderer/control-bar.js');

function loadAppDom() {
  const html = fs.readFileSync(path.join(__dirname, '..', '..', 'renderer', 'index.html'), 'utf8');
  document.documentElement.innerHTML = html;
  return document;
}

function getElements() {
  return {
    bar: document.getElementById('export-estimate-bar'),
    vbrLabel: document.getElementById('plan-vbr-label'),
    vbr: document.getElementById('plan-vbr'),
    res: document.getElementById('plan-res'),
    resItem: document.getElementById('plan-res-item'),
    size: document.getElementById('plan-size'),
    exportBtn: document.getElementById('export-btn'),
    cancelBtn: document.getElementById('cancel-btn'),
    progressContainer: document.getElementById('progress-container'),
    progressFill: document.getElementById('progress-fill'),
    progressText: document.getElementById('progress-text'),
    progressPhase: document.getElementById('progress-phase'),
    progressEta: document.getElementById('progress-eta'),
    warningBtn: document.getElementById('titlebar-warning-btn'),
    warningCount: document.getElementById('titlebar-warning-count'),
    warningsModal: document.getElementById('warnings-modal'),
    closeWarningsBtn: document.getElementById('close-warnings-btn'),
    warningsModalContent: document.getElementById('warnings-modal-content'),
    minBtn: document.getElementById('win-min'),
    closeBtn: document.getElementById('win-close')
  };
}

const SAMPLE_PLAN = {
  width: 854,
  height: 480,
  videoBitrateKbps: 365,
  audioBitrateKbps: 96,
  estimatedSizeMB: 9.36,
  targetSizeMB: 20,
  crfValue: 19,
  warnings: []
};

describe('export estimate bar', () => {
  let els;

  beforeEach(() => {
    loadAppDom();
    els = getElements();
  });

  test('renders a size-limit plan into the title bar', () => {
    const estimateBar = createEstimateBar(els);
    estimateBar.show(SAMPLE_PLAN, { isMp3: false, outputFormat: 'mp4', mode: 'size-limit' });

    expect(els.bar.style.display).toBe('flex');
    expect(els.vbrLabel.textContent).toBe('Video:');
    expect(els.vbr.textContent).toBe('365 kbps');
    expect(els.res.textContent).toBe('854x480');
    expect(els.resItem.style.display).toBe('');
    expect(els.size.textContent).toBe('9.36 MB');
  });

  test('renders an MP3 plan as audio-only (no resolution row)', () => {
    const estimateBar = createEstimateBar(els);
    estimateBar.show(SAMPLE_PLAN, { isMp3: true, outputFormat: 'mp3', mode: 'size-limit' });

    expect(els.bar.style.display).toBe('flex');
    expect(els.vbrLabel.textContent).toBe('Audio:');
    expect(els.vbr.textContent).toBe('96 kbps');
    expect(els.resItem.style.display).toBe('none');
    expect(els.size.textContent).toBe('9.36 MB');
  });

  test('renders auto/CRF mode as quality-based', () => {
    const estimateBar = createEstimateBar(els);
    estimateBar.show(SAMPLE_PLAN, { isMp3: false, outputFormat: 'mp4', mode: 'auto' });

    expect(els.vbr.textContent).toBe('CRF 19');
    expect(els.size.textContent).toBe('Variable (quality-based)');
  });

  test('renders GIF mode without bitrate, naming its size cap', () => {
    const estimateBar = createEstimateBar(els);
    estimateBar.show(SAMPLE_PLAN, { isMp3: false, outputFormat: 'gif', mode: 'size-limit' });

    expect(els.vbr.textContent).toBe('GIF');
    expect(els.size.textContent).toBe('Up to 20 MB');
  });

  test('hide() clears the estimate cluster', () => {
    const estimateBar = createEstimateBar(els);
    estimateBar.show(SAMPLE_PLAN, { isMp3: false, outputFormat: 'mp4', mode: 'size-limit' });
    estimateBar.hide();
    expect(els.bar.style.display).toBe('none');
  });
});

describe('title bar buttons stay clickable', () => {
  let els;

  beforeEach(() => {
    loadAppDom();
    els = getElements();
  });

  test('Start Export fires the export callback', () => {
    const onStartExport = jest.fn();
    initTitlebarActions({ ...els, onStartExport, onCancel: jest.fn() });

    els.exportBtn.click();
    expect(onStartExport).toHaveBeenCalledTimes(1);
    expect(els.exportBtn.disabled).toBe(false);
  });

  test('Cancel fires the cancel callback', () => {
    const onCancel = jest.fn();
    initTitlebarActions({ ...els, onStartExport: jest.fn(), onCancel });

    els.cancelBtn.click();
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  test('window controls invoke the window API', () => {
    const api = { minimizeWindow: jest.fn(), closeWindow: jest.fn() };
    initWindowControls({ ...els, api });

    els.minBtn.click();
    els.closeBtn.click();

    expect(api.minimizeWindow).toHaveBeenCalledTimes(1);
    expect(api.closeWindow).toHaveBeenCalledTimes(1);
  });
});

describe('progress UI', () => {
  let els;

  beforeEach(() => {
    loadAppDom();
    els = getElements();
  });

  const makeProgressUI = () => createProgressUI({
    container: els.progressContainer,
    fill: els.progressFill,
    text: els.progressText,
    phase: els.progressPhase,
    eta: els.progressEta,
    cancelBtn: els.cancelBtn
  });

  test('setPercent renders percent text and fill scale', () => {
    const progressUI = makeProgressUI();
    progressUI.show();
    progressUI.setPercent(42, null);

    expect(els.progressContainer.style.display).toBe('flex');
    // The fill animates via compositor-only scaleX (width would reflow) with
    // transform-origin: left in CSS, so the transform encodes the percent.
    expect(els.progressFill.style.transform).toBe('scaleX(0.42)');
    expect(els.progressText.textContent).toBe('42%');
    expect(els.progressPhase.textContent).toBe('Analyzing');
    expect(els.progressEta.textContent).toBe('Estimating...');
  });

  test('setPercent maps status to a phase and keeps the percent readout', () => {
    const progressUI = makeProgressUI();
    progressUI.setPercent(10, 'Pass 2/2: Encoding...');

    expect(els.progressPhase.textContent).toBe('Encoding');
    expect(els.progressText.textContent).toBe('10%');
  });

  test('a running export shows phase and remaining time', () => {
    const nowSpy = jest.spyOn(Date, 'now');
    nowSpy.mockReturnValue(1000);
    const progressUI = makeProgressUI();
    progressUI.show();
    progressUI.setPercent(10, 'Pass 2/2: Encoding...');

    nowSpy.mockReturnValue(11000);
    progressUI.setPercent(50, 'Pass 2/2: Encoding...');

    expect(els.progressPhase.textContent).toBe('Encoding');
    expect(els.progressEta.textContent).toBe('~10s left');
    nowSpy.mockRestore();
  });

  test('negative percent enters indeterminate pulse state', () => {
    const progressUI = makeProgressUI();
    progressUI.setPercent(-1, 'Encoding GIF (Attempt 1)...');

    expect(els.progressFill.style.transform).toBe('scaleX(1)');
    expect(els.progressFill.style.animation).toBe('pulse 1.5s infinite');
    expect(els.progressPhase.textContent).toBe('Encoding');
    expect(els.progressText.style.display).toBe('none');
    expect(els.progressEta.textContent).toBe('Estimating...');
  });

  test('a finished export shows Done instead of an estimate', () => {
    const progressUI = makeProgressUI();
    progressUI.show();
    progressUI.setPercent(100, 'Pass 2/2: Encoding...');

    expect(els.progressFill.style.transform).toBe('scaleX(1)');
    expect(els.progressText.textContent).toBe('100%');
    expect(els.progressEta.textContent).toBe('Done');
  });

  test('starting a new merge phase resets the previous percent and ETA', () => {
    const progressUI = makeProgressUI();
    progressUI.show();
    progressUI.setPercent(100, 'Pass 2/2: Encoding...');
    progressUI.setPercent(0, 'Merging...');

    expect(els.progressPhase.textContent).toBe('Writing');
    expect(els.progressText.textContent).toBe('0%');
    expect(els.progressFill.style.transform).toBe('scaleX(0)');
    expect(els.progressEta.textContent).toBe('Estimating...');
  });

  test('the merge phase starts its own remaining-time clock', () => {
    const nowSpy = jest.spyOn(Date, 'now');
    nowSpy.mockReturnValue(1000);
    const progressUI = makeProgressUI();
    progressUI.show();
    progressUI.setPercent(10, 'Pass 2/2: Encoding...');
    nowSpy.mockReturnValue(11000);
    progressUI.setPercent(50, 'Pass 2/2: Encoding...');
    expect(els.progressEta.textContent).toBe('~10s left');

    progressUI.setPercent(0, 'Merging...');
    nowSpy.mockReturnValue(12000);
    progressUI.setPercent(25, 'Merging (lossless concat)...');
    expect(els.progressPhase.textContent).toBe('Writing');
    expect(els.progressEta.textContent).toBe('Estimating...');
    nowSpy.mockReturnValue(22000);
    progressUI.setPercent(50, 'Merging (lossless concat)...');
    expect(els.progressEta.textContent).toBe('~10s left');
    nowSpy.mockRestore();
  });

  test('hide() removes the progress cluster', () => {
    const progressUI = makeProgressUI();
    progressUI.show();
    progressUI.hide();

    expect(els.progressContainer.style.display).toBe('none');
    expect(progressUI.isVisible()).toBe(false);
  });
});

describe('progress helpers', () => {
  test('phaseForStatus maps analysis, encoding and writing statuses', () => {
    expect(phaseForStatus('Pass 1/2: Analyzing...')).toBe('Analyzing');
    expect(phaseForStatus('Extracting frames...')).toBe('Analyzing');
    expect(phaseForStatus('Pass 2/2: Encoding...')).toBe('Encoding');
    expect(phaseForStatus('Encoding GIF (Attempt 1)...')).toBe('Encoding');
    expect(phaseForStatus('Trimming clip 1/2...')).toBe('Encoding');
    expect(phaseForStatus('Converting to GIF...')).toBe('Encoding');
    expect(phaseForStatus('Merging (lossless concat)...')).toBe('Writing');
    expect(phaseForStatus('Joining audio...')).toBe('Writing');
    expect(phaseForStatus('Merging...')).toBe('Writing');
  });

  test('estimateRemainingSeconds needs real progress', () => {
    expect(estimateRemainingSeconds(50, 10000)).toBe(10);
    expect(estimateRemainingSeconds(0, 10000)).toBeNull();
    expect(estimateRemainingSeconds(100, 10000)).toBeNull();
  });

  test('formatRemainingTime formats seconds, minutes and hours', () => {
    expect(formatRemainingTime(45)).toBe('~45s left');
    expect(formatRemainingTime(80)).toBe('~1m 20s left');
    expect(formatRemainingTime(720)).toBe('~12m left');
    expect(formatRemainingTime(3720)).toBe('~1h 2m left');
    expect(formatRemainingTime(0)).toBe('');
  });
});

describe('title bar tooltip bubbles', () => {
  let els;

  beforeEach(() => {
    loadAppDom();
    els = getElements();
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  test('hovering a button reveals an animated bubble with its label', () => {
    const bubble = document.getElementById('titlebar-tooltip');
    const helpBtn = document.getElementById('help-btn');
    initTitlebarTooltips(document, { showDelay: 150, hideDelay: 60 });

    helpBtn.dispatchEvent(new window.MouseEvent('mouseenter', { bubbles: true }));
    // Not shown yet: the show delay must elapse first.
    expect(bubble.classList.contains('visible')).toBe(false);
    jest.advanceTimersByTime(150);
    expect(bubble.classList.contains('visible')).toBe(true);
    expect(bubble.textContent).toBe('Keyboard Shortcuts');
    // The bubble is announced as the button's tooltip.
    expect(helpBtn.getAttribute('aria-describedby')).toBe('titlebar-tooltip');

    // Moving away hides it again after the hide delay.
    helpBtn.dispatchEvent(new window.MouseEvent('mouseleave', { bubbles: true }));
    jest.advanceTimersByTime(60);
    expect(bubble.classList.contains('visible')).toBe(false);
    expect(helpBtn.hasAttribute('aria-describedby')).toBe(false);
  });

  test('clicking a button hides its tooltip immediately', () => {
    const bubble = document.getElementById('titlebar-tooltip');
    const settingsBtn = document.getElementById('settings-btn');
    initTitlebarTooltips(document, { showDelay: 0, hideDelay: 60 });

    settingsBtn.dispatchEvent(new window.MouseEvent('mouseenter', { bubbles: true }));
    jest.advanceTimersByTime(0);
    expect(bubble.classList.contains('visible')).toBe(true);
    expect(bubble.textContent).toBe('Settings');

    settingsBtn.click();
    expect(bubble.classList.contains('visible')).toBe(false);
  });

  test('sliding directly from one button to another swaps the label and stays visible', () => {
    const bubble = document.getElementById('titlebar-tooltip');
    const helpBtn = document.getElementById('help-btn');
    const settingsBtn = document.getElementById('settings-btn');
    initTitlebarTooltips(document, { showDelay: 150, hideDelay: 60 });

    // Hover Help and let its tooltip appear.
    helpBtn.dispatchEvent(new window.MouseEvent('mouseenter', { bubbles: true }));
    jest.advanceTimersByTime(150);
    expect(bubble.classList.contains('visible')).toBe(true);
    expect(bubble.textContent).toBe('Keyboard Shortcuts');

    // Move straight to Settings: leaving Help schedules a hide, but entering
    // Settings cancels it: the bubble must swap labels and stay visible.
    helpBtn.dispatchEvent(new window.MouseEvent('mouseleave', { bubbles: true }));
    settingsBtn.dispatchEvent(new window.MouseEvent('mouseenter', { bubbles: true }));
    jest.advanceTimersByTime(150);

    expect(bubble.classList.contains('visible')).toBe(true);
    expect(bubble.textContent).toBe('Settings');
    // The stale aria reference on the previous button is stripped.
    expect(helpBtn.hasAttribute('aria-describedby')).toBe(false);
    expect(settingsBtn.getAttribute('aria-describedby')).toBe('titlebar-tooltip');
  });

  test('a hidden button (warning badge) never shows a tooltip', () => {
    const bubble = document.getElementById('titlebar-tooltip');
    const warningBtn = document.getElementById('titlebar-warning-btn');
    initTitlebarTooltips(document, { showDelay: 0, hideDelay: 60 });

    warningBtn.dispatchEvent(new window.MouseEvent('mouseenter', { bubbles: true }));
    jest.advanceTimersByTime(0);
    expect(bubble.classList.contains('visible')).toBe(false);
  });

  test('merge icon-only transport buttons use data-tooltip and aria-label', () => {
    const ids = [
      'merge-mute-btn',
      'merge-jump-in-btn',
      'merge-set-in-btn',
      'merge-play-btn',
      'merge-set-out-btn',
      'merge-jump-out-btn',
      'merge-loop-btn'
    ];
    ids.forEach((id) => {
      const btn = document.getElementById(id);
      expect(btn).not.toBeNull();
      expect(btn.hasAttribute('title')).toBe(false);
      expect(btn.dataset.tooltip).toBeTruthy();
      expect(btn.getAttribute('aria-label')).toBeTruthy();
    });
  });

  test('transport buttons share the bubble and flip above when there is no room below', () => {
    const bubble = document.getElementById('titlebar-tooltip');
    const trimLoopBtn = document.getElementById('trim-loop-btn');
    const settingsBtn = document.getElementById('settings-btn');
    Object.defineProperty(bubble, 'offsetWidth', { configurable: true, value: 120 });
    Object.defineProperty(bubble, 'offsetHeight', { configurable: true, value: 24 });
    trimLoopBtn.getBoundingClientRect = () => ({
      left: 700, top: 758, right: 730, bottom: 786, width: 30, height: 28
    });
    settingsBtn.getBoundingClientRect = () => ({
      left: 1400, top: 4, right: 1426, bottom: 26, width: 26, height: 22
    });
    initTitlebarTooltips(document, { showDelay: 0, hideDelay: 60 });

    expect(trimLoopBtn.getAttribute('title')).toBeNull();
    expect(trimLoopBtn.dataset.tooltip).toBe('Loop playback (I / O to set range)');
    expect(trimLoopBtn.getAttribute('aria-label')).toBe('Loop playback');

    trimLoopBtn.dispatchEvent(new window.MouseEvent('mouseenter', { bubbles: true }));
    jest.advanceTimersByTime(0);
    expect(bubble.classList.contains('visible')).toBe(true);
    expect(bubble.classList.contains('tooltip-above')).toBe(true);
    expect(bubble.style.top).toBe('728px');
    expect(bubble.textContent).toBe('Loop playback (I / O to set range)');

    // A control with room below uses the normal below placement again.
    trimLoopBtn.dispatchEvent(new window.MouseEvent('mouseleave', { bubbles: true }));
    settingsBtn.dispatchEvent(new window.MouseEvent('mouseenter', { bubbles: true }));
    jest.advanceTimersByTime(0);
    expect(bubble.textContent).toBe('Settings');
    expect(bubble.classList.contains('tooltip-above')).toBe(false);
    expect(bubble.style.top).toBe('32px');
  });
});

describe('warnings UI', () => {
  let els;

  beforeEach(() => {
    loadAppDom();
    els = getElements();
  });

  const makeWarningsUI = () => createWarningsUI({
    button: els.warningBtn,
    modal: els.warningsModal,
    closeBtn: els.closeWarningsBtn,
    content: els.warningsModalContent,
    countEl: els.warningCount
  });

  test('shows the warning badge and renders cards when warnings exist', () => {
    const warningsUI = makeWarningsUI();
    warningsUI.show([
      { id: 'vfr', title: 'VFR detected', body: 'Audio sync issues might occur.' }
    ]);

    expect(els.warningBtn.style.display).toBe('flex');
    expect(els.warningCount.style.display).not.toBe('none');
    expect(els.warningCount.textContent).toBe('1');
    expect(els.warningsModalContent.querySelectorAll('.warning-card')).toHaveLength(1);
    expect(els.warningsModalContent.textContent).toContain('VFR detected');
  });

  test('hides the badge when no warnings remain', () => {
    const warningsUI = makeWarningsUI();
    warningsUI.show([]);

    expect(els.warningBtn.style.display).toBe('none');
    expect(els.warningCount.style.display).toBe('none');
    expect(els.warningsModalContent.innerHTML).toBe('');
  });

  test('converts legacy string warnings into cards', () => {
    const warningsUI = makeWarningsUI();
    warningsUI.show(['Something to note']);

    expect(els.warningsModalContent.querySelectorAll('.warning-card')).toHaveLength(1);
    expect(els.warningsModalContent.textContent).toContain('Something to note');
  });

  test('error warnings render the red severity variant', () => {
    const warningsUI = makeWarningsUI();
    warningsUI.show([{ id: 'error', title: 'Plan failed', body: 'Something broke' }]);

    expect(els.warningsModalContent.querySelectorAll('.warning-card--error')).toHaveLength(1);
    expect(els.warningsModalContent.textContent).toContain('Plan failed');
  });

  test('buildWarningCard with showTitle:false renders body-only (merge sidebar)', () => {
    const card = buildWarningCard('Clips have different formats', { showTitle: false });

    expect(card.className).toBe('warning-card');
    expect(card.querySelector('.warning-card-title')).toBeNull();
    expect(card.querySelector('.warning-card-body').textContent).toBe('Clips have different formats');
  });
});

describe('transport play tooltip', () => {
  test('setPlayState swaps the shared tooltip label and aria-label', () => {
    const container = document.createElement('div');
    container.innerHTML = '<button class="play-btn" data-tooltip="Play (Space)" aria-label="Play"></button>';
    const controlBar = new ControlBar(container, 30, {});
    const playBtn = container.querySelector('.play-btn');

    controlBar.setPlayState(true);
    expect(playBtn.dataset.tooltip).toBe('Pause (Space)');
    expect(playBtn.getAttribute('aria-label')).toBe('Pause');

    controlBar.setPlayState(false);
    expect(playBtn.dataset.tooltip).toBe('Play (Space)');
    expect(playBtn.getAttribute('aria-label')).toBe('Play');
  });

  test('shared play-state helper updates icon, label and null safely', () => {
    const playBtn = document.createElement('button');
    setPlayButtonState(playBtn, true);
    expect(playBtn.dataset.tooltip).toBe('Pause (Space)');
    expect(playBtn.getAttribute('aria-label')).toBe('Pause');
    expect(playBtn.innerHTML).toContain('<svg');

    setPlayButtonState(playBtn, false);
    expect(playBtn.dataset.tooltip).toBe('Play (Space)');
    expect(playBtn.getAttribute('aria-label')).toBe('Play');

    expect(() => setPlayButtonState(null, true)).not.toThrow();
  });
});
