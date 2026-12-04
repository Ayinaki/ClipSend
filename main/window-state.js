/**
 * Window bounds persistence.
 *
 * Remembers the window's position and maximized state across restarts via
 * electron-store. The window is a fixed 1500x800, so size is never restored
 * (an older save may still contain one; it is ignored). A position is dropped
 * (recentered by the OS) when it falls outside every connected display, so an
 * unplugged monitor never strands the window off-screen.
 *
 * The electron store and the screen module are injected for tests (plain
 * Node has neither); the app calls createWindowStateManager() with no args.
 */

function isOnAnyDisplay(bounds, displays) {
  if (!displays || displays.length === 0) return true; // no display info -> trust
  return displays.some((d) => {
    const a = d.workArea;
    // Require a meaningful visible region (not a 1px sliver), so a mostly
    // off-screen restore gets recentered rather than stranded.
    const visibleW = Math.min(bounds.x + bounds.width, a.x + a.width) - Math.max(bounds.x, a.x);
    const visibleH = Math.min(bounds.y + bounds.height, a.y + a.height) - Math.max(bounds.y, a.y);
    return visibleW >= 100 && visibleH >= 50;
  });
}

function createWindowStateManager(store, screen, defaultSize = { width: 1500, height: 800 }) {
  // NOTE: the real store must use a name distinct from the settings store in
  // ipc-handlers.js ('config'). conf rewrites the entire config file from an
  // in-memory snapshot on every set, so two default-named stores would
  // silently clobber each other's keys (saving window state would wipe the
  // user's export settings and vice versa). Tests inject a fake store.
  // The app passes the shared window-state store (main/store.js); tests inject
  // a fake. The lazy require keeps this module loadable in plain Node.
  const stateStore = store || require('./store').getWindowStateStore();

  // Resolved lazily inside load() — never at construction, which runs at
  // module load before the app is ready (the electron screen module is only
  // usable after the ready event; accessing it too early could throw).
  function getScreen() {
    if (screen) return screen;
    try {
      const mod = require('electron');
      return mod && mod.screen ? mod.screen : null;
    } catch (e) {
      return null;
    }
  }

  /** @returns {{ bounds: {x?:number,y?:number,width:number,height:number}, isMaximized: boolean } | null} */
  function load() {
    let saved;
    try {
      saved = stateStore.get('windowState');
    } catch (e) {
      saved = null;
    }
    if (!saved || typeof saved !== 'object') return null;

    const { x, y, isMaximized } = saved;
    // Size is always the fixed window size. Older saves can still carry
    // width/height; restoring them into a non-resizable window only made the
    // stored state disagree with what the user saw.
    const bounds = { x, y, width: defaultSize.width, height: defaultSize.height };
    const screenRef = getScreen();
    if (Number.isFinite(x) && Number.isFinite(y) && screenRef && typeof screenRef.getAllDisplays === 'function') {
      let displays = [];
      try {
        displays = screenRef.getAllDisplays();
      } catch (e) {
        displays = [];
      }
      if (!isOnAnyDisplay(bounds, displays)) {
        // Monitor was disconnected or bounds are otherwise unreachable:
        // let the window manager re-center at the fixed size.
        bounds.x = undefined;
        bounds.y = undefined;
      }
    }
    return { bounds, isMaximized: Boolean(isMaximized) };
  }

  function save(bounds, isMaximized) {
    try {
      // Position + maximized only. Persisting width/height for a non-resizable
      // window only invited stale sizes to disagree with the real fixed size.
      const state = { isMaximized: Boolean(isMaximized) };
      if (Number.isFinite(bounds.x)) state.x = bounds.x;
      if (Number.isFinite(bounds.y)) state.y = bounds.y;
      stateStore.set('windowState', state);
    } catch (e) {
      // A failing write (e.g. disk full) must never break window close.
    }
  }

  return { load, save, isOnAnyDisplay };
}

module.exports = { createWindowStateManager, isOnAnyDisplay };
