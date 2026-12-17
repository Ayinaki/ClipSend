const { parentPort, workerData } = require('worker_threads');
const { spawn } = require('child_process');
const fs = require('fs');
const { toInt16Samples } = require('./pcm');

const { ffmpegPath, filePath, trackIndex, numPoints, startSec, durationSec, totalDurationSec } = workerData;

if (!fs.existsSync(ffmpegPath)) {
  parentPort.postMessage({ error: `ffmpeg not found at ${ffmpegPath}` });
  process.exit(0);
}

const hasRange = Number.isFinite(startSec) && startSec >= 0 && Number.isFinite(durationSec) && durationSec > 0;
const totalSec = Number.isFinite(totalDurationSec) && totalDurationSec > 0
  ? totalDurationSec
  : (hasRange ? durationSec : 0);

const args = ['-nostdin', '-y'];
if (hasRange) {
  args.push('-ss', String(startSec));
}
args.push('-i', filePath);
if (hasRange) {
  args.push('-t', String(durationSec));
}
args.push('-map', `0:a:${trackIndex}`, '-ac', '1', '-ar', '8000', '-f', 's16le', '-');

const child = spawn(ffmpegPath, args, { windowsHide: true });
const CHUNK_BUCKET_SIZE = 100;
const intermediatePeaks = [];
let leftoverBuffer = null;
let currentBucketMax = 0;
let currentBucketSamples = 0;
let totalSamplesRead = 0;
let lastProgressAt = 0;
let lastProgressPct = -1;
let cancelled = false;

function reportProgress() {
  if (!(totalSec > 0) || cancelled) return;
  const secondsRead = totalSamplesRead / 8000;
  const pct = Math.max(0, Math.min(100, (secondsRead / totalSec) * 100));
  const now = Date.now();
  if (pct >= 100 || now - lastProgressAt >= 200 || pct - lastProgressPct >= 1) {
    lastProgressAt = now;
    lastProgressPct = pct;
    parentPort.postMessage({ progress: pct });
  }
}

parentPort.on('message', (msg) => {
  if (!msg || msg.type !== 'cancel' || cancelled) return;
  cancelled = true;
  try {
    child.kill('SIGKILL');
  } catch (e) {}
});

child.stdout.on('data', (chunk) => {
  let data = chunk;
  if (leftoverBuffer) {
    data = Buffer.concat([leftoverBuffer, chunk]);
    leftoverBuffer = null;
  }

  const remainder = data.length % 2;

  if (remainder > 0) {
    leftoverBuffer = data.subarray(data.length - remainder);
  }

  const samples = toInt16Samples(data);
  totalSamplesRead += samples.length;

  for (let i = 0; i < samples.length; i++) {
    const val = Math.abs(samples[i]);
    if (val > currentBucketMax) {
      currentBucketMax = val;
    }
    currentBucketSamples++;

    if (currentBucketSamples >= CHUNK_BUCKET_SIZE) {
      intermediatePeaks.push(currentBucketMax / 32768.0);
      currentBucketMax = 0;
      currentBucketSamples = 0;
    }
  }
  reportProgress();
});

let stderrOutput = '';
child.stderr.on('data', (chunk) => {
  stderrOutput += chunk.toString();
  if (stderrOutput.length > 4096) {
    stderrOutput = stderrOutput.slice(stderrOutput.length - 4096);
  }
});

child.on('close', (code) => {
  if (cancelled) {
    parentPort.postMessage({ cancelled: true });
    return;
  }

  if (code !== 0 && intermediatePeaks.length === 0) {
    const tail = stderrOutput.split('\n').slice(-5).join('\n').trim();
    parentPort.postMessage({
      error: {
        code,
        message: `FFmpeg process exited with code ${code}.${tail ? ' Stderr: ' + tail : ''}`,
        stderrTail: tail
      }
    });
    return;
  }

  if (currentBucketSamples > 0) {
    intermediatePeaks.push(currentBucketMax / 32768.0);
  }

  if (intermediatePeaks.length === 0) {
    parentPort.postMessage({ peaks: null });
    return;
  }

  const peaks = new Float32Array(numPoints);
  const step = intermediatePeaks.length / numPoints;

  for (let i = 0; i < numPoints; i++) {
    const start = Math.floor(i * step);
    const end = Math.min(Math.floor((i + 1) * step), intermediatePeaks.length);
    let max = 0;
    for (let j = start; j < Math.max(start + 1, end); j++) {
      if (intermediatePeaks[j] > max) {
        max = intermediatePeaks[j];
      }
    }
    peaks[i] = max;
  }

  if (totalSec > 0) {
    parentPort.postMessage({ progress: 100 });
  }
  parentPort.postMessage({ peaksBuffer: peaks.buffer }, [peaks.buffer]);
});

child.on('error', (err) => {
  if (cancelled) {
    parentPort.postMessage({ cancelled: true });
    return;
  }
  parentPort.postMessage({ error: err.message });
});
