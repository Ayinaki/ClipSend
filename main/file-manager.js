const { dialog } = require('electron');
const path = require('path');
const fs = require('fs');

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

/**
 * Put the offered filter's extension back on a typed name that has none. A
 * trailing dot counts as no extension: `clip.` is not a muxer hint either.
 * FFmpeg picks the muxer from the suffix, so without this the export fails
 * with "Unable to find a suitable output format" after the whole encode.
 */
function completeExtension(filePath, filter) {
  const ext = path.extname(filePath);
  if (ext && ext !== '.') return filePath;
  return `${filePath.replace(/\.$/, '')}.${filter.extensions[0]}`;
}

/**
 * Whether something already exists at this path. Awaited on purpose: the
 * dialog flow runs on the Electron main thread, and a synchronous check of a
 * sleeping drive or a slow network share would stall window actions and every
 * IPC call until it returns. ENOENT is the only answer that means "nothing
 * there"; anything else is a real error and is left to the caller.
 */
async function pathExists(filePath) {
  try {
    await fs.promises.stat(filePath);
    return true;
  } catch (error) {
    if (error && error.code === 'ENOENT') return false;
    throw error;
  }
}

/**
 * Ask before replacing a file the save dialog never showed the user. Windows
 * only confirms the exact path typed into the dialog, so adding `.mp4` to a
 * bare `final` can land on an existing `final.mp4` with no prompt at all.
 * Returns true only when the user chose Replace.
 */
async function confirmReplace(filePath) {
  const ext = path.extname(filePath).slice(1);
  const { response } = await dialog.showMessageBox({
    type: 'warning',
    buttons: ['Replace', 'Cancel'],
    // Cancel is the default: a stray Enter must not replace a file.
    defaultId: 1,
    cancelId: 1,
    noLink: true,
    title: 'Replace existing file?',
    message: `${path.basename(filePath)} already exists.`,
    detail: `${filePath}\n\nClipSend added the .${ext} extension after the name was typed, ` +
      'so Windows never asked about this file. Replace it?'
  });
  return response === 0;
}

async function showSaveDialog(defaultPath) {
  const filter = saveFilterFor(defaultPath);
  const open = (startPath) => dialog.showSaveDialog({
    title: 'Save Exported File',
    defaultPath: startPath,
    filters: [filter, { name: 'All Files', extensions: ['*'] }]
  });

  let { canceled, filePath } = await open(defaultPath);
  while (!canceled && filePath) {
    const completed = completeExtension(filePath, filter);
    // A path the dialog returned unchanged was already confirmed by Windows;
    // a completed one needs its own check when something is already there.
    if (completed === filePath || !(await pathExists(completed))) return completed;
    if (await confirmReplace(completed)) return completed;
    // "No" is not a cancel: reopen at the completed name so the OS overwrite
    // prompt covers the file that will actually be written. Looping is fine,
    // each pass is a deliberate choice by the user.
    ({ canceled, filePath } = await open(completed));
  }
  return null;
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
