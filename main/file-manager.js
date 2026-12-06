const { dialog } = require('electron');
const path = require('path');

/**
 * Save-dialog filters per export container.
 *
 * The dialog used to offer only "MP4 Video", whatever format was being
 * exported. The default name carries the real extension (.webm/.gif/.mp3), but
 * a user who clears it and types a bare name got the filtered extension
 * appended — .mp4 — so a WebM or GIF export could be saved under a name that
 * lied about the file, and the format picker could not be reached from the
 * dialog at all.
 */
const SAVE_FILTERS = {
  mp4: { name: 'MP4 Video', extensions: ['mp4'] },
  webm: { name: 'WebM Video', extensions: ['webm'] },
  gif: { name: 'Animated GIF', extensions: ['gif'] },
  mp3: { name: 'MP3 Audio', extensions: ['mp3'] }
};

/** Filter matching the extension of the default name (MP4 when unknown). */
function saveFilterFor(defaultPath) {
  const ext = path.extname(String(defaultPath || '')).slice(1).toLowerCase();
  return SAVE_FILTERS[ext] || SAVE_FILTERS.mp4;
}

async function openFileDialog() {
  const { canceled, filePaths } = await dialog.showOpenDialog({
    title: 'Select Video File',
    properties: ['openFile'],
    filters: [
      { name: 'Video Files', extensions: ['mp4', 'mkv', 'mov', 'avi', 'webm'] },
      { name: 'All Files', extensions: ['*'] }
    ]
  });

  if (canceled || filePaths.length === 0) {
    return null;
  }

  return filePaths[0];
}

async function openMultipleFilesDialog() {
  const { canceled, filePaths } = await dialog.showOpenDialog({
    title: 'Select Video Files',
    properties: ['openFile', 'multiSelections'],
    filters: [
      { name: 'Video Files', extensions: ['mp4', 'mkv', 'mov', 'avi', 'webm'] },
      { name: 'All Files', extensions: ['*'] }
    ]
  });

  if (canceled || filePaths.length === 0) {
    return null;
  }

  return filePaths;
}

async function showSaveDialog(defaultPath) {
  const filter = saveFilterFor(defaultPath);
  const { canceled, filePath } = await dialog.showSaveDialog({
    title: 'Save Exported File',
    defaultPath: defaultPath,
    filters: [filter, { name: 'All Files', extensions: ['*'] }]
  });

  if (canceled || !filePath) {
    return null;
  }
  // A user who clears the name and types a bare one leaves the dialog with no
  // extension. FFmpeg picks the muxer from the suffix, so the export then fails
  // with "Unable to find a suitable output format" after the whole encode.
  // The filter that was offered names the container, so put its extension back.
  // A trailing dot counts as no extension: `clip.` is not a muxer hint either.
  const ext = path.extname(filePath);
  if (ext && ext !== '.') return filePath;
  return `${filePath.replace(/\.$/, '')}.${filter.extensions[0]}`;
}

async function pickDirectoryDialog() {
  const { canceled, filePaths } = await dialog.showOpenDialog({
    title: 'Select Default Export Directory',
    properties: ['openDirectory', 'createDirectory']
  });
  if (canceled || filePaths.length === 0) return null;
  return filePaths[0];
}

/**
 * Pick a watermark image. Kept to the formats the slim FFmpeg decodes (PNG
 * with alpha is the intended case; JPEG works too, without transparency).
 */
async function openImageDialog() {
  const { canceled, filePaths } = await dialog.showOpenDialog({
    title: 'Select Watermark Image',
    properties: ['openFile'],
    filters: [
      { name: 'Image Files', extensions: ['png', 'jpg', 'jpeg'] },
      { name: 'All Files', extensions: ['*'] }
    ]
  });

  if (canceled || filePaths.length === 0) {
    return null;
  }

  return filePaths[0];
}

module.exports = {
  openFileDialog,
  openMultipleFilesDialog,
  showSaveDialog,
  pickDirectoryDialog,
  openImageDialog
};
