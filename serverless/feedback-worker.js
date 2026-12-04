/**
 * ClipSend feedback proxy (Cloudflare Worker).
 *
 * The ClipSend desktop app POSTs feedback JSON here instead of calling the
 * Discord webhook directly. The webhook URL is stored ONLY as a Cloudflare
 * Worker secret (env.DISCORD_WEBHOOK_URL) — it never ships inside the
 * installer, never appears in the repo, and can be rotated without shipping
 * a new build.
 *
 * Deploy:
 *   npm i -g wrangler        # or: npx wrangler
 *   cd serverless
 *   wrangler deploy
 *   echo "https://discord.com/api/webhooks/..." | wrangler secret put DISCORD_WEBHOOK_URL
 *
 * Abuse protection, in order of application:
 *   1. Browser requests are rejected (an Origin header means a web page, not
 *      the desktop app, which posts from the Electron main process).
 *   2. A per-IP rate limit: the FEEDBACK_RATE_LIMITER binding when deployed
 *      with wrangler.toml (5/min per Cloudflare location), plus an in-isolate
 *      fallback so local dev and unbound deploys still throttle.
 *   3. A hard body-size cap and the existing field validation.
 * None of this is a security boundary (the worker URL is public by design);
 * it keeps a single client from flooding the Discord webhook.
 */

// Accept requests only from the ClipSend app's public feedback form.
const ALLOWED_TYPES = new Set(['bug', 'feature', 'general']);
const MAX_MESSAGE_LENGTH = 1000;
const MAX_CONTACT_LENGTH = 100;
const MAX_BODY_BYTES = 8 * 1024;
const RATE_LIMIT_MAX = 5;
const RATE_LIMIT_WINDOW_MS = 60 * 1000;

// Last-resort throttle when the rate-limit binding is absent (local dev, or a
// deploy from an older wrangler config). Isolate-local, so approximate.
const recentByClient = new Map();

function json(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      ...extraHeaders
    }
  });
}

async function isRateLimited(request, env) {
  const key = request.headers.get('CF-Connecting-IP') || 'unknown';

  const limiter = env && env.FEEDBACK_RATE_LIMITER;
  if (limiter && typeof limiter.limit === 'function') {
    try {
      const { success } = await limiter.limit({ key });
      return !success;
    } catch (e) {
      console.error('Rate limiter failed, using local fallback:', e);
    }
  }

  const now = Date.now();
  const hits = (recentByClient.get(key) || []).filter(t => now - t < RATE_LIMIT_WINDOW_MS);
  // Keep only the first RATE_LIMIT_MAX hits in the window: once a client is
  // over, there is nothing to gain by remembering every further request, and
  // an unbounded array would grow for the rest of the window.
  const blocked = hits.length >= RATE_LIMIT_MAX;
  if (!blocked) hits.push(now);
  recentByClient.set(key, hits);

  // Bound the map so a long-lived isolate cannot grow it without limit.
  // Stale entries go first; if more than 500 clients are active inside one
  // window, evict the oldest key so the map still has a hard ceiling.
  if (recentByClient.size > 500) {
    for (const [client, times] of recentByClient) {
      if (!times.some(t => now - t < RATE_LIMIT_WINDOW_MS)) recentByClient.delete(client);
    }
    while (recentByClient.size > 500) {
      recentByClient.delete(recentByClient.keys().next().value);
    }
  }

  return blocked;
}

