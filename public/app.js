const $ = (s) => document.querySelector(s);
const state = { uploadId: null, files: [], sizes: new Set() };
const fmt = (s) => s.replace('x', '×');
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// ---------- sizes ----------

function chip(size, on = false) {
  const b = document.createElement('button');
  b.className = 'chip' + (on ? ' on' : '');
  b.textContent = fmt(size);
  if (on) state.sizes.add(size);
  b.onclick = () => {
    b.classList.toggle('on');
    b.classList.contains('on') ? state.sizes.add(size) : state.sizes.delete(size);
    update();
  };
  return b;
}

fetch('/api/presets').then((r) => r.json()).then((groups) => {
  for (const g of groups) {
    const row = document.createElement('div');
    row.className = 'group';
    row.innerHTML = `<span class="group-name">${esc(g.name)}</span>`;
    g.sizes.forEach((s) => row.append(chip(s)));
    if (g.note) row.insertAdjacentHTML('beforeend', `<span class="muted small-note">${esc(g.note)}</span>`);
    $('#presets').append(row);
  }
});

// Accepts "1242x2688", "1242 × 2688", "1242 by 2688 px", "1242, 2688", … Returns true if a size was added.
function addCustom({ quiet = false } = {}) {
  const v = $('#custom').value.trim();
  if (!v) return false;
  const m = /^(\d{2,5})\s*(?:px)?\s*(?:x|×|\*|,|by|\s)\s*(\d{2,5})\s*(?:px)?$/i.exec(v);
  if (!m) { if (!quiet) alert('Enter a size like 1242x2688'); return false; }
  const size = `${+m[1]}x${+m[2]}`;
  const existing = [...document.querySelectorAll('.chip')].find((c) => c.textContent === fmt(size));
  if (existing) { if (!existing.classList.contains('on')) existing.click(); }
  else $('#custom-chips').append(chip(size, true));
  $('#custom').value = '';
  update();
  return true;
}
$('#add-custom').onclick = () => addCustom();
$('#custom').addEventListener('keydown', (e) => { if (e.key === 'Enter') addCustom(); });
$('#custom').oninput = () => update();

// ---------- files ----------

const drop = $('#drop');
drop.ondragover = (e) => { e.preventDefault(); drop.classList.add('over'); };
drop.ondragleave = () => drop.classList.remove('over');
drop.ondrop = async (e) => {
  e.preventDefault();
  drop.classList.remove('over');
  const entries = [...e.dataTransfer.items].map((i) => i.webkitGetAsEntry && i.webkitGetAsEntry()).filter(Boolean);
  const files = [];
  for (const entry of entries) await walk(entry, '', files);
  uploadFiles(files);
};

// Recursively read a dropped file/folder, keeping its relative path.
async function walk(entry, prefix, out) {
  if (entry.isFile) {
    const file = await new Promise((res, rej) => entry.file(res, rej));
    out.push({ file, path: prefix + file.name });
  } else if (entry.isDirectory) {
    const reader = entry.createReader();
    let batch;
    do {
      batch = await new Promise((res, rej) => reader.readEntries(res, rej));
      for (const e of batch) await walk(e, `${prefix}${entry.name}/`, out);
    } while (batch.length);
  }
}

$('#pick-files').onchange = (e) => uploadFiles([...e.target.files].map((f) => ({ file: f, path: f.name })));
$('#pick-folder').onchange = (e) => uploadFiles([...e.target.files].map((f) => ({ file: f, path: f.webkitRelativePath || f.name })));

async function uploadFiles(list) {
  list = list.filter((f) => !f.file.name.startsWith('.'));
  if (!list.length) return;
  const fd = new FormData();
  if (state.uploadId) fd.append('uploadId', state.uploadId);
  fd.append('paths', JSON.stringify(list.map((f) => f.path)));
  list.forEach((f) => fd.append('files', f.file));
  $('#upload-status').textContent = `Uploading ${list.length} file(s)…`;
  try {
    const r = await (await fetch('/api/upload', { method: 'POST', body: fd })).json();
    state.uploadId = r.uploadId;
    for (const f of r.files) {
      state.files = state.files.filter((x) => x.path !== f.path).concat(f);
    }
    state.files.sort((a, b) => a.path.localeCompare(b.path));
    $('#upload-status').textContent = r.skipped.length ? `Skipped (not an image/video): ${r.skipped.join(', ')}` : '';
  } catch (e) {
    $('#upload-status').textContent = `Upload failed: ${e.message}`;
  }
  ['#pick-files', '#pick-folder'].forEach((s) => ($(s).value = ''));
  update();
}

