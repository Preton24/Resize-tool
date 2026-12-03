// Resize tool: crops/resizes images and videos to EXACT pixel sizes with ffmpeg.
const express = require('express');
const multer = require('multer');
const { spawn, execFile } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PORT = process.env.PORT || 3000;
const BREW = '/opt/homebrew/bin';
const FFMPEG = fs.existsSync(`${BREW}/ffmpeg`) ? `${BREW}/ffmpeg` : 'ffmpeg';
const FFPROBE = fs.existsSync(`${BREW}/ffprobe`) ? `${BREW}/ffprobe` : 'ffprobe';
// Nothing is kept on the server: uploads and outputs live in a temp folder and are deleted as soon as the
// browser has downloaded them (the browser keeps the results in its own history), or after an hour at most.
const WORK = path.join(os.tmpdir(), 'resize-tool');
const UPLOADS = path.join(WORK, 'uploads');
const OUTPUT = path.join(WORK, 'output');
const MAX_AGE = 60 * 60 * 1000;
const PRESETS = path.join(__dirname, 'presets.json');

const IMAGE_EXT = ['.png', '.jpg', '.jpeg', '.webp', '.heic', '.heif', '.tif', '.tiff', '.bmp', '.gif'];
const VIDEO_EXT = ['.mov', '.mp4', '.m4v', '.webm', '.mkv', '.avi'];
const FPS = 30; // always output exactly 30 fps: header/search videos must be 30 or 60, previews max 30

// Start clean every time.
fs.rmSync(WORK, { recursive: true, force: true });
fs.mkdirSync(path.join(UPLOADS, '_tmp'), { recursive: true });
fs.mkdirSync(OUTPUT, { recursive: true });

// ---------- helpers ----------

const kindOf = (p) => {
  const ext = path.extname(p).toLowerCase();
  return IMAGE_EXT.includes(ext) ? 'image' : VIDEO_EXT.includes(ext) ? 'video' : null;
};

// Turn a client-supplied relative path into a safe one (no "..", no absolute paths).
const safeRel = (p) =>
  String(p).replace(/\\/g, '/').split('/').filter((s) => s && s !== '.' && s !== '..').join('/');

const parseSize = (s) => {
  const m = /^(\d{2,5})x(\d{2,5})$/.exec(String(s));
  return m ? { W: +m[1], H: +m[2] } : null;
};

const parseRate = (r) => {
  const [n, d] = String(r || '0/0').split('/').map(Number);
  return d ? n / d : 0;
};

const run = (cmd, args) =>
  new Promise((resolve, reject) =>
    execFile(cmd, args, { maxBuffer: 16 << 20 }, (err, stdout, stderr) =>
      err ? reject(new Error(stderr.trim() || err.message)) : resolve(stdout)));

// Displayed width/height (rotation-aware), fps, duration, pixel format, audio stream count.
async function probe(file) {
  const out = await run(FFPROBE, [
    '-v', 'error', '-of', 'json',
    '-show_entries',
    'stream=codec_type,width,height,avg_frame_rate,r_frame_rate,pix_fmt:stream_side_data=rotation:stream_tags=rotate:format=duration',
    file,
  ]);
  const j = JSON.parse(out);
  const streams = j.streams || [];
  const v = streams.find((s) => s.codec_type === 'video');
  if (!v) throw new Error('no image/video stream');
  const rot = Number((v.side_data_list || []).find((d) => d.rotation != null)?.rotation ?? v.tags?.rotate ?? 0);
  const swap = Math.abs(rot) % 180 === 90;
  return {
    width: swap ? v.height : v.width,
    height: swap ? v.width : v.height,
    fps: parseRate(v.avg_frame_rate) || parseRate(v.r_frame_rate),
    pixFmt: v.pix_fmt,
    duration: Number(j.format?.duration) || 0,
    audioStreams: streams.filter((s) => s.codec_type === 'audio').length,
  };
}

