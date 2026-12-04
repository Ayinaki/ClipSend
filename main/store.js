/**
 * One async entry point for electron-store.
 *
 * electron-store 12 is pure ESM while the main process is CommonJS, and a
 * dynamic `import()` is the supported bridge. Both stores are created here,
 * once, after Electron is ready (the package reads app paths at construction).
 * Every other module keeps its existing synchronous `get`/`set` usage through
 * the getters; nothing creates a second store with the same name, which is the
 * clobbering trap documented in window-state.js.
 */

let settingsStore = null;
let windowStateStore = null;

/** Create both stores. Idempotent; safe to await from more than one place. */
async function initStores() {
  if (settingsStore && windowStateStore) {
    return { settingsStore, windowStateStore };
  }

  const { default: Store } = await import('electron-store');
  settingsStore = new Store({
    defaults: {
      maxQuality: true
    }
  });
  windowStateStore = new Store({
    name: 'window-state',
    defaults: { windowState: null }
  });

  return { settingsStore, windowStateStore };
}

function getSettingsStore() {
  if (!settingsStore) throw new Error('Settings store read before initStores().');
  return settingsStore;
}

function getWindowStateStore() {
  if (!windowStateStore) throw new Error('Window-state store read before initStores().');
  return windowStateStore;
}

module.exports = { initStores, getSettingsStore, getWindowStateStore };