$('#clear').onclick = () => {
  if (state.uploadId) fetch(`/api/upload/${state.uploadId}`, { method: 'DELETE' });
  state.uploadId = null;
  state.files = [];
  $('#upload-status').textContent = '';
  update();
};
// Let the server delete the source files when the tab closes.
addEventListener('pagehide', () => state.uploadId && fetch(`/api/upload/${state.uploadId}`, { method: 'DELETE', keepalive: true }));

// ---------- render ----------

function update() {
  const tbody = $('#inputs tbody');
  tbody.innerHTML = '';
  for (const f of state.files) {
    const tooSmall = [...state.sizes].filter((s) => {
      const [W, H] = s.split('x').map(Number);
      return f.width < W || f.height < H;
    });
    const note = f.error ? `<span class="bad">${esc(f.error)}</span>`
      : tooSmall.length ? `<span class="warn">⚠ smaller than ${tooSmall.map(fmt).join(', ')} (will upscale)</span>` : '';
    tbody.insertAdjacentHTML('beforeend', `<tr>
      <td class="mono">${esc(f.path)}</td><td>${f.kind}</td>
      <td class="mono">${f.width ? `${f.width}×${f.height}` : '—'}${f.kind === 'video' && f.fps ? ` · ${+f.fps.toFixed(2)} fps · ${f.duration.toFixed(2)}s` : ''}</td>
      <td>${note}</td></tr>`);
  }
  $('#inputs').hidden = $('#clear').hidden = !state.files.length;
  $('#process').disabled = !state.files.length || !(state.sizes.size || $('#custom').value.trim()) || state.running;
}

// ---------- process ----------

