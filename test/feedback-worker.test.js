/**
 * Feedback Worker coverage.
 *
 * The worker is an ES module deployed to Cloudflare, while this repo is
 * CommonJS. Instead of adding a build step or a duplicate source file, the
 * test evaluates the real file with one exact textual change: `export default`
 * becomes `module.exports`. That keeps the deployed code and the tested code
 * the same file, and the harness asserts the replacement actually happened so
 * a refactor cannot silently test nothing.
 *
 * These are the behaviors that keep the public relay from being a free spam
 * pipe: Origin rejection, the rate limit (binding and in-isolate fallback),
 * the body cap, validation, and Discord failure mapping.
 */

const fs = require('fs');
const path = require('path');

const WORKER_PATH = path.join(__dirname, '..', 'serverless', 'feedback-worker.js');

function loadWorker(fetchImpl) {
  const source = fs.readFileSync(WORKER_PATH, 'utf8');
  const transformed = source.replace('export default {', 'module.exports = {');
  if (transformed === source) {
    throw new Error('feedback-worker.js no longer starts with `export default {`; update this harness.');
  }
  const moduleObj = { exports: {} };
  // eslint-disable-next-line no-new-func
  const factory = new Function('module', 'exports', 'fetch', 'Response', 'TextEncoder', transformed);
  factory(moduleObj, moduleObj.exports, fetchImpl, Response, TextEncoder);
  // The replacement turns the default export into module.exports itself.
  return moduleObj.exports;
}

function post(body, { ip = '203.0.113.1', headers = {}, method = 'POST' } = {}) {
  return new Request('https://feedback.example/', {
    method,
    headers: {
      'Content-Type': 'application/json',
      'CF-Connecting-IP': ip,
      ...headers
    },
    body: method === 'POST' ? body : undefined
  });
}

function validPayload(overrides = {}) {
  return JSON.stringify({
    type: 'bug',
    message: 'The export button did nothing after I picked a file.',
    contact: 'player@example.com',
    version: '2.4.0',
    ...overrides
  });
}

