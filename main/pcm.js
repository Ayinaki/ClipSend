/**
 * Raw little-endian 16-bit PCM helpers shared by the waveform extractor and
 * its worker thread.
 *
 * Both used to build an Int16Array view straight over the incoming Buffer.
 * A typed-array view requires a 2-byte-aligned byteOffset, and a Buffer that
 * came from Buffer.concat()/subarray() is not guaranteed to be aligned; an
 * unaligned view throws a RangeError that loses the whole waveform (and with
 * it the Tighten action). This module keeps the fast zero-copy path for the
 * usual aligned case and copies only when it has to.
 */

/**
 * @param {Buffer} data - raw s16le bytes (an odd trailing byte is ignored)
 * @returns {Int16Array}
 */
function toInt16Samples(data) {
  const sampleCount = Math.floor((data.length || 0) / 2);
  if (sampleCount === 0) return new Int16Array(0);

  if (data.byteOffset % 2 === 0) {
    return new Int16Array(data.buffer, data.byteOffset, sampleCount);
  }

  const samples = new Int16Array(sampleCount);
  for (let i = 0; i < sampleCount; i++) {
    samples[i] = data.readInt16LE(i * 2);
  }
  return samples;
}

module.exports = { toInt16Samples };
