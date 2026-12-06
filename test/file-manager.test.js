/**
 * File-dialog coverage. The module is thin, but it owns two things users see
 * and tests can pin without Electron: the filter list must match the export
 * extension (the old hardcoded MP4 filter could rename a WebM/GIF/MP3 export),
 * and every dialog must collapse a cancel into null.
 */
jest.mock('electron', () => ({
  dialog: {
    showOpenDialog: jest.fn(),
    showSaveDialog: jest.fn()
  }
}));

const { dialog } = require('electron');
const {
  openFileDialog,
  openMultipleFilesDialog,
  showSaveDialog,
  pickDirectoryDialog,
  openImageDialog
} = require('../main/file-manager');

const ALL_FILES = { name: 'All Files', extensions: ['*'] };

beforeEach(() => {
  jest.clearAllMocks();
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
    // The dialog was opened for an MP4. A bare typed name must still reach
    // FFmpeg with a suffix, or it has no muxer to pick.
    dialog.showSaveDialog.mockResolvedValue({ canceled: false, filePath: 'C:\\out\\final' });
    await expect(showSaveDialog('clip.mp4')).resolves.toBe('C:\\out\\final.mp4');

    // The extension follows the offered filter, not a hardcoded one.
    dialog.showSaveDialog.mockResolvedValue({ canceled: false, filePath: 'final' });
    await expect(showSaveDialog('clip.webm')).resolves.toBe('final.webm');
  });

  test('leaves a path that already has an extension alone', async () => {
    dialog.showSaveDialog.mockResolvedValue({ canceled: false, filePath: 'clip.final.mp4' });
    await expect(showSaveDialog('clip.mp4')).resolves.toBe('clip.final.mp4');
  });

  test('treats a trailing dot as no extension', async () => {
    dialog.showSaveDialog.mockResolvedValue({ canceled: false, filePath: 'C:\\out\\clip.' });
    await expect(showSaveDialog('clip.gif')).resolves.toBe('C:\\out\\clip.gif');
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
