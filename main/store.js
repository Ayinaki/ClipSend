/**
 * One async entry point for electron-store.
 *
 * electron-store 12 is pure ESM while the main process is CommonJS, and a
 * dynamic `import()` is the supported bridge. Both stores are created here,
 * once, after Electron is ready (the package reads app paths at construction).
 * Every other module keeps its existing synchronous `get`/`set` usage through
 * the getters; nothing creates a second store with the same name, which is the
 * clobbering trap documented in window-state.js.
 *
 * A corrupt config.json used to reject every read and write, which stopped
 * startup before the window existed: double-clicking the app did nothing and
 * the process held the single-instance lock. clearInvalidConfig resets a file
 * the parser cannot read, and the in-memory fallback keeps the window usable
 * for the session if the file itself cannot be created at all (permissions,
 * a full disk, a locked profile). Settings just do not persist in that case.
 */

let settingsStore = null;
let windowStateStore = null;

// electron-store is pure ESM, and Jest's CJS loader cannot import it at all.
// This indirection is the one seam the tests need to drive the corrupt/locked
// paths; the app always uses the real import.
let loadElectronStore = () => import('electron-store');

/** Test-only seam: replace the electron-store loader. */
function setStoreLoader(loader) {
  loadElectronStore = loader;
}

const SETTINGS_DEFAULTS = Object.freeze({ maxQuality: true });
const WINDOW_STATE_DEFAULTS = Object.freeze({ windowState: null });

/**
 * Minimal electron-store surface for the degraded path. `get()` with no key
 * returns the whole object, matching conf, because diagnostics and the
 * settings screen read it that way.
 */
function createMemoryStore(defaults = {}) {
  const data = new Map(Object.entries(defaults));
  return {
    get(key) {
      if (key === undefined) return Object.fromEntries(data);
      return data.get(key);
    },
    set(key, value) {
      if (key && typeof key === 'object') {
        for (const [k, v] of Object.entries(key)) data.set(k, v);
        return;
      }
      data.set(key, value);
    },
    delete(key) {
      data.delete(key);
    },
    clear() {
      data.clear();
    },
    get store() {
      return Object.fromEntries(data);
    }
  };
}

/** Create both stores. Idempotent; safe to await from more than one place. */
async function initStores() {
  if (settingsStore && windowStateStore) {
    return { settingsStore, windowStateStore };
  }

  let Store = null;
  try {
    ({ default: Store } = await loadElectronStore());
  } catch (error) {
    // The module itself is missing or failed to load. Keep the app running
    // with defaults rather than leaving the user with no window.
    console.error('Failed to load electron-store; using in-memory settings.', error);
  }

  if (Store) {
    try {
      settingsStore = new Store({
        clearInvalidConfig: true,
        defaults: { ...SETTINGS_DEFAULTS }
      });
    } catch (error) {
      console.error('Failed to open the settings store; using in-memory settings.', error);
    }
    try {
      windowStateStore = new Store({
        name: 'window-state',
        clearInvalidConfig: true,
        defaults: { ...WINDOW_STATE_DEFAULTS }
      });
    } catch (error) {
      console.error('Failed to open the window-state store; using in-memory state.', error);
    }
  }

  // Either construction can fail independently; fill whichever one is null.
  if (!settingsStore) settingsStore = createMemoryStore(SETTINGS_DEFAULTS);
  if (!windowStateStore) windowStateStore = createMemoryStore(WINDOW_STATE_DEFAULTS);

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

module.exports = {
  initStores,
  getSettingsStore,
  getWindowStateStore,
  _internals: { setStoreLoader }
};