$('#process').onclick = async () => {
  addCustom({ quiet: true }); // a size typed but not yet added still counts
  if (!state.sizes.size) return alert('Pick at least one size');
  const body = {
    uploadId: state.uploadId,
    sizes: [...state.sizes],
    mode: document.querySelector('input[name=mode]:checked').value,
    anchor: document.querySelector('input[name=anchor]:checked').value,
    color: $('#color').value,
    imageFormat: $('#image-format').value,
    silentAudio: $('#silent-audio').checked,
  };
  state.running = true;
  update();
  $('#process-status').textContent = 'Processing…';
  const r = await (await fetch('/api/process', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).json();
  if (r.error) { alert(r.error); state.running = false; $('#process-status').textContent = ''; return update(); }
  poll(r.jobId, body);
};

async function poll(jobId, settings) {
  const job = await (await fetch(`/api/jobs/${jobId}`)).json();
  renderResults(job);
  if (!job.done) return setTimeout(() => poll(jobId, settings), 700);

  // Pull every finished output into this browser, then tell the server to delete them.
  const ok = job.items.filter((i) => i.state === 'done');
  for (const i of job.items) {
    const f = state.files.find((x) => x.path === i.src);
    if (!i.before && f) i.before = { width: f.width, height: f.height, fps: f.fps, duration: f.duration };
  }
  const run = {
    id: job.runId + '_' + jobId.slice(0, 4), date: Date.now(), settings,
    items: job.items.map(({ src, out, kind, state, measured, details, warnings, error, before, after }) =>
      ({ src, out, kind, state, measured, details, warnings, error, before, after })),
  };
  try {
    for (const [n, i] of ok.entries()) {
      $('#process-status').textContent = `Saving to this browser… ${n + 1}/${ok.length}`;
      const res = await fetch(`/api/jobs/${jobId}/file?out=${encodeURIComponent(i.out)}`);
      if (!res.ok) throw new Error(`${i.out}: ${res.status}`);
      await db.put('files', await res.blob(), [run.id, i.out]);
    }
    await db.put('runs', run);
    $('#process-status').textContent = `Done: ${ok.length}/${job.items.length} OK, saved in History below`;
  } catch (e) {
    $('#process-status').textContent = `Could not save results in this browser: ${e.message}`;
  }
  fetch(`/api/jobs/${jobId}`, { method: 'DELETE' });
  state.running = false;
  update();
  renderHistory();
}

function renderResults(job) {
  const tbody = $('#results tbody');
  tbody.innerHTML = '';
  for (const i of job.items) {
    const icon = i.state === 'done' ? '<span class="ok">✓</span>'
      : i.state === 'error' ? '<span class="bad">✗</span>'
      : i.state === 'running' ? `${Math.round(i.progress * 100)}%` : '…';
    tbody.insertAdjacentHTML('beforeend', `<tr>
      <td>${icon}</td><td class="mono">${esc(i.out)}</td>
      <td class="mono">${i.measured ? fmt(i.measured) : ''}</td><td>${notesHtml(i)}</td></tr>`);
  }
  $('#results').hidden = false;
}

const notesHtml = (i) => [
  i.error && `<span class="bad">${esc(i.error)}</span>`,
  ...(i.warnings || []).map((w) => `<span class="warn">⚠ ${esc(w)}</span>`),
  i.details && `<span class="muted">${esc(i.details)}</span>`,
].filter(Boolean).join('<br>');

// ---------- history (IndexedDB, in this browser only) ----------

const db = (() => {
  const open = new Promise((res, rej) => {
    const r = indexedDB.open('resize-tool', 1);
    r.onupgradeneeded = () => { r.result.createObjectStore('runs', { keyPath: 'id' }); r.result.createObjectStore('files'); };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  const tx = async (store, mode, fn) => {
    const d = await open;
    return new Promise((res, rej) => {
      const t = d.transaction(store, mode);
      const req = fn(t.objectStore(store));
      t.oncomplete = () => res(req?.result);
      t.onerror = t.onabort = () => rej(t.error);
    });
  };
  return {
    put: (store, val, key) => tx(store, 'readwrite', (s) => s.put(val, key)),
    get: (store, key) => tx(store, 'readonly', (s) => s.get(key)),
    all: (store) => tx(store, 'readonly', (s) => s.getAll()),
    del: (store, key) => tx(store, 'readwrite', (s) => s.delete(key)),
    clear: () => Promise.all(['runs', 'files'].map((st) => tx(st, 'readwrite', (s) => s.clear()))),
  };
})();

const baseName = (p) => p.split('/').pop();
function saveBlob(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
}

// "886x1920/en/clip.mp4" -> { size: "886x1920", file: "en/clip.mp4" }
const splitOut = (out) => { const k = out.indexOf('/'); return { size: out.slice(0, k), file: out.slice(k + 1) }; };

const UPSCALE_WARNING = /smaller than target: upscaled/;

// Before/after values; older saved runs only have text, so read what we can from it.
function beforeAfter(i) {
  const before = { ...i.before }, after = { ...i.after };
  const src = /source (\d+)x(\d+)/.exec((i.warnings || []).join(' '));
  if (!before.width && src) Object.assign(before, { width: +src[1], height: +src[2] });
  if (!after.width && i.measured) {
    const [w, h] = i.measured.split('x').map(Number);
    Object.assign(after, { width: w, height: h });
  }
  const d = /([\d.]+) fps · ([\d.]+)s/.exec(i.details || '');
  if (d) {
    after.fps ??= +d[1];
    after.duration ??= +d[2];
  }
  return { before, after };
}

// One row per output, newest run first.
async function renderHistory() {
  const runs = (await db.all('runs')).sort((a, b) => b.date - a.date);
  const rows = runs.flatMap((run) => run.items.map((i) => ({ run, i })));
  $('#history').hidden = !rows.length;
  $('#history-empty').hidden = !!rows.length;
  $('#clear-history').hidden = !rows.length;
  $('#download-history').hidden = !rows.some(({ i }) => i.state === 'done');

  const dims = (v) => (v?.width ? `${v.width}×${v.height}` : '—');
  const rate = (v) => (v?.fps ? `${+v.fps.toFixed(2)}` : '—');
  // "After" is highlighted only when it differs from "before".
  const pair = (f, b, a, done) => {
    const bs = f(b), as = done ? f(a) : '—';
    return `<td class="mono">${bs}</td><td class="mono${as !== bs && as !== '—' && bs !== '—' ? ' changed' : ''}">${as}</td>`;
  };

  $('#history tbody').innerHTML = rows.map(({ run, i }, n) => {
    const { size, file } = splitOut(i.out);
    const { before, after } = beforeAfter(i);
    const done = i.state === 'done';
    const isVideo = i.kind === 'video' || /\.mp4$/i.test(i.out);
    const duration = after.duration || before.duration;
    const issues = [i.error && `<span class="bad">${esc(i.error)}</span>`,
      ...(i.warnings || []).filter((w) => !UPSCALE_WARNING.test(w)).map((w) => `<span class="warn">⚠ ${esc(w)}</span>`)]
      .filter(Boolean).join('<br>');
    return `<tr>
      <td class="muted">${n + 1}</td>
      <td><span class="file-name">${esc(baseName(file))}</span>
        <div class="muted small-meta">${new Date(run.date).toLocaleString()} · ${esc(run.settings.mode)}${file.includes('/') ? ` · ${esc(file.slice(0, file.lastIndexOf('/')))}` : ''}</div>
        ${issues ? `<div class="small-meta">${issues}</div>` : ''}</td>
      ${pair(dims, before, after.width ? after : { width: +size.split('x')[0], height: +size.split('x')[1] }, done)}
      <td class="mono">${isVideo && duration ? `${duration.toFixed(2)}s` : '—'}</td>
      ${isVideo ? pair(rate, before, after, done) : '<td class="mono">—</td><td class="mono">—</td>'}
      <td class="right">${done
        ? `<button class="btn dl" data-run="${esc(run.id)}" data-out="${esc(i.out)}">Download</button>`
        : '<span class="bad">Failed</span>'}</td></tr>`;
  }).join('');

  $('#history').querySelectorAll('button.dl').forEach((b) => (b.onclick = async () => {
    const { size, file } = splitOut(b.dataset.out);
    const blob = await db.get('files', [b.dataset.run, b.dataset.out]);
    const name = baseName(file).replace(/(\.[^.]+)$/, `_${size}$1`); // clip_886x1920.mp4
    blob ? saveBlob(blob, name) : alert('This file is no longer stored in the browser.');
  }));
}

// Every run in one zip, each in its own folder.
$('#download-history').onclick = async () => {
  const files = [];
  for (const run of await db.all('runs')) {
    for (const i of run.items.filter((i) => i.state === 'done')) {
      const blob = await db.get('files', [run.id, i.out]);
      if (blob) files.push({ name: `${run.id}/${i.out}`, blob });
    }
  }
  if (files.length) saveBlob(await makeZip(files), 'resize-tool-history.zip');
};

$('#clear-history').onclick = async () => {
  if (!confirm('Delete all saved results from this browser?')) return;
  await db.clear();
  renderHistory();
};

renderHistory();
navigator.storage?.persist?.();

// ---------- zip (store only: images/videos are already compressed) ----------

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
  return n >>> 0;
});
function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

async function makeZip(files) {
  const parts = [], central = [];
  let offset = 0;
  for (const { name, blob } of files) {
    const nameBytes = new TextEncoder().encode(name);
    const crc = crc32(new Uint8Array(await blob.arrayBuffer()));
    const head = (sig, extra) => {
      const b = new DataView(new ArrayBuffer(extra));
      b.setUint32(0, sig, true);
      return b;
    };
    const local = head(0x04034b50, 30);
    local.setUint16(4, 20, true); local.setUint16(6, 0x0800, true); // UTF-8 names
    local.setUint32(14, crc, true); local.setUint32(18, blob.size, true); local.setUint32(22, blob.size, true);
    local.setUint16(26, nameBytes.length, true);
    const cen = head(0x02014b50, 46);
    cen.setUint16(4, 20, true); cen.setUint16(6, 20, true); cen.setUint16(8, 0x0800, true);
    cen.setUint32(16, crc, true); cen.setUint32(20, blob.size, true); cen.setUint32(24, blob.size, true);
    cen.setUint16(28, nameBytes.length, true); cen.setUint32(42, offset, true);
    parts.push(local, nameBytes, blob);
    central.push(cen, nameBytes);
    offset += 30 + nameBytes.length + blob.size;
  }
  const cenSize = central.reduce((n, p) => n + p.byteLength, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, files.length, true); end.setUint16(10, files.length, true);
  end.setUint32(12, cenSize, true); end.setUint32(16, offset, true);
  return new Blob([...parts, ...central, end], { type: 'application/zip' });
}
