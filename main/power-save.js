/**
 * Keep Windows awake while an export is running.
 *
 * A long merge or 4K encode can outlive the display timeout. Without a power
 * blocker, Windows may suspend the app and leave a half-written export. The
 * blocker is reference-counted because the renderer can start another job as
 * soon as one finishes, and because a merge can internally run a retry pass.
 *
 * Electron is required lazily so this module can be unit-tested in plain Node,
 * where `powerSaveBlocker` does not exist. Every path is a no-op rather than an
 * error: an unavailable blocker must never fail an export.
 */

let holdCount = 0;
let blockerId = null;

function getPowerSaveBlocker() {
  try {
    const electron = require('electron');
    return electron && electron.powerSaveBlocker ? electron.powerSaveBlocker : null;
  } catch (e) {
    return null;
  }
}

/**
 * Prevent app suspension until the matching stop call. Calls nest safely.
 * A failed start still leaves the reference count balanced, so a later stop
 * cannot leave the blocker stuck on.
 */
function startExportSleepBlocker() {
  holdCount += 1;
  if (holdCount > 1 || blockerId != null) return;

  try {
    const blocker = getPowerSaveBlocker();
    if (!blocker || typeof blocker.start !== 'function') return;
    blockerId = blocker.start('prevent-app-suspension');
  } catch (e) {
    blockerId = null;
  }
}

/** Release one hold; the last one stops the underlying blocker. */
function stopExportSleepBlocker() {
  if (holdCount === 0) return;
  holdCount -= 1;
  if (holdCount > 0 || blockerId == null) return;

  try {
    const blocker = getPowerSaveBlocker();
    if (blocker && typeof blocker.stop === 'function') blocker.stop(blockerId);
  } catch (e) {
    // A failing stop must not break the export result or app shutdown.
  } finally {
    blockerId = null;
  }
}

/** True while this process holds an active OS sleep blocker. */
function isExportSleepBlockerActive() {
  return blockerId != null;
}

module.exports = {
  startExportSleepBlocker,
  stopExportSleepBlocker,
  isExportSleepBlockerActive
};