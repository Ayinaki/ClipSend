/**
 * The children an export leaves behind when this process dies hard.
 *
 * FFmpeg and Gifski are separate processes. A Task Manager kill, a crash or a
 * forced logoff ends the parent and leaves the child encoding into a temp
 * sibling that nothing will ever promote. The real fix is a Windows Job Object
 * with JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, which needs a native helper and a
 * build step this repo does not have.
 *
 * This is the smaller half: record each running child's PID and the moment it
 * was started, in userData. The next launch checks every entry and kills only
 * the ones it can positively identify - same PID, start time within
 * START_TIME_TOLERANCE_MS of the record. A live PID with a different start
 * time is a recycled PID and is left alone, because killing it would mean
 * terminating whatever the user is running now. The entry is cleared either
 * way, and a normal quit deletes the record outright.
 *
 * Node can test PID liveness (signal 0) but exposes no creation time on
 * Windows, so the start time comes from PowerShell's Get-Process, the same way
 * the clipboard handlers already shell out.
 */

const fs = require('fs');
const { execFile } = require('child_process');

// Our timestamp is taken in JS a few milliseconds after the child exists and
// PowerShell rounds start times, so an exact match is not realistic. Five
// seconds is still far tighter than a PID recycle: Windows would have to hand
// the same PID out again within five seconds of the old child spawning.
const START_TIME_TOLERANCE_MS = 5000;
const START_TIME_TIMEOUT_MS = 4000;

let recordPath = null;
let entries = new Map();
let loaded = false;

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists but is not ours to signal.
    return Boolean(error && error.code === 'EPERM');
  }
}

function killProcess(pid) {
  try {
    process.kill(pid, 'SIGKILL');
    return true;
  } catch (error) {
    return false;
  }
}

/**
 * Start times (epoch ms) for the PIDs this session can read. A PID that exits
 * or denies access simply has no entry, which the sweep treats as "cannot
 * identify".
 */
function readStartTimes(pids) {
  if (process.platform !== 'win32' || pids.length === 0) return Promise.resolve(new Map());
  const script =
    '$ErrorActionPreference = "SilentlyContinue"; ' +
    'foreach ($procId in @(' + pids.map(Number).join(',') + ')) { ' +
    '$p = Get-Process -Id $procId; ' +
    'if ($p) { try { $procId.ToString() + " " + [long]([DateTimeOffset]$p.StartTime).ToUnixTimeMilliseconds() } catch { } } }';

  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { windowsHide: true, timeout: START_TIME_TIMEOUT_MS, maxBuffer: 64 * 1024 },
      (error, stdout) => {
        const times = new Map();
        // execFile reports an error on a timeout, but any PID that did answer
        // is still usable, so parse stdout regardless.
        for (const line of String(stdout || '').split(/\r?\n/)) {
          const [pidText, timeText] = line.trim().split(/\s+/);
          const pid = Number(pidText);
          const startTime = Number(timeText);
          if (Number.isInteger(pid) && pid > 0 && Number.isFinite(startTime)) times.set(pid, startTime);
        }
        resolve(times);
      }
    );
  });
}

let deps = { isAlive: isProcessAlive, kill: killProcess, readStartTimes };

/**
 * Point the registry at this install's userData file. Tests pass doubles for
 * the three process probes; the app passes only the path.
 */
function configureChildRegistry(options = {}) {
  recordPath = options.filePath || null;
  deps = {
    isAlive: typeof options.isAlive === 'function' ? options.isAlive : isProcessAlive,
    kill: typeof options.kill === 'function' ? options.kill : killProcess,
    readStartTimes: typeof options.readStartTimes === 'function' ? options.readStartTimes : readStartTimes
  };
  entries = new Map();
  loaded = false;
}

function removeRecordFile() {
  if (!recordPath) return;
  try {
    fs.unlinkSync(recordPath);
  } catch (error) {
    // Already gone, or a profile we cannot write: nothing to do either way.
  }
}

function loadRecord() {
  if (loaded) return;
  loaded = true;
  if (!recordPath) return;

  let parsed = null;
  try {
    parsed = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
  } catch (error) {
    // A missing file is the normal case. A torn or unreadable one is treated
    // as an empty record rather than blocking the launch.
    return;
  }

  const children = parsed && Array.isArray(parsed.children) ? parsed.children : [];
  for (const entry of children) {
    const pid = Number(entry && entry.pid);
    const startedAt = Number(entry && entry.startedAt);
    if (!Number.isInteger(pid) || pid <= 0 || !Number.isFinite(startedAt)) continue;
    entries.set(pid, startedAt);
  }
}

function persistRecord() {
  if (!recordPath) return;
  if (entries.size === 0) {
    removeRecordFile();
    return;
  }

  const children = Array.from(entries, ([pid, startedAt]) => ({ pid, startedAt }));
  const tempPath = recordPath + '.tmp';
  try {
    fs.writeFileSync(tempPath, JSON.stringify({ version: 1, children }), 'utf8');
    // Rename so a crash mid-write cannot leave half a record that the next
    // launch would read as a list of garbage PIDs.
    fs.renameSync(tempPath, recordPath);
  } catch (error) {
    // Recording is best-effort: a read-only profile must not fail an export.
    console.warn('Could not record the running export process:', error.message);
  }
}

/** Note a child that is now running under this process. */
function recordChild(pid, startedAt = Date.now()) {
  if (!recordPath || !Number.isInteger(pid) || pid <= 0) return;
  loadRecord();
  entries.set(pid, startedAt);
  persistRecord();
}

/** Drop a child that has exited, on any path (success, failure or cancel). */
function forgetChild(pid) {
  if (!recordPath) return;
  loadRecord();
  if (entries.delete(pid)) persistRecord();
}

/** Normal quit: nothing is running, so no record should outlive the session. */
function clearChildRecord() {
  entries.clear();
  loaded = true;
  removeRecordFile();
}

/**
 * Kill the children a previous session left running. Fast when there is
 * nothing recorded (one file read); only a crash leaves work for PowerShell.
 */
async function sweepStaleChildren() {
  const result = { killed: [], leftAlone: [] };
  if (!recordPath) return result;
  loadRecord();
  if (entries.size === 0) {
    removeRecordFile();
    return result;
  }

  const candidates = Array.from(entries);
  const alive = candidates.filter(([pid]) => deps.isAlive(pid));
  const startTimes = alive.length > 0
    ? await deps.readStartTimes(alive.map(([pid]) => pid))
    : new Map();
  const alivePids = new Set(alive.map(([pid]) => pid));

  for (const [pid, startedAt] of candidates) {
    if (!alivePids.has(pid)) continue; // Exited between the two sessions.
    const startTime = startTimes.get(pid);
    // Alive but unidentifiable (access denied, query failed): leave it. Killing
    // a PID we could not confirm is worse than leaving a stray encoder.
    if (!Number.isFinite(startTime) || Math.abs(startTime - startedAt) > START_TIME_TOLERANCE_MS) {
      result.leftAlone.push(pid);
      continue;
    }
    if (deps.kill(pid)) result.killed.push(pid);
    else result.leftAlone.push(pid);
  }

  clearChildRecord();
  return result;
}

module.exports = {
  configureChildRegistry,
  recordChild,
  forgetChild,
  clearChildRecord,
  sweepStaleChildren,
  START_TIME_TOLERANCE_MS
};
