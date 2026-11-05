(() => {
  'use strict';

  const CONCURRENCY = 6;
  const RETRIES = 2;
  const IGNORED = /(^|\/)(\.DS_Store|Thumbs\.db|desktop\.ini|\._[^/]*)$/i;

  const $ = (id) => document.getElementById(id);
  const dropzone = $('dropzone');
  const input = $('folder-input');
  const statusPanel = $('status');
  const bar = $('bar');
  const message = $('message');
  let busy = false;
  let limits = { maxFileSizeMb: Infinity };

  window.siteConfig.then((c) => { if (c.limits) limits = c.limits; });


  // ---------- helpers ----------
  const fmtBytes = (n) => {
    const u = ['B', 'KB', 'MB', 'GB'];
    let i = 0;
    while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
    return `${n.toFixed(i === 0 ? 0 : 1)} ${u[i]}`;
  };
  const fmtNum = (n) => n.toLocaleString();

  function setMessage(text, kind = '') {
    message.textContent = text;
    message.className = `message ${kind}`;
  }

  // ---------- collect files from a drop ----------
  function readAllEntries(dirReader) {
    return new Promise((resolve, reject) => {
      const all = [];
      const next = () =>
        dirReader.readEntries((batch) => {
          if (batch.length === 0) return resolve(all);
          all.push(...batch);
          next(); // readEntries returns results in chunks (often 100 at a time)
        }, reject);
      next();
    });
  }

  async function walk(entry, out) {
    if (entry.isFile) {
      const file = await new Promise((res, rej) => entry.file(res, rej));
      out.push({ file, path: entry.fullPath.replace(/^\/+/, '') });
    } else if (entry.isDirectory) {
      const children = await readAllEntries(entry.createReader());
      for (const child of children) await walk(child, out);
    }
  }

  async function filesFromDrop(dataTransfer) {
    // Entries must be grabbed synchronously, before the drop event finishes.
    const entries = [...dataTransfer.items]
      .filter((i) => i.kind === 'file')
      .map((i) => (i.webkitGetAsEntry ? i.webkitGetAsEntry() : null));
    if (entries.length && entries.every(Boolean)) {
      const out = [];
      for (const e of entries) await walk(e, out);
      return out;
    }
    return [...dataTransfer.files].map((file) => ({ file, path: file.name }));
  }

  // ---------- upload ----------
  /** Upload one file. Resolves to true if it was already on the server. */
  async function putFile(item) {
    let lastErr;
    for (let attempt = 0; attempt <= RETRIES; attempt++) {
      try {
        const res = await fetch(`/api/files?path=${encodeURIComponent(item.path)}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: item.file,
        });
        if (res.ok) return (await res.json()).duplicate === true;
        const body = await res.json().catch(() => ({}));
        lastErr = new Error(body.error || `HTTP ${res.status}`);
        if (res.status >= 400 && res.status < 500) break; // not retryable
      } catch (err) {
        lastErr = err;
      }
      await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
    }
    throw lastErr;
  }

  async function upload(items) {
    items = items.filter((i) => !IGNORED.test(i.path) && i.file.size >= 0);
    if (items.length === 0) {
      setMessage('No files found. Make sure you dropped the ~/.moderne/cli/trace folder.', 'err');
      statusPanel.hidden = false;
      return;
    }

    busy = true;
    dropzone.classList.add('disabled');
    $('again').hidden = true;
    $('to-dashboard').hidden = true;
    statusPanel.hidden = false;
    $('status-label').textContent = 'Uploading';
    bar.classList.remove('done');

    const total = items.length;
    const totalBytes = items.reduce((s, i) => s + i.file.size, 0);
    let stored = 0, duplicates = 0, failed = 0, sentBytes = 0;
    const failures = [];
    const render = () => {
      $('s-total').textContent = fmtNum(total);
      $('s-new').textContent = fmtNum(stored);
      $('s-dup').textContent = fmtNum(duplicates);
      $('s-failed').textContent = fmtNum(failed);
      bar.style.width = `${totalBytes ? (sentBytes / totalBytes) * 100 : ((stored + duplicates + failed) / total) * 100}%`;
    };
    render();

    const looksLikeTrace = items.some((i) => /\.(csv|zip|log)$/i.test(i.path));
    setMessage(looksLikeTrace ? `Uploading ${fmtNum(total)} files (${fmtBytes(totalBytes)})…`
      : `Hmm, no .csv trace files found — uploading anyway. Double-check you picked ~/.moderne/cli/trace.`);

    const maxBytes = limits.maxFileSizeMb * 1024 * 1024;
    let cursor = 0;
    async function worker() {
      while (cursor < items.length) {
        const item = items[cursor++];
        try {
          if (item.file.size > maxBytes) throw new Error(`larger than ${limits.maxFileSizeMb} MB`);
          if (await putFile(item)) duplicates++;
          else stored++;
        } catch (err) {
          failed++;
          failures.push(`${item.path}: ${err.message}`);
        }
        sentBytes += item.file.size;
        render();
      }
    }
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, items.length) }, worker));

    bar.style.width = '100%';
    if (failed === 0) {
      bar.classList.add('done');
      $('status-label').textContent = 'Upload complete';
      setMessage(stored === 0
        ? `✓ All ${fmtNum(total)} files were already uploaded. Nothing new to add.`
        : `✓ Added ${fmtNum(stored)} new file${stored === 1 ? '' : 's'}${duplicates ? `; ${fmtNum(duplicates)} already uploaded` : ''}. Thank you!`, 'ok');
      $('to-dashboard').hidden = false;
    } else {
      $('status-label').textContent = 'Upload finished with errors';
      setMessage(`${fmtNum(failed)} of ${fmtNum(total)} files failed. First error — ${failures[0]}`, 'err');
      console.warn('Failed uploads:', failures);
    }
    finish();
  }

  function finish() {
    busy = false;
    dropzone.classList.remove('disabled');
    $('again').hidden = false;
  }

  // ---------- wiring ----------
  ['dragenter', 'dragover'].forEach((ev) =>
    document.addEventListener(ev, (e) => {
      e.preventDefault();
      if (!busy) dropzone.classList.add('over');
    })
  );
  ['dragleave', 'dragend'].forEach((ev) =>
    document.addEventListener(ev, (e) => {
      if (e.relatedTarget === null) dropzone.classList.remove('over');
    })
  );
  document.addEventListener('drop', async (e) => {
    e.preventDefault();
    dropzone.classList.remove('over');
    if (busy) return;
    const items = await filesFromDrop(e.dataTransfer);
    upload(items);
  });

  const openPicker = () => !busy && input.click();
  dropzone.addEventListener('click', openPicker);
  dropzone.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openPicker(); }
  });
  $('choose').addEventListener('click', (e) => { e.stopPropagation(); openPicker(); });
  input.addEventListener('change', () => {
    const items = [...input.files].map((file) => ({ file, path: file.webkitRelativePath || file.name }));
    input.value = '';
    upload(items);
  });
  $('again').addEventListener('click', openPicker);

  document.querySelectorAll('code.copy').forEach((el) =>
    el.addEventListener('click', () => {
      navigator.clipboard?.writeText(el.dataset.copy).then(() => {
        el.classList.add('copied');
        setTimeout(() => el.classList.remove('copied'), 1200);
      });
    })
  );
})();