// Runs ffmpeg, reporting progress (0..1) from -progress output when a duration is known.
function ffmpeg(args, duration, onProgress) {
  return new Promise((resolve, reject) => {
    const p = spawn(FFMPEG, ['-hide_banner', '-nostdin', '-y', '-loglevel', 'error', '-nostats', '-progress', 'pipe:1', ...args]);
    let stderr = '';
    p.stderr.on('data', (d) => (stderr = (stderr + d).slice(-4000)));
    p.stdout.on('data', (d) => {
      const m = [...String(d).matchAll(/out_time_us=(\d+)/g)].pop();
      if (m && duration) onProgress(Math.min(0.99, m[1] / 1e6 / duration));
    });
    p.on('error', reject);
    p.on('close', (code) =>
      code === 0 ? resolve() : reject(new Error(stderr.trim().split('\n').slice(-3).join(' ') || `ffmpeg exited with ${code}`)));
  });
}

// ---------- filter building ----------

// Crop offsets (Cover) and pad offsets (Fit) for each anchor.
const CROP_POS = {
  center: ['(iw-ow)/2', '(ih-oh)/2'], top: ['(iw-ow)/2', '0'], bottom: ['(iw-ow)/2', 'ih-oh'],
  left: ['0', '(ih-oh)/2'], right: ['iw-ow', '(ih-oh)/2'],
};
const PAD_POS = {
  center: ['(ow-iw)/2', '(oh-ih)/2'], top: ['(ow-iw)/2', '0'], bottom: ['(ow-iw)/2', 'oh-ih'],
  left: ['0', '(oh-ih)/2'], right: ['ow-iw', '(oh-ih)/2'],
};

function scaleChain({ W, H, mode, anchor, color }) {
  if (mode === 'stretch') return `scale=${W}:${H}:flags=lanczos,setsar=1`;
  if (mode === 'fit') {
    const [x, y] = PAD_POS[anchor];
    return `scale=${W}:${H}:force_original_aspect_ratio=decrease:flags=lanczos,pad=${W}:${H}:${x}:${y}:color=${color},setsar=1`;
  }
  const [x, y] = CROP_POS[anchor];
  return `scale=${W}:${H}:force_original_aspect_ratio=increase:flags=lanczos,crop=${W}:${H}:${x}:${y},setsar=1`;
}

// Images: flatten onto the background colour (so transparent areas get a real colour), then rgb24 = no alpha.
function imageArgs(src, out, o) {
  const fc =
    `color=c=${o.color}:s=${o.W}x${o.H},format=rgba[bg];` +
    `[0:v]${scaleChain(o)},format=rgba[fg];` +
    `[bg][fg]overlay=shortest=1,format=rgb24`;
  const enc = o.imageFormat === 'jpg' ? ['-c:v', 'mjpeg', '-q:v', '2', '-pix_fmt', 'yuvj444p'] : ['-c:v', 'png'];
  return ['-i', src, '-filter_complex', fc, '-frames:v', '1', '-update', '1', ...enc, out];
}

// Videos: H.264 High, yuv420p, crf 16, exactly 30 fps (24/25 fps get frames repeated, 60 fps get frames dropped;
// the length never changes), BT.709 SDR colour, audio removed or replaced by silence.
// The output gets exactly as many 30 fps frames as the source's full (container) duration needs, rounded up,
// so it is never shorter than the source: the last frame is held (tpad) if the video stream ends early.
function videoArgs(src, out, o, duration) {
  const frames = Math.max(1, Math.ceil(duration * FPS - 0.001));
  const vf = `${scaleChain(o)},fps=${FPS},tpad=stop_mode=clone:stop_duration=${(duration + 1).toFixed(3)},scale=out_color_matrix=bt709:out_range=tv,format=yuv420p,setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv`;
  const audio = o.silentAudio
    ? ['-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=44100']
    : [];
  const map = o.silentAudio
    ? ['-map', '0:v:0', '-map', '1:a:0', '-c:a', 'aac', '-b:a', '256k', '-shortest']
    : ['-map', '0:v:0', '-an'];
  return [
    '-i', src, ...audio, '-vf', vf, ...map, '-frames:v', String(frames),
    '-c:v', 'libx264', '-profile:v', 'high', '-pix_fmt', 'yuv420p', '-crf', '16', '-preset', 'slow',
    '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv',
    '-movflags', '+faststart', '-map_metadata', '-1', out,
  ];
}

// ---------- jobs (one at a time) ----------

const jobs = new Map();
let queue = Promise.resolve();

function listFiles(dir, base = dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    return e.isDirectory() ? listFiles(full, base) : [path.relative(base, full).split(path.sep).join('/')];
  });
}

