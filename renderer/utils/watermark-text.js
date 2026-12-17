// Pure text rules for the typed watermark. The renderer draws the text on a
// canvas and the export reuses the image overlay path, so everything a unit
// test needs to pin down (length, whitespace, wrapping) lives here.

export const WATERMARK_TEXT_MAX_LENGTH = 40;

const MAX_LINES = 3;
const LINE_CHARS = 18;

/**
 * Trim and collapse whitespace, cap the length, and return null when nothing
 * is left. A blank or whitespace-only handle never becomes a watermark.
 */
export function normalizeWatermarkText(raw) {
  if (typeof raw !== 'string') return null;
  const clean = raw.replace(/\s+/g, ' ').trim();
  if (!clean) return null;
  const capped = clean.slice(0, WATERMARK_TEXT_MAX_LENGTH).trim();
  return capped || null;
}

/**
 * Split a handle into lines that stay readable at the overlay size. Words
 * wrap at spaces, a single token longer than a line hard-splits, and the
 * result is capped at three lines.
 */
export function wrapWatermarkText(text, maxChars = LINE_CHARS) {
  if (!text) return [];
  const value = String(text);
  const limit = Math.max(1, maxChars);
  const lines = [];
  let line = '';

  for (const word of value.split(' ')) {
    let rest = word;
    while (rest.length > 0) {
      if (line && line.length + 1 + rest.length <= limit) {
        line += ' ' + rest;
        rest = '';
      } else if (!line && rest.length <= limit) {
        line = rest;
        rest = '';
      } else if (line) {
        lines.push(line);
        line = '';
      } else {
        // A single token wider than one line: keep the break inside it.
        lines.push(rest.slice(0, limit));
        rest = rest.slice(limit);
      }
    }
  }
  if (line) lines.push(line);
  if (lines.length <= MAX_LINES) return lines;
  // Word wrapping ran past the line cap because several medium words left
  // gaps at the breaks. Split the whole text into even chunks instead so a
  // 40-character handle never loses trailing characters to the cap.
  const chunk = Math.ceil(value.length / MAX_LINES);
  const balanced = [];
  for (let i = 0; i < value.length; i += chunk) {
    balanced.push(value.slice(i, i + chunk).trim());
  }
  return balanced.filter(Boolean);
}
