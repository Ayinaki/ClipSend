const { app, BrowserWindow, screen, session } = require('electron');
const path = require('path');
const { registerIpcHandlers, cancelActiveExports, hasActiveExports } = require('./ipc-handlers');
const { initUpdater } = require('./updater');
const { createWindowStateManager } = require('./window-state');
const { computeWindowFit, clampWindowPosition, DESIGN_SIZE, WINDOW_MARGIN } = require('./window-fit');
const { createTray } = require('./tray');
const { initStores, getWindowStateStore } = require('./store');
const { filePathsFromArgv, createOpenFileQueue, OPEN_FILE_BATCH_DELAY_MS } = require('./open-file');
const { configureChildRegistry, clearChildRecord, sweepStaleChildren } = require('./child-registry');

// Tray handle + quit flag: closing the window hides to the tray instead of
// quitting (unless the user chose Quit from the tray, which sets isQuitting).
let tray = null;
let isQuitting = false;
// Set once a quit has already started waiting for an in-flight export. The
// app.quit() that follows must pass through this handler instead of waiting
// on itself again.
let quitAfterExportCancel = false;
app.on('before-quit', (event) => {
  isQuitting = true;
  // A quit with nothing encoding must not be delayed. The typeof guards keep
  // an early quit safe if the handler module has not finished loading yet.
  const hasJobs = typeof hasActiveExports === 'function' && hasActiveExports();
  if (!hasJobs || quitAfterExportCancel || typeof cancelActiveExports !== 'function') return;
  // FFmpeg is a separate process: without this, quitting from the tray leaves
  // it writing with no window, and a logoff kills it mid-write. Cancel, give
  // the active handler a moment to run its own cleanup, then quit for real.
  event.preventDefault();
  quitAfterExportCancel = true;
  cancelActiveExports()
    .catch(() => {})
    .finally(() => app.quit());
});
// Windows logoff/shutdown fires 'session-end' before windows close; without
// this, the hide-to-tray close interception could block the shutdown.
app.on('session-end', () => {
  isQuitting = true;
});
// Nothing is running by the time a normal quit gets here (before-quit cancels
// active exports and waits for them), so the record can go. A stale entry is
// only useful after a crash.
app.on('will-quit', () => clearChildRecord());

// Disable OS hardware media key handling so multimedia keys don't trigger video playback
app.commandLine.appendSwitch('disable-features', 'HardwareMediaKeyHandling');

// Identifies the app to Windows for taskbar progress + native notifications.
app.setAppUserModelId('com.clipsend.app');

// One instance only. A second launch would run a second tray and, worse, two
// electron-store writers over one config file (settings, recent files, window
// state), where the last writer silently wins. A second launch just focuses
// the window that is already open.
if (!app.requestSingleInstanceLock()) {
  app.quit();
  // Top-level return works in a CommonJS module: skip all window setup below.
  return;
}

// Paths from a second launch (Open With / Send To) wait in this queue until
// the renderer has loaded; sending earlier would drop the event. The send
// looks up the window lazily so a tray-restored window still receives it.
const openFileQueue = createOpenFileQueue({
  // Explorer can invoke one process per selected file when several files are
  // opened together. A trailing window joins those into one merge batch.
  batchDelayMs: OPEN_FILE_BATCH_DELAY_MS,
  send: (paths) => {
    const win = BrowserWindow.getAllWindows()[0];
    if (!win || win.isDestroyed()) return false;
    win.webContents.send('app:openFiles', paths);
    return true;
  }
});

app.on('second-instance', (event, argv, workingDirectory) => {
  const win = BrowserWindow.getAllWindows()[0];
  if (win) {
    if (!win.isVisible()) win.show();
    if (win.isMinimized()) win.restore();
    win.focus();
  }
  // A path can arrive before the window exists (very early second launch);
  // the queue holds it until did-finish-load.
  const paths = filePathsFromArgv(argv, { cwd: workingDirectory || process.cwd() });
  if (paths.length > 0) openFileQueue.enqueue(paths);
});

// macOS can deliver files through this event; Windows uses argv above. Kept
// small and harmless on Windows so the same handler serves both platforms.
app.on('open-file', (event, filePath) => {
  event.preventDefault();
  if (filePath) openFileQueue.enqueue([filePath]);
});

// Created in whenReady, after initStores(): electron-store 12 is ESM and its
// construction needs a ready app.
let windowState = null;

/**
 * Pick the display a window belongs to. Uses the supplied window rectangle
 * when it has one, otherwise the design size, and falls back to the primary
 * display when there is no usable saved position.
 */
