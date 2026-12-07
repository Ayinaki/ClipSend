const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const { promoteFileSync, attachFinishedFile } = require('./output-path');
const { detectAvailableDecoders, assertCodecsDecodable } = require('./probe-service');
const { recordChild, forgetChild } = require('./child-registry');

let ffmpegPath = path.join(__dirname, '..', 'bin', 'ffmpeg.exe');
let gifskiPath = path.join(__dirname, '..', 'bin', 'gifski.exe');
if (ffmpegPath.includes('app.asar')) {
  ffmpegPath = ffmpegPath.replace('app.asar', 'app.asar.unpacked');
  gifskiPath = gifskiPath.replace('app.asar', 'app.asar.unpacked');
}

/**
 * GifExporter — orchestrates FFmpeg y4m extraction and Gifski iterative encoding.
 */
class GifExporter {
  constructor() {
    this.currentProcess = null;
    this.cancelled = false;
    this.shuttingDown = false;
  }

  cancel() {
    this.cancelled = true;
    if (this.currentProcess) {
      try {
        this.currentProcess.kill('SIGKILL');
      } catch (e) {}
      this.currentProcess = null;
    }
  }

  /**
   * App quit: block any export that has not reached its first spawn yet, then
   * cancel the one that is running. A plain cancel is cleared at the start of
   * runEncode, so a handler resuming from a dialog would otherwise start FFmpeg
   * after the app had already begun quitting.
   */
  shutdown() {
    this.shuttingDown = true;
    this.cancel();
  }

  /**
   * Extacts y4m and iteratively runs gifski
   */
  async runEncode(plan, outputPath, onProgress) {
    if (this.shuttingDown) throw new Error('Export cancelled by user');
    this.cancelled = false;

    // Frame extraction decodes the source video. Refuse an unsupported codec
    // before spending a single FFmpeg process on it.
    if (plan.sourceVideoCodec) {
      const availableDecoders = await detectAvailableDecoders();
      assertCodecsDecodable({ video: plan.sourceVideoCodec }, availableDecoders);
      if (this.cancelled) throw new Error('Export cancelled by user');
    }

    const { clipDuration, singlePassArgs, targetSizeMB } = plan;

    // A size cap exists only when the user picked a size preset. Auto (Best
    // Quality) sends no target, and the old `targetSizeMB || 10` fallback made
    // the descension loop quietly downgrade a best-quality GIF toward a 10 MB
    // cap nobody chose. null means uncapped: one encode at best settings.
    const targetBytes = Number(targetSizeMB) > 0
      ? targetSizeMB * 1024 * 1024 * 0.95 // 5% safety margin
      : null;

    // 1. Run FFmpeg to extract Y4M. Both temp names carry a per-run id so a
    // half-written file can never collide with something the user already has
    // in the export folder (or with another ClipSend run).
    const runId = `${process.pid}-${Date.now()}-${Math.floor(Math.random() * 10000)}`;
    const y4mPath = `${outputPath}.clipsend-gif-${runId}.y4m`;
    // Descension-loop state, declared here so the finally block below can
    // remove whichever attempt file happens to be in flight. A completed
    // attempt is kept when its size check or final rename fails.
    let attemptOutputPath = null;
    let keepAttempt = false;
    let finalSize = 0;

    // Every failure before a complete attempt removes the raw Y4M and the
    // attempt file. The extraction pipe is usually larger than the GIF itself,
    // so leaking it on failure used to leave hundreds of megabytes in the
    // export folder until the next startup sweep (which only covers %TEMP%,
    // not a user-chosen destination). A completed attempt is different.
    try {
      if (onProgress) onProgress(0, 'Extracting frames...');

      // Add output path to singlePassArgs (which was built by export-planner)
      const extractArgs = [...singlePassArgs, '-y', y4mPath];

      await this._runFfmpeg(extractArgs, clipDuration, (pct) => {
        if (onProgress) onProgress(pct * 0.3, 'Extracting frames...');
      });

      if (this.cancelled) {
        throw new Error('Export cancelled by user');
      }

      // 2. Descension Loop for Gifski
      let fps = 30;
      let quality = 90;
      let scale = 1.0;

      let attempt = 1;

      while (attempt <= 8) {
        if (this.cancelled) break;
        if (onProgress) onProgress(-attempt, `Encoding GIF (Attempt ${attempt})...`);

        attemptOutputPath = `${outputPath}.clipsend-gif-${runId}.attempt${attempt}.gif`;

        // Calculate scaled dimensions
        const targetWidth = Math.max(320, Math.round(plan.width * scale));

        const gifskiArgs = [
          '-o', attemptOutputPath,
          '-r', fps.toString(),
          '-Q', quality.toString(),
          '-W', targetWidth.toString(),
          y4mPath
        ];

        await this._runGifski(gifskiArgs);

        if (this.cancelled) break;

        let stats;
        try {
          stats = fs.statSync(attemptOutputPath);
        } catch (err) {
          attachFinishedFile(err, attemptOutputPath, outputPath);
          keepAttempt = true;
          throw err;
        }
        finalSize = stats.size;

        if (targetBytes == null || finalSize <= targetBytes || attempt === 8) {
          // Success or best effort. Rename replaces an existing export on
          // Windows, so the destination is never unlinked ahead of the move.
          try {
            promoteFileSync(attemptOutputPath, outputPath);
            attemptOutputPath = null; // promoted; nothing left to clean up
          } catch (err) {
            if (err && err.promoteFailed) keepAttempt = true;
            throw err;
          }
          break;
        }

        // Failed, reduce params and loop
        fs.unlinkSync(attemptOutputPath);
        attemptOutputPath = null;

        if (fps > 25) fps = 25;
        else if (fps > 24) fps = 24;
        else if (scale > 0.6) scale -= 0.15;
        else if (quality > 60) quality -= 15;
        else scale -= 0.1;
        attempt++;
      }
    } finally {
      for (const tempPath of [y4mPath, attemptOutputPath]) {
        if (!tempPath) continue;
        if (keepAttempt && tempPath === attemptOutputPath) continue;
        try {
          if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
        } catch (e) { /* best-effort cleanup */ }
      }
    }

    if (this.cancelled) throw new Error('Export cancelled by user');

    // Numbers, matching the Encoder/Merger result contract (the renderer and
    // the export modal both treat finalSizeMB as a number).
    const finalSizeMB = parseFloat((finalSize / (1024 * 1024)).toFixed(2));

    if (targetBytes != null && finalSize > targetBytes) {
      return {
        success: true,
        filePath: outputPath,
        finalSizeMB,
        warning: `Could not reach the ${targetSizeMB} MB target. Exported at best-effort settings. Final size: ${finalSizeMB} MB.`
      };
    }

    return {
      success: true,
      filePath: outputPath,
      finalSizeMB
    };
  }

