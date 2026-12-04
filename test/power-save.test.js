/**
 * Power-save blocker tests.
 *
 * The module is loaded with a fake Electron API so the reference counting and
 * failure paths are visible without an Electron runtime. A second load with
 * no `powerSaveBlocker` proves plain Node is a safe no-op.
 */

describe('export sleep blocker', () => {
  afterEach(() => {
    jest.dontMock('electron');
    jest.resetModules();
  });

  test('is a no-op when Electron has no powerSaveBlocker', () => {
    jest.doMock('electron', () => ({}));
    const power = require('../main/power-save');

    expect(() => power.startExportSleepBlocker()).not.toThrow();
    expect(power.isExportSleepBlockerActive()).toBe(false);
    expect(() => power.stopExportSleepBlocker()).not.toThrow();
    expect(power.isExportSleepBlockerActive()).toBe(false);
  });

  test('holds one blocker across nested starts and stops it on the last release', () => {
    const blocker = {
      start: jest.fn(() => 42),
      stop: jest.fn()
    };
    jest.doMock('electron', () => ({ powerSaveBlocker: blocker }));
    const power = require('../main/power-save');

    power.startExportSleepBlocker();
    power.startExportSleepBlocker();
    expect(blocker.start).toHaveBeenCalledTimes(1);
    expect(blocker.start).toHaveBeenCalledWith('prevent-app-suspension');
    expect(power.isExportSleepBlockerActive()).toBe(true);

    power.stopExportSleepBlocker();
    expect(blocker.stop).not.toHaveBeenCalled();
    power.stopExportSleepBlocker();
    expect(blocker.stop).toHaveBeenCalledTimes(1);
    expect(blocker.stop).toHaveBeenCalledWith(42);
    expect(power.isExportSleepBlockerActive()).toBe(false);

    // A stray stop after the last release must not call Electron again.
    power.stopExportSleepBlocker();
    expect(blocker.stop).toHaveBeenCalledTimes(1);
  });

  test('a throwing start leaves the module inactive and still balances stop', () => {
    const blocker = {
      start: jest.fn(() => { throw new Error('blocker unavailable'); }),
      stop: jest.fn()
    };
    jest.doMock('electron', () => ({ powerSaveBlocker: blocker }));
    const power = require('../main/power-save');

    expect(() => power.startExportSleepBlocker()).not.toThrow();
    expect(power.isExportSleepBlockerActive()).toBe(false);
    expect(() => power.stopExportSleepBlocker()).not.toThrow();
    expect(blocker.stop).not.toHaveBeenCalled();
  });

  test('a throwing stop does not throw and clears the active state', () => {
    const blocker = {
      start: jest.fn(() => 7),
      stop: jest.fn(() => { throw new Error('already gone'); })
    };
    jest.doMock('electron', () => ({ powerSaveBlocker: blocker }));
    const power = require('../main/power-save');

    power.startExportSleepBlocker();
    expect(() => power.stopExportSleepBlocker()).not.toThrow();
    expect(power.isExportSleepBlockerActive()).toBe(false);
  });
});