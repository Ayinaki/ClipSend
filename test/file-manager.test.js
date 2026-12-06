/**
 * File-dialog coverage. The module is thin, but it owns two things users see
 * and tests can pin without Electron: the filter list must match the export
 * extension (the old hardcoded MP4 filter could rename a WebM/GIF/MP3 export),
 * and every dialog must collapse a cancel into null.
 */
jest.mock('electron', () => ({
  dialog: {
    showOpenDialog: jest.fn(),
    showSaveDialog: jest.fn(),
    showMessageBox: jest.fn()
  }
}));

const fs = require('fs');
const os = require('os');
const path = require('path');
const { dialog } = require('electron');
const {
  openFileDialog,
  openMultipleFilesDialog,
  showSaveDialog,
  pickDirectoryDialog,
  openImageDialog
} = require('../main/file-manager');

const ALL_FILES = { name: 'All Files', extensions: ['*'] };

// Real folders for the overwrite cases: the module stats the completed path,
// and a fake C:\ path would test the mock instead of that check.
const createdDirs = [];
function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clipsend-save-dialog-'));
  createdDirs.push(dir);
  return dir;
}

beforeEach(() => {
  jest.clearAllMocks();
});

afterEach(() => {
  // A test that holds the stat open must not leave that spy for the next one.
  jest.restoreAllMocks();
  for (const dir of createdDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('showSaveDialog', () => {
  test.each([
    ['C:\\out\\clip.mp4', { name: 'MP4 Video', extensions: ['mp4'] }],
    ['clip.webm', { name: 'WebM Video', extensions: ['webm'] }],
    ['clip.gif', { name: 'Animated GIF', extensions: ['gif'] }],
    ['clip.mp3', { name: 'MP3 Audio', extensions: ['mp3'] }],
    ['clip.MP4', { name: 'MP4 Video', extensions: ['mp4'] }],
    ['clip.unknown', { name: 'MP4 Video', extensions: ['mp4'] }]
  ])('offers the filter for %s', async (defaultPath, expectedFilter) => {
    dialog.showSaveDialog.mockResolvedValue({ canceled: false, filePath: defaultPath });

    await expect(showSaveDialog(defaultPath)).resolves.toBe(defaultPath);
    expect(dialog.showSaveDialog).toHaveBeenCalledWith({
      title: 'Save Exported File',
      defaultPath,
      filters: [expectedFilter, ALL_FILES]
    });
  });

  test('adds the format extension to a typed name that has none', async () => {
    const dir = tempDir();
    // The dialog was opened for an MP4. A bare typed name must still reach
    // FFmpeg with a suffix, or it has no muxer to pick. Nothing exists at the
    // completed path, so there is nothing to confirm.
    dialog.showSaveDialog.mockResolvedValue({ canceled: false, filePath: path.join(dir, 'final') });
    await expect(showSaveDialog(path.join(dir, 'clip.mp4'))).resolves.toBe(path.join(dir, 'final.mp4'));
    expect(dialog.showMessageBox).not.toHaveBeenCalled();

    // The extension follows the offered filter, not a hardcoded one.
    dialog.showSaveDialog.mockResolvedValue({ canceled: false, filePath: path.join(dir, 'bare') });
    await expect(showSaveDialog(path.join(dir, 'clip.webm'))).resolves.toBe(path.join(dir, 'bare.webm'));
  });

  test('asks before replacing the file the added extension points at, and No keeps it', async () => {
    const dir = tempDir();
    const existing = path.join(dir, 'final.mp4');
    fs.writeFileSync(existing, 'previous export');
    dialog.showSaveDialog
      // The user typed a bare name, so Windows only confirmed `final`.
      .mockResolvedValueOnce({ canceled: false, filePath: path.join(dir, 'final') })
      .mockResolvedValueOnce({ canceled: true, filePath: undefined });
    dialog.showMessageBox.mockResolvedValue({ response: 1 }); // Cancel

    await expect(showSaveDialog(path.join(dir, 'clip.mp4'))).resolves.toBeNull();

    // The confirmation names the full path and defaults to Cancel.
    expect(dialog.showMessageBox).toHaveBeenCalledTimes(1);
    const prompt = dialog.showMessageBox.mock.calls[0][0];
    expect(prompt.detail).toContain(existing);
    expect(prompt.buttons).toEqual(['Replace', 'Cancel']);
    expect(prompt.defaultId).toBe(1);

    // Nothing was replaced at this layer or any other.
    expect(fs.readFileSync(existing, 'utf8')).toBe('previous export');

    // No reopened the dialog at the completed name, so Windows prompts for the
    // file that would actually be written.
    expect(dialog.showSaveDialog).toHaveBeenCalledTimes(2);
    expect(dialog.showSaveDialog.mock.calls[1][0].defaultPath).toBe(existing);
  });

  test('a Yes returns the completed path and nothing is written yet', async () => {
    const dir = tempDir();
    const existing = path.join(dir, 'final.mp4');
    fs.writeFileSync(existing, 'previous export');
    dialog.showSaveDialog.mockResolvedValue({ canceled: false, filePath: path.join(dir, 'final') });
    dialog.showMessageBox.mockResolvedValue({ response: 0 }); // Replace

    await expect(showSaveDialog(path.join(dir, 'clip.mp4'))).resolves.toBe(existing);
    expect(dialog.showMessageBox).toHaveBeenCalledTimes(1);
    expect(dialog.showSaveDialog.mock.calls[0][0].defaultPath).toBe(path.join(dir, 'clip.mp4'));
    // The export promotes its finished sibling over this path; the dialog
    // layer itself must not touch the existing file.
    expect(fs.readFileSync(existing, 'utf8')).toBe('previous export');
  });

  test('a reopened dialog already names the completed file, so Windows confirms it', async () => {
    const dir = tempDir();
    const existing = path.join(dir, 'final.mp4');
    fs.writeFileSync(existing, 'previous export');
    dialog.showSaveDialog
      .mockResolvedValueOnce({ canceled: false, filePath: path.join(dir, 'final') })
      // Second pass: the default already carries .mp4, so this is the exact
      // path Windows asked about when the user pressed Save.
      .mockResolvedValueOnce({ canceled: false, filePath: existing });
    dialog.showMessageBox.mockResolvedValue({ response: 1 }); // No, then retype

    await expect(showSaveDialog(path.join(dir, 'clip.mp4'))).resolves.toBe(existing);
    // One confirmation only: the second path came back confirmed by the OS.
    expect(dialog.showMessageBox).toHaveBeenCalledTimes(1);
    expect(dialog.showSaveDialog.mock.calls[1][0].defaultPath).toBe(existing);
  });

  test('leaves a path that already has an extension alone', async () => {
    dialog.showSaveDialog.mockResolvedValue({ canceled: false, filePath: 'clip.final.mp4' });
    await expect(showSaveDialog('clip.mp4')).resolves.toBe('clip.final.mp4');
  });

  test('treats a trailing dot as no extension', async () => {
    const dir = tempDir();
    dialog.showSaveDialog.mockResolvedValue({ canceled: false, filePath: path.join(dir, 'clip.') });
    await expect(showSaveDialog(path.join(dir, 'clip.gif'))).resolves.toBe(path.join(dir, 'clip.gif'));
    expect(dialog.showMessageBox).not.toHaveBeenCalled();
  });

  test('checks the completed path asynchronously so a slow share cannot block main', async () => {
    const dir = tempDir();
    const completed = path.join(dir, 'final.mp4');
    // Hold the stat open: the old synchronous check would have answered, and
    // the flow moved on, before this promise is released.
    let releaseStat;
    const statSpy = jest.spyOn(fs.promises, 'stat').mockReturnValueOnce(new Promise((resolve) => {
      releaseStat = resolve;
    }));
    const existsSpy = jest.spyOn(fs, 'existsSync');
    dialog.showSaveDialog.mockResolvedValue({ canceled: false, filePath: path.join(dir, 'final') });
    dialog.showMessageBox.mockResolvedValue({ response: 0 }); // Replace

    let settled = false;
    const pending = showSaveDialog(path.join(dir, 'clip.mp4')).then((value) => {
      settled = true;
      return value;
    });

    // Let the dialog promise and the handler run as far as the awaited stat.
    await new Promise((resolve) => setImmediate(resolve));
    expect(statSpy).toHaveBeenCalledWith(completed);
    expect(existsSpy).not.toHaveBeenCalled();
    expect(settled).toBe(false);

    releaseStat({ isFile: () => true });
    await expect(pending).resolves.toBe(completed);
    expect(dialog.showMessageBox).toHaveBeenCalledTimes(1);
  });

  test('returns null when the user cancels', async () => {
    dialog.showSaveDialog.mockResolvedValue({ canceled: true, filePath: undefined });
    await expect(showSaveDialog('clip.mp4')).resolves.toBeNull();
  });

  test('returns null when the dialog reports no path', async () => {
    dialog.showSaveDialog.mockResolvedValue({ canceled: false, filePath: '' });
    await expect(showSaveDialog('clip.mp4')).resolves.toBeNull();
  });
});

describe('open dialogs', () => {
  test('openFileDialog offers video formats and returns the picked file', async () => {
    dialog.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: ['C:\\v\\one.mkv'] });

    await expect(openFileDialog()).resolves.toBe('C:\\v\\one.mkv');
    expect(dialog.showOpenDialog).toHaveBeenCalledWith({
      title: 'Select Video File',
      properties: ['openFile'],
      filters: [
        { name: 'Video Files', extensions: ['mp4', 'mkv', 'mov', 'avi', 'webm'] },
        ALL_FILES
      ]
    });
  });

  test('openMultipleFilesDialog returns every path and nulls on cancel', async () => {
    dialog.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: ['a.mp4', 'b.mp4'] });
    await expect(openMultipleFilesDialog()).resolves.toEqual(['a.mp4', 'b.mp4']);
    expect(dialog.showOpenDialog).toHaveBeenCalledWith(expect.objectContaining({
      title: 'Select Video Files',
      properties: ['openFile', 'multiSelections']
    }));

    dialog.showOpenDialog.mockResolvedValue({ canceled: true, filePaths: [] });
    await expect(openMultipleFilesDialog()).resolves.toBeNull();
  });

  test('pickDirectoryDialog uses the directory picker and nulls on cancel', async () => {
    dialog.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: ['D:\\Exports'] });
    await expect(pickDirectoryDialog()).resolves.toBe('D:\\Exports');
    expect(dialog.showOpenDialog).toHaveBeenCalledWith({
      title: 'Select Default Export Directory',
      properties: ['openDirectory', 'createDirectory']
    });

    dialog.showOpenDialog.mockResolvedValue({ canceled: true, filePaths: [] });
    await expect(pickDirectoryDialog()).resolves.toBeNull();
  });

  test('openImageDialog accepts only the decodable watermark formats', async () => {
    dialog.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: ['C:\\logo.png'] });

    await expect(openImageDialog()).resolves.toBe('C:\\logo.png');
    expect(dialog.showOpenDialog).toHaveBeenCalledWith({
      title: 'Select Watermark Image',
      properties: ['openFile'],
      filters: [
        { name: 'Image Files', extensions: ['png', 'jpg', 'jpeg'] },
        ALL_FILES
      ]
    });

    dialog.showOpenDialog.mockResolvedValue({ canceled: true, filePaths: [] });
    await expect(openImageDialog()).resolves.toBeNull();
  });
});