describe('feedback worker', () => {
  let fetchMock;
  let worker;
  let errorSpy;

  beforeEach(() => {
    fetchMock = jest.fn().mockResolvedValue({ ok: true, status: 200, statusText: 'OK' });
    worker = loadWorker(fetchMock);
    errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    errorSpy.mockRestore();
  });

  const env = { DISCORD_WEBHOOK_URL: 'https://discord.example/webhook ' };

  test('rejects non-POST requests', async () => {
    const res = await worker.fetch(post(null, { method: 'GET' }), env);
    expect(res.status).toBe(405);
    expect(await res.json()).toMatchObject({ success: false });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('rejects browser requests that carry an Origin header', async () => {
    const res = await worker.fetch(
      post(validPayload(), { headers: { Origin: 'https://evil.example' } }),
      env
    );
    expect(res.status).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('refuses to post when the webhook secret is missing', async () => {
    const res = await worker.fetch(post(validPayload()), {});
    expect(res.status).toBe(500);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('caps the body before parsing it', async () => {
    const huge = 'x'.repeat(9 * 1024);
    const res = await worker.fetch(post(huge), env);
    expect(res.status).toBe(413);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('caps a chunked body that has no Content-Length', async () => {
    const chunks = [new TextEncoder().encode('x'.repeat(5000)), new TextEncoder().encode('x'.repeat(5000))];
    const body = new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        controller.close();
      }
    });
    const request = new Request('https://feedback.example/', {
      method: 'POST',
      headers: { 'CF-Connecting-IP': '203.0.113.77' },
      body,
      duplex: 'half'
    });
    expect(request.headers.get('content-length')).toBeNull();

    const res = await worker.fetch(request, env);
    expect(res.status).toBe(413);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('rejects invalid JSON and too-short messages', async () => {
    let res = await worker.fetch(post('{not json'), env);
    expect(res.status).toBe(400);

    res = await worker.fetch(post(JSON.stringify({ type: 'bug', message: 'short' })), env);
    expect(res.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('forwards a valid submission as a Discord embed', async () => {
    const res = await worker.fetch(post(validPayload()), env);

    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(await res.json()).toEqual({ success: true });

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://discord.example/webhook');
    expect(init.method).toBe('POST');
    const body = JSON.parse(init.body);
    expect(body.embeds).toHaveLength(1);
    expect(body.embeds[0].title).toContain('Bug Report');
    expect(body.embeds[0].description).toBe('The export button did nothing after I picked a file.');
    expect(body.embeds[0].fields).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'Submitted by', value: 'player@example.com' }),
      expect.objectContaining({ name: 'App Version', value: '2.4.0' })
    ]));
  });

  test('falls back to general for unknown types and truncates long fields', async () => {
    await worker.fetch(post(validPayload({
      type: 'sneaky',
      message: `m${'x'.repeat(1200)}`,
      contact: 'c'.repeat(150),
      version: 'v'.repeat(50)
    })), env);

    const embed = JSON.parse(fetchMock.mock.calls[0][1].body).embeds[0];
    expect(embed.title).toContain('General Feedback');
    expect(embed.description).toHaveLength(1003);
    expect(embed.description.endsWith('...')).toBe(true);
    expect(embed.fields.find(f => f.name === 'Submitted by').value).toHaveLength(100);
    expect(embed.fields.find(f => f.name === 'App Version').value).toHaveLength(30);
  });

  test('maps a Discord failure to 502', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 500, statusText: 'Internal Server Error' });
    const res = await worker.fetch(post(validPayload()), env);
    expect(res.status).toBe(502);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test('honors the rate-limit binding and returns Retry-After', async () => {
    const limited = {
      limit: jest.fn().mockResolvedValue({ success: false })
    };
    const res = await worker.fetch(post(validPayload()), { ...env, FEEDBACK_RATE_LIMITER: limited });

    expect(res.status).toBe(429);
    expect(res.headers.get('Retry-After')).toBe('60');
    expect(limited.limit).toHaveBeenCalledWith({ key: '203.0.113.1' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('uses the in-isolate fallback when the limiter binding fails', async () => {
    const broken = {
      limit: jest.fn().mockRejectedValue(new Error('binding unavailable'))
    };
    const envWithBrokenLimiter = { ...env, FEEDBACK_RATE_LIMITER: broken };
    const ip = '198.51.100.9';

    for (let i = 0; i < 5; i++) {
      const res = await worker.fetch(post(validPayload(), { ip }), envWithBrokenLimiter);
      expect(res.status).toBe(200);
    }
    const res = await worker.fetch(post(validPayload(), { ip }), envWithBrokenLimiter);
    expect(res.status).toBe(429);
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });

  test('keeps the fallback bounded under a sustained flood', async () => {
    const broken = { limit: jest.fn().mockRejectedValue(new Error('binding unavailable')) };
    const envWithBrokenLimiter = { ...env, FEEDBACK_RATE_LIMITER: broken };
    const ip = '198.51.100.77';

    let allowed = 0;
    for (let i = 0; i < 50; i++) {
      const res = await worker.fetch(post(validPayload(), { ip }), envWithBrokenLimiter);
      if (res.status === 200) allowed++;
      else expect(res.status).toBe(429);
    }
    expect(allowed).toBe(5);
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });

  test('the fallback does not throttle a different client', async () => {
    const broken = { limit: jest.fn().mockRejectedValue(new Error('binding unavailable')) };
    const envWithBrokenLimiter = { ...env, FEEDBACK_RATE_LIMITER: broken };

    for (let i = 0; i < 6; i++) {
      await worker.fetch(post(validPayload(), { ip: '192.0.2.5' }), envWithBrokenLimiter);
    }
    const res = await worker.fetch(post(validPayload(), { ip: '192.0.2.6' }), envWithBrokenLimiter);
    expect(res.status).toBe(200);
  });

});
