import { buildUpdateModalView } from '../../renderer/update-view.js';

describe('buildUpdateModalView', () => {
  test('an available update keeps its notes and install actions', () => {
    const view = buildUpdateModalView({
      update: {
        version: '2.5.1',
        currentVersion: '2.5.0',
        releaseNotes: '<h2>Fixes</h2><p>Details</p>'
      }
    });

    expect(view).toMatchObject({
      mode: 'available',
      title: 'Update Available',
      showReleaseNotes: true,
      releaseNotes: '<h2>Fixes</h2><p>Details</p>',
      showProgress: false,
      primaryLabel: 'Download & Install',
      secondaryLabel: 'Later'
    });
    expect(view.versionInfo).toContain('2.5.1');
    expect(view.versionInfo).toContain('2.5.0');
  });

  test('a successful install reports the new version without an install offer', () => {
    const view = buildUpdateModalView({
      installedResult: { success: true, version: '2.5.0', currentVersion: '2.5.0' }
    });

    expect(view).toMatchObject({
      mode: 'installed',
      title: 'Update Installed',
      versionInfo: 'ClipSend is now on version 2.5.0.',
      showReleaseNotes: false,
      showProgress: true,
      progressStatus: 'Update 2.5.0 installed successfully.',
      progressPercent: '100%',
      progressFill: 1,
      progressTone: 'success',
      primaryLabel: null,
      secondaryLabel: 'Close'
    });
  });

  test('a failed attempt reports the old version and hides the install action', () => {
    const view = buildUpdateModalView({
      installedResult: { success: false, version: '2.5.1', currentVersion: '2.5.0' }
    });

    expect(view).toMatchObject({
      mode: 'failed',
      title: 'Update Not Applied',
      versionInfo: 'Update 2.5.1 did not install. ClipSend is still on version 2.5.0.',
      showReleaseNotes: false,
      primaryLabel: 'Check Again',
      secondaryLabel: 'Close',
      progressTone: 'error',
      progressFill: 0
    });
    expect(view.progressStatus).toContain('updater.log');
  });

  test('returns no view when there is no update or install result', () => {
    expect(buildUpdateModalView()).toBeNull();
    expect(buildUpdateModalView({})).toBeNull();
  });
});
