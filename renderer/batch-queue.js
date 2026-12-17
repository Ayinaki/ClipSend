// Sequential export queue state. Pure logic only: the renderer builds each
// job snapshot and provides runJob; this module owns ordering, status,
// per-job progress, cancel, and the queue cap so those rules can be tested
// without DOM or IPC.

export const MAX_QUEUE_JOBS = 20;

const FORMAT_LABELS = { mp4: 'MP4', webm: 'WebM', gif: 'GIF', mp3: 'MP3' };

function formatTarget({ mode, targetSizeMB, crfValue, streamCopy } = {}) {
  if (streamCopy) return 'Fast cut (keyframe)';
  if (mode === 'auto') {
    return crfValue != null ? `Auto (CRF ${crfValue})` : 'Auto';
  }
  const target = Number(targetSizeMB);
  if (Number.isFinite(target) && target > 0) {
    return `${Math.round(target * 100) / 100} MB`;
  }
  return 'Default target';
}

/** One row label for a queued job, built from values already in the snapshot. */
export function formatQueueJobLabel({ fileName, format, mode, targetSizeMB, crfValue, streamCopy, kind, clipCount, rangeCount } = {}) {
  const formatKey = typeof format === 'string' ? format.toLowerCase() : 'mp4';
  const formatLabel = FORMAT_LABELS[formatKey] || formatKey.toUpperCase();
  const target = formatTarget({ mode, targetSizeMB, crfValue, streamCopy });
  if (kind === 'merge') {
    const clips = Number(clipCount);
    const name = Number.isFinite(clips) && clips > 0
      ? `Merge of ${Math.round(clips)} ${Math.round(clips) === 1 ? 'clip' : 'clips'}`
      : 'Merged video';
    if (formatKey === 'mp3') return `${name} - ${formatLabel}`;
    return `${name} - ${formatLabel} - ${target}`;
  }
  const name = typeof fileName === 'string' && fileName.trim() ? fileName.trim() : 'Current clip';
  const ranges = Number(rangeCount);
  const rangeNote = Number.isFinite(ranges) && ranges > 1 ? ` (${Math.round(ranges)} ranges)` : '';
  if (formatKey === 'mp3') return `${name}${rangeNote} - ${formatLabel}`;
  return `${name}${rangeNote} - ${formatLabel} - ${target}`;
}

/** Counts per status for a job list, used by the panel and the finish notice. */
export function summarizeQueueJobs(jobs = []) {
  const summary = { total: Array.isArray(jobs) ? jobs.length : 0, queued: 0, running: 0, done: 0, failed: 0, cancelled: 0 };
  if (!Array.isArray(jobs)) return summary;
  for (const job of jobs) {
    const status = job && job.status;
    if (Object.prototype.hasOwnProperty.call(summary, status) && status !== 'total') summary[status]++;
  }
  return summary;
}

export function createBatchQueue({ runJob, onChange } = {}) {
  const jobs = [];
  let running = false;
  let cancelRequested = false;
  let currentId = null;
  let nextId = 1;

  function snapshot() {
    return jobs.map(job => ({ ...job }));
  }

  function emit() {
    if (typeof onChange === 'function') onChange(snapshot());
  }

  function getJobs() {
    return snapshot();
  }

  function isRunning() {
    return running;
  }

  function getCurrentJobId() {
    return currentId;
  }

  function add(job) {
    if (running) return { ok: false, error: 'Wait for the queue to finish before adding more jobs.' };
    if (jobs.length >= MAX_QUEUE_JOBS) {
      return { ok: false, error: `A queue can hold up to ${MAX_QUEUE_JOBS} jobs. Clear finished jobs or start this queue first.` };
    }
    if (!job || typeof job !== 'object') return { ok: false, error: 'Nothing to add to the queue.' };
    const entry = {
      ...job,
      id: `queue-job-${nextId++}`,
      status: 'queued',
      progress: 0,
      error: null,
      filePath: null
    };
    jobs.push(entry);
    emit();
    return { ok: true, job: { ...entry } };
  }

  function remove(id) {
    const index = jobs.findIndex(job => job.id === id);
    if (index === -1) return false;
    if (jobs[index].status === 'running') return false;
    jobs.splice(index, 1);
    emit();
    return true;
  }

  function clearFinished() {
    let removed = 0;
    for (let i = jobs.length - 1; i >= 0; i--) {
      const status = jobs[i].status;
      if (status === 'done' || status === 'failed' || status === 'cancelled') {
        jobs.splice(i, 1);
        removed++;
      }
    }
    if (removed > 0) emit();
    return removed;
  }

  function reportProgress(percent) {
    if (!running || !currentId) return;
    const job = jobs.find(j => j.id === currentId);
    if (!job || !Number.isFinite(percent)) return;
    job.progress = Math.max(0, Math.min(100, percent));
    emit();
  }

  function cancelCurrent() {
    if (!running) return false;
    cancelRequested = true;
    return true;
  }

  async function runLoop() {
    const runSummary = { total: 0, queued: 0, running: 0, done: 0, failed: 0, cancelled: 0 };
    try {
      while (!cancelRequested) {
        const job = jobs.find(j => j.status === 'queued');
        if (!job) break;

        currentId = job.id;
        job.status = 'running';
        job.progress = 0;
        job.error = null;
        emit();

        let outcome;
        try {
          outcome = await runJob({ ...job }, { isCancelled: () => cancelRequested });
        } catch (err) {
          outcome = { status: 'failed', error: (err && err.message) || 'Export failed.' };
        }

        if (outcome && outcome.status === 'done') {
          job.status = 'done';
          job.progress = 100;
          job.filePath = outcome.filePath || null;
        } else if (outcome && outcome.status === 'failed') {
          job.status = 'failed';
          job.error = outcome.error || 'Export failed.';
        } else if (cancelRequested || (outcome && outcome.status === 'cancelled')) {
          job.status = 'cancelled';
        } else {
          job.status = 'failed';
          job.error = 'Export failed.';
        }

        runSummary.total++;
        runSummary[job.status]++;
        emit();
        // A cancelled job stops the queue; remaining queued jobs stay queued
        // so the user can start the rest later. Failed jobs do not stop it.
        if (job.status === 'cancelled') break;
      }
    } finally {
      running = false;
      currentId = null;
      cancelRequested = false;
      emit();
    }
    return runSummary;
  }

  /** Start the next queued job sequence. Returns a summary promise, or null. */
  function start() {
    if (running || typeof runJob !== 'function') return null;
    if (!jobs.some(job => job.status === 'queued')) return null;
    running = true;
    cancelRequested = false;
    emit();
    return runLoop();
  }

  return {
    add,
    remove,
    clearFinished,
    start,
    cancelCurrent,
    reportProgress,
    getJobs,
    isRunning,
    getCurrentJobId
  };
}