function getDisplayForBounds(bounds) {
  try {
    if (bounds && Number.isFinite(bounds.x) && Number.isFinite(bounds.y)) {
      return screen.getDisplayMatching({
        x: bounds.x,
        y: bounds.y,
        width: Number.isFinite(bounds.width) ? bounds.width : DESIGN_SIZE.width,
        height: Number.isFinite(bounds.height) ? bounds.height : DESIGN_SIZE.height
      });
    }
    return screen.getPrimaryDisplay();
  } catch (e) {
    // Screen is only usable after app ready, and createWindow runs there. If
    // it still fails, fall back to the design size rather than blocking launch.
    return {
      workArea: { x: 0, y: 0, width: DESIGN_SIZE.width, height: DESIGN_SIZE.height },
      workAreaSize: { width: DESIGN_SIZE.width, height: DESIGN_SIZE.height }
    };
  }
}

function createWindow() {
  const saved = windowState.load();
  const savedBounds = saved ? saved.bounds : null;
  const startupDisplay = getDisplayForBounds(savedBounds);
  const initialFit = computeWindowFit(startupDisplay.workAreaSize, DESIGN_SIZE, WINDOW_MARGIN);
  let currentFit = initialFit;
  let currentDisplayId = startupDisplay.id != null ? startupDisplay.id : null;
  let applyingFit = false;
  const initialPosition = clampWindowPosition(savedBounds, initialFit, startupDisplay.workArea);

  const mainWindow = new BrowserWindow({
    // The workbench layout (sidebar + stage + timeline) is designed for a
    // fixed 1500x800 CSS canvas. The window is scaled to fit the current
    // display so that canvas still fits a 1366x768 screen or 150% scaling on
    // 1080p. Position and maximized state persist; the design size does not.
    width: initialFit.width,
    height: initialFit.height,
    ...initialPosition,
    // Frameless windows have no extra chrome, but using the content size makes
    // the relationship between the window pixels and the zoomed CSS viewport
    // explicit (window width / zoom == 1500).
    useContentSize: true,
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    },
    frame: false,
    resizable: false,
    backgroundColor: '#1e1e1e',
    // Multi-size .ico — Windows taskbar/titlebar pick the right size and are
    // less prone to icon-cache staleness than a single PNG.
    icon: path.join(__dirname, '..', 'build', 'icon.ico')
  });

  const applyZoom = () => {
    if (mainWindow.isDestroyed()) return;
    try {
      mainWindow.webContents.setZoomFactor(currentFit.scale);
    } catch (e) {
      // A closing window can lose its webContents between the check and call.
    }
  };

  /**
   * Recompute the fit for the display the window is on. Called at startup,
   * after a monitor move, on display metric changes, and when maximize state
   * changes. Maximized windows keep their OS size; the zoom factor is still
   * matched to the current display so the CSS canvas never shrinks below the
   * 1500x800 design.
   */
  const applyFit = () => {
    // A minimized window reports off-screen bounds on Windows. Defer the fit
    // until it is restored rather than resizing against bogus coordinates.
    if (mainWindow.isDestroyed() || mainWindow.isMinimized() || applyingFit) return;
    const display = getDisplayForBounds(mainWindow.getBounds());
    const next = computeWindowFit(display.workAreaSize, DESIGN_SIZE, WINDOW_MARGIN);
    currentFit = next;
    currentDisplayId = display.id != null ? display.id : currentDisplayId;

    applyingFit = true;
    try {
      if (!mainWindow.isMaximized()) {
        const current = mainWindow.getBounds();
        const position = clampWindowPosition(current, next, display.workArea);
        // Windows can round a DPI-scaled bound by a pixel or two. Only resize
        // for a real mismatch: an exact comparison can trigger a setBounds
        // feedback loop every 250 ms, and each pass shrinks the window a bit.
        const sizeChanged = Math.abs(current.width - next.width) > 2 ||
          Math.abs(current.height - next.height) > 2;
        const positionChanged = Math.abs(current.x - position.x) > 2 ||
          Math.abs(current.y - position.y) > 2;
        if (sizeChanged || positionChanged) {
          mainWindow.setBounds({
            x: position.x,
            y: position.y,
            width: next.width,
            height: next.height
          });
        }
      }
      applyZoom();
    } finally {
      applyingFit = false;
    }
  };

  // Re-fit after the user stops dragging onto another monitor. Movement inside
  // one display cannot change the fit, so it must not schedule a resize; that
  // keeps an ordinary drag from fighting Windows' own DPI adjustment.
  let fitTimer = null;
  const scheduleFit = () => {
    // Keep maximized windows in the flow: Windows can move a maximized window
    // to another DPI display with only a move event, and the zoom still needs
    // to follow even though applyFit will not resize a maximized window.
    if (mainWindow.isMinimized() || applyingFit) return;
    clearTimeout(fitTimer);
    const bounds = mainWindow.getBounds();
    const display = getDisplayForBounds(bounds);
    const clamped = clampWindowPosition(bounds, currentFit, display.workArea);
    const offScreen = Math.abs(bounds.x - clamped.x) > 2 || Math.abs(bounds.y - clamped.y) > 2;
    const sameDisplay = display.id != null && currentDisplayId != null && display.id === currentDisplayId;
    if (sameDisplay && !offScreen) return;
    fitTimer = setTimeout(applyFit, 250);
  };

  mainWindow.on('maximize', applyFit);
  mainWindow.on('unmaximize', applyFit);
  mainWindow.on('restore', applyFit);
  mainWindow.on('move', scheduleFit);
  screen.on('display-metrics-changed', applyFit);
  screen.on('display-added', applyFit);
  screen.on('display-removed', applyFit);

  if (saved && saved.isMaximized) mainWindow.maximize();
  applyZoom();
  mainWindow.webContents.on('did-finish-load', () => {
    applyFit();
    openFileQueue.setReady(true);
  });

  // The window hosts one local document. Nothing in it should open a second
  // window or navigate away from the app: external links go through
  // shell:openExternal, and a stray window.open (release notes, feedback)
  // would otherwise spawn a chrome-less Electron window with no way back.
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', (event) => event.preventDefault());

  // A new document starts with the gate closed. The queue flushes once the
  // renderer has registered its app:openFiles listener in did-finish-load.
  openFileQueue.setReady(false);
  mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  initUpdater(mainWindow);

  // Persist window position across restarts. The window is scaled to the
  // current display, so only x/y (and the maximized flag) are stored; size
  // state would go stale after a monitor or scaling change. Debounced on move
  // so a drag settles before we write, and captured once more on close.
  let persistTimer = null;
  const persist = () => {
    if (mainWindow.isDestroyed()) return;
    // getNormalBounds always returns the window's normal (restored) bounds —
    // even while maximized or minimized (a minimized Windows window reports
    // off-screen coordinates from getBounds, which would be persisted).
    const b = mainWindow.getNormalBounds();
    windowState.save({ x: b.x, y: b.y }, mainWindow.isMaximized());
  };
  const schedulePersist = () => {
    clearTimeout(persistTimer);
    persistTimer = setTimeout(persist, 400);
  };
  mainWindow.on('move', schedulePersist);
  mainWindow.on('close', (e) => {
    clearTimeout(persistTimer);
    clearTimeout(fitTimer);
    persist();
    // With the tray available, closing the window hides it so exports keep
    // running and the app stays one click away. Quit from the tray (or
    // Windows shutdown) bypasses this and closes for real.
    if (!isQuitting && tray) {
      e.preventDefault();
      mainWindow.hide();
    }
  });

  mainWindow.on('closed', () => {
    clearTimeout(fitTimer);
    screen.removeListener('display-metrics-changed', applyFit);
    screen.removeListener('display-added', applyFit);
    screen.removeListener('display-removed', applyFit);
  });

  // Open DevTools for M0 to easily inspect things
  // mainWindow.webContents.openDevTools();
}

