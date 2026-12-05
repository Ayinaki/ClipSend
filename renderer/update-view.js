// View state for the auto-update modal. The same modal reports three very
// different things: an offer to install a newer release, a successful install
// after the app restarts, and a failed install attempt. Keeping the wording and
// which controls belong to each state here stops a startup result from falling
// through to the available-update layout with an empty notes pane and a dead
// Download & Install button.

function versionLabel(value) {
  const version = value == null ? '' : String(value).trim();
  return version || '';
}

/**
 * @param {object} input
 * @param {object|null} [input.update] - payload from updater:available
 * @param {object|null} [input.installedResult] - payload from updater:installedResult
 * @returns {object|null} null when there is no state to show
 */
export function buildUpdateModalView({ update = null, installedResult = null } = {}) {
  if (installedResult) {
    const version = versionLabel(installedResult.version);
    const currentVersion = versionLabel(installedResult.currentVersion);

    if (installedResult.success === true) {
      return {
        mode: 'installed',
        title: 'Update Installed',
        versionInfo: version
          ? `ClipSend is now on version ${version}.`
          : 'ClipSend finished installing the update.',
        showReleaseNotes: false,
        showProgress: true,
        progressStatus: version
          ? `Update ${version} installed successfully.`
          : 'Update installed successfully.',
        progressPercent: '100%',
        progressFill: 1,
        progressTone: 'success',
        primaryLabel: null,
        secondaryLabel: 'Close'
      };
    }

    const target = version ? `Update ${version}` : 'The last update';
    return {
      mode: 'failed',
      title: 'Update Not Applied',
      versionInfo: currentVersion
        ? `${target} did not install. ClipSend is still on version ${currentVersion}.`
        : `${target} did not install.`,
      showReleaseNotes: false,
      showProgress: true,
      progressStatus: 'The installer did not apply on the last attempt. Check updater.log for details.',
      progressPercent: '0%',
      progressFill: 0,
      progressTone: 'error',
      primaryLabel: 'Check Again',
      secondaryLabel: 'Close'
    };
  }

  if (update) {
    const version = versionLabel(update.version);
    const currentVersion = versionLabel(update.currentVersion);
    const offered = version ? ` (${version})` : '';
    const current = currentVersion ? ` Current version is ${currentVersion}.` : '';
    return {
      mode: 'available',
      title: 'Update Available',
      versionInfo: `A new version of ClipSend${offered} is available.${current}`,
      showReleaseNotes: true,
      releaseNotes: update.releaseNotes || '',
      showProgress: false,
      progressStatus: 'Downloading update...',
      progressPercent: '0%',
      progressFill: 0,
      progressTone: 'neutral',
      primaryLabel: 'Download & Install',
      secondaryLabel: 'Later'
    };
  }

  return null;
}
