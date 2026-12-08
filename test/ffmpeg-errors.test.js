/**
 * FFmpeg failure translation.
 *
 * Every snippet below was captured by running the bundled bin/ffmpeg.exe, not
 * written from memory: a read-only destination, a truncated input, a stream
 * with no decoder, and an output codec with no encoder. The point of the
 * translator is that each one ends in something the user can do, with the raw
 * tail still available under "Technical details".
 */

const { translateFfmpegError } = require('../main/encoder');

describe('translateFfmpegError', () => {
  test('a read-only destination explains the lock and keeps the raw tail', () => {
    const stderr = [
      '      encoder         : Lavc63.17.100 libx264',
      '[out#0/mp4 @ 000001ab92c99180] Error opening output C:/Users/Ayin/AppData/Local/Temp/tmp.j7Q1D8OEoJ/locked.mp4: Permission denied',
      'Error opening output file C:/Users/Ayin/AppData/Local/Temp/tmp.j7Q1D8OEoJ/locked.mp4.',
      'Error opening output files: Permission denied'
    ].join('\n');

    const { message, details } = translateFfmpegError(1, stderr);

    expect(message).toMatch(/close/i);
    expect(message).toMatch(/read-only/);
    expect(message).not.toContain('FFmpeg exited');
    expect(details).toContain('Error opening output files: Permission denied');
  });

  test('a damaged input says the file did not arrive whole', () => {
    const stderr = [
      '[in#0 @ 00000257a0a56540] Error opening input: Invalid data found when processing input',
      'Error opening input file C:/Users/Ayin/AppData/Local/Temp/tmp.j7Q1D8OEoJ/rand.mp4.',
      'Error opening input files: Invalid data found when processing input'
    ].join('\n');

    const { message, details } = translateFfmpegError(1, stderr);

    expect(message).toMatch(/damaged or only partly downloaded/);
    expect(details).toContain('Invalid data found when processing input');
  });

  test('a stream without a decoder points at converting the clip', () => {
    // Captured from a clip whose codec tag this build has no decoder for.
    const stderr = [
      '      encoder         : Lavc63.17.100 libx264',
      '[vist#0:0/none @ 00000214b1109200] Decoding requested, but no decoder found for: none',
      'Error opening output file C:/Users/Ayin/AppData/Local/Temp/tmp.55O76NP4Y7/out6.mp4.',
      'Error opening output files: Invalid argument'
    ].join('\n');

    const { message, details } = translateFfmpegError(1, stderr);

    expect(message).toMatch(/cannot decode this clip/);
    expect(details).toContain('no decoder found for');
  });

  test('an output codec with no encoder names the formats that do work', () => {
    // Captured from `-c:v nosuchdec` against a real clip.
    const stderr = [
      '[vost#0:0 @ 000001bc868d8b40] Error selecting an encoder',
      'Error opening output file C:/Users/Ayin/AppData/Local/Temp/tmp.j7Q1D8OEoJ/out2.mp4.',
      'Error opening output files: Encoder not found'
    ].join('\n');

    const { message, details } = translateFfmpegError(1, stderr);

    expect(message).toMatch(/no encoder for the format/);
    expect(message).toContain('MP4 with H.264');
    expect(details).toContain('Encoder not found');
  });

  test('an unrecognized failure keeps the exit code and the tail', () => {
    const stderr = [
      'some unfamiliar line 1',
      'some unfamiliar line 2',
      'some unfamiliar line 3'
    ].join('\n');

    const { message, details } = translateFfmpegError(42, stderr);

    expect(message).toBe('FFmpeg exited with code 42.');
    expect(details).toContain('some unfamiliar line 3');
  });
});