  _runFfmpeg(args, duration, onProgress) {
    return new Promise((resolve, reject) => {
      if (!fs.existsSync(ffmpegPath)) {
        return reject(new Error(`ffmpeg not found at ${ffmpegPath}. Ensure binaries are bundled.`));
      }
      console.log('Spawning FFmpeg with args:', args);
      this.currentProcess = spawn(ffmpegPath, args, { windowsHide: true });
      // Recorded before the child does any work: if this process dies hard,
      // the next launch can still find and stop it (see child-registry.js).
      const childPid = this.currentProcess.pid;
      recordChild(childPid);
      
      let stderrLog = '';
      
      this.currentProcess.stderr.on('data', (data) => {
        const output = data.toString();
        stderrLog += output;
        const timeMatch = output.match(/time=(\d{2}):(\d{2}):(\d{2}\.\d{2})/);
        if (timeMatch && onProgress && duration > 0) {
          const hours = parseInt(timeMatch[1], 10);
          const minutes = parseInt(timeMatch[2], 10);
          const seconds = parseFloat(timeMatch[3]);
          const currentTime = (hours * 3600) + (minutes * 60) + seconds;
          const percent = Math.min((currentTime / duration) * 100, 100);
          onProgress(percent);
        }
      });

      this.currentProcess.on('close', (code) => {
        this.currentProcess = null;
        forgetChild(childPid);
        if (this.cancelled) return reject(new Error('Cancelled'));
        if (code !== 0) {
          const errMsg = `FFmpeg exited with code ${code}.\n\nFFmpeg Log:\n${stderrLog.slice(-1000)}`;
          const err = new Error(errMsg);
          err.ffmpegStderr = stderrLog;
          return reject(err);
        }
        resolve();
      });

      // A failed spawn (missing binary, ENOENT, ...) never fires 'close', so
      // without this the export promise would hang forever. Mirror the
      // encoder/merger error handling.
      this.currentProcess.on('error', (err) => {
        this.currentProcess = null;
        forgetChild(childPid);
        reject(err);
      });
    });
  }

  _runGifski(args) {
    return new Promise((resolve, reject) => {
      if (!fs.existsSync(gifskiPath)) {
        return reject(new Error(`gifski not found at ${gifskiPath}. Download gifski.exe from https://github.com/ImageOptim/gifski/releases and place it in the bin/ directory.`));
      }
      console.log('Spawning Gifski with args:', args);
      this.currentProcess = spawn(gifskiPath, args, { windowsHide: true });
      // Same record as the FFmpeg stage, so a hard kill mid-Gifski is reapable.
      const childPid = this.currentProcess.pid;
      recordChild(childPid);
      let stderrLog = '';
      this.currentProcess.stderr.on('data', data => { stderrLog += data.toString(); });
      this.currentProcess.on('close', (code) => {
        this.currentProcess = null;
        forgetChild(childPid);
        if (this.cancelled) return reject(new Error('Cancelled'));
        if (code !== 0) return reject(new Error(`Gifski exited with code ${code}.\n\nLog: ${stderrLog.slice(-500)}`));
        resolve();
      });

      // Failed spawn (e.g. gifski.exe missing) never fires 'close'; reject
      // instead of leaving the export stuck forever.
      this.currentProcess.on('error', (err) => {
        this.currentProcess = null;
        forgetChild(childPid);
        reject(err);
      });
    });
  }
}

module.exports = new GifExporter();
