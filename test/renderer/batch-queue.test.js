const {
  MAX_QUEUE_JOBS,
  formatQueueJobLabel,
  summarizeQueueJobs,
  createBatchQueue
} = require('../../renderer/batch-queue.js');

const flush = () => new Promise(resolve => setTimeout(resolve, 0));

describe('batch queue', () => {
  test('formats job labels from the snapshot values', () => {
    expect(formatQueueJobLabel({ fileName: 'clip.mp4', format: 'mp4', mode: 'size-limit', targetSizeMB: 20 }))
      .toBe('clip.mp4 - MP4 - 20 MB');
    expect(formatQueueJobLabel({ fileName: 'clip.mov', format: 'webm', mode: 'size-limit', targetSizeMB: 12.5 }))
      .toBe('clip.mov - WebM - 12.5 MB');
    expect(formatQueueJobLabel({ fileName: 'clip.mp4', format: 'mp4', mode: 'auto', crfValue: 19 }))
      .toBe('clip.mp4 - MP4 - Auto (CRF 19)');
    expect(formatQueueJobLabel({ fileName: 'clip.mp4', format: 'mp4', mode: 'auto', streamCopy: true }))
      .toBe('clip.mp4 - MP4 - Fast cut (keyframe)');
    expect(formatQueueJobLabel({ fileName: 'clip.webm', format: 'webm', mode: 'auto', streamCopy: true }))
      .toBe('clip.webm - WebM - Fast cut (keyframe)');
    expect(formatQueueJobLabel({ fileName: 'clip.mp4', format: 'mp3', mode: 'size-limit', targetSizeMB: 20 }))
      .toBe('clip.mp4 - MP3');
    expect(formatQueueJobLabel({})).toBe('Current clip - MP4 - Default target');
    expect(formatQueueJobLabel({ fileName: 'clip.mp4', format: 'mp4', mode: 'size-limit', targetSizeMB: 20, rangeCount: 3 }))
      .toBe('clip.mp4 (3 ranges) - MP4 - 20 MB');
    expect(formatQueueJobLabel({ fileName: 'clip.mp4', format: 'mp3', rangeCount: 2 }))
      .toBe('clip.mp4 (2 ranges) - MP3');
    expect(formatQueueJobLabel({ kind: 'merge', clipCount: 2, format: 'mp4', mode: 'size-limit', targetSizeMB: 50 }))
      .toBe('Merge of 2 clips - MP4 - 50 MB');
    expect(formatQueueJobLabel({ kind: 'merge', clipCount: 3, format: 'mp3' }))
      .toBe('Merge of 3 clips - MP3');
  });

  test('summarizes counts per status', () => {
    expect(summarizeQueueJobs([
      { status: 'queued' }, { status: 'running' }, { status: 'done' },
      { status: 'failed' }, { status: 'cancelled' }
    ])).toEqual({ total: 5, queued: 1, running: 1, done: 1, failed: 1, cancelled: 1 });
    expect(summarizeQueueJobs(null)).toEqual({ total: 0, queued: 0, running: 0, done: 0, failed: 0, cancelled: 0 });
  });

  test('runs queued jobs in order and reports per-job progress', async () => {
    const calls = [];
    const updates = [];
    let release;
    const queue = createBatchQueue({
      runJob: jest.fn(async (job, ctx) => {
        calls.push(job.label);
        if (job.label === 'first') {
          await new Promise(resolve => { release = resolve; });
          ctx.isCancelled();
        }
        return { status: 'done', filePath: `C:\\out\\${job.label}.mp4` };
      }),
      onChange: jobs => updates.push(jobs)
    });

    expect(queue.add({ label: 'first', settings: { outputFormat: 'mp4' } }).ok).toBe(true);
    expect(queue.add({ label: 'second', settings: { outputFormat: 'mp4' } }).ok).toBe(true);
    expect(queue.isRunning()).toBe(false);

    const run = queue.start();
    expect(run).toBeTruthy();
    await flush();
    expect(calls).toEqual(['first']);
    expect(queue.isRunning()).toBe(true);
    expect(queue.getJobs().map(job => job.status)).toEqual(['running', 'queued']);

    queue.reportProgress(42);
    expect(queue.getJobs()[0].progress).toBe(42);
    expect(queue.remove(queue.getJobs()[0].id)).toBe(false);

    release();
    const summary = await run;
    expect(calls).toEqual(['first', 'second']);
    expect(summary).toMatchObject({ total: 2, done: 2, failed: 0, queued: 0 });
    expect(queue.getJobs().map(job => job.status)).toEqual(['done', 'done']);
    expect(queue.getJobs()[0].filePath).toBe('C:\\out\\first.mp4');
    expect(updates.length).toBeGreaterThan(0);
  });

  test('continues after a failed job and records the error', async () => {
    const queue = createBatchQueue({
      runJob: async (job) => job.label === 'bad'
        ? { status: 'failed', error: 'FFmpeg failed.' }
        : { status: 'done', filePath: 'C:\\out\\ok.mp4' }
    });
    queue.add({ label: 'bad' });
    queue.add({ label: 'good' });
    const summary = await queue.start();
    expect(summary).toMatchObject({ done: 1, failed: 1 });
    const jobs = queue.getJobs();
    expect(jobs[0]).toMatchObject({ status: 'failed', error: 'FFmpeg failed.' });
    expect(jobs[1].status).toBe('done');
  });

  test('a thrown error marks that job failed and the queue moves on', async () => {
    const queue = createBatchQueue({
      runJob: async (job) => {
        if (job.label === 'boom') throw new Error('boom');
        return { status: 'done' };
      }
    });
    queue.add({ label: 'boom' });
    queue.add({ label: 'next' });
    const summary = await queue.start();
    expect(summary).toMatchObject({ done: 1, failed: 1 });
    expect(queue.getJobs()[0].error).toBe('boom');
  });

  test('cancelling the current job stops the queue and keeps later jobs queued', async () => {
    let finishCurrent;
    const cancelled = [];
    const queue = createBatchQueue({
      runJob: (job, ctx) => new Promise(resolve => {
        finishCurrent = () => resolve({ status: ctx.isCancelled() ? 'cancelled' : 'done' });
      })
    });
    queue.add({ label: 'one' });
    queue.add({ label: 'two' });
    const run = queue.start();
    await flush();
    expect(queue.cancelCurrent()).toBe(true);
    finishCurrent();
    const summary = await run;
    expect(summary).toMatchObject({ total: 1, cancelled: 1, queued: 0, done: 0 });
    expect(queue.getJobs().map(job => job.status)).toEqual(['cancelled', 'queued']);
    expect(queue.isRunning()).toBe(false);
    cancelled.push(...queue.getJobs());
    expect(cancelled[0].progress).toBe(0);
  });

  test('a cancelled result with no explicit cancel flag also stops the queue', async () => {
    const calls = [];
    const queue = createBatchQueue({
      runJob: async (job) => { calls.push(job.label); return { status: 'cancelled' }; }
    });
    queue.add({ label: 'one' });
    queue.add({ label: 'two' });
    const summary = await queue.start();
    expect(calls).toEqual(['one']);
    expect(summary).toMatchObject({ cancelled: 1, queued: 0 });
    expect(summarizeQueueJobs(queue.getJobs())).toMatchObject({ cancelled: 1, queued: 1 });
  });

  test('a restarted run summarizes only the jobs it ran', async () => {
    let finishCurrent;
    const queue = createBatchQueue({
      runJob: (job, ctx) => {
        if (job.label === 'one') {
          return new Promise(resolve => { finishCurrent = () => resolve({ status: 'cancelled' }); });
        }
        return Promise.resolve({ status: 'done', filePath: 'C:\\out\\two.mp4' });
      }
    });
    queue.add({ label: 'one' });
    queue.add({ label: 'two' });
    const firstRun = queue.start();
    await flush();
    queue.cancelCurrent();
    finishCurrent();
    const firstSummary = await firstRun;
    expect(firstSummary).toMatchObject({ total: 1, cancelled: 1, done: 0, failed: 0, queued: 0 });

    const secondSummary = await queue.start();
    expect(secondSummary).toMatchObject({ total: 1, done: 1, failed: 0, cancelled: 0, queued: 0 });
    expect(queue.getJobs().map(job => job.status)).toEqual(['cancelled', 'done']);
  });

  test('caps the queue, removes finished jobs, and returns snapshots', async () => {
    const queue = createBatchQueue({ runJob: async () => ({ status: 'done' }) });
    for (let i = 0; i < MAX_QUEUE_JOBS; i++) {
      expect(queue.add({ label: `job ${i}` }).ok).toBe(true);
    }
    const overflow = queue.add({ label: 'too many' });
    expect(overflow.ok).toBe(false);
    expect(overflow.error).toContain(`up to ${MAX_QUEUE_JOBS} jobs`);

    const snapshot = queue.getJobs();
    snapshot[0].status = 'changed';
    expect(queue.getJobs()[0].status).toBe('queued');
    snapshot[0].status = 'queued';

    await queue.start();
    expect(queue.getJobs().every(job => job.status === 'done')).toBe(true);
    expect(queue.clearFinished()).toBe(MAX_QUEUE_JOBS);
    expect(queue.getJobs()).toEqual([]);

    expect(queue.add(null).ok).toBe(false);
    expect(queue.start()).toBeNull();
  });

  test('rejects adding while the queue runs', async () => {
    let release;
    const queue = createBatchQueue({
      runJob: () => new Promise(resolve => { release = () => resolve({ status: 'done' }); })
    });
    queue.add({ label: 'one' });
    const run = queue.start();
    await flush();
    const result = queue.add({ label: 'two' });
    expect(result.ok).toBe(false);
    expect(result.error).toContain('Wait for the queue to finish');
    release();
    await run;
  });

  test('removes a queued job before it runs', async () => {
    const calls = [];
    const queue = createBatchQueue({ runJob: async (job) => { calls.push(job.label); return { status: 'done' }; } });
    const first = queue.add({ label: 'one' }).job;
    const second = queue.add({ label: 'two' }).job;
    expect(queue.remove(first.id)).toBe(true);
    await queue.start();
    expect(calls).toEqual(['two']);
    expect(queue.getJobs().map(job => job.id)).toEqual([second.id]);
  });
});
