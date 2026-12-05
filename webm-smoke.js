// WebM smoke test against the real bundled ffmpeg (the new slim build with
// libvpx). Drives calculatePlan -> Encoder.runEncode -> ffprobe verification
// for VP9 (H.264 setting remap), AV1-in-WebM, and VP9 CRF auto mode.
const path = require('path');
const fs = require('fs');
const os = require('os');
const { execFileSync } = require('child_process');
const { calculatePlan } = require('./main/export-planner');
const { Encoder } = require('./main/encoder');

const FF = path.join(__dirname, 'bin', 'ffmpeg.exe');
const FP = path.join(__dirname, 'bin', 'ffprobe.exe');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'clipsend-webm-smoke-'));

let failures = 0;
let total = 0;
let mediaInfo = null; // assigned after the source is built
function check(name, ok, detail = '') {
  total++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  [' + detail + ']' : ''}`);
  if (!ok) failures++;
}

function probe(file) {
  const j = JSON.parse(execFileSync(FP, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file], { encoding: 'utf8' }));
  const vs = j.streams.find(s => s.codec_type === 'video');
  const as = j.streams.find(s => s.codec_type === 'audio');
  const [num, den] = String(vs.r_frame_rate).split('/').map(Number);
  return {
    filePath: file,
    width: vs.width,
    height: vs.height,
    frameRate: num / (den || 1),
    videoDuration: parseFloat(j.format.duration),
    audioTracks: as ? [{ audioOrdinal: 0, streamIndex: as.index }] : []
  };
}

// Minimal WAV (16-bit mono PCM) so the export has real audio to encode.
function writeSineWav(file, seconds, rate = 22050, freq = 440) {
  const n = Math.floor(seconds * rate);
  const data = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) {
    const v = Math.round(Math.sin(2 * Math.PI * freq * i / rate) * 12000);
    data.writeInt16LE(v, i * 2);
  }
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + data.length, 4); h.write('WAVE', 8);
  h.write('fmt ', 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write('data', 36); h.writeUInt32LE(data.length, 40);
  fs.writeFileSync(file, Buffer.concat([h, data]));
}

const CAPS = {
  nvenc: { h264: true, av1: true },
  qsv: { h264: true, av1: true },
  amf: { h264: false, av1: true },
  svtav1: true,
  libaom: true,
  libx264: true,
  vpx9: true,
  atempo: true
};

async function exportWebm(label, settings, expectCodec, sizeCapMB) {
  const out = path.join(TMP, `out-${label}.webm`);
  const plan = calculatePlan(mediaInfo, 0, mediaInfo.videoDuration, settings);
  check(`${label}: plan.codec = ${expectCodec}`, plan.codec === expectCodec, `got ${plan.codec}`);
  check(`${label}: container webm`, plan.container === 'webm', plan.container);
  check(`${label}: encoder resolved`, !!plan.encoder, plan.encoder);
  if (expectCodec === 'vp9') {
    check(`${label}: VP9 remap warning shown`, plan.warnings.some(w => w.id === 'webm-vp9'), JSON.stringify(plan.warnings.map(w => w.id)));
  }

  await new Encoder().runEncode(plan, out, () => {});
  check(`${label}: output exists`, fs.existsSync(out));
  const sizeMB = fs.statSync(out).size / (1024 * 1024);
  if (sizeCapMB) {
    check(`${label}: size ${sizeMB.toFixed(2)}MB <= ${sizeCapMB}MB cap`, sizeMB <= sizeCapMB + 0.05, sizeMB.toFixed(2));
  } else {
    console.log(`INFO  ${label}: size ${sizeMB.toFixed(2)}MB (CRF, unbounded)`);
  }

  const j = JSON.parse(execFileSync(FP, ['-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', out], { encoding: 'utf8' }));
  const vs = j.streams.find(s => s.codec_type === 'video');
  const as = j.streams.find(s => s.codec_type === 'audio');
  check(`${label}: video codec ${vs.codec_name}`, vs.codec_name === expectCodec, vs.codec_name);
  check(`${label}: audio is opus`, !!as && as.codec_name === 'opus', as && as.codec_name);
  try {
    execFileSync(FF, ['-v', 'error', '-i', out, '-f', 'null', '-'], { stdio: 'pipe' });
    check(`${label}: full decode OK`, true);
  } catch (e) {
    check(`${label}: full decode OK`, false, String(e.message).slice(0, 120));
  }
}

(async () => {
  const srcInput = process.env.SMOKE_SRC || path.join(TMP, 'source.mp4');
  // Mux a generated WAV into the video so the export has audio.
  const wav = path.join(TMP, 'sine.wav');
  writeSineWav(wav, 10);
  const src = path.join(TMP, 'source-audio.mp4');
  execFileSync(FF, ['-y', '-i', srcInput, '-i', wav, '-c:v', 'copy', '-c:a', 'aac', '-shortest', src], { stdio: 'pipe' });
  console.log('source ready:', (fs.statSync(src).size / 1024).toFixed(0), 'KB');
  mediaInfo = probe(src);

  try {
    // WebM + H.264 setting -> VP9 2-pass size-limit
    await exportWebm('vp9-size', {
      mode: 'size-limit', targetSizeMB: 10, audioBitrateKbps: 128,
      outputFormat: 'webm', hwAccel: 'cpu', encoders: CAPS
    }, 'vp9', 10);

    // WebM + AV1 setting -> AV1-in-WebM 2-pass
    await exportWebm('av1-size', {
      mode: 'size-limit', targetSizeMB: 10, audioBitrateKbps: 128,
      outputFormat: 'webm', videoCodec: 'av1', hwAccel: 'cpu', encoders: CAPS
    }, 'av1', 10);

    // WebM + H.264 auto mode -> VP9 CRF single-pass
    await exportWebm('vp9-auto', {
      mode: 'auto', crfValue: 32,
      outputFormat: 'webm', hwAccel: 'cpu', encoders: CAPS
    }, 'vp9', null);
  } catch (e) {
    console.error('SMOKE ERROR:', e && e.message);
    if (e && e.ffmpegStderr) console.error(e.ffmpegStderr.split('\n').slice(-15).join('\n'));
    failures++;
  }

  console.log(`\n${total - failures}/${total} checks passed`);
  fs.rmSync(TMP, { recursive: true, force: true });
  process.exit(failures ? 1 : 0);
})();
