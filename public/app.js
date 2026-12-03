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

function addCustom() {
  const m = /^\s*(\d+)\s*[x×*, ]\s*(\d+)\s*$/i.exec($('#custom').value);
  if (!m) return alert('Enter a size like 1242x2688');
  const size = `${+m[1]}x${+m[2]}`;
  if (!state.sizes.has(size)) $('#custom-chips').append(chip(size, true));
  $('#custom').value = '';
  update();
}
$('#add-custom').onclick = addCustom;
$('#custom').onkeydown = (e) => e.key === 'Enter' && addCustom();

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
  state.uploadId = null;
  state.files = [];
  $('#upload-status').textContent = '';
  update();
};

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
  $('#process').disabled = !state.files.length || !state.sizes.size || state.running;
}

// ---------- process ----------

$('#process').onclick = async () => {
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
  $('#download').hidden = true;
  const r = await (await fetch('/api/process', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).json();
  if (r.error) { alert(r.error); state.running = false; return update(); }
  $('#process-status').textContent = `Writing to ${r.outDir}`;
  poll(r.jobId);
};

async function poll(jobId) {
  const job = await (await fetch(`/api/jobs/${jobId}`)).json();
  renderResults(job);
  if (!job.done) return setTimeout(() => poll(jobId), 700);
  state.running = false;
  update();
  const ok = job.items.filter((i) => i.state === 'done').length;
  $('#process-status').textContent = `Done: ${ok}/${job.items.length} OK · ${job.outDir}`;
  $('#download').href = `/api/jobs/${jobId}/zip`;
  $('#download').hidden = !ok;
}

function renderResults(job) {
  const tbody = $('#results tbody');
  tbody.innerHTML = '';
  for (const i of job.items) {
    const icon = i.state === 'done' ? '<span class="ok">✓</span>'
      : i.state === 'error' ? '<span class="bad">✗</span>'
      : i.state === 'running' ? `${Math.round(i.progress * 100)}%` : '…';
    const notes = [
      i.error && `<span class="bad">${esc(i.error)}</span>`,
      ...i.warnings.map((w) => `<span class="warn">⚠ ${esc(w)}</span>`),
      i.details && `<span class="muted">${esc(i.details)}</span>`,
    ].filter(Boolean).join('<br>');
    tbody.insertAdjacentHTML('beforeend', `<tr>
      <td>${icon}</td><td class="mono">${esc(i.out)}</td>
      <td class="mono">${i.measured ? fmt(i.measured) : ''}</td><td>${notes}</td></tr>`);
  }
  $('#results').hidden = false;
}