app.whenReady().then(async () => {
  // A hard kill of this process leaves its FFmpeg or Gifski running with no
  // parent, still writing to a temp sibling nothing will promote. The previous
  // session's record names those children, so reap the ones it can still
  // identify before anything can spawn a new one. A clean exit deletes the
  // record, which makes the usual launch a single missing-file check.
  try {
    configureChildRegistry({ filePath: path.join(app.getPath('userData'), 'active-children.json') });
  } catch (e) {
    // No userData path: exports still run, they just cannot be reaped later.
  }
  await sweepStaleChildren().catch((error) => {
    console.error('Could not check for leftover export processes:', error);
  });
  // A store that cannot be opened must not leave the user with no window.
  // initStores already falls back to in-memory storage, and this catch covers
  // anything unexpected on the way there (an import error, a locked profile).
  try {
    await initStores();
  } catch (error) {
    console.error('Failed to initialize settings; continuing with defaults.', error);
  }
  // The renderer needs no browser permissions: no camera, microphone,
  // geolocation, notifications or clipboard reads. Electron grants every
  // request when no handler is installed, so deny them all explicitly. This
  // is the second line of defence behind the sandbox and the IPC allowlists.
  try {
    session.defaultSession.setPermissionRequestHandler((webContents, permission, callback) => callback(false));
    session.defaultSession.setPermissionCheckHandler(() => false);
  } catch (e) {
    // A session without permission hooks must not stop the window opening.
  }
  windowState = createWindowStateManager(getWindowStateStore());
  await registerIpcHandlers();
  createWindow();
  // A launch such as `ClipSend.exe "C:\\clip.mp4"` (Open With / Send To)
  // carries the file in argv. Queue it after the window starts loading so the
  // renderer receives it once its listener exists.
  const initialPaths = filePathsFromArgv(process.argv);
  if (initialPaths.length > 0) openFileQueue.enqueue(initialPaths);
  tray = createTray(() => BrowserWindow.getAllWindows()[0] || null);

  app.on('activate', function () {
    // With hide-to-tray, a hidden window must be restored on dock click
    // (macOS) rather than recreated.
    const win = BrowserWindow.getAllWindows()[0];
    if (win) {
      if (!win.isVisible()) win.show();
      win.focus();
    } else {
      createWindow();
    }
  });
});

app.on('window-all-closed', function () {
  if (process.platform !== 'darwin') app.quit();
});