function runStamp() {
  const d = new Date(), p = (n) => String(n).padStart(2, '0');
  let stamp = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}`;
  for (let i = 2; fs.existsSync(path.join(OUTPUT, stamp)); i++) stamp = stamp.replace(/(_\d+)?$/, `_${i}`);
  return stamp;
}

async function processItem(job, item, sourceInfo) {
  const o = { ...job.opts, W: item.W, H: item.H };
  const src = path.join(job.srcDir, item.src);
  const out = path.join(job.outDir, item.out);
  fs.mkdirSync(path.dirname(out), { recursive: true });

  const info = sourceInfo[item.src] ||= await probe(src);
  item.source = `${info.width}x${info.height}`;

  if (item.kind === 'video') {
    if (item.W % 2 || item.H % 2) throw new Error('H.264 yuv420p needs even width and height');
    await ffmpeg(videoArgs(src, out, o, info.duration), info.duration, (p) => (item.progress = p));
  } else {
    await ffmpeg(imageArgs(src, out, o));
  }

  // Verify the real output with ffprobe.
  const r = await probe(out);
  item.measured = `${r.width}x${r.height}`;
  const pick = ({ width, height, fps, duration }) =>
    item.kind === 'video' ? { width, height, fps, duration } : { width, height };
  item.before = pick(info);
  item.after = pick(r);
  const problems = [];
  if (r.width !== item.W || r.height !== item.H) problems.push(`dimensions ${item.measured} ≠ ${item.W}x${item.H}`);
  if (item.kind === 'image' && /^(rgba|bgra|argb|abgr|ya\d|yuva|gbrap|pal8)/.test(r.pixFmt)) problems.push(`has alpha (${r.pixFmt})`);
  if (item.kind === 'video') {
    if (!o.silentAudio && r.audioStreams) problems.push('has an audio stream');
    if (o.silentAudio && !r.audioStreams) problems.push('missing audio stream');
    if (Math.abs(r.fps - FPS) > 0.01) problems.push(`${r.fps.toFixed(2)} fps, expected ${FPS}`);
    if (r.duration < 5 || r.duration > 30) item.warnings.push(`${r.duration.toFixed(2)}s: Apple header/search videos must be 5–30 s`);
    else if (r.duration < 15) item.warnings.push(`${r.duration.toFixed(2)}s: fine for header/search (5–30 s), too short for an app preview (15–30 s)`);
    if (r.duration < info.duration - 0.5 / FPS || r.duration > info.duration + 1.5 / FPS)
      problems.push(`duration ${r.duration.toFixed(3)}s vs source ${info.duration.toFixed(3)}s`);
    item.details = `${r.fps.toFixed(2)} fps · ${r.duration.toFixed(2)}s · ${r.audioStreams ? 'silent audio' : 'no audio'}`;
  } else {
    item.details = r.pixFmt;
  }
  if (problems.length) {
    fs.rmSync(out, { force: true }); // never leave an invalid asset in the output / zip
    throw new Error(problems.join('; ') + ' (output removed)');
  }
}

async function runJob(job) {
  const sourceInfo = {};
  for (const item of job.items) {
    item.state = 'running';
    try {
      await processItem(job, item, sourceInfo);
      item.state = 'done';
    } catch (e) {
      item.state = 'error';
      item.error = e.message;
    }
    item.progress = 1;
  }
  job.finishedAt = Date.now();
  job.done = true;
}

// ---------- routes ----------

const app = express();
app.use(express.static(path.join(__dirname, 'public'), { setHeaders: (res) => res.set('Cache-Control', 'no-cache') }));

app.get('/api/presets', (req, res) => res.type('json').send(fs.readFileSync(PRESETS, 'utf8')));

const uploadsSeen = new Map(); // uploadId -> last used

// The browser is done with a set of source files ("Clear files", or the page was closed).
app.delete('/api/upload/:id', (req, res) => {
  const id = safeRel(req.params.id);
  if (id && id !== '_tmp') fs.rmSync(path.join(UPLOADS, id), { recursive: true, force: true });
  uploadsSeen.delete(id);
  res.json({ ok: true });
});

const upload = multer({ dest: path.join(UPLOADS, '_tmp') });

// Files arrive with a parallel JSON array of relative paths (keeps en/, de/, ...).
app.post('/api/upload', upload.array('files'), async (req, res) => {
  const id = /^[a-f0-9]{16}$/.test(req.body.uploadId || '') ? req.body.uploadId : crypto.randomBytes(8).toString('hex');
  const dir = path.join(UPLOADS, id);
  uploadsSeen.set(id, Date.now());
  let paths = [];
  try { paths = JSON.parse(req.body.paths || '[]'); } catch {}
  const files = [], skipped = [];
  for (const [i, f] of (req.files || []).entries()) {
    const rel = safeRel(paths[i] || f.originalname);
    const kind = kindOf(rel);
    if (!rel || !kind) { fs.rmSync(f.path, { force: true }); skipped.push(rel || f.originalname); continue; }
    const dest = path.join(dir, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.renameSync(f.path, dest);
    try {
      const { width, height, fps, duration } = await probe(dest);
      files.push({ path: rel, kind, width, height, fps, duration });
    } catch (e) {
      files.push({ path: rel, kind, error: `unreadable: ${e.message}` });
    }
  }
  res.json({ uploadId: id, files, skipped });
});

app.post('/api/process', express.json(), (req, res) => {
  const b = req.body || {};
  const srcDir = path.join(UPLOADS, safeRel(b.uploadId || ''));
  if (!b.uploadId || !fs.existsSync(srcDir)) return res.status(400).json({ error: 'unknown uploadId' });
  uploadsSeen.set(safeRel(b.uploadId), Date.now());
  const sizes = [...new Set(b.sizes || [])].map(parseSize);
  if (!sizes.length || sizes.some((s) => !s)) return res.status(400).json({ error: 'sizes must be like "1290x2796"' });
  const opts = {
    mode: ['cover', 'fit', 'stretch'].includes(b.mode) ? b.mode : 'cover',
    anchor: CROP_POS[b.anchor] ? b.anchor : 'center',
    color: /^#[0-9a-f]{6}$/i.test(b.color || '') ? b.color.replace('#', '0x') : '0xFFFFFF',
    imageFormat: b.imageFormat === 'jpg' ? 'jpg' : 'png',
    silentAudio: !!b.silentAudio,
  };

  const runId = runStamp();
  const job = { id: crypto.randomBytes(8).toString('hex'), runId, uploadId: safeRel(b.uploadId), srcDir, outDir: path.join(OUTPUT, runId), opts, items: [], done: false };
  const files = listFiles(srcDir).filter(kindOf);
  for (const { W, H } of sizes) {
    for (const src of files) {
      const kind = kindOf(src);
      const ext = kind === 'video' ? '.mp4' : `.${opts.imageFormat}`;
      const out = `${W}x${H}/${src.slice(0, -path.extname(src).length)}${ext}`;
      job.items.push({ src, kind, W, H, out, state: 'queued', progress: 0, warnings: [] });
    }
  }
  fs.mkdirSync(job.outDir, { recursive: true });
  jobs.set(job.id, job);
  queue = queue.then(() => runJob(job));
  res.json({ jobId: job.id, runId });
});

app.get('/api/jobs/:id', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: 'unknown job' });
  const { id, runId, items, done } = job;
  res.json({ id, runId, items, done });
});

// One finished output; the browser fetches each once and stores it in its own history.
app.get('/api/jobs/:id/file', (req, res) => {
  const job = jobs.get(req.params.id);
  const item = job?.items.find((i) => i.out === req.query.out && i.state === 'done');
  if (!item) return res.status(404).send('not found');
  res.sendFile(path.join(job.outDir, item.out));
});

// The browser has everything it needs: delete the outputs.
app.delete('/api/jobs/:id', (req, res) => {
  const job = jobs.get(req.params.id);
  if (job?.done) dropJob(job);
  res.json({ ok: true });
});

function dropJob(job) {
  fs.rmSync(job.outDir, { recursive: true, force: true });
  jobs.delete(job.id);
}

// Safety net for tabs that were closed mid-way: delete anything older than MAX_AGE.
setInterval(() => {
  const old = Date.now() - MAX_AGE;
  for (const job of jobs.values()) if (job.done && job.finishedAt < old) dropJob(job);
  for (const [id, t] of uploadsSeen) {
    if (t < old && ![...jobs.values()].some((j) => !j.done && j.uploadId === id)) {
      fs.rmSync(path.join(UPLOADS, id), { recursive: true, force: true });
      uploadsSeen.delete(id);
    }
  }
}, 5 * 60 * 1000).unref();

app.listen(PORT, () => console.log(`Resize tool: http://localhost:${PORT}`));
