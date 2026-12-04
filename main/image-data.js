/**
 * Decode a base64 PNG sent over IPC (the renderer bakes watermark opacity on
 * a canvas and hands the result to main as a bare base64 string).
 *
 * The old handler decoded whatever string it got straight into a Buffer. A
 * renderer bug (or a compromised one) could ask main to allocate and write
 * hundreds of megabytes into %TEMP%. A watermark is a logo, so cap it and
 * require the PNG signature before anything touches disk.
 */

const MAX_TEMP_IMAGE_BYTES = 10 * 1024 * 1024; // 10 MB decoded
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/**
 * @param {string} input bare base64 PNG (no data: prefix)
 * @param {number} [maxBytes]
 * @returns {{ success: true, data: Buffer } | { success: false, error: string }}
 */
function decodePngBase64(input, maxBytes = MAX_TEMP_IMAGE_BYTES) {
  if (typeof input !== 'string') return { success: false, error: 'No image data' };
  const raw = input.trim();
  if (!raw) return { success: false, error: 'No image data' };

  // Reject on the encoded length first: 4 base64 chars carry 3 bytes, so this
  // avoids allocating a buffer for something that is already too large.
  if (raw.length > Math.ceil(maxBytes / 3) * 4 + 4) {
    return { success: false, error: 'Image is too large (max 10 MB)' };
  }

  const data = Buffer.from(raw, 'base64');
  if (data.length === 0) return { success: false, error: 'No image data' };
  if (data.length > maxBytes) {
    return { success: false, error: 'Image is too large (max 10 MB)' };
  }
  if (data.length < PNG_SIGNATURE.length || !data.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) {
    return { success: false, error: 'Expected a PNG image' };
  }

  return { success: true, data };
}

module.exports = { decodePngBase64, MAX_TEMP_IMAGE_BYTES };