async function readBodyWithCap(request) {
  const declaredLength = Number(request.headers.get('content-length'));
  if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) return null;
  if (!request.body) return '';

  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_BODY_BYTES) {
        try { await reader.cancel(); } catch (e) { /* already gone */ }
        return null;
      }
      chunks.push(value);
    }
  } finally {
    if (typeof reader.releaseLock === 'function') reader.releaseLock();
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

function buildEmbed({ type, message, contact, version }) {
  let color = 0x808080; // Gray for general
  let titleEmoji = '💬';
  let typeName = 'General Feedback';

  if (type === 'bug') {
    color = 0xFF4444; // Red
    titleEmoji = '🐛';
    typeName = 'Bug Report';
  } else if (type === 'feature') {
    color = 0x44AAFF; // Blue
    titleEmoji = '💡';
    typeName = 'Feature Request';
  }

  const embed = {
    author: { name: 'New Feedback Submission' },
    title: `${titleEmoji} ${typeName}`,
    description: message,
    color,
    timestamp: new Date().toISOString(),
    footer: { text: 'ClipSend Feedback' },
    fields: [{ name: 'App Version', value: version || 'Unknown', inline: true }]
  };

  if (contact && contact.trim().length > 0) {
    embed.fields.push({
      name: 'Submitted by',
      value: contact.substring(0, MAX_CONTACT_LENGTH),
      inline: true
    });
  }

  return embed;
}

export default {
  async fetch(request, env) {
    if (request.method !== 'POST') {
      return json({ success: false, error: 'Method not allowed.' }, 405);
    }

    // Browsers always attach Origin to a cross-origin POST; the desktop app
    // posts from main and sends none. This alone stops drive-by page spam.
    if (request.headers.get('Origin')) {
      return json({ success: false, error: 'Browser requests are not accepted.' }, 403);
    }

    if (await isRateLimited(request, env)) {
      return json(
        { success: false, error: 'Too many submissions. Please wait a minute and try again.' },
        429,
        { 'Retry-After': '60' }
      );
    }

    // Trim in case a trailing space/newline slipped into the secret during
    // `wrangler secret put` (common on Windows when pasting).
    const webhookUrl = (env.DISCORD_WEBHOOK_URL || '').trim();
    if (!webhookUrl) {
      console.error('DISCORD_WEBHOOK_URL secret is not configured.');
      return json({ success: false, error: 'Feedback service is not configured.' }, 500);
    }

    // Read with a running cap so a chunked request cannot make the worker
    // buffer an unbounded body just to reject it afterwards.
    let rawBody;
    try {
      rawBody = await readBodyWithCap(request);
    } catch (e) {
      return json({ success: false, error: 'Could not read the request body.' }, 400);
    }
    if (rawBody === null) {
      return json({ success: false, error: 'Feedback is too large.' }, 413);
    }
    let payload;
    try {
      payload = JSON.parse(rawBody);
    } catch (e) {
      return json({ success: false, error: 'Invalid JSON payload.' }, 400);
    }

    // --- Validate (server-side copy of the app's client-side checks) ---
    let { type, message, contact, version } = payload || {};

    if (typeof message !== 'string' || message.trim().length < 10) {
      return json({ success: false, error: 'Message too short — please add more detail.' }, 400);
    }
    if (message.length > MAX_MESSAGE_LENGTH) {
      message = message.substring(0, MAX_MESSAGE_LENGTH) + '...';
    }
    if (!ALLOWED_TYPES.has(type)) {
      type = 'general';
    }
    contact = typeof contact === 'string' ? contact.substring(0, MAX_CONTACT_LENGTH) : '';
    version = typeof version === 'string' ? version.substring(0, 30) : 'Unknown';

    const embed = buildEmbed({ type, message, contact, version });

    try {
      const response = await fetch(webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ embeds: [embed] })
      });

      if (!response.ok) {
        console.error(`Discord webhook returned ${response.status} ${response.statusText}`);
        return json({ success: false, error: `Discord API returned ${response.status}` }, 502);
      }

      return json({ success: true });
    } catch (e) {
      console.error('Failed to reach Discord webhook:', e);
      // Include the underlying cause so a misconfigured secret (e.g. trailing
      // whitespace) is easy to spot instead of a generic message.
      return json({ success: false, error: 'Could not reach Discord.', detail: e.message }, 502);
    }
  }
};
