/**
 * Store recovery.
 *
 * A corrupt config.json used to reject every read and write, which stopped
 * startup before the window existed. store.js hands the reset to
 * electron-store's `clearInvalidConfig` and falls back to an in-memory store
 * when the store cannot be created at all. Both paths are pinned here.
 *
 * electron-store is pure ESM, so store.js loads it lazily through a small
 * seam (`_internals.setStoreLoader`). That is what lets these tests drive a
 * corrupt file and a locked profile without the real package, and it keeps the
 * assertions about recovery rather than about the test runner.
 */
describe('store recovery', () => {
  /**
   * Stand-in for electron-store. `behavior.corrupt` simulates a file the JSON
   * parser cannot read: conf resets it when clearInvalidConfig is set and
   * throws when it is not. The class records the options it was built with.
   */
  function fakeStoreClass(records, behavior = {}) {
    return class FakeStore {
      constructor(options = {}) {
        records.push(options);
        if (behavior.throwOnConstruct) throw new Error('The config file is locked by another process.');
        if (behavior.corrupt) {
          if (!options.clearInvalidConfig) throw new Error('SyntaxError: Unexpected token in JSON');
          // A reset replaces the unreadable file with the defaults.
          this.data = { ...(options.defaults || {}) };
        } else {
          this.data = { ...(behavior.data || {}), ...(options.defaults || {}) };
        }
        this.isFakeStore = true;
      }

      get(key) {
        if (key === undefined) return { ...this.data };
        return this.data[key];
      }

      set(key, value) {
        if (key && typeof key === 'object') {
          Object.assign(this.data, key);
          return;
        }
        this.data[key] = value;
      }

      get store() {
        return { ...this.data };
      }
    };
  }

  function loadWith(loader) {
    const store = require('../main/store');
    store._internals.setStoreLoader(loader);
    return store;
  }

  beforeEach(() => {
    jest.resetModules();
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('a corrupt config is reset instead of blocking startup', async () => {
    const records = [];
    const FakeStore = fakeStoreClass(records, { corrupt: true });
    const store = loadWith(async () => ({ default: FakeStore }));

    await expect(store.initStores()).resolves.toBeTruthy();

    // Both stores asked for the reset, which is the whole recovery: without
    // the flag the constructor throws and the session runs without persistence.
    expect(records).toHaveLength(2);
    for (const options of records) {
      expect(options.clearInvalidConfig).toBe(true);
    }
    const settings = store.getSettingsStore();
    const windowState = store.getWindowStateStore();
    expect(settings.isFakeStore).toBe(true);
    expect(windowState.isFakeStore).toBe(true);
    expect(console.error).not.toHaveBeenCalled();

    // The reset file starts from the defaults and accepts new writes, so the
    // window that opens next reads a usable settings object.
    expect(settings.get('maxQuality')).toBe(true);
    settings.set('theme', 'dark');
    expect(settings.get('theme')).toBe('dark');
  });

  test('a store that cannot be created at all falls back to memory', async () => {
    const records = [];
    const LockedStore = fakeStoreClass(records, { throwOnConstruct: true });
    const store = loadWith(async () => ({ default: LockedStore }));

    await expect(store.initStores()).resolves.toBeTruthy();
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining('Failed to open the settings store'),
      expect.anything()
    );

    // Usable for the session even though nothing will persist.
    const settings = store.getSettingsStore();
    expect(settings.get('maxQuality')).toBe(true);
    settings.set('maxQuality', false);
    expect(settings.get('maxQuality')).toBe(false);

    const windowState = store.getWindowStateStore();
    windowState.set('windowState', { width: 1500, height: 800, maximized: false });
    expect(windowState.get('windowState')).toEqual({ width: 1500, height: 800, maximized: false });
  });

  test('a loader that cannot even produce the module keeps the app running', async () => {
    const store = loadWith(async () => undefined);

    await expect(store.initStores()).resolves.toBeTruthy();
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining('Failed to load electron-store'),
      expect.anything()
    );
    expect(store.getSettingsStore()).toBeTruthy();
    expect(store.getWindowStateStore()).toBeTruthy();
  });

  test('a non-array recent list is tolerated by the store', async () => {
    const store = loadWith(async () => ({ default: fakeStoreClass([]) }));
    await store.initStores();
    const settings = store.getSettingsStore();

    // A hand-edited config can hand the app anything. The store keeps the
    // value; readRecentList resets a non-array recent list to [] on its next
    // read, which test/ipc-boundary.test.js drives through the real handler.
    expect(() => settings.set('recentFiles', { nope: true })).not.toThrow();
    expect(settings.get('recentFiles')).toEqual({ nope: true });
    settings.set('recentFiles', []);
    expect(settings.get('recentFiles')).toEqual([]);
  });

  test('initStores is safe to await twice and does not create a second pair', async () => {
    const store = loadWith(async () => ({ default: fakeStoreClass([]) }));
    const first = await store.initStores();
    const second = await store.initStores();

    expect(first.settingsStore).toBe(second.settingsStore);
    expect(first.windowStateStore).toBe(second.windowStateStore);
  });

  test('reading a store before initStores fails loudly instead of inventing one', () => {
    const store = require('../main/store');

    expect(() => store.getSettingsStore()).toThrow(/before initStores/);
    expect(() => store.getWindowStateStore()).toThrow(/before initStores/);
  });
});
