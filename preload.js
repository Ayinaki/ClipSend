const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('clipSend', {
  getPathForFile: (file) => webUtils.getPathForFile(file),
  openFile: () => ipcRenderer.invoke('dialog:openFile'),
  openImage: () => ipcRenderer.invoke('dialog:openImage'),
  getRecentFiles: () => ipcRenderer.invoke('recent:list'),
  recordRecentFile: (filePath) => ipcRenderer.invoke('recent:record', filePath),
  removeRecentFile: (filePath) => ipcRenderer.invoke('recent:remove', filePath),
  // Remembers trim/preset/format/speed for a recent file so reopening it
  // resumes where you left off. Only updates an entry already in the list.
  saveRecentState: (filePath, state) => ipcRenderer.invoke('recent:saveState', { filePath, state }),
  clearRecentFiles: () => ipcRenderer.invoke('recent:clear'),
  // Last merge clip list and trims, offered back at startup after a real exit.
  loadMergeSession: () => ipcRenderer.invoke('merge:loadSession'),
  saveMergeSession: (session) => ipcRenderer.invoke('merge:saveSession', session),
  clearMergeSession: () => ipcRenderer.invoke('merge:clearSession'),
  writeTempImage: (base64Png) => ipcRenderer.invoke('util:writeTempImage', base64Png),
  readImage: (filePath) => ipcRenderer.invoke('util:readImage', filePath),
  openSpecificFile: (filePath) => ipcRenderer.invoke('dialog:openSpecificFile', filePath),
  openMultipleFiles: () => ipcRenderer.invoke('dialog:openMultipleFiles'),
  openSpecificMultipleFiles: (filePaths) => ipcRenderer.invoke('dialog:openSpecificMultipleFiles', filePaths),
  // Open With / Send To / second-instance paths from main. The callback gets a
  // batch so a multi-file launch can become one merge in a single step.
  onOpenFiles: (callback) => {
    const listener = (event, paths) => callback(paths);
    ipcRenderer.on('app:openFiles', listener);
    return () => ipcRenderer.removeListener('app:openFiles', listener);
  },
  
  // Export Planner & Execution
  calculatePlan: (args) => ipcRenderer.invoke('export:calculatePlan', args),
  startExport: (args) => ipcRenderer.invoke('export:start', args),
  cancelExport: () => ipcRenderer.invoke('export:cancel'),
  // Native file drag: the renderer prevents its HTML5 drag and asks main to
  // start an OS drag with this exact file, so Discord/Explorer receive a file
  // drop instead of a text path.
  startFileDrag: (filePath) => ipcRenderer.send('export:startDrag', filePath),
  onExportProgress: (callback) => {
    ipcRenderer.on('export:progress', (event, data) => callback(data));
  },

  // Timelapse: one long recording in, one short file out. Main probes the
  // path itself, resolves the destination and runs the encode.
  startTimelapse: (args) => ipcRenderer.invoke('timelapse:start', args),
  cancelTimelapse: () => ipcRenderer.invoke('timelapse:cancel'),
  onTimelapseProgress: (callback) => {
    ipcRenderer.on('timelapse:progress', (event, data) => callback(data));
  },

  // Merge Export
  checkMergeCompat: (filePaths, audioOrdinals) => ipcRenderer.invoke('merge:checkCompat', { filePaths, audioOrdinals }),
  // Forwards the renderer's vars ({name}, {codec}, {res}, {sizeMB}, {format}) so
  // the trim filename template renders for merged multi-segment exports too.
  resolveMergeDestination: (vars) => ipcRenderer.invoke('merge:resolveDestination', vars),
  // Returns a destination main reserved but never exported (cancelled segments)
  // so its empty placeholder does not stay in the user's folder.
  releaseMergeDestination: (outputPath) => ipcRenderer.invoke('merge:releaseDestination', outputPath),
  startMerge: (filePaths, outputPath, trims, options) => ipcRenderer.invoke('merge:export', { filePaths, outputPath, trims, options }),
  cancelMerge: () => ipcRenderer.invoke('merge:cancel'),
  onMergeProgress: (callback) => {
    ipcRenderer.on('merge:progress', (event, data) => callback(data));
  },

  // Window Controls
  minimizeWindow: () => ipcRenderer.invoke('window:minimize'),
  maximizeWindow: () => ipcRenderer.invoke('window:maximize'),
  closeWindow: () => ipcRenderer.invoke('window:close'),
  getVersion: () => ipcRenderer.invoke('app:getVersion'),

  // Settings
  getSetting: (key) => ipcRenderer.invoke('settings:get', key),
  setSetting: (key, value) => ipcRenderer.invoke('settings:set', key, value),
  getAllSettings: () => ipcRenderer.invoke('settings:getAll'),
  pickDirectory: () => ipcRenderer.invoke('dialog:pickDirectory'),
  detectEncoders: () => ipcRenderer.invoke('encoder:detect'),
  showItemInFolder: (filePath) => ipcRenderer.invoke('shell:showItemInFolder', filePath),
  // Removes the exported file the complete panel is showing. Only that one
  // file: main refuses anything that is not a regular file and reports the
  // real reason when Windows will not let go of it.
  deleteExportedFile: (filePath) => ipcRenderer.invoke('export:deleteFile', filePath),
  copyFileToClipboard: (filePath) => ipcRenderer.invoke('clipboard:copyFile', filePath),
  // Fallback for Explorer's CF_HDROP paste, which has no path in renderer File
  // objects. Main reads the Windows file-drop list with PowerShell.
  readClipboardFiles: () => ipcRenderer.invoke('clipboard:readFiles'),
  openExternalUrl: (url) => ipcRenderer.invoke('shell:openExternal', url),

  // Preview Remux
  generatePreviewRemux: (inputPath, audioOrdinal) => ipcRenderer.invoke('preview:remux', { inputPath, audioOrdinal }),
  cleanupPreviewRemux: (tempPath) => ipcRenderer.invoke('preview:cleanup', tempPath),
  cleanupFiles: (filePaths) => ipcRenderer.invoke('util:cleanupFiles', filePaths),
  getTempPath: () => ipcRenderer.invoke('util:getTempPath'),

  // Waveform
  getWaveformData: (filePath, audioIndex, options = {}) => ipcRenderer.invoke('waveform:get', {
    filePath,
    audioIndex,
    scanId: options.scanId,
    durationSec: options.durationSec
  }),

  // Long audio scans report progress and can be aborted from the renderer.
  cancelScan: (scanId) => ipcRenderer.invoke('audio:cancelScan', { scanId }),
  onScanProgress: (callback) => {
    const listener = (_event, data) => {
      if (typeof callback === 'function') callback(data);
    };
    ipcRenderer.on('audio:scanProgress', listener);
    return () => ipcRenderer.removeListener('audio:scanProgress', listener);
  },

  // Tighten: find the leading/trailing silence so the renderer can trim it in
  // one click. Resolves { success, bounds } where bounds is null when there is
  // nothing worth cutting.
  detectSilence: (filePath, audioIndex, clipDuration, range = {}) => ipcRenderer.invoke('trim:detectSilence', {
    filePath,
    audioIndex,
    clipDuration,
    audioStartSec: range.audioStartSec,
    audioDurationSec: range.audioDurationSec,
    threshold: range.threshold,
    minSilenceSec: range.minSilenceSec,
    preset: range.preset,
    adaptive: range.adaptive,
    scanId: range.scanId
  }),

  // Remove Dead Air: finds silent gaps in the current In/Out range and returns
  // the audible spans so the renderer can rebuild the trim as multi-trim
  // segments. The optional range keeps a manual trim from being pulled back in.
  detectDeadAir: (filePath, audioIndex, clipDuration, range = {}) => ipcRenderer.invoke('trim:detectDeadAir', {
    filePath,
    audioIndex,
    clipDuration,
    startSec: range.startSec,
    endSec: range.endSec,
    audioStartSec: range.audioStartSec,
    audioDurationSec: range.audioDurationSec,
    threshold: range.threshold,
    minSilenceSec: range.minSilenceSec,
    paddingSec: range.paddingSec,
    preset: range.preset,
    adaptive: range.adaptive,
    scanId: range.scanId
  }),

  // Support bundle: writes a plain-text diagnostics report and returns its path.
  exportDiagnostics: () => ipcRenderer.invoke('diagnostics:export'),

  // Feedback
  submitFeedback: (payload) => ipcRenderer.invoke('submit-feedback', payload),

  // Auto Updater
  checkForUpdates: () => ipcRenderer.invoke('updater:check'),
  downloadAndInstallUpdate: () => ipcRenderer.invoke('updater:downloadAndInstall'),
  onUpdateAvailable: (callback) => ipcRenderer.on('updater:available', (event, data) => callback(data)),
  onUpdateProgress: (callback) => ipcRenderer.on('updater:progress', (event, data) => callback(data)),
  onUpdateDownloaded: (callback) => ipcRenderer.on('updater:downloaded', (event, data) => callback(data)),
  onUpdateError: (callback) => ipcRenderer.on('updater:error', (event, data) => callback(data)),
  onUpdateInstalledResult: (callback) => ipcRenderer.on('updater:installedResult', (event, data) => callback(data))
});
